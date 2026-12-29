package surf.melon.mobile.browser

import android.view.HapticFeedbackConstants
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.ArrowForward
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.DesktopWindows
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.FindInPage
import androidx.compose.material.icons.outlined.FormatSize
import androidx.compose.material.icons.outlined.History
import androidx.compose.material.icons.outlined.Language
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Remove
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material.icons.outlined.Smartphone
import androidx.compose.material.icons.outlined.Star
import androidx.compose.material.icons.outlined.StarBorder
import androidx.compose.material.icons.outlined.UnfoldMore
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import surf.melon.mobile.app.LocalDismissSheet
import surf.melon.mobile.core.AppState
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.ui.DropdownMenu
import surf.melon.mobile.ui.StateView
import surf.melon.mobile.ui.symbolIcon
import surf.melon.mobile.core.tr

@Serializable private data class SitePermissionRow(val id: String, val title: String, val symbol: String, val value: Int)

@Serializable
private data class SiteState(
    val host: String,
    val zoomText: String,
    val zoom: Double,
    val canZoomIn: Boolean,
    val canZoomOut: Boolean,
    val desktop: Boolean,
    val permissions: List<SitePermissionRow>,
    val isDefault: Boolean,
)

/**
 * The page's options (the ••• button), in Arc's layout: the address with back, forward, copy and reload; the big actions
 * as tiles; then the page's display (zoom, desktop site), its site's settings, and the browser's places.
 */
@Composable
fun PageOptionsSheet(app: AppState) {
    val dismiss = LocalDismissSheet.current
    val state = currentPageState(app)
    var siteSettings by remember { mutableStateOf(false) }
    if (state == null) {
        Box(Modifier.fillMaxWidth().height(240.dp)) { StateView("globe", tr("No page")) }
        return
    }
    val site = Melon.topic<SiteState>("web.site", params("key" to state.key))
    if (siteSettings && site != null) {
        BackHandler { siteSettings = false }
        SiteSettingsPage(state, site) { siteSettings = false }
        return
    }
    Column(
        Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).navigationBarsPadding().padding(horizontal = 16.dp).padding(top = 4.dp, bottom = 24.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        AddressRow(state)
        if (state.isWeb) {
            Tiles(state)
            Group {
                if (site != null) ZoomRow(state, site)
                ActionRow(if (state.desktop) Icons.Outlined.Smartphone else Icons.Outlined.DesktopWindows, if (state.desktop) tr("Request Mobile Site") else tr("Request Desktop Site")) {
                    Melon.send("web.desktop", params("key" to state.key, "on" to !state.desktop))
                    dismiss()
                }
            }
            Group {
                ActionRow(Icons.Outlined.Settings, tr("Site Settings"), trailing = {
                    Icon(Icons.AutoMirrored.Outlined.KeyboardArrowRight, null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
                }) { siteSettings = true }
            }
        }
        Group {
            ActionRow(Icons.Outlined.Add, tr("New Tab")) {
                dismiss()
                Melon.send("app.newTab")
            }
            if (!state.isPrivate) {
                ActionRow(Icons.Outlined.VisibilityOff, tr("New Private Tab")) {
                    dismiss()
                    Melon.send("web.private")
                }
            }
            ActionRow(Icons.Outlined.Download, tr("Downloads")) { Melon.send("web.downloads") }
            ActionRow(Icons.Outlined.History, tr("History")) { Melon.send("app.sheet", params("kind" to "history")) }
        }
        Group {
            Row(
                Modifier.fillMaxWidth().clickable {
                    dismiss()
                    state.send("web.closeTab")
                }.padding(vertical = 14.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(Icons.Outlined.Close, null, tint = MaterialTheme.colorScheme.error)
                Text(tr("Close Tab"), color = MaterialTheme.colorScheme.error)
            }
        }
    }
}

private val groupColor @Composable get() = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.06f)

@Composable
private fun Group(content: @Composable ColumnScope.() -> Unit) {
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp)).background(groupColor), content = content)
}

@Composable
private fun ActionRow(icon: ImageVector, title: String, trailing: @Composable () -> Unit = {}, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().clickable(onClick = onClick).heightIn(min = 50.dp).padding(horizontal = 14.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(icon, null)
        Text(title, Modifier.weight(1f))
        trailing()
    }
}

@Composable
private fun AddressRow(state: PageState) {
    val dismiss = LocalDismissSheet.current
    var copied by remember(state.url) { mutableStateOf(false) }
    Surface(shape = CircleShape, color = groupColor) {
        Row(Modifier.fillMaxWidth().height(52.dp).padding(horizontal = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = { state.send("web.back") }, enabled = state.canGoBack) { Icon(Icons.AutoMirrored.Outlined.ArrowBack, tr("Back")) }
            IconButton(onClick = { state.send("web.forward") }, enabled = state.canGoForward) { Icon(Icons.AutoMirrored.Outlined.ArrowForward, tr("Forward")) }
            Text(
                state.host.ifEmpty { tr("New Tab") }, Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.MiddleEllipsis,
                textAlign = TextAlign.Center,
            )
            if (state.url != null) {
                IconButton(onClick = {
                    state.send("web.copyLink")
                    copied = true
                }) { Icon(if (copied) Icons.Outlined.Check else Icons.Outlined.Link, tr("Copy Link")) }
            }
            if (state.isLoading) {
                IconButton(onClick = { state.send("web.stop") }) { Icon(Icons.Outlined.Close, tr("Stop")) }
            } else {
                IconButton(onClick = {
                    state.send("web.reload")
                    dismiss()
                }) { Icon(Icons.Outlined.Refresh, tr("Reload")) }
            }
        }
    }
}

@Composable
private fun Tiles(state: PageState) {
    val dismiss = LocalDismissSheet.current
    val context = LocalContext.current
    val view = LocalView.current
    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        @Composable
        fun tile(icon: ImageVector, label: String, onClick: () -> Unit) {
            Column(
                Modifier.weight(1f).clip(RoundedCornerShape(16.dp)).background(groupColor).clickable(onClick = onClick).padding(vertical = 14.dp),
                horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(icon, null, Modifier.size(28.dp))
                Text(label, maxLines = 1, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        tile(Icons.Outlined.FindInPage, tr("Find on Page")) {
            dismiss()
            FindBar.open(state.key)
        }
        tile(Icons.Outlined.Description, tr("Reader")) { Melon.send("app.sheet", params("kind" to "reader")) }
        if (!state.isPrivate) {
            tile(if (state.isFavorite) Icons.Outlined.Star else Icons.Outlined.StarBorder, tr("Favorite")) {
                state.send("web.favorite")
                view.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
            }
        }
        tile(Icons.Outlined.Share, tr("Share")) { shareLink(context, state) }
    }
}

private fun zoom(state: PageState, direction: Int) = Melon.send("web.zoom", params("key" to state.key, "direction" to direction))

@Composable
private fun ZoomRow(state: PageState, site: SiteState) {
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 8.dp), horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(Icons.Outlined.FormatSize, null)
        Text(tr("Page Zoom"), Modifier.weight(1f))
        ZoomStepper(state, site)
    }
}

@Composable
private fun ZoomStepper(state: PageState, site: SiteState) {
    Surface(shape = RoundedCornerShape(10.dp), color = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.08f)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = { zoom(state, -1) }, enabled = site.canZoomOut) { Icon(Icons.Outlined.Remove, tr("Zoom out")) }
            TextButton(onClick = { zoom(state, 0) }) { Text(site.zoomText, color = MaterialTheme.colorScheme.onSurface) }
            IconButton(onClick = { zoom(state, 1) }, enabled = site.canZoomIn) { Icon(Icons.Outlined.Add, tr("Zoom in")) }
        }
    }
}

/** One website's settings: its zoom, whether it opens as the desktop site, and its data on this phone. */
@Composable
private fun SiteSettingsPage(state: PageState, site: SiteState, back: () -> Unit) {
    val scope = rememberCoroutineScope()
    var clearing by remember { mutableStateOf(false) }
    var cleared by remember { mutableStateOf(false) }
    Column(
        Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).navigationBarsPadding().padding(horizontal = 16.dp).padding(bottom = 24.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Box(Modifier.fillMaxWidth()) {
            IconButton(onClick = back, Modifier.align(Alignment.CenterStart)) { Icon(Icons.AutoMirrored.Outlined.ArrowBack, tr("Back")) }
            Text(site.host, Modifier.align(Alignment.Center).padding(horizontal = 56.dp), maxLines = 1, style = MaterialTheme.typography.titleMedium)
        }
        Group {
            Row(Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(tr("Page Zoom"), Modifier.weight(1f))
                ZoomStepper(state, site)
            }
            Row(Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(tr("Request Desktop Site"), Modifier.weight(1f))
                Switch(site.desktop, { Melon.send("web.desktop", params("key" to state.key, "on" to it)) })
            }
        }
        Footer(tr("Melon remembers these for every page of {host}.", "host" to site.host))
        Footer(tr("Permissions"))
        Group { site.permissions.forEach { PermissionRow(state, it) } }
        Footer(
            tr("What {host} may use: Melon asks once and remembers. Camera, microphone, location and notifications also go through Android's own permissions for Melon.", "host" to site.host),
        )
        Group {
            Box(
                Modifier.fillMaxWidth().clickable(enabled = !site.isDefault) { Melon.send("web.resetSite", params("key" to state.key)) }
                    .padding(horizontal = 14.dp, vertical = 14.dp),
            ) {
                Text(tr("Reset to Default"), color = if (site.isDefault) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.primary)
            }
            Box(
                Modifier.fillMaxWidth().clickable(enabled = !clearing && !cleared) {
                    clearing = true
                    scope.launch {
                        cleared = runCatching { Melon.call<Boolean>("web.clearSiteData", params("key" to state.key)) }.getOrDefault(false)
                        clearing = false
                    }
                }.padding(horizontal = 14.dp, vertical = 14.dp),
            ) {
                Text(
                    if (cleared) tr("Website Data Cleared") else tr("Clear Website Data"),
                    color = if (clearing || cleared) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.error,
                )
            }
        }
        Footer(tr("Clearing signs you out of {host} on this phone and removes what it stored (cookies, caches, local data).", "host" to site.host))
    }
}

@Composable
private fun Footer(text: String) {
    Text(text, Modifier.padding(horizontal = 14.dp), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
}

@Composable
private fun PermissionRow(state: PageState, permission: SitePermissionRow) {
    var menu by remember { mutableStateOf(false) }
    val choices = listOf(-1 to tr("Ask"), 1 to tr("Allow"), 0 to tr("Don't Allow"))
    Box {
        Row(
            Modifier.fillMaxWidth().clickable { menu = true }.heightIn(min = 48.dp).padding(horizontal = 14.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(symbolIcon(permission.symbol) ?: Icons.Outlined.Language, null)
            Text(permission.title, Modifier.weight(1f))
            // The menu hangs from the value it changes.
            Box {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(choices.first { it.first == permission.value }.second, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    Icon(Icons.Outlined.UnfoldMore, null, Modifier.size(18.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                DropdownMenu(menu, { menu = false }) {
                    choices.forEach { (value, label) ->
                        DropdownMenuItem(
                            text = { Text(label) },
                            trailingIcon = { if (value == permission.value) Icon(Icons.Outlined.Check, tr("Selected")) },
                            onClick = {
                                menu = false
                                Melon.send("web.sitePermission", params("key" to state.key, "id" to permission.id, "value" to value))
                            },
                        )
                    }
                }
            }
        }
    }
}
