package surf.melon.mobile.settings

import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import surf.melon.mobile.app.closeSheet
import surf.melon.mobile.core.AppState
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.ui.StateView

/** True while the sheet on screen may not be swiped away (a new account's recovery words). */
object SheetLock {
    var locked by mutableStateOf(false)
}

/** "this phone" or "this tablet", as iOS's `ThisDevice.noun`. */
@Composable
internal fun deviceNoun() = if (LocalContext.current.resources.configuration.smallestScreenWidthDp >= 600) "tablet" else "phone"

@Composable
fun SettingsSheet(app: AppState) {
    PageStack { SettingsRoot() }
}

@Composable
fun AccountSheet(app: AppState) {
    PageStack { AccountView(trailing = { BarButton("Done", ::closeSheet) }) }
}

/** The sheet the app shows when sync needs the person: new recovery key, waiting for approval, or a problem. */
@Composable
fun SyncKeySheet(app: AppState) {
    val vault = Melon.topic<VaultState>("vault")
    SheetLock.locked = vault?.state == "newRecoveryKey"
    DisposableEffect(Unit) { onDispose { SheetLock.locked = false } }
    var previous by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(vault?.state) {
        val state = vault?.state ?: return@LaunchedEffect
        if (state == "ready" && previous != null && previous != "ready") closeSheet()
        previous = state
    }
    PageStack { SyncKeyFlow(leading = if (vault?.state == "newRecoveryKey") null else ({ BarButton("Later", ::closeSheet) })) }
}

/** "<name> wants to sync with your account": shown when this device holds the key. */
@Composable
fun ApproveDeviceSheet(app: AppState) {
    val vault = Melon.topic<VaultState>("vault")
    var had by remember { mutableStateOf(false) }
    LaunchedEffect(vault?.approvals?.isEmpty()) {
        if (vault == null) return@LaunchedEffect
        if (vault.approvals.isNotEmpty()) had = true else if (had) closeSheet()
    }
    PageStack {
        FormPage("New Device", leading = { BarButton("Later", ::closeSheet) }) {
            val request = vault?.approvals?.firstOrNull()
            if (request != null) DeviceApprovalView(request)
            else if (vault != null) StateView("", "No Requests")
        }
    }
}

@Composable
fun PairSheet(app: AppState, link: String?) {
    PageStack { PairView(link, embedded = false) }
}

@Composable
fun SpaceSettingsSheet(app: AppState, spaceId: String) {
    PageStack { SpaceSettingsView(spaceId) }
}

/** Many items deleted elsewhere at once: asked over whatever is on screen (iOS's alert). */
@Composable
fun VaultPrompts(app: AppState) {
    val prompts = Melon.topic<VaultPromptState>("vault.prompts") ?: return
    if (!prompts.askingAboutDeletes) return
    fun answer(apply: Boolean?) = Melon.send("vault.heldDeletes", params("apply" to apply))
    AlertDialog(
        onDismissRequest = { answer(null) },
        title = { Text("${prompts.heldDeletes} Items Deleted Elsewhere") },
        text = { Text("Many synced items were deleted at once. Keeping them puts them back on your other devices.") },
        confirmButton = {
            TextButton({ answer(true) }) { Text("Delete Them Here Too", color = destructive) }
            TextButton({ answer(false) }) { Text("Keep Them") }
        },
        dismissButton = { TextButton({ answer(null) }) { Text("Later", color = MaterialTheme.colorScheme.onSurfaceVariant) } },
    )
}
