package surf.melon.mobile

import android.graphics.Paint
import android.graphics.Typeface
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row as HStack
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
fun Trial(state: TrialState) {
    Scaffold(
        topBar = {
            HStack(Modifier.fillMaxWidth().padding(top = 40.dp, start = 8.dp, end = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                TextButton(onClick = { state.screen = Screen.Pair }) { Text("Server") }
                TextButton(onClick = { state.screen = Screen.Terminal }) { Text("Terminal") }
                TextButton(onClick = { state.agent() }) { Text("Agent") }
                TextButton(onClick = { state.demoAgent() }) { Text("Stream") }
            }
        },
    ) { padding ->
        Box(Modifier.fillMaxSize().padding(padding).imePadding()) {
            when (state.screen) {
                Screen.Pair -> PairScreen(state)
                Screen.Terminal -> TerminalScreen(state)
                Screen.Agent -> AgentScreen(state)
            }
        }
    }
}

@Composable
private fun PairScreen(state: TrialState) {
    Column(Modifier.fillMaxSize().padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text("Pair with a Melon Server", style = MaterialTheme.typography.headlineSmall)
        OutlinedTextField(state.link, { state.link = it }, Modifier.fillMaxWidth(), label = { Text("Pairing link") }, maxLines = 4)
        Button(onClick = { state.pair() }, enabled = state.link.isNotBlank()) { Text("Pair") }
        Text(state.status, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

/** A grid of monospace cells; the server's shell is sized to what fits. */
@Composable
private fun TerminalScreen(state: TrialState) {
    val density = LocalDensity.current
    val paint = remember { Paint(Paint.ANTI_ALIAS_FLAG).apply { typeface = Typeface.MONOSPACE } }
    paint.textSize = with(density) { 12.sp.toPx() }
    val cellW = paint.measureText("M")
    val cellH = paint.fontSpacing
    var line by remember { mutableStateOf("") }
    var opened by remember { mutableStateOf(false) }

    Column(Modifier.fillMaxSize().background(Color.Black)) {
        Canvas(Modifier.weight(1f).fillMaxWidth().padding(horizontal = 4.dp).clipToBounds().onSizeChanged {
            if (!opened && state.server != null && it.width > 0 && it.height > 0) {
                opened = true
                state.send("terminal", "cols" to (it.width / cellW).toInt(), "rows" to (it.height / cellH).toInt())
            }
        }) {
            val f = state.frame ?: return@Canvas
            drawIntoCanvas { canvas -> drawFrame(canvas.nativeCanvas, f, paint, cellW, cellH) }
        }
        HStack(Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surface).padding(8.dp), verticalAlignment = Alignment.CenterVertically) {
            val run = { state.send("input", "text" to line + "\r"); line = "" }
            OutlinedTextField(
                line, { line = it }, Modifier.weight(1f), singleLine = true, label = { Text("Command") },
                keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, imeAction = ImeAction.Send),
                keyboardActions = KeyboardActions(onSend = { run() }),
            )
            TextButton(onClick = run) { Text("Run") }
        }
    }
}

private const val INVERSE = 1 shl 5
private const val HIDDEN = 1 shl 6

private fun drawFrame(canvas: android.graphics.Canvas, f: Frame, paint: Paint, cellW: Float, cellH: Float) {
    val white = 0xFFE6E6E6.toInt()
    val black = 0xFF000000.toInt()
    val ascent = -paint.fontMetrics.ascent
    val run = StringBuilder()
    for (y in 0 until f.rows) {
        val top = y * cellH
        var start = 0
        var runFg = white
        var runAttrs = 0
        fun flush() {
            if (run.isEmpty()) return
            paint.color = runFg
            paint.isFakeBoldText = runAttrs and 1 != 0
            paint.textSkewX = if (runAttrs and 4 != 0) -0.2f else 0f
            paint.isUnderlineText = runAttrs and 8 != 0
            paint.isStrikeThruText = runAttrs and 128 != 0
            if (runAttrs and 2 != 0) paint.alpha = 150
            canvas.drawText(run, 0, run.length, start * cellW, top + ascent, paint)
            run.setLength(0)
        }
        for (x in 0 until f.cols) {
            val i = y * f.cols + x
            val attrs = f.attributes[i].toInt() and 0xFF
            var fg = if (f.fg[i] == 0) white else f.fg[i]
            var bg = f.bg[i]
            if (attrs and INVERSE != 0) { val swap = if (bg == 0) black else bg; bg = fg; fg = swap }
            if (bg != 0) { paint.color = bg; canvas.drawRect(x * cellW, top, (x + 1) * cellW, top + cellH, paint) }
            val scalar = f.scalar[i]
            val plain = scalar in 32..126 && attrs and HIDDEN == 0
            if (!plain || fg != runFg || attrs != runAttrs) flush()
            if (run.isEmpty()) { start = x; runFg = fg; runAttrs = attrs }
            if (plain) {
                run.appendCodePoint(scalar)
            } else if (scalar > 32 && scalar != -1 && attrs and HIDDEN == 0) {
                // Anything outside ASCII is placed on its own cell, so fallback fonts can't shift the row.
                run.appendCodePoint(scalar); flush()
            } else if (run.isNotEmpty()) {
                run.append(' ')
            }
        }
        flush()
    }
    if (f.cursorVisible) {
        paint.color = 0x88FFFFFF.toInt()
        canvas.drawRect(f.cursorCol * cellW, f.cursorRow * cellH, (f.cursorCol + 1) * cellW, (f.cursorRow + 1) * cellH, paint)
    }
}

@Composable
private fun AgentScreen(state: TrialState) {
    val list = rememberLazyListState()
    val newest = remember(state.rows) { state.rows.asReversed() }
    // Follow new output unless the reader has scrolled up.
    LaunchedEffect(newest.firstOrNull()?.id) { if (list.firstVisibleItemIndex <= 2) list.scrollToItem(0) }
    Column(Modifier.fillMaxSize()) {
        Text("${state.turns} turns · ${state.rows.size} rows", Modifier.padding(horizontal = 16.dp), style = MaterialTheme.typography.labelSmall)
        LazyColumn(Modifier.fillMaxSize(), list, contentPadding = PaddingValues(16.dp), reverseLayout = true, verticalArrangement = Arrangement.spacedBy(10.dp)) {
            items(newest, key = { it.id }, contentType = { it.kind }) { row -> AgentRow(row) }
        }
    }
}

@Composable
private fun AgentRow(row: Row) {
    when (row.kind) {
        "user" -> Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.CenterEnd) {
            Text(row.text, Modifier.background(MaterialTheme.colorScheme.primaryContainer, RoundedCornerShape(16.dp)).padding(horizontal = 14.dp, vertical = 10.dp), color = MaterialTheme.colorScheme.onPrimaryContainer)
        }
        "assistant" -> Text(row.text, Modifier.fillMaxWidth())
        else -> Text(row.text, color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Medium, maxLines = 3)
    }
}
