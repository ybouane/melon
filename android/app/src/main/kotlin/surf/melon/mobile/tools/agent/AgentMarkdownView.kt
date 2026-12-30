package surf.melon.mobile.tools.agent

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.CheckBox
import androidx.compose.material.icons.outlined.CheckBoxOutlineBlank
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlin.math.max
import kotlin.math.min
import kotlinx.coroutines.delay
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.core.tr
import surf.melon.mobile.ui.LeftToRight

/** Where a tapped link goes (a file opens in the conversation, a web address in the browser). */
val LocalLinks = compositionLocalOf<(String) -> Unit> { {} }

/** The body text of the conversation (iOS's body is 17 points). */
val bodyStyle = TextStyle(fontSize = 16.sp, lineHeight = 22.sp)

@Composable
fun inline(runs: List<Run>): AnnotatedString {
    val link = LocalLinks.current
    val accent = AgentColors.accent
    val codeBackground = AgentColors.secondary.copy(alpha = 0.14f)
    return remember(runs, accent, codeBackground, link) {
        buildAnnotatedString {
            for (r in runs) {
                val style = SpanStyle(
                    fontWeight = if (r.b == true) FontWeight.Bold else null, fontStyle = if (r.i == true) FontStyle.Italic else null,
                    textDecoration = if (r.s == true) TextDecoration.LineThrough else null,
                    fontFamily = if (r.c == true) FontFamily.Monospace else null,
                    background = if (r.c == true) codeBackground else Color.Unspecified,
                )
                val url = r.l
                if (url != null) {
                    withLink(LinkAnnotation.Clickable(url, TextLinkStyles(SpanStyle(color = accent))) { link(url) }) { withStyle(style) { append(r.t) } }
                } else {
                    withStyle(style) { append(r.t) }
                }
            }
        }
    }
}

@Composable
fun InlineText(runs: List<Run>, modifier: Modifier = Modifier, style: TextStyle = bodyStyle, color: Color = Color.Unspecified, textAlign: TextAlign? = null) {
    Text(inline(runs), modifier, style = style, color = color, textAlign = textAlign)
}

/** Items of one list sit close together; other blocks get a paragraph's space. */
fun blockGap(a: Block, b: Block): Int = when {
    a.k == "li" && b.k == "li" -> 4
    a.k == "h" -> 6
    else -> 10
}

/** Block-level Markdown. A conversation shows each block as its own list item; a plan stacks them here. */
@Composable
fun MarkdownBlocks(blocks: List<Block>, modifier: Modifier = Modifier) {
    Column(modifier) {
        blocks.forEachIndexed { i, b -> MarkdownBlockView(b, Modifier.padding(top = if (i == 0) 0.dp else blockGap(blocks[i - 1], b).dp)) }
    }
}

@Composable
fun MarkdownBlockView(block: Block, modifier: Modifier = Modifier) {
    InContentDirection(block) { BlockContent(block, modifier) }
}

/** In a right-to-left app, text that isn't written in a right-to-left script stays left to right, so its punctuation
 *  and list markers stay where its language puts them. */
@Composable
fun InContentDirection(block: Block, content: @Composable () -> Unit) {
    if (LocalLayoutDirection.current == LayoutDirection.Rtl && !startsRightToLeft(block)) LeftToRight(content) else content()
}

private fun startsRightToLeft(block: Block): Boolean {
    val runs = block.r.orEmpty() + block.head.orEmpty().flatten() + block.rows.orEmpty().flatten().flatten()
    for (run in runs) for (c in run.t) when (Character.getDirectionality(c)) {
        Character.DIRECTIONALITY_RIGHT_TO_LEFT, Character.DIRECTIONALITY_RIGHT_TO_LEFT_ARABIC -> return true
        Character.DIRECTIONALITY_LEFT_TO_RIGHT -> return false
    }
    return block.blocks.orEmpty().any(::startsRightToLeft)
}

@Composable
private fun BlockContent(block: Block, modifier: Modifier) {
    when (block.k) {
        "h" -> {
            val level = block.level ?: 1
            val style = when (level) {
                1 -> bodyStyle.copy(fontSize = 22.sp, lineHeight = 28.sp, fontWeight = FontWeight.Bold)
                2 -> bodyStyle.copy(fontSize = 20.sp, lineHeight = 26.sp, fontWeight = FontWeight.Bold)
                3 -> bodyStyle.copy(fontWeight = FontWeight.SemiBold)
                else -> bodyStyle.copy(fontSize = 15.sp, lineHeight = 20.sp, fontWeight = FontWeight.SemiBold)
            }
            InlineText(block.r.orEmpty(), modifier.padding(top = if (level <= 2) 4.dp else 0.dp).semantics { heading() }, style)
        }
        "p" -> InlineText(block.r.orEmpty(), modifier)
        "li" -> Row(modifier.padding(start = ((block.depth ?: 0) * 18).dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            ListMarker(block.marker ?: "bullet", block.depth ?: 0, block.done == true)
            InlineText(block.r.orEmpty(), Modifier.weight(1f))
        }
        "quote" -> Row(modifier.height(IntrinsicSize.Min)) {
            Box(Modifier.width(3.dp).fillMaxHeight().clip(CircleShape).background(AgentColors.secondary.copy(alpha = 0.45f)))
            androidx.compose.runtime.CompositionLocalProvider(LocalContentColor provides AgentColors.secondary) {
                MarkdownBlocks(block.blocks.orEmpty(), Modifier.padding(start = 9.dp))
            }
        }
        "code" -> CodeBlock(block, modifier)
        "table" -> MarkdownTable(block, modifier)
        "rule" -> HorizontalDivider(modifier.padding(vertical = 4.dp), color = AgentColors.separator)
    }
}

/** "•", "◦", "1." or a checkbox, in a fixed-width column so items line up. */
@Composable
private fun ListMarker(marker: String, depth: Int, done: Boolean) {
    when (marker) {
        "bullet" -> Text(if (depth == 0) "•" else if (depth == 1) "◦" else "▪", Modifier.widthIn(min = 12.dp), style = bodyStyle, color = AgentColors.secondary, textAlign = TextAlign.Center)
        "task" -> Icon(
            if (done) Icons.Outlined.CheckBox else Icons.Outlined.CheckBoxOutlineBlank, if (done) tr("Done") else tr("To do"),
            Modifier.padding(top = 2.dp).size(18.dp), tint = if (done) AgentColors.accent else AgentColors.secondary,
        )
        else -> Text(marker, Modifier.widthIn(min = 18.dp), style = bodyStyle.copy(fontFeatureSettings = "tnum"), color = AgentColors.secondary, textAlign = TextAlign.End)
    }
}

/** The desktop editor's syntax palette (ios/…/SyntaxTheme.swift), by MelonKit's `SyntaxKind` order. */
@Composable
fun highlighted(text: String, tokens: List<Int>?): AnnotatedString {
    val dark = isDark()
    val comment = MaterialTheme.colorScheme.onSurface.copy(alpha = if (dark) 0.5f else 0.5f)
    return remember(text, tokens, dark) {
        fun c(light: Long, darkColor: Long) = Color(0xFF000000 or if (dark) darkColor else light)
        val keyword = c(0x7A4FA8, 0xB9A7E0)
        val string = c(0x3D7A4E, 0xA3C99A)
        val number = c(0x96600F, 0xD8B48A)
        val type = c(0x1E6B85, 0x8FC0D4)
        val tag = c(0x2B5F96, 0x8FB6DC)
        val regexp = c(0xA64B4B, 0xD49A9A)
        // keyword, type, string, number, comment, attribute, tag, regexp, variable, heading, emphasis, link
        val colors = listOf(keyword, type, string, number, comment, number, tag, regexp, tag, keyword, number, tag)
        val builder = AnnotatedString.Builder(text)
        if (tokens != null) {
            var i = 0
            while (i + 2 < tokens.size) {
                val start = tokens[i]
                val end = start + tokens[i + 1]
                if (start >= 0 && end <= text.length) builder.addStyle(SpanStyle(color = colors.getOrElse(tokens[i + 2]) { keyword }), start, end)
                i += 3
            }
        }
        builder.toAnnotatedString()
    }
}

/** A fenced code block: the language and a Copy button on top, the code monospaced and scrolling sideways. */
@Composable
private fun CodeBlock(block: Block, modifier: Modifier) {
    LeftToRight {
        val text = block.text.orEmpty()
        var copied by remember { mutableStateOf(false) }
        LaunchedEffect(copied) { if (copied) { delay(1500); copied = false } }
        val context = LocalContext.current
        val shape = RoundedCornerShape(12.dp)
        Column(modifier.fillMaxWidth().clip(shape).background(AgentColors.fill(0.75f)).border(0.5.dp, AgentColors.separator, shape)) {
            Row(Modifier.fillMaxWidth().height(34.dp).padding(start = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(block.lang ?: tr("Code"), Modifier.weight(1f), style = MaterialTheme.typography.labelMedium, color = AgentColors.secondary)
                IconButton(onClick = { copyText(context, text); copied = true }, Modifier.size(34.dp).semantics { contentDescription = if (copied) tr("Copied") else tr("Copy code") }) {
                    Icon(if (copied) Icons.Outlined.Check else Icons.Outlined.ContentCopy, null, Modifier.size(16.dp), tint = AgentColors.secondary)
                }
            }
            HorizontalDivider(thickness = 0.5.dp, color = AgentColors.separator)
            Box(Modifier.horizontalScroll(rememberScrollState())) {
                Text(highlighted(text, block.tokens), Modifier.padding(horizontal = 12.dp, vertical = 10.dp), style = monoStyle.copy(fontSize = 13.sp, lineHeight = 18.sp), softWrap = false)
            }
        }
    }
}

fun copyText(context: android.content.Context, text: String) {
    context.getSystemService(android.content.ClipboardManager::class.java).setPrimaryClip(android.content.ClipData.newPlainText(tr("Melon"), text))
}

/** A table: a bold header row, hairlines between rows, cells that wrap past a readable width, scrolling sideways. */
@Composable
private fun MarkdownTable(block: Block, modifier: Modifier) {
    val head = block.head.orEmpty()
    val rows = block.rows.orEmpty()
    val cols = head.size
    if (cols == 0) return
    val shape = RoundedCornerShape(10.dp)
    val separator = AgentColors.separator
    val headerFill = AgentColors.fill()
    Box(modifier.horizontalScroll(rememberScrollState())) {
        TableLayout(cols, rows.size + 1, Modifier.clip(shape).border(0.5.dp, separator, shape)) {
            for (r in 0..rows.size) {
                for (c in 0 until cols) {
                    val header = r == 0
                    val runs = if (header) head[c] else rows[r - 1].getOrElse(c) { emptyList() }
                    val align = when (block.align?.getOrNull(c)) { "c" -> TextAlign.Center; "r" -> TextAlign.End; else -> TextAlign.Start }
                    Box(
                        Modifier.background(if (header) headerFill else Color.Transparent).border(0.25.dp, separator)
                            .padding(horizontal = 10.dp, vertical = 7.dp),
                        contentAlignment = when (align) { TextAlign.Center -> Alignment.TopCenter; TextAlign.End -> Alignment.TopEnd; else -> Alignment.TopStart },
                    ) {
                        InlineText(runs, style = bodyStyle.copy(fontSize = 15.sp, lineHeight = 20.sp, fontWeight = if (header) FontWeight.SemiBold else null), textAlign = align)
                    }
                }
            }
        }
    }
}

/** Columns at their natural width up to a readable limit (the header's 200, a cell's 240 points), rows at their tallest cell. */
@Composable
private fun TableLayout(cols: Int, rowCount: Int, modifier: Modifier, content: @Composable () -> Unit) {
    Layout(content, modifier) { cells, _ ->
        val widths = IntArray(cols)
        for ((i, cell) in cells.withIndex()) {
            val limit = (if (i < cols) 220.dp else 260.dp).roundToPx()
            widths[i % cols] = max(widths[i % cols], min(cell.maxIntrinsicWidth(Constraints.Infinity), limit))
        }
        val heights = IntArray(rowCount) { r -> (0 until cols).maxOf { c -> cells[r * cols + c].minIntrinsicHeight(widths[c]) } }
        val placed = cells.mapIndexed { i, cell -> cell.measure(Constraints.fixed(widths[i % cols], heights[i / cols])) }
        layout(widths.sum(), heights.sum()) {
            var y = 0
            for (r in 0 until rowCount) {
                var x = 0
                for (c in 0 until cols) {
                    placed[r * cols + c].place(x, y)
                    x += widths[c]
                }
                y += heights[r]
            }
        }
    }
}
