package surf.melon.mobile.tools.files

import android.content.Context
import androidx.compose.runtime.Composable
import surf.melon.mobile.core.AppState
import surf.melon.mobile.tools.ToolScaffold
import surf.melon.mobile.tools.ToolState
import surf.melon.mobile.ui.StateView

@Composable
fun FilesTool(app: AppState, tabId: String, tool: ToolState) {
    ToolScaffold(app, tool) { StateView("doc", "FilesTool") }
}

/** What Swift asks of this feature. */
fun installFilesHost(context: Context) {}
