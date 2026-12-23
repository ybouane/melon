package surf.melon.mobile.core

import android.app.Activity
import android.content.Context
import android.util.Log
import java.lang.ref.WeakReference
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject

/** What Swift asks the app to do (`Bridge.host`, `Bridge.ask`, `Bridge.sync`). Features register their handlers. */
object Host {
    lateinit var context: Context
    private var activityRef = WeakReference<Activity>(null)
    var activity: Activity?
        get() = activityRef.get()
        set(value) { activityRef = WeakReference(value) }

    val scope = MainScope()

    private val handlers = HashMap<String, (JsonObject) -> Unit>()
    private val asks = HashMap<String, suspend (JsonObject) -> JsonElement>()
    private val syncs = HashMap<String, (ByteArray) -> ByteArray?>()

    fun on(method: String, handler: (JsonObject) -> Unit) { handlers[method] = handler }
    fun onAsk(method: String, handler: suspend (JsonObject) -> JsonElement) { asks[method] = handler }
    /** Answered at once, on the caller's thread: no UI, no waiting. */
    fun onSync(method: String, handler: (ByteArray) -> ByteArray?) { syncs[method] = handler }

    fun dispatch(method: String, id: Int, payload: String) {
        val json = if (payload.isEmpty()) JsonObject(emptyMap()) else Melon.json.parseToJsonElement(payload).jsonObject
        if (id == 0) {
            handlers[method]?.invoke(json) ?: Log.w("Melon", "no handler for $method")
            return
        }
        val ask = asks[method] ?: return Melon.fail(id, "Not available on Android yet: $method")
        scope.launch {
            try {
                Melon.reply(id, ask(json))
            } catch (e: Exception) {
                Melon.fail(id, e.message ?: e.javaClass.simpleName)
            }
        }
    }

    fun sync(method: String, payload: ByteArray): ByteArray? = try {
        syncs[method]?.invoke(payload)
    } catch (e: Exception) {
        Log.e("Melon", "sync $method", e)
        null
    }

    val nothing: JsonElement get() = JsonNull
}
