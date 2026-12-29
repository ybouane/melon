package surf.melon.mobile.browser

import android.content.Context
import android.graphics.BitmapFactory
import android.util.LruCache
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.FormatSize
import androidx.compose.material.icons.outlined.TextDecrease
import androidx.compose.material.icons.outlined.TextIncrease
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import okhttp3.OkHttpClient
import okhttp3.Request
import surf.melon.mobile.core.AppState
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.ui.DropdownMenu
import surf.melon.mobile.core.tr

@Serializable private data class ReaderBlock(val type: String, val text: String, val level: Int? = null, val alt: String? = null)
@Serializable private data class Article(val title: String, val byline: String? = null, val site: String? = null, val blocks: List<ReaderBlock>)
@Serializable private data class ReaderState(val article: Article? = null)

/** The page on screen, as the sheets over it see it. */
@Composable
internal fun currentPageState(app: AppState): PageState? {
    val route = app.route?.takeIf { it.kind == "web" } ?: return null
    val ref = route.ref ?: return null
    return Melon.topic<PageState?>("web.page", params("kind" to ref.kind, "id" to ref.id))
}

private class Loaded(val article: Article?)

@Composable
fun ReaderSheet(app: AppState) {
    val context = LocalContext.current
    val prefs = remember { context.getSharedPreferences("reader", Context.MODE_PRIVATE) }
    var scale by remember { mutableFloatStateOf(prefs.getFloat("fontScale", 1f)) }
    var serif by remember { mutableStateOf(prefs.getBoolean("serif", true)) }
    var menu by remember { mutableStateOf(false) }
    val key = currentPageState(app)?.key
    val loaded by produceState<Loaded?>(null, key) {
        if (key != null) value = Loaded(runCatching { Melon.call<ReaderState>("web.reader", params("key" to key)).article }.getOrNull())
    }
    fun resize(by: Float) {
        scale = (scale + by).coerceIn(0.8f, 1.8f)
        prefs.edit().putFloat("fontScale", scale).apply()
    }
    Column(Modifier.fillMaxSize().navigationBarsPadding()) {
        SheetTitle(loaded?.article?.site ?: tr("Reader")) {
            Box {
                IconButton(onClick = { menu = true }) { Icon(Icons.Outlined.FormatSize, tr("Text options")) }
                DropdownMenu(menu, { menu = false }) {
                    DropdownMenuItem(text = { Text(tr("Larger Text")) }, leadingIcon = { Icon(Icons.Outlined.TextIncrease, null) }, onClick = { resize(0.1f) })
                    DropdownMenuItem(text = { Text(tr("Smaller Text")) }, leadingIcon = { Icon(Icons.Outlined.TextDecrease, null) }, onClick = { resize(-0.1f) })
                    DropdownMenuItem(
                        text = { Text(tr("Serif")) },
                        leadingIcon = { if (serif) Icon(Icons.Outlined.Check, "On") },
                        onClick = {
                            serif = !serif
                            prefs.edit().putBoolean("serif", serif).apply()
                        },
                    )
                }
            }
        }
        val article = loaded?.article
        when {
            loaded == null -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
            article == null -> Column(
                Modifier.fillMaxSize().padding(32.dp), verticalArrangement = Arrangement.spacedBy(10.dp, Alignment.CenterVertically),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Icon(Icons.Outlined.Description, null, Modifier.size(48.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                Text(tr("Reader Unavailable"), style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold)
                Text(tr("Melon couldn't find an article on this page."), color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
            }
            else -> Box(Modifier.fillMaxSize().verticalScroll(rememberScrollState()), contentAlignment = Alignment.TopCenter) {
                ArticleText(article, scale, if (serif) FontFamily.Serif else FontFamily.Default)
            }
        }
    }
}

@Composable
private fun ArticleText(article: Article, scale: Float, family: FontFamily) {
    val body = TextStyle(fontSize = (18 * scale).sp, lineHeight = (27 * scale).sp, fontFamily = family, color = MaterialTheme.colorScheme.onSurface)
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    SelectionContainer {
        Column(
            Modifier.widthIn(max = 680.dp).fillMaxWidth().padding(horizontal = 22.dp, vertical = 20.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Text(article.title, style = body.copy(fontSize = (28 * scale).sp, lineHeight = (34 * scale).sp, fontWeight = FontWeight.Bold))
            article.byline?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = muted) }
            HorizontalDivider(Modifier.padding(vertical = 4.dp))
            article.blocks.forEach { block ->
                when (block.type) {
                    "heading" -> {
                        val size = if ((block.level ?: 2) <= 2) 22 else 19
                        Text(
                            block.text, Modifier.padding(top = 6.dp).semantics { heading() },
                            style = body.copy(fontSize = (size * scale).sp, fontWeight = FontWeight.SemiBold),
                        )
                    }
                    "quote" -> Row(horizontalArrangement = Arrangement.spacedBy(11.dp)) {
                        val height = remember { mutableFloatStateOf(0f) }
                        Box(
                            Modifier.padding(top = 3.dp).size(3.dp, height.floatValue.dp)
                                .background(MaterialTheme.colorScheme.primary, CircleShape),
                        )
                        val density = androidx.compose.ui.platform.LocalDensity.current.density
                        Text(block.text, style = body.copy(fontStyle = FontStyle.Italic, color = muted), onTextLayout = { height.floatValue = it.size.height / density - 6 })
                    }
                    "item" -> Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("•", style = body)
                        Text(block.text, style = body)
                    }
                    "code" -> Box(
                        Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(MaterialTheme.colorScheme.onSurface.copy(alpha = 0.07f))
                            .horizontalScroll(rememberScrollState()),
                    ) {
                        Text(block.text, Modifier.padding(12.dp), fontFamily = FontFamily.Monospace, fontSize = (14 * scale).sp)
                    }
                    "image" -> ArticleImage(block.text, block.alt?.ifEmpty { null } ?: tr("Image"))
                    else -> Text(block.text, style = body)
                }
            }
        }
    }
}

private val pictures = LruCache<String, ImageBitmap>(16)
private val client by lazy { OkHttpClient() }

private fun fetchPicture(url: String): ImageBitmap? = runCatching {
    client.newCall(Request.Builder().url(url).build()).execute().use { response ->
        if (!response.isSuccessful) return null
        val data = response.body.bytes()
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(data, 0, data.size, bounds)
        val options = BitmapFactory.Options().apply { inSampleSize = maxOf(1, Integer.highestOneBit(maxOf(bounds.outWidth, 1) / 1080)) }
        BitmapFactory.decodeByteArray(data, 0, data.size, options)?.asImageBitmap()
    }
}.getOrNull()

@Composable
private fun ArticleImage(url: String, description: String) {
    val image by produceState(pictures.get(url), url) {
        if (value == null) value = withContext(Dispatchers.IO) { fetchPicture(url) }?.also { pictures.put(url, it) }
    }
    val shape = Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp))
    image?.let { Image(it, description, shape, contentScale = ContentScale.FillWidth) }
        ?: Box(shape.height(160.dp).background(MaterialTheme.colorScheme.onSurface.copy(alpha = 0.07f)))
}
