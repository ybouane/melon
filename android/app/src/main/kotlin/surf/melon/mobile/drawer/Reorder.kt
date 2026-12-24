package surf.melon.mobile.drawer

import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.awaitLongPressOrCancellation
import androidx.compose.foundation.gestures.awaitTouchSlopOrCancellation
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.input.pointer.PointerType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.unit.IntSize
import kotlin.math.abs
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params

/** A row as the reorder rules know it (`SidebarDragState.Row`). */
@Serializable
data class RowRef(val spaceId: String, val group: GroupState, val id: String) {
    fun json(): JsonElement = Melon.json.encodeToJsonElement(serializer(), this)
}

@Serializable
data class DropMark(val row: RowRef, val after: Boolean) {
    fun json(): JsonElement = Melon.json.encodeToJsonElement(serializer(), this)
}

@Serializable
private data class Landing(val mark: DropMark? = null)

/**
 * Long-press and drag to reorder a synced Space's rows. Geometry is here; where a row may land and what a drop writes
 * are the iOS app's rules (`AppModel.sidebarLanding` / `sidebarDrop`).
 */
class ReorderState(private val scope: CoroutineScope) {
    class Entry(var row: RowRef) {
        /** The folder rows around this one, innermost first. */
        var folders: List<RowRef> = emptyList()
        var horizontal = false
        /** The row with its landing gap, and without it. */
        var outer: LayoutCoordinates? = null
        var inner: LayoutCoordinates? = null
        var preview: @Composable () -> Unit = {}
    }

    private val entries = HashMap<String, Entry>()

    var dragged by mutableStateOf<Entry?>(null)
        private set
    var mark by mutableStateOf<DropMark?>(null)
        private set
    /** The finger, in the window. */
    var pointer by mutableStateOf(Offset.Zero)
        private set
    /** Where the finger holds the picked row, and the row's size. */
    var grab = Offset.Zero
        private set
    var size = IntSize.Zero
        private set

    private var looking: Pair<Entry, Boolean>? = null

    fun entry(row: RowRef): Entry = entries.getOrPut("${row.group}/${row.id}") { Entry(row) }.also { it.row = row }

    fun forget(entry: Entry) {
        entries.entries.removeAll { it.value === entry }
    }

    fun begin(entry: Entry, at: Offset) {
        val bounds = entry.inner?.takeIf { it.isAttached }?.boundsInWindow() ?: return
        grab = at - bounds.topLeft
        size = IntSize(bounds.width.toInt(), bounds.height.toInt())
        pointer = at
        looking = null
        mark = null
        dragged = entry
        Melon.send("drawer.pickUp")
    }

    fun move(to: Offset) {
        pointer = to
        look()
    }

    /** What's under the finger now (again after the list scrolled under it). */
    fun look() {
        val from = dragged ?: return
        // The smallest row under the finger: a folder's row contains what it holds.
        var best: Entry? = null
        var bestArea = Float.MAX_VALUE
        for (entry in entries.values) {
            val outer = entry.outer?.takeIf { it.isAttached } ?: continue
            val bounds: Rect = outer.boundsInWindow()
            val area = bounds.width * bounds.height
            if (bounds.contains(pointer) && area < bestArea) {
                best = entry
                bestArea = area
            }
        }
        if (best == null) {
            looking = null
            mark = null
            return
        }
        val inner = best.inner?.takeIf { it.isAttached }?.boundsInWindow() ?: return
        val after = if (best.horizontal) pointer.x > inner.center.x else pointer.y > inner.center.y
        val now = best to after
        if (now == looking) return
        looking = now
        scope.launch {
            val answer: Landing = Melon.call(
                "drawer.landing",
                params("dragged" to from.row.json(), "over" to best.row.json(), "folders" to best.folders.map { it.json() }, "after" to after),
            )
            // Only the latest question counts.
            if (looking != now || dragged !== from) return@launch
            if (answer.mark != mark) {
                mark = answer.mark
                if (answer.mark != null) Melon.send("drawer.tick")
            }
        }
    }

    fun end(drop: Boolean) {
        val from = dragged
        val landing = mark
        dragged = null
        mark = null
        looking = null
        if (drop && from != null && landing != null) {
            Melon.send("drawer.drop", params("dragged" to from.row.json(), "mark" to landing.json()))
        }
    }
}

/**
 * Press and hold: [onHold] (the row's menu); keep the finger moving and the row is picked up instead ([onLift] puts the
 * menu away). [onRelease] is a hold let go where it was. A null [entry] can't be dragged.
 */
fun Modifier.holdAndDrag(
    state: ReorderState,
    entry: ReorderState.Entry?,
    onHold: () -> Unit,
    onLift: () -> Unit,
    onRelease: () -> Unit,
): Modifier = pointerInput(state, entry) {
    awaitEachGesture {
        val down = awaitFirstDown(requireUnconsumed = false)
        // A mouse drags a row as soon as it moves; a finger holds first (its hold is also the row's menu).
        val mouse = down.type == PointerType.Mouse
        val held = if (mouse) {
            if (entry == null) return@awaitEachGesture
            awaitTouchSlopOrCancellation(down.id) { change, _ -> change.consume() } ?: return@awaitEachGesture
        } else {
            awaitLongPressOrCancellation(down.id) ?: return@awaitEachGesture
        }
        if (!mouse) {
            haptic("tap")
            onHold()
        }
        var lifted = false
        var finished = false
        try {
            while (true) {
                val event = awaitPointerEvent()
                val change = event.changes.firstOrNull { it.id == down.id } ?: break
                change.consume()
                if (!change.pressed) {
                    finished = true
                    break
                }
                val coords = entry?.inner?.takeIf { it.isAttached } ?: continue
                if (!lifted && (mouse || (change.position - held.position).getDistance() > viewConfiguration.touchSlop)) {
                    lifted = true
                    onLift()
                    state.begin(entry, coords.localToWindow(if (mouse) down.position else held.position))
                }
                if (lifted) state.move(coords.localToWindow(change.position))
            }
        } finally {
            if (lifted) state.end(drop = finished) else onRelease()
        }
    }
}
