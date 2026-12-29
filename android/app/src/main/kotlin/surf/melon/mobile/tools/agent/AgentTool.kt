@file:OptIn(ExperimentalMaterial3Api::class)

package surf.melon.mobile.tools.agent

import android.content.Context
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch
import surf.melon.mobile.core.AppState
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.tools.ToolScaffold
import surf.melon.mobile.tools.ToolState
import surf.melon.mobile.ui.DropdownMenu
import surf.melon.mobile.core.tr

/**
 * The agent tool (iOS's AgentToolView): a tab without a session starts one (or carries an earlier one on); with one it
 * is the conversation.
 */
@Composable
fun AgentTool(app: AppState, tabId: String, tool: ToolState) {
    DisposableEffect(tabId) {
        Melon.send("agent.open", params("tabId" to tabId))
        onDispose { Melon.send("agent.close", params("tabId" to tabId)) }
    }
    val screen = Melon.topic<ScreenState>("agent.screen", params("tabId" to tabId))
    val runId = screen?.runId
    val status = if (screen?.conversation == true) Melon.topic<StatusState?>("agent.status", params("tabId" to tabId, "run" to runId)) else null
    ToolScaffold(app, tool, actions = {
        if (status != null) {
            status.meter?.let { PlanMeter(tabId, it) }
            ConversationMenu(tabId, status)
        }
    }) {
        Box(Modifier.fillMaxSize().consumeWindowInsets(WindowInsets.navigationBars).imePadding()) {
            if (screen == null || !screen.ready) return@Box
            key(runId) {
                val attachments = remember { Attachments() }
                if (screen.conversation && runId != null) ConversationScreen(app, tabId, tool, runId, status, screen.demoScroll, attachments)
                else NewAgentScreen(tabId, attachments)
            }
        }
    }
}

/** What Swift asks of this feature. */
fun installAgentHost(context: Context) {}

@Composable
private fun ConversationMenu(tabId: String, status: StatusState) {
    var open by remember { mutableStateOf(false) }
    Box {
        IconButton({ open = true }) { Icon(Icons.Outlined.MoreVert, tr("More")) }
        DropdownMenu(open, { open = false }) {
            val item = @Composable { label: String, symbol: String, enabled: Boolean, action: String ->
                DropdownMenuItem({ Text(label) }, { open = false; Melon.send(action, params("tabId" to tabId)) }, enabled = enabled, leadingIcon = { Icon(agentIcon(symbol), null) })
            }
            item(tr("New Session"), "square.and.pencil", true, "agent.newSession")
            if (status.continueShown) item(tr("Continue in Terminal"), "terminal", status.continueEnabled, "agent.release")
            if (status.canFork) item(tr("Fork Session"), "arrow.triangle.branch", true, "agent.fork")
        }
    }
}

/**
 * The plan's usage in the header: a ring filled to the weekly window's share (else the context window's), amber from
 * 80 %, red from 90 %. A tap shows the desktop's usage panel.
 */
@Composable
private fun PlanMeter(tabId: String, meter: StatusState.Meter) {
    var open by remember { mutableStateOf(false) }
    var refreshing by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val used = meter.used.toFloat()
    val tint = usageTint(meter.used)
    val track = AgentColors.secondary.copy(alpha = 0.25f)
    Box {
        IconButton({
            open = true
            if (!refreshing) {
                refreshing = true
                scope.launch {
                    runCatching { Melon.callRaw("agent.planRefresh", params("tabId" to tabId)) }
                    refreshing = false
                }
            }
        }, Modifier.semantics { contentDescription = meter.label }) {
            Box(Modifier.size(26.dp), contentAlignment = Alignment.Center) {
                Canvas(Modifier.fillMaxSize()) {
                    val stroke = 2.5.dp.toPx()
                    val inner = Size(size.width - stroke, size.height - stroke)
                    val corner = Offset(stroke / 2, stroke / 2)
                    drawArc(track, 0f, 360f, false, corner, inner, style = Stroke(stroke))
                    drawArc(tint, -90f, 360f * used.coerceIn(0.02f, 1f), false, corner, inner, style = Stroke(stroke, cap = StrokeCap.Round))
                }
                Text(
                    "${meter.percent}", style = TextStyle(fontSize = 9.sp, fontWeight = FontWeight.Bold, fontFeatureSettings = "tnum"),
                    color = if (used >= 0.8f) tint else MaterialTheme.colorScheme.onSurface,
                )
            }
        }
        DropdownMenu(open, { open = false }) {
            Column(Modifier.width(300.dp).padding(horizontal = 16.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Header(tr("Context window"))
                val contextTitle = meter.contextTitle
                if (contextTitle != null) {
                    UsageRow(contextTitle, meter.contextDetail.orEmpty(), meter.contextUsed ?: 0.0, null)
                    if (meter.categories.isNotEmpty()) {
                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            meter.categories.forEach { Pair(it.name, it.tokens, dim = true) }
                        }
                    }
                } else {
                    Text(tr("Shows after the first reply."), style = MaterialTheme.typography.bodySmall, color = AgentColors.secondary)
                }
                if (meter.session.isNotEmpty()) {
                    HorizontalDivider()
                    Header(tr("This session"))
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        meter.session.forEach { Pair(it[0], it[1], dim = it.size > 2) }
                    }
                }
                if (meter.limits.isNotEmpty()) {
                    HorizontalDivider()
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Box(Modifier.weight(1f)) { Header(meter.planTitle.orEmpty()) }
                        if (refreshing) Spinner(12.dp)
                    }
                    meter.limits.forEach { UsageRow(it.title, it.detail, it.used, it.foot) }
                    meter.updated?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = AgentColors.secondary) }
                }
            }
            if (meter.compact) {
                HorizontalDivider()
                DropdownMenuItem(
                    {
                        Column {
                            Text(tr("Compact the conversation"))
                            Text(tr("Summarise it to free up context"), style = MaterialTheme.typography.bodySmall, color = AgentColors.secondary)
                        }
                    },
                    { open = false; Melon.send("agent.compact", params("tabId" to tabId)) },
                )
            }
        }
    }
}

@Composable
private fun usageTint(used: Double) = if (used >= 0.9) AgentColors.red else if (used >= 0.8) AgentColors.orange else AgentColors.accent

@Composable
private fun Header(text: String) {
    Text(text.uppercase(), style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold), color = AgentColors.secondary)
}

@Composable
private fun Pair(a: String, b: String, dim: Boolean) {
    val style = if (dim) MaterialTheme.typography.bodySmall else MaterialTheme.typography.bodyMedium
    val color = if (dim) AgentColors.secondary else MaterialTheme.colorScheme.onSurface
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
        Text(a, style = style, color = color)
        Text(b, style = style.copy(fontFeatureSettings = "tnum"), color = color)
    }
}

@Composable
private fun UsageRow(title: String, detail: String, used: Double, foot: String?) {
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text(title, style = MaterialTheme.typography.bodyMedium)
            Text(detail, style = MaterialTheme.typography.bodyMedium.copy(fontFeatureSettings = "tnum"), color = if (used >= 0.8) usageTint(used) else AgentColors.secondary)
        }
        LinearProgressIndicator({ used.toFloat().coerceAtMost(1f) }, Modifier.fillMaxWidth(), color = usageTint(used), drawStopIndicator = {})
        foot?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = AgentColors.secondary) }
    }
}
