package surf.melon.mobile.core

import android.util.Log
import androidx.compose.runtime.Composable
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.RememberObserver
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** A JSON object from pairs: `params("id" to tab.id, "on" to true)`. */
fun params(vararg pairs: Pair<String, Any?>): JsonObject = JsonObject(pairs.associate { it.first to jsonOf(it.second) })

fun jsonOf(value: Any?): JsonElement = when (value) {
    null -> JsonNull
    is JsonElement -> value
    is Boolean -> JsonPrimitive(value)
    is Number -> JsonPrimitive(value)
    is String -> JsonPrimitive(value)
    is Map<*, *> -> JsonObject(value.entries.associate { it.key.toString() to jsonOf(it.value) })
    is Iterable<*> -> JsonArray(value.map(::jsonOf))
    else -> error("Not JSON: $value")
}

class MelonError(message: String) : Exception(message)

/**
 * Kotlin's side of the bridge (native/Sources/MelonAndroid/Bridge). Everything here runs on the UI thread.
 * `send` and `call` run a Swift action or query; `topic` watches state Swift keeps current.
 */
object Melon {
    private const val CALL = 0
    private const val WATCH = 1
    private const val UNWATCH = 2
    private const val REPLY = 3
    private const val FAIL = 4

    val json = Json { ignoreUnknownKeys = true; explicitNulls = false; coerceInputValues = true }

    private var nextId = 1
    private val pending = HashMap<Int, CompletableDeferred<String>>()

    class Topic(val state: MutableState<String?>) { var refs = 0 }
    private val topics = HashMap<String, Topic>()
    private val binary = HashMap<String, MutableList<(ByteArray) -> Unit>>()

    private fun command(kind: Int, id: Int, name: String, payload: String) = Native.command(kind, id, name, payload.toByteArray())

    fun send(name: String, params: JsonObject = JsonObject(emptyMap())) = command(CALL, 0, name, params.toString())

    /** A decision Swift makes on the spot (`Bridge.immediate`), for callbacks that can't wait. UI thread only. */
    inline fun <reified R> now(name: String, params: JsonObject = JsonObject(emptyMap())): R? =
        Native.query(name, params.toString().toByteArray())?.let { json.decodeFromString<R>(String(it)) }

    suspend fun callRaw(name: String, params: JsonObject = JsonObject(emptyMap())): String {
        val id = nextId++
        val answer = CompletableDeferred<String>()
        pending[id] = answer
        command(CALL, id, name, params.toString())
        return answer.await()
    }

    suspend inline fun <reified R> call(name: String, params: JsonObject = JsonObject(emptyMap())): R =
        json.decodeFromString<R>(callRaw(name, params))

    fun reply(id: Int, value: JsonElement) = command(REPLY, id, "", value.toString())
    fun fail(id: Int, message: String) = command(FAIL, id, "", message)

    fun key(name: String, params: JsonObject) = if (params.isEmpty()) name else "$name|$params"

    fun acquire(key: String, params: JsonObject): Topic {
        val topic = topics.getOrPut(key) {
            command(WATCH, 0, key, params.toString())
            Topic(mutableStateOf(null))
        }
        topic.refs++
        return topic
    }

    fun release(key: String) {
        val topic = topics[key] ?: return
        if (--topic.refs > 0) return
        topics.remove(key)
        command(UNWATCH, 0, key, "")
    }

    /** Holds a topic while something remembers it. */
    class Subscription(private val key: String, params: JsonObject) : RememberObserver {
        val topic = acquire(key, params)
        override fun onRemembered() {}
        override fun onForgotten() = release(key)
        override fun onAbandoned() = release(key)
    }

    /** The topic's current value (null until Swift has sent one). Recomposes when it changes. */
    @Composable
    inline fun <reified T> topic(name: String, params: JsonObject = JsonObject(emptyMap())): T? {
        val key = key(name, params)
        val subscription = remember(key) { Subscription(key, params) }
        val raw = subscription.topic.state.value
        return remember(raw) { raw?.let { json.decodeFromString<T>(it) } }
    }

    /** Raw bytes Swift sends on a channel. Close the result to stop listening. */
    fun listen(channel: String, listener: (ByteArray) -> Unit): AutoCloseable {
        binary.getOrPut(channel) { mutableListOf() }.add(listener)
        return AutoCloseable { binary[channel]?.remove(listener) }
    }

    fun receive(kind: Int, id: Int, name: String, payload: ByteArray) {
        try {
            when (kind) {
                0 -> pending.remove(id)?.complete(String(payload))
                1 -> {
                    val message = String(payload)
                    Log.w("Melon", "$name: $message")
                    pending.remove(id)?.completeExceptionally(MelonError(message))
                }
                2 -> topics[name]?.state?.value = String(payload)
                3 -> Host.dispatch(name, id, String(payload))
                4 -> binary[name]?.toList()?.forEach { it(payload) }
            }
        } catch (e: Exception) {
            // A screen's bad decode mustn't take the process down through JNI.
            Log.e("Melon", "event $kind $name", e)
        }
    }
}
