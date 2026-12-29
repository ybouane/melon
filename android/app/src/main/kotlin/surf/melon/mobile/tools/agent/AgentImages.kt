package surf.melon.mobile.tools.agent

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.Base64
import android.util.LruCache
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChanged
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import java.io.File
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import surf.melon.mobile.core.Host
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.core.tr

/** The conversation's pictures: Swift reads each once from the Space's computer; decoded here and kept a while. */
class AgentPictures(private val tabId: String, private val runId: String) {
    private val missing = mutableStateMapOf<String, Boolean>()
    private val loading = HashMap<String, Deferred<Bitmap?>>()

    fun cached(key: String): Bitmap? = cache.get("$tabId/$runId/$key")
    fun isMissing(key: String) = missing[key] == true

    suspend fun load(key: String): Bitmap? {
        cached(key)?.let { return it }
        val job = loading.getOrPut(key) {
            Host.scope.async {
                val data = Melon.call<PictureData>("agent.image", params("tabId" to tabId, "id" to key)).data
                withContext(Dispatchers.Default) { data?.let { decodePicture(Base64.decode(it, Base64.DEFAULT), 2048) } }
            }
        }
        val bitmap = runCatching { job.await() }.getOrNull()
        loading.remove(key)
        if (bitmap != null) { cache.put("$tabId/$runId/$key", bitmap); missing.remove(key) } else missing[key] = true
        return bitmap
    }

    private companion object {
        val cache = object : LruCache<String, Bitmap>(48 * 1024) {
            override fun sizeOf(key: String, value: Bitmap) = value.allocationByteCount / 1024
        }
    }
}

fun decodePicture(bytes: ByteArray, maxSide: Int): Bitmap? {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    var sample = 1
    while (maxOf(bounds.outWidth, bounds.outHeight) / (sample * 2) >= maxSide) sample *= 2
    return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample })
}

val LocalPictures = compositionLocalOf<AgentPictures?> { null }

/**
 * A row of thumbnails; a tap opens them full screen as one gallery. One that can't be read shows its name, or is left out
 * when the pictures were only guessed at ([hideMissing]: paths a reply names).
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun PictureStrip(refs: List<Picture>, height: Dp, modifier: Modifier = Modifier, trailing: Boolean = false, hideMissing: Boolean = false) {
    val store = LocalPictures.current ?: return
    var viewing by remember { mutableStateOf<Int?>(null) }
    val shown = refs.filter { !(hideMissing && store.isMissing(it.key)) }
    if (shown.isEmpty()) return
    LaunchedEffect(refs) { for (r in refs) store.load(r.key) }
    val open = { r: Picture -> viewing = refs.filter { store.cached(it.key) != null }.indexOfFirst { it.key == r.key }.coerceAtLeast(0) }
    if (trailing) {
        // A message's attachments sit under it, on the right (they wrap instead of scrolling).
        FlowRow(modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            shown.forEach { Thumbnail(store, it, height, open) }
        }
    } else {
        Row(modifier.height(height).horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            shown.forEach { Thumbnail(store, it, height, open) }
        }
    }
    viewing?.let { start ->
        ImageViewer(refs.mapNotNull { r -> store.cached(r.key)?.let { r.label to it } }, start) { viewing = null }
    }
}

@Composable
private fun Thumbnail(store: AgentPictures, ref: Picture, height: Dp, open: (Picture) -> Unit) {
    var bitmap by remember(ref.key) { mutableStateOf(store.cached(ref.key)) }
    LaunchedEffect(ref.key) { bitmap = store.load(ref.key) }
    val shape = RoundedCornerShape(12.dp)
    val b = bitmap
    when {
        b != null -> {
            val width = height * (b.width.toFloat() / b.height.coerceAtLeast(1)).coerceIn(0.75f, 1.6f)
            Image(
                remember(b) { b.asImageBitmap() }, tr("Image {label}", "label" to ref.label),
                Modifier.size(width, height).clip(shape).border(0.5.dp, MaterialTheme.colorScheme.onSurface.copy(alpha = 0.08f), shape).clickable { open(ref) },
                contentScale = ContentScale.Crop,
            )
        }
        store.isMissing(ref.key) -> Box(Modifier.height(height), contentAlignment = Alignment.CenterStart) {
            Row(Modifier.clip(CircleShape).background(AgentColors.fill()).padding(horizontal = 10.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                Icon(Icons.Outlined.Image, null, Modifier.size(14.dp), tint = AgentColors.secondary)
                Text(ref.label, style = MaterialTheme.typography.labelMedium, color = AgentColors.secondary)
            }
        }
        else -> Box(Modifier.size(height * 1.3f, height).clip(shape).background(AgentColors.fill()), contentAlignment = Alignment.Center) { Spinner(18.dp) }
    }
}

/** Images full screen: swipe through them, pinch or double-tap to zoom, share, Done to close. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ImageViewer(items: List<Pair<String, Bitmap>>, start: Int, onDone: () -> Unit) {
    if (items.isEmpty()) return
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    Dialog(onDone, DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        DialogBarIcons(dark = true)
        MaterialTheme(colorScheme = darkColorScheme(primary = Color(0xFF7AC74F))) {
            val pager = rememberPagerState(start.coerceIn(0, items.size - 1)) { items.size }
            var zoomed by remember { mutableStateOf(false) }
            Column(Modifier.fillMaxSize().background(Color.Black)) {
                TopAppBar(
                    title = { Text(items[pager.currentPage].first, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.titleMedium, color = Color.White) },
                    navigationIcon = { TextButton(onDone) { Text(tr("Done")) } },
                    actions = {
                        IconButton({ scope.launch { share(context, items[pager.currentPage]) } }) { Icon(Icons.Outlined.Share, tr("Share"), tint = Color.White) }
                    },
                    colors = TopAppBarDefaults.topAppBarColors(containerColor = Color.Black),
                )
                HorizontalPager(pager, Modifier.weight(1f), userScrollEnabled = !zoomed) { page ->
                    Zoomable(items[page].second) { zoomed = it }
                }
                if (items.size > 1) {
                    Row(Modifier.align(Alignment.CenterHorizontally).padding(16.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        repeat(items.size) { Box(Modifier.size(7.dp).clip(CircleShape).background(Color.White.copy(alpha = if (it == pager.currentPage) 1f else 0.35f))) }
                    }
                }
            }
        }
    }
}

@Composable
private fun Zoomable(bitmap: Bitmap, zoomed: (Boolean) -> Unit) {
    var scale by remember { mutableFloatStateOf(1f) }
    var offset by remember { mutableStateOf(Offset.Zero) }
    Image(
        remember(bitmap) { bitmap.asImageBitmap() }, tr("Image"),
        Modifier.fillMaxSize()
            .pointerInput(Unit) {
                detectTapGestures(onDoubleTap = {
                    if (scale > 1) { scale = 1f; offset = Offset.Zero } else scale = 2.5f
                    zoomed(scale > 1)
                })
            }
            .pointerInput(Unit) {
                // Pinch to zoom, drag while zoomed; one finger at rest scale is left to the pager.
                awaitEachGesture {
                    awaitFirstDown(requireUnconsumed = false)
                    do {
                        val event = awaitPointerEvent()
                        val fingers = event.changes.count { it.pressed }
                        if (fingers >= 2 || scale > 1) {
                            scale = (scale * event.calculateZoom()).coerceIn(1f, 6f)
                            offset = if (scale <= 1f) Offset.Zero else offset + event.calculatePan()
                            zoomed(scale > 1)
                            event.changes.forEach { if (it.positionChanged()) it.consume() }
                        }
                    } while (event.changes.any { it.pressed })
                }
            }
            .graphicsLayer { scaleX = scale; scaleY = scale; translationX = offset.x; translationY = offset.y },
        contentScale = ContentScale.Fit,
    )
}

/** Hands a picture to the share sheet (as a PNG in the cache). */
private suspend fun share(context: Context, item: Pair<String, Bitmap>) {
    val file = withContext(Dispatchers.IO) {
        val dir = File(context.cacheDir, "agent-share").apply { mkdirs() }
        File(dir, item.first.replace(Regex("[^A-Za-z0-9._-]"), "_").substringBeforeLast('.') + ".png").also { f ->
            f.outputStream().use { item.second.compress(Bitmap.CompressFormat.PNG, 100, it) }
        }
    }
    val uri = agentFileUri(context, file)
    val send = Intent(Intent.ACTION_SEND).setType("image/png").putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    send.clipData = android.content.ClipData.newRawUri(null, uri)
    Host.activity?.startActivity(Intent.createChooser(send, null))
}
