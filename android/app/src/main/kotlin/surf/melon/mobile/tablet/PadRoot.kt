package surf.melon.mobile.tablet

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.Crossfade
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandHorizontally
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkHorizontally
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.min
import kotlin.math.abs
import kotlinx.coroutines.delay
import surf.melon.mobile.core.AppState
import surf.melon.mobile.core.Host
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.drawer.themeOf
import surf.melon.mobile.ui.LocalBackdrop
import surf.melon.mobile.ui.SpaceBackground
import surf.melon.mobile.ui.backdropSource
import surf.melon.mobile.ui.rememberBackdrop
import surf.melon.mobile.core.tr
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.unit.LayoutDirection

/** The tablet layout is on: the sidebar is the Spaces list, so tools carry no Spaces button. */
val LocalPadLayout = staticCompositionLocalOf { false }

internal val Gap = 8.dp

/** Windows narrower than this overlay the sidebar rather than sharing the width (`AppModel.padSideBySideWidth`). */
private val SideBySide = 700.dp

/**
 * The tablet's window, laid out like the iPad's and the Mac's: the Space's own background edge to edge with the sidebar
 * flat on it, the browser toolbar on the same background, and the page or tool as a rounded card below it. In a window too
 * narrow to share (portrait phones on their side, split screen) the sidebar floats over the page instead.
 * The sidebar toggles from the toolbar, Ctrl+/, or a swipe in from the left edge; its edge drags to resize it.
 */
@Composable
fun PadRoot(app: AppState) {
    DisposableEffect(Unit) {
        Melon.send("pad.layout", params("on" to true))
        onDispose { Melon.send("pad.layout", params("on" to false)) }
    }
    val theme = app.themeOf(app.selectedSpaceId)
    val focusManager = LocalFocusManager.current

    fun dismissKeyboard() {
        focusManager.clearFocus()
        Host.dispatch("keyboard.dismiss", 0, "")
    }
    // Bringing the sidebar in (button, shortcut, edge swipe) or working in it puts the keyboard away.
    val shown = remember { mutableStateOf(app.padSidebarVisible to app.padPeek) }
    LaunchedEffect(app.padSidebarVisible, app.padPeek) {
        val (visible, peek) = shown.value
        shown.value = app.padSidebarVisible to app.padPeek
        if (visible != app.padSidebarVisible || (app.padPeek && !peek)) dismissKeyboard()
    }

    // The first layout takes its place without sliding (the window's orientation reaches Swift a moment after).
    var settled by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        delay(350)
        settled = true
    }

    CompositionLocalProvider(LocalPadLayout provides true) {
        BoxWithConstraints(Modifier.fillMaxSize()) {
            val width = maxWidth
            val height = maxHeight
            val floating = width < SideBySide
            LaunchedEffect(width, height) { Melon.send("pad.window", params("width" to width.value, "height" to height.value)) }

            // While the sidebar's edge is dragged, the width follows the finger here; Swift keeps it when let go.
            var dragWidth by remember { mutableFloatStateOf(0f) }
            LaunchedEffect(app.padSidebarWidth, app.padSidebarVisible) { dragWidth = 0f }
            val sidebarWidth = if (dragWidth > 0) dragWidth.dp else app.padSidebarWidth.dp
            val pinned = app.padSidebarVisible && !floating
            val overlay = app.padPeek || (floating && app.padSidebarVisible)
            val insets = WindowInsets.systemBars.union(WindowInsets.displayCutout)
            val rtl = LocalLayoutDirection.current == LayoutDirection.Rtl

            // What the floating sidebar looks through to.
            val behind = rememberBackdrop()
            val hidden by rememberUpdatedState(!app.padSidebarVisible && !app.padPeek)
            Box(Modifier.fillMaxSize().backdropSource(behind)) {
            Crossfade(theme, animationSpec = tween(300), label = "space") { SpaceBackground(it, Modifier.fillMaxSize()) }
            Row(Modifier.fillMaxSize().edgeSwipe(rtl) { hidden }.windowInsetsPadding(insets)) {
                AnimatedVisibility(
                    pinned,
                    enter = if (settled) expandHorizontally(spring(dampingRatio = 0.88f, stiffness = 224f), Alignment.End) + fadeIn() else EnterTransition.None,
                    exit = shrinkHorizontally(spring(dampingRatio = 0.88f, stiffness = 224f), Alignment.End) + fadeOut(),
                ) {
                    Row(Modifier.fillMaxHeight()) {
                        PadSidebar(app, theme, Modifier.width(sidebarWidth), floating = false, onTouch = ::dismissKeyboard)
                        ResizeHandle(app.padSidebarWidth.toFloat(), drag = { dragWidth = it }, release = { dragWidth = 0f })
                    }
                }
                PadContent(app, theme, Modifier.weight(1f).fillMaxHeight().padding(start = if (pinned) 0.dp else Gap))
            }
            }

            // Over the page: a popover from the left edge, or the sidebar of a narrow window.
            AnimatedVisibility(overlay, enter = fadeIn(), exit = fadeOut()) {
                Box(
                    Modifier.fillMaxSize().background(Color.Black.copy(alpha = 0.16f))
                        .pointerInput(Unit) { detectTapGestures { Melon.send("pad.dismissSidebar") } }
                        .semantics {
                            contentDescription = tr("Close sidebar")
                            onClick { Melon.send("pad.dismissSidebar"); true }
                        },
                )
            }
            AnimatedVisibility(
                overlay,
                enter = slideInHorizontally(spring(dampingRatio = 0.88f, stiffness = 224f, visibilityThreshold = IntOffset(1, 1))) { if (rtl) it else -it },
                exit = slideOutHorizontally(spring(dampingRatio = 0.95f, stiffness = 260f, visibilityThreshold = IntOffset(1, 1))) { if (rtl) it else -it },
            ) {
                CompositionLocalProvider(LocalBackdrop provides behind) { PadSidebar(
                    app, theme,
                    Modifier.fillMaxHeight().windowInsetsPadding(insets).padding(Gap).width(min(app.padSidebarWidth.dp + 20.dp, width - 60.dp)),
                    floating = true, onTouch = ::dismissKeyboard,
                ) }
            }
            BackHandler(enabled = overlay) { Melon.send("pad.dismissSidebar") }
        }
    }
}

/**
 * A swipe in from near the left edge brings the sidebar back, as a popover over the page (pin it from its own button to
 * keep it). The system's back gesture keeps the very edge when gesture navigation is on.
 */
private fun Modifier.edgeSwipe(rtl: Boolean, enabled: () -> Boolean): Modifier = pointerInput(rtl) {
    awaitEachGesture {
        val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
        // From the sidebar's side: the left, or the right in a right to left language.
        val inward = if (rtl) -1 else 1
        if (!enabled() || (if (rtl) size.width - down.position.x else down.position.x) > 56.dp.toPx()) return@awaitEachGesture
        var taken = false
        while (true) {
            val event = awaitPointerEvent(PointerEventPass.Initial)
            val change = event.changes.firstOrNull { it.id == down.id } ?: break
            if (!change.pressed) {
                if (taken) change.consume()
                break
            }
            val delta = change.position - down.position
            val moved = delta.copy(x = delta.x * inward)
            if (!taken && abs(moved.y) > viewConfiguration.touchSlop && abs(moved.y) > moved.x) break
            if (!taken && moved.x > viewConfiguration.touchSlop && abs(moved.y) < moved.x) taken = true
            if (taken) {
                change.consume()
                if (moved.x > 40.dp.toPx()) {
                    Melon.send("pad.peek")
                    // The rest of the swipe is nobody else's.
                    while (true) {
                        val rest = awaitPointerEvent(PointerEventPass.Initial)
                        rest.changes.forEach { it.consume() }
                        if (rest.changes.none { it.pressed }) break
                    }
                    break
                }
            }
        }
    }
}
