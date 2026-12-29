package surf.melon.mobile.settings

import android.app.role.RoleManager
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import android.webkit.CookieManager
import android.webkit.GeolocationPermissions
import android.webkit.WebStorage
import android.webkit.WebView
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.GppMaybe
import androidx.compose.material.icons.outlined.AccountCircle
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.DesktopWindows
import androidx.compose.material.icons.outlined.Explore
import androidx.compose.material.icons.outlined.Key
import androidx.compose.material.icons.outlined.ManageSearch
import androidx.compose.material.icons.outlined.Palette
import androidx.compose.material.icons.outlined.QrCodeScanner
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.Sync
import androidx.compose.material.icons.outlined.UnfoldMore
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SwipeToDismissBox
import androidx.compose.material3.SwipeToDismissBoxValue
import androidx.compose.material3.Text
import androidx.compose.material3.rememberSwipeToDismissBoxState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.webkit.WebStorageCompat
import androidx.webkit.WebViewFeature
import surf.melon.mobile.BuildConfig
import surf.melon.mobile.app.closeSheet
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.ui.AlertButton
import surf.melon.mobile.ui.AlertDialog
import surf.melon.mobile.ui.DropdownMenu
import surf.melon.mobile.core.tr

@Composable
internal fun SettingsRoot() {
    val state = Melon.topic<SettingsState>("settings")
    val pages = LocalPages.current
    val context = LocalContext.current
    var confirmClear by remember { mutableStateOf(false) }

    FormPage(tr("Settings"), trailing = { BarButton(tr("Done"), ::closeSheet) }) {
        if (state == null) return@FormPage
        Section(tr("Melon Account")) {
            FormRow(tr("Account"), icon = Icons.Outlined.AccountCircle, value = state.account, chevron = true, tag = "settings-account",
                onClick = { pages.push(Page("account") { AccountView() }) })
            FormRow(tr("Synced Spaces"), icon = Icons.Outlined.Sync, value = state.sync)
            state.passwords?.let {
                FormRow(tr("Passwords"), icon = Icons.Outlined.Key, value = "$it", chevron = true,
                    onClick = { pages.push(Page("passwords") { PasswordsView() }) })
            }
        }
        Section(
            tr("Servers"),
            tr("Scan the pairing code Melon shows on your computer or server. The connection is end-to-end encrypted and checked against the server's identity on every route. Paired servers stay when you sign out."),
        ) {
            for (server in state.servers) key(server.id) { ServerLink(server, state.demo) }
            FormRow(tr("Pair a Server"), icon = Icons.Outlined.QrCodeScanner, chevron = true, tag = "settings-pair",
                onClick = { pages.push(Page("pair") { PairView(null, embedded = true) }) })
        }
        if (state.accountServers.isNotEmpty()) {
            Section(tr("Through Your Account"), tr("Servers of Spaces you reach through your Melon account. They're forgotten when you sign out.")) {
                for (server in state.accountServers) key(server.id) { ServerLink(server, state.demo) }
            }
        }
        Section { LanguageRow() }
        Section(tr("Browsing")) {
            DefaultBrowserRow()
            SearchEngineRow(state)
            // What's typed in the address field goes to the search engine for its suggestions (never in private).
            ToggleRow(tr("Search Engine Suggestions"), state.suggestions, icon = Icons.Outlined.ManageSearch) {
                Melon.send("settings.suggestions", params("on" to it))
            }
            ToggleRow(tr("Tint Toolbar with Space Color"), state.tint, icon = Icons.Outlined.Palette) { Melon.send("settings.tint", params("on" to it)) }
            ToggleRow(tr("Archive Tabs After 12 Hours"), state.autoArchive, icon = Icons.Outlined.Archive) {
                Melon.send("settings.autoArchive", params("on" to it))
            }
        }
        Section(tr("Privacy")) {
            ActionRow(tr("Clear History"), danger = true) { Melon.send("settings.clearHistory") }
            ActionRow(tr("Clear Cookies and Website Data"), danger = true) { confirmClear = true }
        }
        Section {
            // "Melon 0.9.0 (902)": the Melon version and the build number.
            FormRow(tr("Version"), value = "Melon ${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})")
        }
    }

    if (confirmClear && state != null) {
        ConfirmDialog(
            title = if (deviceNoun() == "tablet") tr("Clear cookies and website data for this tablet?") else tr("Clear cookies and website data for this phone?"),
            message = if (deviceNoun() == "tablet") tr("You'll be signed out of websites on this tablet. Synced Spaces keep their own website data.") else tr("You'll be signed out of websites on this phone. Synced Spaces keep their own website data."),
            action = tr("Clear"),
            dismiss = { confirmClear = false },
        ) { clearWebsiteData(context) }
    }
}

/** iOS's confirmation dialog for something destructive. */
@Composable
internal fun ConfirmDialog(title: String, message: String, action: String, dismiss: () -> Unit, confirm: () -> Unit) {
    AlertDialog(
        onDismissRequest = dismiss,
        title = { Text(title) },
        text = { Text(message) },
        confirmButton = { AlertButton({ dismiss(); confirm() }) { Text(action, color = destructive) } },
        dismissButton = { AlertButton(dismiss) { Text(tr("Cancel")) } },
    )
}

/** A server's row, with Forget on a swipe (a server that needs pairing again is often a leftover). */
@Composable
private fun SectionScope.ServerLink(server: ServerRowState, demo: Boolean) = Divided {
    val pages = LocalPages.current
    val swipe = rememberSwipeToDismissBoxState()
    SwipeToDismissBox(
        state = swipe,
        enableDismissFromStartToEnd = false,
        enableDismissFromEndToStart = !demo,
        onDismiss = { if (it == SwipeToDismissBoxValue.EndToStart) Melon.send("server.forget", params("id" to server.id)) },
        backgroundContent = {
            Box(Modifier.fillMaxSize().background(destructive), contentAlignment = Alignment.CenterEnd) {
                Text(tr("Forget"), Modifier.padding(horizontal = 20.dp), color = MaterialTheme.colorScheme.surface)
            }
        },
    ) {
        Box(Modifier.background(cardColor())) {
            val connected = server.status?.route != null
            SectionScope.FormRow(
                server.name,
                icon = if (server.keyChanged) Icons.Filled.GppMaybe else Icons.Outlined.DesktopWindows,
                iconTint = if (server.keyChanged) warningOrange else MaterialTheme.colorScheme.primary,
                chevron = true,
                tag = "server-${server.name}",
                onClick = { pages.push(Page("server-${server.id}") { ServerDetailView(server.id) }) },
                longTrailing = !connected,
                // A connected server also says its route, which takes a line of its own.
                below = if (connected) ({ ConnectionStatusLabel(server.status) }) else null,
                trailing = if (connected) null else ({
                    // Nothing on the phone is using it: no connection is kept open for it (one opens when a Space needs it).
                    val status = server.status
                    if (status == null) Text(tr("Not in use"), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.6f))
                    else ConnectionStatusLabel(status)
                }),
            )
        }
    }
}

@Composable
private fun SectionScope.SearchEngineRow(state: SettingsState) {
    var open by remember { mutableStateOf(false) }
    FormRow(tr("Search Engine"), icon = Icons.Outlined.Search, onClick = { open = true }, trailing = {
        Box {
            androidx.compose.foundation.layout.Row(verticalAlignment = Alignment.CenterVertically) {
                Text(state.engines.firstOrNull { it.id == state.engine }?.title.orEmpty(), color = MaterialTheme.colorScheme.onSurfaceVariant)
                Icon(Icons.Outlined.UnfoldMore, null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            DropdownMenu(open, { open = false }) {
                for (engine in state.engines) {
                    DropdownMenuItem({ Text(engine.title) }, {
                        open = false
                        Melon.send("settings.engine", params("id" to engine.id))
                    }, leadingIcon = { if (engine.id == state.engine) Icon(Icons.Filled.Check, tr("Selected")) })
                }
            }
        }
    })
}

/** "Default Browser": whether links from other apps open in Melon, and the way to choose it. */
@Composable
private fun SectionScope.DefaultBrowserRow() {
    val context = LocalContext.current
    var isDefault by remember { mutableStateOf<Boolean?>(null) }
    var askedAt by remember { mutableStateOf(0L) }
    fun check() {
        isDefault = if (Build.VERSION.SDK_INT >= 29) context.getSystemService(RoleManager::class.java).isRoleHeld(RoleManager.ROLE_BROWSER) else null
    }
    fun openSettings() {
        try {
            context.startActivity(Intent(Settings.ACTION_MANAGE_DEFAULT_APPS_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: ActivityNotFoundException) {
        }
    }
    val request = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        check()
        // Refused before for good: the system answers at once without asking.
        if (isDefault == false && SystemClock.elapsedRealtime() - askedAt < 500) openSettings()
    }
    LifecycleResumeEffect(Unit) { check(); onPauseOrDispose {} }
    FormRow(tr("Default Browser"), icon = Icons.Outlined.Explore, onClick = {
        if (Build.VERSION.SDK_INT >= 29 && isDefault == false) {
            askedAt = SystemClock.elapsedRealtime()
            request.launch(context.getSystemService(RoleManager::class.java).createRequestRoleIntent(RoleManager.ROLE_BROWSER))
        } else openSettings()
    }, trailing = {
        Text(
            when (isDefault) { true -> tr("Melon"); false -> tr("Choose Melon"); null -> tr("Choose") },
            color = if (isDefault == true) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.primary,
        )
    })
}

/** Cookies and website data of the device's own profile (This Phone); each synced Space has its own and keeps it. */
private fun clearWebsiteData(context: Context) {
    CookieManager.getInstance().apply { removeAllCookies(null); flush() }
    if (WebViewFeature.isFeatureSupported(WebViewFeature.DELETE_BROWSING_DATA)) {
        WebStorageCompat.deleteBrowsingData(WebStorage.getInstance()) {}
    } else {
        WebStorage.getInstance().deleteAllData()
        WebView(context).apply { clearCache(true); destroy() }
    }
    GeolocationPermissions.getInstance().clearAll()
}
