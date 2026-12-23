package surf.melon.mobile.tools.terminal

import android.content.Context
import androidx.compose.runtime.Composable
import surf.melon.mobile.core.AppState
import surf.melon.mobile.tools.ToolScaffold
import surf.melon.mobile.tools.ToolState
import surf.melon.mobile.ui.StateView

@Composable
fun TerminalTool(app: AppState, tabId: String, tool: ToolState) {
    ToolScaffold(app, tool) { StateView("doc", "TerminalTool") }
}

/** What Swift asks of this feature. */
fun installTerminalHost(context: Context) {}
