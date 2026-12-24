package surf.melon.mobile.app

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.ModalBottomSheetProperties
import androidx.compose.material3.SheetValue
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.key
import androidx.compose.ui.Modifier
import surf.melon.mobile.settings.SheetLock
import surf.melon.mobile.browser.ArchiveSheet
import surf.melon.mobile.browser.DownloadsSheet
import surf.melon.mobile.browser.FavoritesSheet
import surf.melon.mobile.browser.HistorySheet
import surf.melon.mobile.browser.PageOptionsSheet
import surf.melon.mobile.browser.ReaderSheet
import surf.melon.mobile.core.AppState
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.SheetState
import surf.melon.mobile.settings.AccountSheet
import surf.melon.mobile.settings.ApproveDeviceSheet
import surf.melon.mobile.settings.PairSheet
import surf.melon.mobile.settings.SettingsSheet
import surf.melon.mobile.settings.SpaceSettingsSheet
import surf.melon.mobile.settings.SyncKeySheet
import surf.melon.mobile.tablet.PadSheet

fun closeSheet() = Melon.send("app.closeSheet")

/** What puts a sheet's content away: the sheet itself, or the popover it is shown in on a tablet. */
val LocalDismissSheet = compositionLocalOf<() -> Unit> { ::closeSheet }

/** `AppModel.sheet`, as iOS's SheetRouter shows it: from the bottom on a phone, a card in the middle on a tablet. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SheetHost(app: AppState, pad: Boolean = false) {
    val sheet = app.sheet ?: return
    key(sheet.kind, sheet.arg) {
        if (pad) PadSheet(locked = { SheetLock.locked }, dismiss = ::closeSheet) { SheetContent(app, sheet) }
        // A sheet showing something that must not be lost to a stray swipe (the sync key's steps) sets `SheetLock`.
        else ModalBottomSheet(
            onDismissRequest = { if (!SheetLock.locked) closeSheet() },
            sheetState = rememberModalBottomSheetState(
                skipPartiallyExpanded = sheet.kind != "pageOptions",
                confirmValueChange = { it != SheetValue.Hidden || !SheetLock.locked },
            ),
            properties = ModalBottomSheetProperties(shouldDismissOnBackPress = !SheetLock.locked),
            containerColor = MaterialTheme.colorScheme.surfaceContainer,
            // Named: the light theme's surfaceContainer equals surfaceVariant, so it would be inferred as the grey text color.
            contentColor = MaterialTheme.colorScheme.onSurface,
            modifier = if (sheet.kind == "pageOptions") Modifier else Modifier.fillMaxSize(),
        ) {
            SheetContent(app, sheet)
        }
    }
}

@Composable
private fun SheetContent(app: AppState, sheet: SheetState) {
    when (sheet.kind) {
        "history" -> HistorySheet(app)
        "favorites" -> FavoritesSheet(app)
        "downloads" -> DownloadsSheet(app)
        "archive" -> ArchiveSheet(app)
        "reader" -> ReaderSheet(app)
        "pageOptions" -> PageOptionsSheet(app)
        "settings" -> SettingsSheet(app)
        "account" -> AccountSheet(app)
        "pair" -> PairSheet(app, sheet.arg)
        "syncKey" -> SyncKeySheet(app)
        "approveDevice" -> ApproveDeviceSheet(app)
        "spaceSettings" -> SpaceSettingsSheet(app, sheet.arg.orEmpty())
    }
}
