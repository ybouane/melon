package surf.melon.mobile.browser

import androidx.compose.runtime.Composable
import surf.melon.mobile.core.AppState
import surf.melon.mobile.ui.StateView

@Composable
fun HistorySheet(app: AppState) {
    StateView("doc", "HistorySheet")
}

@Composable
fun FavoritesSheet(app: AppState) {
    StateView("doc", "FavoritesSheet")
}

@Composable
fun DownloadsSheet(app: AppState) {
    StateView("doc", "DownloadsSheet")
}

@Composable
fun ArchiveSheet(app: AppState) {
    StateView("doc", "ArchiveSheet")
}

@Composable
fun ReaderSheet(app: AppState) {
    StateView("doc", "ReaderSheet")
}

@Composable
fun PageOptionsSheet(app: AppState) {
    StateView("doc", "PageOptionsSheet")
}

