package surf.melon.mobile.tablet

import android.view.PointerIcon as AndroidPointerIcon
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.PointerIcon
import androidx.compose.ui.input.pointer.pointerHoverIcon
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import surf.melon.mobile.core.AppState
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.ThemeState
import surf.melon.mobile.core.params
import surf.melon.mobile.drawer.DrawerContent
import surf.melon.mobile.drawer.LocalMuted
import surf.melon.mobile.drawer.SpaceInk
import surf.melon.mobile.drawer.spaceGlass
import surf.melon.mobile.ui.SpaceBackground
import surf.melon.mobile.core.tr
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.unit.LayoutDirection

/**
 * The sidebar, flat on the Space's background as the Mac draws it: the toggle at its top, then the Space's favorites, name
 * and tabs (the drawer's page), and the Spaces' icons along the foot. Floating over the page it gets the background itself.
 */
@Composable
internal fun PadSidebar(app: AppState, theme: ThemeState, modifier: Modifier, floating: Boolean, onTouch: () -> Unit) {
    val shape = RoundedCornerShape(28.dp)
    val touch by rememberUpdatedState(onTouch)
    Box(
        modifier
            .then(if (floating) Modifier.spaceGlass(theme, shape).clip(shape) else Modifier)
            // A touch anywhere in the sidebar (a scroll, a row) puts the keyboard away.
            .pointerInput(Unit) {
                awaitEachGesture {
                    awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                    touch()
                }
            }
            // Its own empty space doesn't dismiss it.
            .then(if (floating) Modifier.pointerInput(Unit) { detectTapGestures { } } else Modifier)
            .semantics { paneTitle = tr("Sidebar") },
    ) {
        if (floating && theme.style == "flat") SpaceBackground(theme, Modifier.matchParentSize())
        SpaceInk(theme) {
            Column(Modifier.fillMaxHeight()) {
                Row(Modifier.fillMaxWidth().padding(top = 4.dp, end = 6.dp), horizontalArrangement = Arrangement.End) {
                    PadButton(PadIcons.sidebar, if (app.padPeek) tr("Pin sidebar") else tr("Hide sidebar"), LocalMuted.current, flip = true) {
                        Melon.send("app.drawer", params("on" to true))
                    }
                }
                DrawerContent(app, Modifier.weight(1f).fillMaxWidth(), sidebar = true)
            }
        }
    }
}

/** The strip between sidebar and page: drag it to resize it (past the narrowest width it goes away), double tap to reset. */
@Composable
internal fun ResizeHandle(width: Float, drag: (Float) -> Unit, release: () -> Unit) {
    val current by rememberUpdatedState(width)
    // Right to left the sidebar is on the right: it grows leftwards.
    val direction by rememberUpdatedState(if (LocalLayoutDirection.current == LayoutDirection.Rtl) -1 else 1)
    Box(
        Modifier.width(Gap + 2.dp).fillMaxHeight().resizeCursor()
            .pointerInput(Unit) {
                var start = 0f
                var moved = 0f
                detectHorizontalDragGestures(
                    onDragStart = { start = current; moved = 0f },
                    onDragEnd = {
                        Melon.send("pad.resize", params("width" to start + moved, "start" to start))
                        release()
                    },
                    onDragCancel = release,
                ) { change, amount ->
                    change.consume()
                    moved += amount * direction / density
                    drag((start + moved).coerceIn(200f, 440f))
                }
            }
            .pointerInput(Unit) { detectTapGestures(onDoubleTap = { Melon.send("pad.width", params("width" to 280)) }) }
            .semantics {
                contentDescription = tr("Resize sidebar")
                customActions = listOf(
                    CustomAccessibilityAction(tr("Wider")) { Melon.send("pad.width", params("width" to current + 30)); true },
                    CustomAccessibilityAction(tr("Narrower")) { Melon.send("pad.width", params("width" to current - 30)); true },
                )
            },
    )
}

/** The mouse pointer of an edge that drags sideways. */
@Composable
internal fun Modifier.resizeCursor(): Modifier {
    val context = LocalContext.current
    return pointerHoverIcon(PointerIcon(AndroidPointerIcon.getSystemIcon(context, AndroidPointerIcon.TYPE_HORIZONTAL_DOUBLE_ARROW)))
}
