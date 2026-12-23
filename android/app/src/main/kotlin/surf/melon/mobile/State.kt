package surf.melon.mobile

import android.util.Log
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import java.nio.ByteBuffer
import org.json.JSONObject

enum class Screen { Pair, Terminal, Agent }

data class Row(val id: String, val kind: String, val text: String)

/** One screenful of the terminal, decoded from the bridge's binary frame. */
class Frame(payload: ByteArray) {
    private val buffer = ByteBuffer.wrap(payload)
    val cols = buffer.short.toInt()
    val rows = buffer.short.toInt()
    val cursorRow = buffer.short.toInt()
    val cursorCol = buffer.short.toInt()
    val cursorVisible = buffer.get().toInt() != 0
    val scalar = IntArray(cols * rows)
    val fg = IntArray(cols * rows)
    val bg = IntArray(cols * rows)
    val attributes = ByteArray(cols * rows)

    init {
        for (i in 0 until cols * rows) {
            scalar[i] = buffer.int
            fg[i] = buffer.int
            bg[i] = buffer.int
            attributes[i] = buffer.get()
        }
    }
}

class TrialState {
    var link by mutableStateOf("")
    var status by mutableStateOf("Not paired")
    var server by mutableStateOf<String?>(null)
    var screen by mutableStateOf(Screen.Pair)
    var frame by mutableStateOf<Frame?>(null)
    var rows by mutableStateOf(listOf<Row>())
    var turns by mutableIntStateOf(0)
    var autoRun: String? = null
    var autoInput: String? = null
    private val byId = HashMap<String, Row>()
    var frames = 0
        private set

    fun send(cmd: String, vararg args: Pair<String, Any>) {
        val json = JSONObject().put("cmd", cmd)
        args.forEach { json.put(it.first, it.second) }
        Native.command(json.toString().toByteArray())
    }

    fun pair() {
        status = "Pairing…"
        send("pair", "link" to link.trim())
    }

    fun demoAgent() {
        clearRows()
        screen = Screen.Agent
        send("demoAgent")
    }

    fun agent() {
        clearRows()
        screen = Screen.Agent
        send("agent", "text" to "hello")
    }

    private fun clearRows() {
        byId.clear()
        rows = listOf()
    }

    fun receive(kind: String, payload: ByteArray) {
        if (kind == "frame") {
            frame = Frame(payload)
            frames++
            autoInput?.let { autoInput = null; send("input", "text" to it + "\r") }
            return
        }
        val json = JSONObject(String(payload))
        when (kind) {
            "rows" -> {
                val upserts = json.getJSONArray("upserts")
                for (i in 0 until upserts.length()) {
                    val r = upserts.getJSONObject(i)
                    byId[r.getString("id")] = Row(r.getString("id"), r.getString("kind"), r.getString("text"))
                }
                val order = json.optJSONArray("order")
                rows = if (order != null) (0 until order.length()).mapNotNull { byId[order.getString(it)] }
                else rows.map { byId[it.id] ?: it }
                turns = json.optInt("turns")
            }
            "paired" -> {
                server = json.getString("server")
                status = "Paired with $server in ${json.getInt("ms")} ms"
                Log.i("MelonTrial", status)
                when (autoRun) {
                    "terminal" -> screen = Screen.Terminal
                    "agent" -> agent()
                }
            }
            "status" -> { status = json.getString("text"); Log.i("MelonTrial", "status: $status") }
            "error" -> { status = json.getString("message"); Log.e("MelonTrial", status) }
        }
    }
}
