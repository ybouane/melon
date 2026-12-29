package surf.melon.mobile.tools.files

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.Base64
import android.util.LruCache
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.CheckBox
import androidx.compose.material.icons.outlined.CheckBoxOutlineBlank
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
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
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlin.math.max
import kotlin.math.min
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import okhttp3.OkHttpClient
import okhttp3.Request
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.core.tr
import surf.melon.mobile.ui.LeftToRight

// A Markdown file read as a document (iOS's MarkdownPreview). Swift parses it, as for the iPhone; this draws the blocks.

@Serializable
data class MdSpan(val t: String, val b: Boolean? = null, val i: Boolean? = null, val c: Boolean? = null, val s: Boolean? = null, val l: String? = null)

@Serializable
data class MdPicture(val alt: String, val src: String)

@Serializable
data class DocBlock(
    val type: String,
    val level: Int = 0,
    val runs: List<MdSpan>? = null,
    val text: String = "",
    val marker: String = "",
    val done: Boolean = false,
    val images: List<MdPicture>? = null,
    val blocks: List<DocBlock>? = null,
    val language: String = "",
    val tokens: List<Int>? = null,
    val header: List<List<MdSpan>>? = null,
    val align: List<String>? = null,
    val rows: List<List<List<MdSpan>>>? = null,
)

@Composable
private fun styled(runs: List<MdSpan>?): AnnotatedString {
    val accent = MaterialTheme.colorScheme.primary
    val codeFill = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.08f)
    return remember(runs, accent, codeFill) {
        buildAnnotatedString {
            for (r in runs.orEmpty()) {
                val style = SpanStyle(
                    fontWeight = if (r.b == true) FontWeight.Bold else null, fontStyle = if (r.i == true) FontStyle.Italic else null,
                    textDecoration = if (r.s == true) TextDecoration.LineThrough else null,
                    fontFamily = if (r.c == true) FontFamily.Monospace else null,
                    background = if (r.c == true) codeFill else Color.Unspecified,
                )
                val url = r.l
                if (url != null && (url.startsWith("http://") || url.startsWith("https://") || url.startsWith("mailto:"))) {
                    val link = LinkAnnotation.Clickable(url, TextLinkStyles(SpanStyle(color = accent))) { Melon.send("app.openURL", params("url" to url)) }
                    withLink(link) { withStyle(style) { append(r.t) } }
                } else {
                    withStyle(style) { append(r.t) }
                }
            }
        }
    }
}

private val body = TextStyle(fontSize = 16.sp, lineHeight = 23.sp)

private fun gap(a: DocBlock, b: DocBlock): Int = when {
    b.type == "heading" -> 22
    a.type == "heading" -> 10
    a.type == "item" && b.type == "item" -> 6
    else -> 14
}

/** The rendered document of [source], or of the file as saved when [source] is null. */
@Composable
fun MarkdownPreview(key: String, path: String, contentID: Int, source: String?) {
    val blocks by produceState<List<DocBlock>?>(null, key, contentID, source) {
        value = runCatching { Melon.call<List<DocBlock>>("files.file.markdown", params("key" to key, "text" to source)) }.getOrDefault(emptyList())
    }
    val shown = blocks ?: return
    SelectionContainer {
        Box(Modifier.fillMaxSize().semantics { contentDescription = tr("Markdown preview") }, contentAlignment = Alignment.TopCenter) {
            LazyColumn(Modifier.widthIn(max = 760.dp).fillMaxSize(), contentPadding = PaddingValues(start = 20.dp, end = 20.dp, top = 16.dp, bottom = 40.dp)) {
                if (shown.isEmpty()) item {
                    Text(
                        tr("This file is empty."), Modifier.fillMaxWidth().padding(top = 40.dp),
                        color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center,
                    )
                }
                itemsIndexed(shown) { i, b -> Block(b, key, path, Modifier.padding(top = if (i == 0) 0.dp else gap(shown[i - 1], b).dp)) }
            }
        }
    }
}

@Composable
private fun Block(block: DocBlock, key: String, path: String, modifier: Modifier) {
    val scheme = MaterialTheme.colorScheme
    when (block.type) {
        "heading" -> Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            val style = when (block.level) {
                1 -> TextStyle(fontSize = 30.sp, lineHeight = 37.sp, fontWeight = FontWeight.Bold)
                2 -> TextStyle(fontSize = 22.sp, lineHeight = 28.sp, fontWeight = FontWeight.Bold)
                3 -> TextStyle(fontSize = 20.sp, lineHeight = 26.sp, fontWeight = FontWeight.SemiBold)
                4 -> body.copy(fontSize = 17.sp, fontWeight = FontWeight.SemiBold)
                else -> body.copy(fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
            }
            Text(styled(block.runs), Modifier.semantics { heading() }, style = style)
            if (block.level <= 2) HorizontalDivider(color = scheme.outlineVariant)
        }
        "paragraph" -> block.images?.let { pictures ->
            Column(modifier, verticalArrangement = Arrangement.spacedBy(10.dp)) { pictures.forEach { Picture(it, key, path) } }
        } ?: Text(styled(block.runs), modifier, style = body)
        "item" -> Row(modifier.padding(start = (block.level * 20).dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            when (block.marker) {
                "task" -> Icon(
                    if (block.done) Icons.Outlined.CheckBox else Icons.Outlined.CheckBoxOutlineBlank, if (block.done) tr("Done") else tr("To do"),
                    Modifier.padding(top = 2.dp).size(19.dp), tint = if (block.done) scheme.primary else scheme.onSurfaceVariant,
                )
                "ordered" -> Text(block.language, Modifier.widthIn(min = 18.dp), style = body, color = scheme.onSurfaceVariant, textAlign = TextAlign.End)
                else -> Text(
                    if (block.level == 0) "•" else if (block.level == 1) "◦" else "▪",
                    Modifier.widthIn(min = 12.dp), style = body, color = scheme.onSurfaceVariant, textAlign = TextAlign.Center,
                )
            }
            Text(styled(block.runs), Modifier.weight(1f), style = body)
        }
        "quote" -> Row(modifier.height(IntrinsicSize.Min)) {
            Box(Modifier.width(3.dp).fillMaxHeight().clip(CircleShape).background(scheme.onSurfaceVariant.copy(alpha = 0.45f)))
            CompositionLocalProvider(LocalContentColor provides scheme.onSurfaceVariant) {
                Column(Modifier.padding(start = 10.dp)) {
                    val inner = block.blocks.orEmpty()
                    inner.forEachIndexed { i, b -> Block(b, key, path, Modifier.padding(top = if (i == 0) 0.dp else gap(inner[i - 1], b).dp)) }
                }
            }
        }
        "code" -> CodeBlock(block, modifier)
        "table" -> Table(block, modifier)
        "rule" -> HorizontalDivider(modifier.padding(vertical = 4.dp), color = scheme.outlineVariant)
    }
}

@Composable
private fun CodeBlock(block: DocBlock, modifier: Modifier) {
    LeftToRight {
        val context = LocalContext.current
        val scheme = MaterialTheme.colorScheme
        var copied by remember { mutableStateOf(false) }
        LaunchedEffect(copied) { if (copied) { delay(1500); copied = false } }
        val colors = editorColors()
        val text = remember(block, colors) {
            AnnotatedString.Builder(block.text).apply {
                val tokens = block.tokens.orEmpty()
                var i = 0
                while (colors != null && i + 2 < tokens.size) {
                    val start = tokens[i]
                    val end = start + tokens[i + 1]
                    val color = colors.syntax.getOrNull(tokens[i + 2])
                    if (color != null && start >= 0 && end <= block.text.length) addStyle(SpanStyle(color = Color(color)), start, end)
                    i += 3
                }
            }.toAnnotatedString()
        }
        val shape = RoundedCornerShape(12.dp)
        Column(modifier.fillMaxWidth().clip(shape).background(scheme.onSurface.copy(alpha = 0.05f)).border(0.5.dp, scheme.outlineVariant, shape)) {
            Row(Modifier.fillMaxWidth().padding(start = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(block.language, Modifier.weight(1f), style = MaterialTheme.typography.labelMedium, color = scheme.onSurfaceVariant)
                IconButton(
                    onClick = {
                        context.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("Melon", block.text))
                        copied = true
                    },
                    Modifier.size(36.dp),
                ) { Icon(if (copied) Icons.Outlined.Check else Icons.Outlined.ContentCopy, if (copied) tr("Copied") else tr("Copy code"), Modifier.size(16.dp), tint = scheme.onSurfaceVariant) }
            }
            HorizontalDivider(thickness = 0.5.dp, color = scheme.outlineVariant)
            Box(Modifier.horizontalScroll(rememberScrollState())) {
                Text(text, Modifier.padding(horizontal = 12.dp, vertical = 10.dp), style = TextStyle(fontFamily = FontFamily.Monospace, fontSize = 13.sp, lineHeight = 18.sp), softWrap = false)
            }
        }
    }
}

/** A bold header row, hairlines between cells, cells that wrap past a readable width, scrolling sideways. */
@Composable
private fun Table(block: DocBlock, modifier: Modifier) {
    val header = block.header.orEmpty()
    val rows = block.rows.orEmpty()
    val columns = header.size
    if (columns == 0) return
    val scheme = MaterialTheme.colorScheme
    val count = rows.size + 1
    Box(modifier.horizontalScroll(rememberScrollState())) {
        Layout(
            content = {
                for (r in 0 until count) for (c in 0 until columns) {
                    val top = r == 0
                    val align = when (block.align?.getOrNull(c)) { "center" -> TextAlign.Center; "end" -> TextAlign.End; else -> TextAlign.Start }
                    Box(
                        Modifier.background(if (top) scheme.onSurface.copy(alpha = 0.06f) else Color.Transparent)
                            .border(0.5.dp, scheme.outlineVariant).padding(horizontal = 10.dp, vertical = 7.dp),
                        contentAlignment = when (align) { TextAlign.Center -> Alignment.TopCenter; TextAlign.End -> Alignment.TopEnd; else -> Alignment.TopStart },
                    ) {
                        Text(
                            styled(if (top) header[c] else rows[r - 1].getOrNull(c)), textAlign = align,
                            style = TextStyle(fontSize = 15.sp, lineHeight = 20.sp, fontWeight = if (top) FontWeight.SemiBold else null),
                        )
                    }
                }
            },
        ) { cells, _ ->
            val widths = IntArray(columns)
            cells.forEachIndexed { i, cell -> widths[i % columns] = max(widths[i % columns], min(cell.maxIntrinsicWidth(Constraints.Infinity), 260.dp.roundToPx())) }
            val heights = IntArray(count) { r -> (0 until columns).maxOf { c -> cells[r * columns + c].minIntrinsicHeight(widths[c]) } }
            val placed = cells.mapIndexed { i, cell -> cell.measure(Constraints.fixed(widths[i % columns], heights[i / columns])) }
            layout(widths.sum(), heights.sum()) {
                var y = 0
                for (r in 0 until count) {
                    var x = 0
                    for (c in 0 until columns) { placed[r * columns + c].place(x, y); x += widths[c] }
                    y += heights[r]
                }
            }
        }
    }
}

private val pictures = object : LruCache<String, Bitmap>(32 * 1024) { override fun sizeOf(key: String, value: Bitmap) = value.byteCount / 1024 }
private val web by lazy { OkHttpClient() }

private fun decode(bytes: ByteArray): Bitmap? {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    var sample = 1
    while (max(bounds.outWidth, bounds.outHeight) / sample > 2048) sample *= 2
    return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample })
}

/** One picture of a Markdown file, at most its own width; a broken or missing one says so in its alt text. */
@Composable
private fun Picture(picture: MdPicture, key: String, path: String) {
    val folder = path.substringBeforeLast('/', "")
    val id = "$key|$folder|${picture.src}"
    val image by produceState<Result<Bitmap>?>(pictures.get(id)?.let { Result.success(it) }, id) {
        if (value != null) return@produceState
        value = runCatching {
            val bytes = if (picture.src.startsWith("http://") || picture.src.startsWith("https://")) {
                withContext(Dispatchers.IO) {
                    web.newCall(Request.Builder().url(picture.src).build()).execute().use { response ->
                        check(response.isSuccessful && response.body.contentLength() <= 20 * 1024 * 1024)
                        response.body.bytes()
                    }
                }
            } else {
                Base64.decode(Melon.call<String>("files.file.picture", params("key" to key, "src" to picture.src)), Base64.DEFAULT)
            }
            withContext(Dispatchers.Default) { decode(bytes)!! }.also { pictures.put(id, it) }
        }
    }
    val result = image
    val bitmap = result?.getOrNull()
    val label = picture.alt.ifEmpty { picture.src.substringAfterLast('/') }
    when {
        bitmap != null -> {
            val own = with(LocalDensity.current) { bitmap.width.toDp() * density }
            Image(
                bitmap.asImageBitmap(), picture.alt.ifEmpty { tr("Picture") },
                Modifier.widthIn(max = own).fillMaxWidth().clip(RoundedCornerShape(6.dp)), contentScale = ContentScale.FillWidth,
            )
        }
        result != null -> Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(Icons.Outlined.Image, null, Modifier.size(16.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
            Text(label, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        else -> Box(
            Modifier.fillMaxWidth().height(120.dp).clip(RoundedCornerShape(6.dp)).background(MaterialTheme.colorScheme.surfaceContainerHighest),
            contentAlignment = Alignment.Center,
        ) { CircularProgressIndicator(Modifier.size(24.dp)) }
    }
}
