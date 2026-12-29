package surf.melon.mobile.browser

import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.VisibilityThreshold
import androidx.compose.animation.core.spring
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.tappableElement
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.DesktopWindows
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.WifiOff
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshDefaults
import androidx.compose.material3.pulltorefresh.rememberPullToRefreshState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import kotlinx.serialization.Serializable
import surf.melon.mobile.core.AppState
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.RouteState
import surf.melon.mobile.core.ThemeState
import surf.melon.mobile.core.params
import surf.melon.mobile.ui.LocalBackdrop
import surf.melon.mobile.ui.MelonTheme
import surf.melon.mobile.ui.backdropSource
import surf.melon.mobile.ui.rememberBackdrop
import surf.melon.mobile.core.tr

/** The `web.page` topic (Features/BrowserFeature.swift). */
@Serializable
data class PageState(
    val key: String,
    val gen: Int,
    val url: String? = null,
    val host: String,
    val display: String,
    val title: String,
    val progress: Double,
    val isLoading: Boolean,
    val canGoBack: Boolean,
    val canGoForward: Boolean,
    val hasOpener: Boolean,
    val collapsed: Boolean,
    val secure: Boolean,
    val isPrivate: Boolean,
    val blocked: String? = null,
    val computer: String,
    val error: String? = null,
    val zoom: Double,
    val desktop: Boolean,
    val isFavorite: Boolean,
    val hasPrevious: Boolean,
    val hasNext: Boolean,
    val tint: ThemeState? = null,
    val accent: Long,
    val tabsLabel: String,
    val padLayout: Boolean,
) {
    val isWeb get() = url != null && blocked == null
    fun send(name: String) = Melon.send(name, params("key" to key))
}

/**
 * A web tab, full screen, under the floating bottom toolbar (iOS's BrowserScreen). [primary] is false for the pane of a
 * tablet's split view that isn't focused: it has no back gesture, download toast or prompt of its own.
 */
@Composable
fun BrowserScreen(app: AppState, route: RouteState, primary: Boolean = true) {
    val ref = route.ref ?: return
    val tab = params("kind" to ref.kind, "id" to ref.id)
    LaunchedEffect(ref) { Melon.send("web.show", tab) }
    // Null once the tab is gone (a new window that turned out to be a download closes itself).
    val state = Melon.topic<PageState?>("web.page", tab)
    val isPrivate = ref.kind == "private"
    MelonTheme(dark = isPrivate || isSystemInDarkTheme()) {
        // A Surface, not a Box: it also sets the text colour, which is black by default even in dark mode.
        Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
            if (state != null) BrowserContent(app, state, primary)
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun BrowserContent(app: AppState, state: PageState, primary: Boolean) {
    val finding = FindBar.key == state.key
    val keyboard = WindowInsets.isImeVisible
    // The address panel and sheets bring their own keyboards; the page under them keeps its size.
    val follows = !app.addressActive && app.sheet == null && !app.drawer

    // Under the drawer, a sheet or the address panel, back is theirs (they add their handlers as they come up, so they win).
    BackHandler(enabled = primary && (state.canGoBack || state.hasOpener)) { state.send("web.back") }
    DisposableEffect(state.key) { onDispose { if (FindBar.key == state.key) FindBar.close() } }

    val page = rememberBackdrop()
    CompositionLocalProvider(LocalBackdrop provides page) {
        Box(Modifier.fillMaxSize().statusBarsPadding().then(if (follows) Modifier.imePadding() else Modifier)) {
            // The page runs on under the home gesture's line, as on the iPhone; only navigation buttons keep it off them.
            val bottom = if (state.padLayout) Modifier.navigationBarsPadding() else Modifier.windowInsetsPadding(WindowInsets.tappableElement.only(WindowInsetsSides.Bottom))
            Box(Modifier.fillMaxSize().then(bottom).backdropSource(page).background(MaterialTheme.colorScheme.background)) {
                if (state.blocked != null) {
                    HostLocalView(state)
                } else {
                    WebPageView(state)
                    if (state.error != null && !state.isLoading) LoadErrorView(state)
                }
            }
            BrowserChrome(state, primary, finding, keyboard && follows)
        }
    }
    if (primary) DownloadPrompt()
}

/** iOS's spring for the bar coming and going. */
private val chromeSpring = spring(dampingRatio = 0.82f, stiffness = 273f, visibilityThreshold = IntOffset.VisibilityThreshold)

/** What floats over the page: the slim bar at the top while it is read, else the toolbar, the download and the find bar. */
@Composable
private fun BoxScope.BrowserChrome(state: PageState, primary: Boolean, finding: Boolean, typing: Boolean) {

        AnimatedVisibility(
            state.collapsed && !state.padLayout && !finding,
            Modifier.align(Alignment.TopCenter),
            enter = slideInVertically(chromeSpring) { -it * 2 } + fadeIn(),
            exit = slideOutVertically(chromeSpring) { -it * 2 } + fadeOut(),
        ) { MiniAddressBar(state) }

        // Finding, it stays above the find bar (and its keyboard), as on iPhone.
        val toolbar = !state.collapsed && !state.padLayout && (finding || !typing)
        Column(Modifier.align(Alignment.BottomCenter).navigationBarsPadding()) {
            if (primary) DownloadToast()
            AnimatedVisibility(toolbar, enter = slideInVertically(chromeSpring) { it * 2 } + fadeIn(), exit = slideOutVertically(chromeSpring) { it * 2 } + fadeOut()) {
                BottomToolbar(state)
            }
            if (finding) FindOnPageBar()
        }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun WebPageView(state: PageState) {
    val page = WebPages.pages[state.key] ?: return
    val context = LocalContext.current
    Box(Modifier.fillMaxSize()) {
        key(page) {
            AndroidView(
                factory = { FrameLayout(it) },
                modifier = Modifier.fillMaxSize(),
                update = { holder ->
                    page.attach(context)
                    val container = page.container
                    if (container.parent !== holder) {
                        (container.parent as? ViewGroup)?.removeView(container)
                        holder.removeAllViews()
                        holder.addView(container)
                    }
                },
                onRelease = { it.removeAllViews() },
            )
        }
        val pull = rememberPullToRefreshState()
        LaunchedEffect(page) { snapshotFlow { page.container.pull }.collect { pull.snapTo(it) } }
        if (page.container.pull > 0f || page.container.refreshing) {
            PullToRefreshDefaults.Indicator(pull, page.container.refreshing, Modifier.align(Alignment.TopCenter))
        }
    }
}

/** A full-screen explanation that can be taller than the screen (a long address). */
@Composable
private fun PageNotice(icon: ImageVector, title: String, content: @Composable () -> Unit) {
    Column(
        Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).verticalScroll(rememberScrollState())
            .padding(horizontal = 32.dp, vertical = 90.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Icon(icon, null, Modifier.size(52.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        Text(title, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center)
        content()
    }
}

/** A synced tab pointing at the desktop's own machine (a dev server): never loaded from the phone's loopback. */
@Composable
private fun HostLocalView(state: PageState) {
    var copied by remember(state.blocked) { mutableStateOf(false) }
    PageNotice(Icons.Outlined.DesktopWindows, tr("Running on {computer}", "computer" to state.computer)) {
        Text(
            tr("This page is served by {computer} itself. Open it there.", "computer" to state.computer),
            color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center,
        )
        Surface(shape = RoundedCornerShape(12.dp), color = MaterialTheme.colorScheme.surfaceContainer) {
            SelectionContainer {
                Text(
                    state.blocked.orEmpty(), Modifier.padding(horizontal = 14.dp, vertical = 8.dp),
                    fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodyMedium,
                )
            }
        }
        FilledTonalButton(onClick = {
            state.send("web.copyLink")
            copied = true
        }) {
            Icon(if (copied) Icons.Outlined.Check else Icons.Outlined.ContentCopy, null, Modifier.padding(end = 8.dp))
            Text(if (copied) tr("Copied") else tr("Copy Address"))
        }
    }
}

@Composable
private fun LoadErrorView(state: PageState) {
    // Covers the WebView's own error page, and takes its touches.
    Box(Modifier.fillMaxSize().clickable(interactionSource = null, indication = null) {}) {
        PageNotice(Icons.Outlined.WifiOff, tr("Can't open this page")) {
            Text(state.error.orEmpty(), color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
            if (state.url != null) {
                Text(
                    state.display, color = MaterialTheme.colorScheme.onSurfaceVariant, fontFamily = FontFamily.Monospace,
                    style = MaterialTheme.typography.bodySmall, textAlign = TextAlign.Center,
                )
            }
            FilledTonalButton(onClick = { state.send("web.reload") }) {
                Icon(Icons.Outlined.Refresh, null, Modifier.padding(end = 8.dp))
                Text(tr("Try Again"))
            }
        }
    }
}
