package surf.melon.mobile.drawer

import android.content.Context
import androidx.activity.compose.PredictiveBackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.SizeTransform
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.Crossfade
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.draggable
import androidx.compose.foundation.gestures.rememberDraggableState
import androidx.compose.foundation.interaction.collectIsDraggedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Undo
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.dismiss
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlin.coroutines.cancellation.CancellationException
import kotlin.math.roundToInt
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import surf.melon.mobile.core.AppState
import surf.melon.mobile.core.Host
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.ui.SpaceBackground
import surf.melon.mobile.ui.accentColor

/** Room the grab region takes above the pages (iOS's 46 pt band, partly over the header's own top padding). */
private val GrabBand = 46.dp

private fun close() = Melon.send("app.drawer", params("on" to false))

/** The Spaces drawer: a panel over the live page. Drag the grabber down, go back, or tap above it to put it away. */
@Composable
fun Drawer(app: AppState) {
    AnimatedVisibility(app.drawer, enter = fadeIn(), exit = fadeOut()) {
        Box(
            Modifier.fillMaxSize().background(Color.Black.copy(alpha = if (app.theme.light) 0.14f else 0.3f))
                .pointerInput(Unit) { detectTapGestures { close() } },
        )
    }
    AnimatedVisibility(
        app.drawer,
        enter = slideInVertically(spring(dampingRatio = 0.88f, stiffness = 260f, visibilityThreshold = IntOffset(1, 1))) { it },
        exit = slideOutVertically(spring(stiffness = Spring.StiffnessMediumLow, visibilityThreshold = IntOffset(1, 1))) { it },
    ) { DrawerPanel(app) }
}

@Composable
private fun DrawerPanel(app: AppState) {
    val theme = app.themeOf(app.selectedSpaceId)
    val density = LocalDensity.current
    val scope = rememberCoroutineScope()
    val drag = remember { Animatable(0f) }
    val shape = RoundedCornerShape(topStart = 34.dp, topEnd = 34.dp)

    // The panel has nothing to type in: a keyboard something under it raises is sent away again. Not once it is on its
    // way out: the address field takes the keyboard back while the panel is still sliding down.
    val keyboard = WindowInsets.ime.getBottom(density) > 0
    LaunchedEffect(keyboard) { if (keyboard && app.drawer && app.sheet == null) Host.dispatch("keyboard.dismiss", 0, "") }
    DisposableEffect(Unit) { onDispose { Melon.send("drawer.dismissed") } }

    // The panel follows the back gesture down, and leaves when it completes. The handler is added as the drawer comes up:
    // the last one added wins, and a page opened after the drawer was first composed would otherwise take back from it.
    if (app.drawer) PredictiveBackHandler { progress ->
        try {
            progress.collect { drag.snapTo(it.progress * with(density) { 120.dp.toPx() }) }
            close()
        } catch (e: CancellationException) {
            scope.launch { drag.animateTo(0f) }
            throw e
        }
    }

    Box(Modifier.fillMaxSize().statusBarsPadding().padding(top = 8.dp)) {
        Box(
            Modifier.fillMaxSize()
                // It never rises above where it rests.
                .offset { IntOffset(0, drag.value.roundToInt().coerceAtLeast(0)) }
                .shadow(18.dp, shape)
                .clip(shape)
                .pointerInput(Unit) { detectTapGestures { } }
                .semantics {
                    paneTitle = "Spaces"
                    dismiss { close(); true }
                },
        ) {
            Crossfade(theme, animationSpec = tween(300), label = "surface") { SpaceBackground(it, Modifier.fillMaxSize()) }
            DrawerContent(app, Modifier.fillMaxSize().navigationBarsPadding(), topInset = GrabBand - 20.dp)
            // The grabber: a full-width band, tall enough to catch a thumb anywhere along the top.
            Box(
                Modifier.fillMaxWidth().height(GrabBand)
                    .draggable(
                        rememberDraggableState { delta -> scope.launch { drag.snapTo((drag.value + delta).coerceAtLeast(0f)) } },
                        Orientation.Vertical,
                        onDragStopped = { velocity ->
                            val moved = drag.value / density.density
                            val predicted = moved + velocity / density.density * 0.2f
                            if (predicted > 180 || moved > 140) close()
                            else drag.animateTo(0f, spring(dampingRatio = 1f, stiffness = 300f), velocity)
                        },
                    )
                    .semantics {
                        contentDescription = "Close Spaces"
                        onClick { close(); true }
                    },
                Alignment.TopCenter,
            ) {
                SpaceInk(theme) {
                    Box(Modifier.padding(top = 12.dp).size(36.dp, 5.dp).background(LocalInk.current.copy(alpha = 0.28f), CircleShape))
                }
            }
        }
    }
}

/**
 * The drawer's contents: one page per Space (swipe between them), Undo, and the Space selector at the bottom. Also the
 * tablet's sidebar ([sidebar]): it assumes nothing about what's around it, and paints no background of its own.
 */
@Composable
fun DrawerContent(app: AppState, modifier: Modifier = Modifier, sidebar: Boolean = false, topInset: androidx.compose.ui.unit.Dp = 0.dp) {
    val state = Melon.topic<SwitcherState>("drawer.switcher") ?: return
    val ids by rememberUpdatedState(state.spaces.map { it.id })
    val selected by rememberUpdatedState(state.selected)
    val pager = rememberPagerState(initialPage = ids.indexOf(state.selected).coerceAtLeast(0)) { ids.size }
    val theme = app.themeOf(state.selected)

    // The selection moves the pager; only a swipe by hand moves the selection.
    LaunchedEffect(state.selected, ids) {
        val index = ids.indexOf(state.selected)
        if (index >= 0 && index != pager.currentPage) pager.animateScrollToPage(index)
    }
    val dragged by pager.interactionSource.collectIsDraggedAsState()
    var swiped by remember { mutableStateOf(false) }
    if (dragged) swiped = true
    LaunchedEffect(pager) {
        snapshotFlow { pager.isScrollInProgress to pager.currentPage }.collect { (moving, page) ->
            if (moving || !swiped) return@collect
            swiped = false
            val id = ids.getOrNull(page) ?: return@collect
            if (id != selected) Melon.send("drawer.select", params("spaceId" to id))
        }
    }

    Column(modifier.padding(top = topInset)) {
        Box(Modifier.weight(1f).fillMaxWidth()) {
            HorizontalPager(pager, Modifier.fillMaxSize(), key = { ids.getOrElse(it) { "" } }) { index ->
                val id = ids.getOrNull(index) ?: return@HorizontalPager
                SpacePage(app, id, sidebar = sidebar)
            }
            SpaceInk(theme) { UndoCloseToast(app, state.undo, Modifier.align(Alignment.BottomCenter)) }
        }
        SpaceInk(theme) { SpaceSwitcher(state, theme, Modifier.padding(bottom = 4.dp), sidebar = sidebar) }
    }
}

/** "Tab Closed · Undo" above the Space selector for a few seconds after a card is closed. Swipe it down to let it go. */
@Composable
private fun UndoCloseToast(app: AppState, undo: UndoState?, modifier: Modifier) {
    LaunchedEffect(undo?.id) {
        val id = undo?.id ?: return@LaunchedEffect
        delay(5000)
        Melon.send("drawer.dismissUndo", params("id" to id))
    }
    AnimatedContent(
        undo, modifier.padding(horizontal = 20.dp).padding(bottom = 12.dp),
        transitionSpec = {
            (slideInVertically(spring(dampingRatio = 0.72f, stiffness = 300f)) { it / 2 } + scaleIn(initialScale = 0.82f) + fadeIn()) togetherWith
                (slideOutVertically { it / 3 } + scaleOut(targetScale = 0.92f) + fadeOut()) using
                SizeTransform(clip = false)
        },
        contentKey = { it?.id }, contentAlignment = Alignment.BottomCenter, label = "undo",
    ) { closed ->
        if (closed != null) UndoToast(app, closed)
    }
}

@Composable
private fun UndoToast(app: AppState, closed: UndoState) {
    val scope = rememberCoroutineScope()
    val down = remember { Animatable(0f) }
    val density = LocalDensity.current.density
    val accent = app.themeOf(if (closed.isPrivate) "private" else "phone").accentColor
    val colors = MaterialTheme.colorScheme
    Surface(
        shape = CircleShape, color = colors.surfaceContainerHigh, shadowElevation = 10.dp,
        modifier = Modifier.widthIn(max = 420.dp).offset { IntOffset(0, down.value.roundToInt()) }
            .draggable(
                rememberDraggableState { delta -> scope.launch { down.snapTo((down.value + delta).coerceAtLeast(-12f)) } },
                Orientation.Vertical,
                onDragStopped = { velocity ->
                    if (down.value / density > 40 || velocity / density > 600) Melon.send("drawer.dismissUndo", params("id" to closed.id))
                    else down.animateTo(0f, spring(dampingRatio = 0.7f, stiffness = 400f))
                },
            ),
    ) {
        Row(
            Modifier.padding(start = 12.dp, end = 6.dp, top = 6.dp, bottom = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Box(Modifier.size(28.dp).background(colors.onSurface.copy(alpha = 0.08f), RoundedCornerShape(8.dp)), Alignment.Center) {
                SiteIcon(closed.url, 16.dp, network = !closed.isPrivate)
            }
            Column(Modifier.weight(1f)) {
                Text("Tab Closed", fontSize = 15.sp, fontWeight = FontWeight.SemiBold, color = colors.onSurface)
                Text(closed.title, fontSize = 12.sp, lineHeight = 16.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, color = colors.onSurfaceVariant)
            }
            Row(
                Modifier.heightIn(min = 40.dp).clip(CircleShape).background(accent.copy(alpha = 0.35f))
                    .clickable { Melon.send("drawer.undo") }.padding(horizontal = 14.dp)
                    .semantics { contentDescription = "Undo Close Tab" },
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(Icons.AutoMirrored.Outlined.Undo, null, Modifier.size(17.dp), tint = colors.onSurface)
                Text("Undo", fontSize = 15.sp, fontWeight = FontWeight.SemiBold, color = colors.onSurface)
            }
        }
    }
}

/** What Swift asks of this feature. */
fun installDrawerHost(context: Context) {}
