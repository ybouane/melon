package surf.melon.mobile.app

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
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
import surf.melon.mobile.ui.MelonTheme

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
    // On a tablet the bars are over the Space's own surface, which may be dark in a light system or the reverse.
    BarIcons(if (pad && app != null) !app.themeOf(app.selectedSpaceId).inkIsDark else dark)
    MelonTheme(dark) {
        Box(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background)) {
            if (app == null) return@Box
            if (pad) PadRoot(app) else PhoneRoot(app)
            SheetHost(app, pad)
            VaultPrompts(app)
            // What a page asks for: its dialogs, a file to upload, a video full screen.
            BrowserOverlays()
        }
    }
}

@Composable
private fun PhoneRoot(app: AppState) {
    Box(Modifier.fillMaxSize()) {
        val route = app.route
        when (route?.kind) {
            "web" -> BrowserScreen(app, route)
            "tool" -> ToolScreen(app, route)
            "notes" -> NotesScreen(app, route.spaceId)
        }
        if (app.addressActive || route == null) AddressEntry(app)
        // Under the drawer and the address panel; screens that push their own pages add handlers above this one.
        BackHandler(enabled = app.addressActive && route != null) { Melon.send("app.address", surf.melon.mobile.core.params("on" to false)) }
        Drawer(app)
    }
}
