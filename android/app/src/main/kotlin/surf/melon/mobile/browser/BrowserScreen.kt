package surf.melon.mobile.browser

import androidx.compose.runtime.Composable
import surf.melon.mobile.core.AppState
import surf.melon.mobile.core.RouteState
import surf.melon.mobile.ui.StateView

@Composable
fun BrowserScreen(app: AppState, route: RouteState) {
    StateView("globe", "Web page")
}
