package surf.melon.mobile.tools

import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.FilterNone
import androidx.compose.material.icons.outlined.WifiOff
import androidx.compose.material3.CenterAlignedTopAppBar
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.serialization.Serializable
import surf.melon.mobile.core.AppState
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.RouteState
import surf.melon.mobile.core.params
import surf.melon.mobile.tools.agent.AgentTool
import surf.melon.mobile.tools.files.FilesTool
import surf.melon.mobile.tools.git.GitTool
import surf.melon.mobile.tools.terminal.TerminalTool
import surf.melon.mobile.notes.NotesScreen
import surf.melon.mobile.tablet.LocalPadLayout
import surf.melon.mobile.ui.StateView

@Serializable
data class ToolState(
    val exists: Boolean,
    val kind: String,
    val title: String,
    val spaceId: String,
    val computer: String,
    val ready: Boolean,
    val state: Message? = null,
    val banner: String? = null,
    val reconnecting: Boolean,
    val editorPath: String? = null,
) {
    @Serializable
    data class Message(val symbol: String, val title: String, val message: String? = null, val progress: Boolean = false, val action: String? = null, val actionTitle: String? = null)
}

/** A synced Space's tool tab, full screen with its own top bar (iOS's ToolScreen and ToolShell). */
@Composable
fun ToolScreen(app: AppState, route: RouteState) {
    val tabId = route.tabId ?: return
    LaunchedEffect(tabId) { Melon.send("tool.appear", params("tabId" to tabId)) }
    val tool = Melon.topic<ToolState>("tool", params("tabId" to tabId)) ?: return
    if (tool.ready) {
        when (tool.kind) {
            "agents" -> AgentTool(app, tabId, tool)
            "terminal" -> TerminalTool(app, tabId, tool)
            "files", "editor" -> FilesTool(app, tabId, tool)
            "git" -> GitTool(app, tabId, tool)
            "notes" -> NotesScreen(app, tool.spaceId, tabId)
        }
        return
    }
    ToolScaffold(app, tool) {
        val state = tool.state ?: return@ToolScaffold
        StateView(state.symbol, state.title, state.message, state.progress, state.actionTitle) {
            when (state.action) {
                "retry" -> Melon.send("tool.retry", params("tabId" to tabId))
                "spaces" -> Melon.send("app.drawer", params("on" to true))
                "settings" -> Melon.send("app.sheet", params("kind" to "settings"))
                "pair" -> Melon.send("app.sheet", params("kind" to "pair"))
            }
        }
    }
}

/** The Spaces button every tool's bar carries: one tap opens the drawer, two a new tab on this device. */
@Composable
fun SpacesButton() {
    // On a tablet the sidebar is the Spaces list, and the toolbar has its button while it is away.
    if (LocalPadLayout.current) return
    Box(
        Modifier.padding(horizontal = 4.dp).size(44.dp).clip(CircleShape)
            .combinedClickable(onDoubleClick = { Melon.send("app.quickTab") }, onClick = { Melon.send("app.drawer", params("on" to true)) })
            .semantics { contentDescription = "Spaces and tabs" },
        contentAlignment = Alignment.Center,
    ) { Icon(Icons.Outlined.FilterNone, null) }
}

/**
 * The frame of a tool's screen: title, the Spaces button (or [navigation], for a pushed page), [actions], and the
 * banner when the connection has dropped. [background] is the bar's and the page's (a grouped list's grey).
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ToolScaffold(
    app: AppState,
    tool: ToolState,
    title: String = tool.title,
    navigation: @Composable () -> Unit = { SpacesButton() },
    actions: @Composable RowScope.() -> Unit = {},
    titleContent: (@Composable () -> Unit)? = null,
    bottomBar: @Composable () -> Unit = {},
    background: Color = MaterialTheme.colorScheme.background,
    content: @Composable () -> Unit,
) {
    Scaffold(
        containerColor = background,
        topBar = {
            CenterAlignedTopAppBar(
                title = {
                    if (titleContent != null) titleContent()
                    else Text(title, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.titleMedium)
                },
                navigationIcon = navigation,
                actions = actions,
                // Both sides in the label colour, as on iPhone; only a disabled action is grey.
                colors = TopAppBarDefaults.topAppBarColors(containerColor = background, actionIconContentColor = MaterialTheme.colorScheme.onSurface),
            )
        },
        bottomBar = bottomBar,
    ) { padding ->
        Box(Modifier.padding(padding).fillMaxSize()) {
            Column(Modifier.fillMaxSize()) { content() }
            // Over the tool, as on iPhone: it mustn't resize what is underneath (a terminal would tell its server).
            tool.banner?.let { text ->
                Surface(
                    Modifier.align(Alignment.TopCenter).padding(top = 6.dp).clip(CircleShape)
                        .clickable { Melon.send("tool.retry", params("tabId" to (app.route?.tabId ?: ""))) },
                    color = MaterialTheme.colorScheme.surfaceContainerHigh, shape = CircleShape,
                ) {
                    Row(Modifier.padding(horizontal = 14.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                        if (tool.reconnecting) CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp)
                        else Icon(Icons.Outlined.WifiOff, null, Modifier.size(16.dp))
                        Text(text, Modifier.padding(start = 8.dp), maxLines = 1, style = MaterialTheme.typography.labelLarge)
                    }
                }
            }
        }
    }
}
