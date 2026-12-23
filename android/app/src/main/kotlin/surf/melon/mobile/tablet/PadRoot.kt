package surf.melon.mobile.tablet

import androidx.compose.runtime.Composable
import surf.melon.mobile.core.AppState
import surf.melon.mobile.ui.StateView

/** The tablet layout: sidebar, split view, command bar. */
@Composable
fun PadRoot(app: AppState) {
    StateView("doc", "Tablet")
}
