package surf.melon.mobile.tools.git

import android.content.Context
import androidx.compose.runtime.Composable
import surf.melon.mobile.core.AppState
import surf.melon.mobile.tools.ToolScaffold
import surf.melon.mobile.tools.ToolState
import surf.melon.mobile.ui.StateView

@Composable
fun GitTool(app: AppState, tabId: String, tool: ToolState) {
    ToolScaffold(app, tool) { StateView("doc", "GitTool") }
}

/** What Swift asks of this feature. */
fun installGitHost(context: Context) {}
