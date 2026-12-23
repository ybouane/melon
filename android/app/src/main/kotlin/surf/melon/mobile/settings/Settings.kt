package surf.melon.mobile.settings

import android.content.Context
import androidx.compose.runtime.Composable
import surf.melon.mobile.core.AppState
import surf.melon.mobile.ui.StateView

@Composable
fun SettingsSheet(app: AppState) {
    StateView("doc", "SettingsSheet")
}

@Composable
fun AccountSheet(app: AppState) {
    StateView("doc", "AccountSheet")
}

@Composable
fun SyncKeySheet(app: AppState) {
    StateView("doc", "SyncKeySheet")
}

@Composable
fun ApproveDeviceSheet(app: AppState) {
    StateView("doc", "ApproveDeviceSheet")
}

@Composable
fun PairSheet(app: AppState, link: String?) {
    StateView("qrcode", "PairSheet")
}

@Composable
fun SpaceSettingsSheet(app: AppState, spaceId: String) {
    StateView("doc", "SpaceSettingsSheet")
}

/** Passwords and passkey prompts that can come up over anything. */
@Composable
fun VaultPrompts(app: AppState) {}

/** What Swift asks of this feature. */
fun installSettingsHost(context: Context) {}
