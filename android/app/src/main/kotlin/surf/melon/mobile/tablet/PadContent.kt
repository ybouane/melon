package surf.melon.mobile.tablet

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.CropDin
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import surf.melon.mobile.address.AddressEntry
import surf.melon.mobile.browser.BrowserScreen
import surf.melon.mobile.browser.PageState
import surf.melon.mobile.browser.addressOverflow
import surf.melon.mobile.browser.shareLink
import surf.melon.mobile.core.AppState
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.RouteState
import surf.melon.mobile.core.ThemeState
import surf.melon.mobile.core.params
import surf.melon.mobile.drawer.CardState
import surf.melon.mobile.drawer.LocalInk
import surf.melon.mobile.drawer.LocalMuted
import surf.melon.mobile.drawer.PhoneTabMenu
import surf.melon.mobile.drawer.RowState
import surf.melon.mobile.drawer.SpaceInk
import surf.melon.mobile.drawer.SyncedTabMenu
import surf.melon.mobile.notes.NotesScreen
import surf.melon.mobile.tools.ToolScreen
import surf.melon.mobile.ui.DropdownMenu
import surf.melon.mobile.ui.LocalBackdrop
import surf.melon.mobile.ui.StateView
import surf.melon.mobile.ui.accentColor
import surf.melon.mobile.ui.backdropSource
import surf.melon.mobile.ui.ink
import surf.melon.mobile.ui.rememberBackdrop
import surf.melon.mobile.core.tr
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.unit.LayoutDirection

private val Card = RoundedCornerShape(14.dp)

/** The toolbar and, under it, the page or tool as a rounded card (or two, split). */
@Composable
internal fun PadContent(app: AppState, theme: ThemeState, modifier: Modifier) {
    var options by remember { mutableStateOf(false) }
    // Anything that takes over the screen puts the page options away, and so does another tab.
    LaunchedEffect(app.sheet == null, app.padCommandBar, app.route?.key) {
        if (app.sheet != null || app.padCommandBar || app.route?.kind != "web") options = false
    }
    // The focused pane's share of the width when split.
    var fraction by remember { mutableFloatStateOf(0.5f) }

    val toolbar = rememberBackdrop()
    val panes = rememberBackdrop()
    Box(modifier) {
        Column(Modifier.fillMaxSize().backdropSource(toolbar)) {
            PadToolbar(app, theme, options = { options = !options })
            Box(
                Modifier.weight(1f).fillMaxWidth().padding(end = Gap, bottom = Gap)
                    .consumeWindowInsets(PaddingValues(end = Gap, bottom = Gap)),
            ) {
                Box(Modifier.fillMaxSize().backdropSource(panes)) {
                    if (app.padSplitOn) SplitPanes(app, theme, fraction) { fraction = it }
                    else Pane(app, theme, app.route, focused = true, Modifier.fillMaxSize())
                }
                // With a page in view the address field is a panel over the panes; with none it is that pane's own screen.
                val panel = app.padCommandBar && app.route != null
                CompositionLocalProvider(LocalBackdrop provides panes) {
                    androidx.compose.animation.AnimatedVisibility(panel, enter = fadeIn(tween(160)), exit = fadeOut(tween(160))) {
                        AddressEntry(app, panel, Modifier.animateEnterExit(scaleIn(spring(dampingRatio = 0.86f, stiffness = 400f), 0.96f), scaleOut(tween(160), 0.97f)))
                    }
                }
                BackHandler(enabled = app.padCommandBar) { Melon.send("address.cancel") }
            }
        }
        CompositionLocalProvider(LocalBackdrop provides toolbar) {
            AnimatedVisibility(
                options, enter = fadeIn(tween(140)) + scaleIn(spring(dampingRatio = 0.8f, stiffness = 500f), 0.7f, TransformOrigin(0.94f, 0.05f)),
                exit = fadeOut(tween(140)) + scaleOut(tween(160), 0.8f, TransformOrigin(0.94f, 0.05f)),
            ) { Box(Modifier.fillMaxSize()) { PageOptionsPopover(app) { options = false } } }
        }
    }
}

// Split

/** Two cards side by side with a draggable gap between them; the focused one has the Space's accent around it. */
@Composable
private fun SplitPanes(app: AppState, theme: ThemeState, fraction: Float, resize: (Float) -> Unit) {
    var span by remember { mutableIntStateOf(1) }
    val left = app.padFocusIsLeft
    val share = if (left) fraction else 1 - fraction
    val current by rememberUpdatedState(fraction)
    val focusedLeft by rememberUpdatedState(left)
    // Right to left, the panes are mirrored and so is what dragging between them does.
    val direction by rememberUpdatedState(if (LocalLayoutDirection.current == LayoutDirection.Rtl) -1 else 1)
    Row(Modifier.fillMaxSize().onSizeChanged { span = maxOf(1, it.width) }) {
        Pane(app, theme, if (left) app.route else app.padOther, focused = left, Modifier.weight(share).fillMaxHeight())
        Box(
            Modifier.width(12.dp).fillMaxHeight().resizeCursor()
                .pointerInput(Unit) {
                    var start = 0f
                    var moved = 0f
                    detectHorizontalDragGestures(onDragStart = { start = current; moved = 0f }) { change, amount ->
                        change.consume()
                        moved += amount * direction
                        val usable = maxOf(1f, span - 12.dp.toPx())
                        resize((start + moved / usable * (if (focusedLeft) 1 else -1)).coerceIn(0.25f, 0.75f))
                    }
                }
                .pointerInput(Unit) { detectTapGestures(onDoubleTap = { resize(0.5f) }) }
                .semantics {
                    contentDescription = tr("Resize panes")
                    customActions = listOf(
                        CustomAccessibilityAction(tr("Grow the focused pane")) { resize((current + 0.05f).coerceAtMost(0.75f)); true },
                        CustomAccessibilityAction(tr("Shrink the focused pane")) { resize((current - 0.05f).coerceAtLeast(0.25f)); true },
                    )
                },
            Alignment.Center,
        ) {
            Box(Modifier.size(4.dp, 40.dp).background(theme.ink.copy(alpha = 0.35f), CircleShape))
        }
        Pane(app, theme, if (left) app.padOther else app.route, focused = !left, Modifier.weight(1 - share).fillMaxHeight())
    }
}

/**
 * One pane: a page, a tool or Notes on a card. Split, it has a title strip with a close button, and the pane that isn't
 * focused takes a tap to become it.
 */
@Composable
private fun Pane(app: AppState, theme: ThemeState, route: RouteState?, focused: Boolean, modifier: Modifier) {
    val split = app.padSplitOn
    val colors = MaterialTheme.colorScheme
    Box(modifier) {
        Column(Modifier.fillMaxSize().clip(Card).background(colors.background)) {
            if (split) PaneHeader(app, route, focused)
            Box(Modifier.weight(1f).fillMaxWidth()) {
                when (route?.kind) {
                    "web" -> key(route.key) { BrowserScreen(app, route, primary = focused) }
                    // A tool's own fields (an agent's composer, the terminal) stay above the keyboard.
                    "tool" -> key(route.tabId) { Box(Modifier.fillMaxSize().imePadding()) { ToolScreen(app, route) } }
                    "notes" -> key(route.spaceId) { Box(Modifier.fillMaxSize().imePadding()) { NotesScreen(app, route.spaceId) } }
                    else -> if (focused) AddressEntry(app) else EmptyPane()
                }
                if (split && !focused) {
                    // A tap (not a scroll or a link) makes this the focused pane.
                    Box(
                        Modifier.fillMaxSize().pointerInput(Unit) { detectTapGestures { Melon.send("pad.focusOther") } }
                            .semantics {
                                contentDescription = tr("Focus this pane")
                                onClick { Melon.send("pad.focusOther"); true }
                            },
                    )
                }
            }
        }
        // Drawn over the card, so a page can't cover it.
        Box(
            Modifier.matchParentSize().border(
                if (split && focused) 1.5.dp else 0.5.dp,
                if (split && focused) theme.accentColor.copy(alpha = 0.9f) else colors.onSurface.copy(alpha = 0.08f),
                Card,
            ),
        )
    }
}

@Composable
private fun EmptyPane() {
    StateView("rectangle.dashed", tr("Empty pane"), tr("Tap this pane, then choose a tab in the sidebar or search."))
}

@Composable
private fun PaneHeader(app: AppState, route: RouteState?, focused: Boolean) {
    var menu by remember(route?.ref, route?.tabId) { mutableStateOf(false) }
    val title = when (route?.kind) {
        "web" -> route.ref?.let { Melon.topic<String>("pad.title", params("kind" to it.kind, "id" to it.id)) }.orEmpty()
        "tool" -> route.title ?: tr("Tab")
        "notes" -> tr("Notes")
        else -> tr("New Tab")
    }
    val colors = MaterialTheme.colorScheme
    Box {
        Row(
            Modifier.fillMaxWidth().height(30.dp).background(colors.surfaceContainer)
                .combinedClickable(onClick = { if (!focused) Melon.send("pad.focusOther") }, onLongClick = { menu = true })
                .padding(start = 12.dp, end = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                title, Modifier.weight(1f), fontSize = 13.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis,
                color = if (focused) colors.onSurface else colors.onSurfaceVariant,
            )
            Box(
                Modifier.size(28.dp, 24.dp).clip(RoundedCornerShape(8.dp)).clickable { Melon.send("pad.closeSplit") }
                    .semantics { contentDescription = tr("Close split view") },
                Alignment.Center,
            ) { Icon(Icons.Outlined.Close, null, Modifier.size(15.dp), tint = colors.onSurfaceVariant) }
        }
        DropdownMenu(menu, { menu = false }) { if (menu) PaneMenu(route) { menu = false } }
    }
}

/** The menu the pane's tab has on its sidebar row. */
@Composable
private fun PaneMenu(route: RouteState?, dismiss: () -> Unit) {
    route ?: return
    val id = route.tabId ?: route.ref?.id ?: return
    val page = Melon.topic<surf.melon.mobile.drawer.PageState>("drawer.page", params("spaceId" to route.spaceId)) ?: return
    val local = route.ref?.kind == "phone" || route.ref?.kind == "private"
    if (local) {
        val tab: CardState = (page.tabs + page.pinned).firstOrNull { it.id == id } ?: return
        PhoneTabMenu(tab, page.kind, page.moveTargets, dismiss) {
            Melon.send("drawer.close", params("kind" to page.kind, "id" to tab.id))
        }
    } else {
        fun find(rows: List<RowState>): RowState? = rows.firstNotNullOfOrNull {
            if (it.tabId == id) it else find(it.children.orEmpty() + it.leaves.orEmpty())
        }
        val row = find(page.favorites + page.pinnedRows + page.rows) ?: return
        SyncedTabMenu(row, dismiss)
    }
}

// Toolbar

/**
 * The browser toolbar, on the window's own background like the Mac's: sidebar (while it is away), back, forward, reload,
 * the address on a quiet plate (tap to search; the load fills it), then share, page options, split and a new tab.
 */
@Composable
private fun PadToolbar(app: AppState, theme: ThemeState, options: () -> Unit) {
    val route = app.route
    val ref = route?.ref
    val page = ref?.let { Melon.topic<PageState>("web.page", params("kind" to it.kind, "id" to it.id)) }
    val context = LocalContext.current
    SpaceInk(theme) {
        val muted = LocalMuted.current
        Row(
            Modifier.fillMaxWidth().height(48.dp).padding(horizontal = 8.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            if (!app.padSidebarVisible) {
                PadButton(PadIcons.sidebar, tr("Show sidebar"), muted, flip = true) { Melon.send("app.drawer", params("on" to true)) }
            }
            if (page != null) {
                PadButton(PadIcons.back, tr("Back"), muted, enabled = page.canGoBack) { page.send("web.back") }
                PadButton(PadIcons.forward, tr("Forward"), muted, enabled = page.canGoForward) { page.send("web.forward") }
                PadButton(if (page.isLoading) PadIcons.stop else PadIcons.reload, if (page.isLoading) tr("Stop") else tr("Reload"), muted) {
                    page.send(if (page.isLoading) "web.stop" else "web.reload")
                }
            }
            // Only a web page has an address; a tool (terminal, agent, editor…) or Notes shows its name, as on the Mac.
            Box(Modifier.weight(1f).padding(horizontal = 8.dp)) {
                when (route?.kind) {
                    "tool" -> ToolName(route.title ?: tr("Tool"))
                    "notes" -> ToolName("Notes")
                    else -> AddressPlate(theme, page) { Melon.send("pad.search", params("newTab" to (page == null))) }
                }
            }
            if (page != null && page.url != null) {
                PadButton(PadIcons.share, tr("Share"), muted) { shareLink(context, page) }
                PadButton(PadIcons.options, tr("Page options"), muted, onClick = options)
            }
            PadButton(if (app.padSplitOn) PadIcons.splitOn else PadIcons.split, if (app.padSplitOn) tr("Close split view") else tr("Split view"), muted) {
                Melon.send("pad.split")
            }
            PadButton(PadIcons.add, tr("New tab"), muted) { Melon.send("app.newTab") }
        }
    }
}

@Composable
private fun ToolName(name: String) {
    Text(
        name, Modifier.fillMaxWidth(), fontSize = 16.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis,
        textAlign = TextAlign.Center, color = LocalMuted.current,
    )
}

@Composable
private fun AddressPlate(theme: ThemeState, page: PageState?, onClick: () -> Unit) {
    val host = page?.let { if (it.blocked != null) it.display else it.host }.orEmpty()
    val ink = LocalInk.current
    val accent = theme.accentColor
    val progress by animateFloatAsState(page?.progress?.toFloat() ?: 0f, label = "progress")
    val loading = page?.isLoading == true
    Row(
        Modifier.fillMaxWidth().height(36.dp).clip(RoundedCornerShape(10.dp)).background(ink.copy(alpha = 0.10f))
            .drawBehind { if (loading) drawRect(accent.copy(alpha = 0.3f), size = Size(size.width * progress, size.height)) }
            .clickable(onClickLabel = tr("Search or enter an address"), onClick = onClick)
            .semantics(mergeDescendants = true) { contentDescription = tr("Address, {value}", "value" to host.ifEmpty { tr("empty") }) },
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
    ) {
        if (page?.isPrivate == true) Icon(Icons.Outlined.VisibilityOff, null, Modifier.size(14.dp))
        else if (page?.secure == true) Icon(Icons.Outlined.Lock, null, Modifier.size(12.dp), tint = LocalMuted.current)
        Text(
            host.ifEmpty { tr("Search or enter address") }, fontSize = 15.sp, fontWeight = FontWeight.Medium, maxLines = 1,
            softWrap = false, overflow = addressOverflow(page?.url, whole = page?.blocked != null), color = if (host.isEmpty()) LocalMuted.current else LocalInk.current,
        )
    }
}
