package surf.melon.mobile.app

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.VisibilityThreshold
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.unit.IntOffset
import surf.melon.mobile.address.AddressEntry
import surf.melon.mobile.browser.BarIcons
import surf.melon.mobile.browser.BrowserOverlays
import surf.melon.mobile.browser.BrowserScreen
import surf.melon.mobile.core.AppState
import surf.melon.mobile.core.Melon
import surf.melon.mobile.drawer.Drawer
import surf.melon.mobile.drawer.themeOf
import surf.melon.mobile.notes.NotesScreen
import surf.melon.mobile.settings.VaultPrompts
import surf.melon.mobile.tablet.PadRoot
import surf.melon.mobile.tools.ToolScreen
import surf.melon.mobile.ui.LocalBackdrop
import surf.melon.mobile.ui.LocalWindowBackdrop
import surf.melon.mobile.ui.MelonTheme
import surf.melon.mobile.ui.backdropSource
import surf.melon.mobile.ui.rememberBackdrop

/** The whole app: the current page or tool full screen, the address field over it, and the drawer (iOS's RootView). */
@Composable
fun Root() {
    val app = Melon.topic<AppState>("app")
    // Private browsing is dark whatever the system is, unless a page that isn't private is on screen (as on iOS).
    val private = app != null && app.selectedSpaceId == "private" && app.route?.ref?.kind.let { it == null || it == "private" }
    val dark = private || isSystemInDarkTheme()
    // Tablets in a window wide enough for the sidebar layout (not a narrow split screen).
    val configuration = LocalConfiguration.current
    val pad = configuration.smallestScreenWidthDp >= 600 && configuration.screenWidthDp >= 600
    // Where a Space's own surface is behind a bar, its icons follow that Space's ink, which may be light in a light system
    // or the reverse: a tablet's whole window, a Space's start screen, and on a phone the drawer (at the bottom only).
    val spaceDark = app != null && (private || !app.themeOf(app.selectedSpaceId).inkIsDark)
    val startOnSpace = app != null && app.route == null && app.selectedSpaceId != "phone"
    val top = if (app != null && (pad || startOnSpace)) spaceDark else dark
    BarIcons(top, navigationDark = if (!pad && app?.drawer == true) spaceDark else top)
    MelonTheme(dark) {
        // Menus, alerts and sheets are windows of their own; their glass looks through to all of this one.
        val window = rememberBackdrop()
        CompositionLocalProvider(LocalWindowBackdrop provides window) {
            Box(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background)) {
                if (app == null) return@Box
                Box(Modifier.fillMaxSize().backdropSource(window)) { if (pad) PadRoot(app) else PhoneRoot(app) }
                SheetHost(app, pad)
                VaultPrompts(app)
                // What a page asks for: its dialogs, a file to upload, a video full screen.
                BrowserOverlays()
            }
        }
    }
}

@Composable
private fun PhoneRoot(app: AppState) {
    // What the address panel looks through to (the page), and what the drawer does (the panel too).
    val page = rememberBackdrop()
    val screen = rememberBackdrop()
    val route = app.route
    Box(Modifier.fillMaxSize()) {
        Box(Modifier.fillMaxSize().backdropSource(screen)) {
            AnimatedContent(
                route, Modifier.fillMaxSize().backdropSource(page),
                transitionSpec = { fadeIn(tween(200)) togetherWith fadeOut(tween(200)) },
                contentKey = { it?.let { r -> "${r.kind}/${r.ref?.kind}/${r.ref?.id}/${r.tabId}/${if (r.kind == "notes") r.spaceId else ""}" } }, label = "route",
            ) { shown ->
                when (shown?.kind) {
                    "web" -> BrowserScreen(app, shown)
                    "tool" -> ToolScreen(app, shown)
                    "notes" -> NotesScreen(app, shown.spaceId)
                    else -> Box(Modifier.fillMaxSize())
                }
            }
            CompositionLocalProvider(LocalBackdrop provides page) {
                val active = app.addressActive || route == null
                AnimatedVisibility(active, enter = fadeIn(tween(180)), exit = fadeOut(tween(200))) {
                    AddressEntry(
                        app, active,
                        Modifier.animateEnterExit(
                            slideInVertically(spring(dampingRatio = 0.86f, stiffness = 304f, visibilityThreshold = IntOffset.VisibilityThreshold)) { it },
                            slideOutVertically(spring(dampingRatio = 0.95f, stiffness = 380f, visibilityThreshold = IntOffset.VisibilityThreshold)) { it },
                        ),
                    )
                }
            }
        }
        // Added as the panel comes up, so that back is the panel's and not the page's under it (the last handler wins).
        if (app.addressActive && route != null) BackHandler { Melon.send("app.address", surf.melon.mobile.core.params("on" to false)) }
        CompositionLocalProvider(LocalBackdrop provides screen) { Drawer(app) }
    }
}
