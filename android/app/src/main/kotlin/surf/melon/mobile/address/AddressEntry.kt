package surf.melon.mobile.address

import androidx.compose.runtime.Composable
import surf.melon.mobile.core.AppState
import surf.melon.mobile.ui.StateView

@Composable
fun AddressEntry(app: AppState) {
    StateView("magnifyingglass", "Search or enter address")
}
