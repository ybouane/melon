@file:OptIn(ExperimentalMaterial3Api::class)

package surf.melon.mobile.tools.agent

import androidx.compose.ui.graphics.luminance
import androidx.core.view.WindowCompat
import androidx.compose.ui.window.DialogWindowProvider
import androidx.compose.ui.platform.LocalView
import androidx.compose.runtime.SideEffect
import android.util.Base64
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.ui.StateView

/** `text` cut into its lines, styles kept. */
private fun splitLines(text: AnnotatedString): List<AnnotatedString> {
    val out = ArrayList<AnnotatedString>()
    var start = 0
    while (true) {
        val end = text.text.indexOf('\n', start)
        if (end < 0) { out.add(text.subSequence(start, text.length)); return out }
        out.add(text.subSequence(start, end))
        start = end + 1
    }
}

/**
 * Monospaced lines that scroll both ways, drawing only the ones in view (a command can print thousands). With
 * [numbers], each line carries its number.
 */
@Composable
private fun CodeLines(
    text: AnnotatedString, modifier: Modifier = Modifier, numbers: Boolean = false, followEnd: Boolean = false, style: TextStyle = monoStyle,
) {
    val lines = remember(text) { splitLines(text) }
    val measurer = rememberTextMeasurer()
    val density = LocalDensity.current
    val charWidth = remember(style, density) { with(density) { measurer.measure("0000000000", style).size.width.toDp() } / 10 }
    val digits = lines.size.toString().length
    val gutter = if (numbers) charWidth * (digits + 2) else 0.dp
    val longest = remember(lines) { lines.maxOfOrNull { it.length } ?: 0 }
    val list = rememberLazyListState()
    if (followEnd) LaunchedEffect(text) { if (lines.isNotEmpty()) list.scrollToItem(lines.size - 1) }
    BoxWithConstraints(modifier) {
        // Wide enough for the longest line (a tab or a wide character gets the slack), at least the view.
        val width = maxOf(maxWidth, gutter + charWidth * (longest.coerceAtMost(2000) + 4) + 24.dp)
        Box(Modifier.horizontalScroll(rememberScrollState())) {
            SelectionContainer {
                LazyColumn(Modifier.width(width).fillMaxHeight(), state = list) {
                    items(lines.size) { i ->
                        Row(Modifier.padding(horizontal = 12.dp)) {
                            if (numbers) Text((i + 1).toString(), Modifier.width(gutter).padding(end = charWidth), style = style, color = AgentColors.tertiary, textAlign = TextAlign.End, maxLines = 1)
                            Text(lines[i], style = style, softWrap = false, maxLines = 1)
                        }
                    }
                }
            }
        }
    }
}

/** A command's output, live while it runs (colors kept), with its exit code and time, and Stop for background tasks. */
@Composable
fun CommandOutputSheet(tabId: String, itemId: String, onDone: () -> Unit) {
    val state = Melon.topic<OutputState?>("agent.output", params("tabId" to tabId, "id" to itemId))
    DisposableEffect(itemId) {
        Melon.send("agent.output.open", params("tabId" to tabId, "id" to itemId))
        onDispose { Melon.send("agent.output.close", params("tabId" to tabId, "id" to itemId)) }
    }
    ModalBottomSheet(onDone, sheetState = rememberModalBottomSheetState(), contentColor = MaterialTheme.colorScheme.onSurface) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            TextButton(onDone) { Text("Done") }
            Text("Command", Modifier.weight(1f), style = MaterialTheme.typography.titleMedium, textAlign = TextAlign.Center)
            if (state?.canStop == true) {
                IconButton({ Melon.send("agent.stopTask", params("tabId" to tabId, "id" to itemId)) }) { Icon(Icons.Filled.Stop, "Stop", tint = AgentColors.red) }
            }
            IconButton({ Melon.send("agent.copyOutput", params("tabId" to tabId, "id" to itemId)) }) { Icon(Icons.Outlined.ContentCopy, "Copy Output") }
        }
        val s = state ?: run {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { Spinner(24.dp) }
            return@ModalBottomSheet
        }
        Column(Modifier.fillMaxSize().padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            SelectionContainer { Text(s.command, style = monoStyle.copy(fontSize = MaterialTheme.typography.bodyMedium.fontSize), maxLines = 6, overflow = TextOverflow.Ellipsis) }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                val style = MaterialTheme.typography.bodySmall
                if (s.running) {
                    Spinner(12.dp)
                    val since = s.since
                    if (since != null) ElapsedText(since, prefix = "Running · ", style = style) else Text("Running", style = style, color = AgentColors.secondary)
                } else {
                    val code = s.exitCode
                    when {
                        code != null -> Outcome(if (code == 0) "checkmark.circle.fill" else "xmark.circle.fill", "Exit $code", if (code == 0) AgentColors.green else AgentColors.red)
                        s.failed -> Outcome("xmark.circle.fill", "Failed", AgentColors.red)
                        s.stopped -> Outcome("stop.circle", "Stopped", AgentColors.secondary)
                    }
                    s.took?.let { Text(it, style = style.copy(fontFeatureSettings = "tnum"), color = AgentColors.secondary) }
                }
                s.cwd?.let { Text(it, Modifier.weight(1f), style = style, color = AgentColors.secondary, maxLines = 1, overflow = TextOverflow.StartEllipsis) }
            }
            val box = Modifier.weight(1f).fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(AgentColors.fill(0.85f))
            if (s.spans.isEmpty()) Box(box) { Text(s.empty, Modifier.padding(12.dp), style = monoStyle, color = AgentColors.secondary) }
            else CodeLines(ansiString(s.spans), box.padding(vertical = 8.dp), followEnd = true)
            s.cut?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = AgentColors.secondary) }
            Box(Modifier.padding(bottom = 8.dp))
        }
    }
}

@Composable
private fun Outcome(symbol: String, label: String, color: androidx.compose.ui.graphics.Color) {
    Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
        Icon(agentIcon(symbol), null, Modifier.size(14.dp), tint = color)
        Text(label, style = MaterialTheme.typography.bodySmall, color = color)
    }
}

/** A file a link in the conversation names, read from the Space's computer. */
@Composable
fun AgentFileViewer(tabId: String, target: LinkTarget, onDone: () -> Unit) {
    val path = target.path ?: return
    var file by remember(path) { mutableStateOf<FileView?>(null) }
    LaunchedEffect(path) {
        file = runCatching { Melon.call<FileView>("agent.file", params("tabId" to tabId, "path" to path, "fallbacks" to target.fallbacks)) }
            .getOrElse { FileView(path = path, error = it.message) }
    }
    Dialog(onDone, DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        DialogBarIcons(dark = MaterialTheme.colorScheme.surface.luminance() < 0.5f)
        Scaffold(
            topBar = {
                TopAppBar(
                    title = { Text((file?.path ?: path).substringAfterLast('/'), maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.titleMedium) },
                    actions = { TextButton(onDone) { Text("Done") } },
                )
            },
        ) { padding ->
            Box(Modifier.padding(padding).fillMaxSize()) {
                val f = file
                val picture = remember(f?.image) { f?.image?.let { decodePicture(Base64.decode(it, Base64.DEFAULT), 2048) } }
                when {
                    f == null -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { Spinner(28.dp) }
                    f.error != null -> StateView("doc", "Can't Open the File", f.error)
                    picture != null -> androidx.compose.foundation.Image(picture.asImageBitmap(), path, Modifier.fillMaxSize(), contentScale = ContentScale.Fit)
                    f.text != null -> CodeLines(highlighted(f.text, f.tokens), Modifier.fillMaxSize(), numbers = true)
                    else -> StateView("doc", "Can't Open the File", "Melon can't show this file.")
                }
            }
        }
    }
}

/** A full-screen dialog has a window of its own, so its status and navigation bar icons are set there. */
@Composable
fun DialogBarIcons(dark: Boolean) {
    val view = LocalView.current
    SideEffect {
        val window = (view.parent as? DialogWindowProvider)?.window ?: return@SideEffect
        val controller = WindowCompat.getInsetsController(window, view)
        controller.isAppearanceLightStatusBars = !dark
        controller.isAppearanceLightNavigationBars = !dark
    }
}
