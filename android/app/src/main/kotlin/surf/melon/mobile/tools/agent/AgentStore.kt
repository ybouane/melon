package surf.melon.mobile.tools.agent

import android.util.Log
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshots.Snapshot
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params

/** One row's state: a change to it redraws that row and nothing else. */
@Stable
class RowState(initial: AgentRow) {
    val id = initial.id
    val kind = initial.kind
    var row by mutableStateOf(initial)
    /** How many Markdown blocks a reply has (each is its own list item); 1 for every other row. */
    var parts by mutableIntStateOf(partsOf(initial))

    fun update(next: AgentRow) {
        if (row != next) row = next
        val n = partsOf(next)
        if (n != parts) parts = n
    }

    private fun partsOf(r: AgentRow) = if (r.kind == "assistant") (r.blocks?.size ?: 0).coerceAtLeast(1) else 1
}

/**
 * Kotlin's copy of a conversation's rows, kept current by Swift's deltas, plus what a row's card holds while it's
 * scrolled away (a question's picks, plan feedback).
 */
@Stable
class RowStore(private val tabId: String) {
    val rows = mutableStateListOf<RowState>()
    private val byId = HashMap<String, RowState>()
    /** Bumped when the conversation should come to its end (something was sent here). */
    var jump by mutableIntStateOf(0)
    /** Called after each delta, inside the same snapshot (to keep following the end). */
    var onChange: () -> Unit = {}

    val picks = mutableStateMapOf<String, Set<String>>()
    val other = mutableStateMapOf<String, String>()
    val feedback = mutableStateMapOf<String, String>()
    val revising = mutableStateMapOf<String, Boolean>()

    private var listener: AutoCloseable? = null

    fun start() {
        listener = Melon.listen("agent.rows:$tabId") { bytes ->
            try {
                apply(Melon.json.decodeFromString<RowsUpdate>(String(bytes)))
            } catch (e: Exception) {
                Log.e("Melon", "agent rows", e)
            }
        }
        Melon.send("agent.rows", params("tabId" to tabId, "on" to true))
    }

    fun stop() {
        listener?.close()
        listener = null
        Melon.send("agent.rows", params("tabId" to tabId, "on" to false))
    }

    private fun apply(u: RowsUpdate) = Snapshot.withMutableSnapshot {
        if (u.reset) {
            byId.clear()
            rows.clear()
            picks.clear(); other.clear(); feedback.clear(); revising.clear()
        }
        for (r in u.rows) byId[r.id]?.update(r) ?: run { byId[r.id] = RowState(r) }
        for (p in u.patches) {
            val state = byId[p.id] ?: continue
            val old = state.row.blocks.orEmpty()
            val changed = p.blocks.associate { it.i to it.block }
            val blocks = (0 until p.count).mapNotNull { changed[it] ?: old.getOrNull(it) }
            state.update(state.row.copy(blocks = blocks, streaming = p.streaming))
        }
        u.order?.let { order ->
            val next = order.mapNotNull { byId[it] }
            // Most changes only add at the end or take from the start: keep the list's items in place.
            var drop = 0
            if (next.isNotEmpty()) drop = rows.indexOfFirst { it === next[0] }.coerceAtLeast(0)
            if (drop > 0) rows.removeRange(0, drop)
            var same = 0
            while (same < rows.size && same < next.size && rows[same] === next[same]) same++
            if (same < rows.size) rows.removeRange(same, rows.size)
            if (same < next.size) rows.addAll(next.subList(same, next.size))
            if (byId.size > next.size) {
                val keep = order.toHashSet()
                byId.keys.retainAll(keep)
            }
        }
        jump = u.jump
        onChange()
    }
}
