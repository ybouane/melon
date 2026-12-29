package surf.melon.mobile.tools.files

import surf.melon.mobile.browser.WebPages
import android.webkit.WebChromeClient
import android.content.Context
import android.annotation.SuppressLint
import android.graphics.Bitmap
import android.graphics.ImageDecoder
import android.graphics.drawable.Animatable
import android.graphics.drawable.Drawable
import android.graphics.pdf.PdfRenderer
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.util.Base64
import android.view.ViewGroup
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.ImageView
import androidx.annotation.OptIn
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.QuestionMark
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChanged
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.ui.PlayerView
import java.io.File
import java.io.IOException
import java.io.InterruptedIOException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import kotlin.math.max
import kotlin.math.min
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import surf.melon.mobile.core.Host
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.ui.drawnOnce
import surf.melon.mobile.core.tr

// How the phone shows a file that isn't edited: pictures, SVG, PDF, video and audio, and text too big to edit.

@Composable
private fun Loading() {
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
}

@Composable
private fun NoPreview() {
    Message(Icons.Outlined.QuestionMark, tr("No Preview"), tr("The phone can't show this kind of file. Save it to Files or share it to open it in another app."))
}

/** Pinch and double-tap to zoom, drag to move around while zoomed. */
@Composable
fun Zoomable(content: @Composable () -> Unit) {
    var scale by remember { mutableFloatStateOf(1f) }
    var offset by remember { mutableStateOf(Offset.Zero) }
    Box(
        Modifier.fillMaxSize().clipToBounds()
            .pointerInput(Unit) {
                detectTapGestures(onDoubleTap = { at ->
                    if (scale > 1f) { scale = 1f; offset = Offset.Zero } else {
                        scale = 3f
                        offset = Offset((size.width / 2f - at.x) * 2f, (size.height / 2f - at.y) * 2f)
                    }
                })
            }
            .pointerInput(Unit) {
                awaitEachGesture {
                    awaitFirstDown(requireUnconsumed = false)
                    do {
                        val event = awaitPointerEvent()
                        scale = (scale * event.calculateZoom()).coerceIn(1f, 8f)
                        val limit = Offset(size.width * (scale - 1) / 2, size.height * (scale - 1) / 2)
                        val moved = offset + event.calculatePan()
                        offset = Offset(moved.x.coerceIn(-limit.x, limit.x), moved.y.coerceIn(-limit.y, limit.y))
                        if (scale > 1f) event.changes.forEach { if (it.positionChanged()) it.consume() }
                    } while (event.changes.any { it.pressed })
                }
            },
    ) {
        Box(Modifier.fillMaxSize().graphicsLayer { scaleX = scale; scaleY = scale; translationX = offset.x; translationY = offset.y }) { content() }
    }
}

@Composable
fun ImagePreview(path: String) {
    val picture by produceState<Result<Drawable>?>(null, path) {
        value = withContext(Dispatchers.IO) {
            runCatching {
                ImageDecoder.decodeDrawable(ImageDecoder.createSource(File(path))) { decoder, info, _ ->
                    val largest = max(info.size.width, info.size.height)
                    if (largest > 4096) decoder.setTargetSampleSize((largest + 4095) / 4096)
                }
            }
        }
    }
    val result = picture ?: return Loading()
    val drawable = result.getOrNull() ?: return NoPreview()
    Zoomable {
        AndroidView(
            factory = { ImageView(it).apply { scaleType = ImageView.ScaleType.FIT_CENTER; contentDescription = tr("Image preview") } },
            modifier = Modifier.fillMaxSize(),
            update = {
                if (it.drawable !== drawable) {
                    it.setImageDrawable(drawable)
                    (drawable as? Animatable)?.start()
                }
            },
        )
    }
}

/** An SVG is drawn by the system web view with scripts off. */
@Composable
fun SvgPreview(path: String) {
    val page by produceState<String?>(null, path) {
        value = withContext(Dispatchers.IO) {
            val data = Base64.encodeToString(File(path).readBytes(), Base64.NO_WRAP)
            "<meta name=viewport content='width=device-width,initial-scale=1'><body style='margin:0;height:100vh;display:flex;align-items:center;justify-content:center'>" +
                "<img alt='Image preview' style='max-width:100%;max-height:100%' src='data:image/svg+xml;base64,$data'>"
        }
    }
    var crashed by remember(path) { mutableStateOf(false) }
    val html = page ?: return Loading()
    if (crashed) return NoPreview()
    AndroidView(
        factory = {
            WebView(it).apply {
                drawnOnce()
                webViewClient = object : WebViewClient() {
                    // Without this the app dies with the web view's renderer.
                    override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean { crashed = true; return true }
                }
                layoutParams = ViewGroup.LayoutParams(MATCH_PARENT, MATCH_PARENT)
                settings.javaScriptEnabled = false
                settings.allowFileAccess = false
                settings.allowContentAccess = false
                settings.blockNetworkLoads = true
                settings.builtInZoomControls = true
                settings.displayZoomControls = false
                setBackgroundColor(0)
            }
        },
        modifier = Modifier.fillMaxSize(),
        update = { if (it.tag != html) { it.tag = html; it.loadDataWithBaseURL(null, html, "text/html", "utf-8", null) } },
        onRelease = { it.destroy() },
    )
}

/** A PDF's pages, drawn by the system's renderer as they scroll into view. */
private class Pdf(path: String) {
    private val descriptor = ParcelFileDescriptor.open(File(path), ParcelFileDescriptor.MODE_READ_ONLY)
    private val renderer = try { PdfRenderer(descriptor) } catch (e: Exception) { descriptor.close(); throw e }
    private var closed = false
    val pages = renderer.pageCount
    val ratios: List<Float> = (0 until pages).map { i -> renderer.openPage(i).use { it.width.toFloat() / max(1, it.height) } }

    @Synchronized
    fun render(index: Int, width: Int): Bitmap? {
        if (closed) return null
        return renderer.openPage(index).use { page ->
            val bitmap = Bitmap.createBitmap(width, max(1, width * page.height / max(1, page.width)), Bitmap.Config.ARGB_8888)
            bitmap.eraseColor(android.graphics.Color.WHITE)
            page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
            bitmap
        }
    }

    @Synchronized
    fun close() {
        if (closed) return
        closed = true
        renderer.close()
        descriptor.close()
    }
}

@Composable
fun PdfPreview(path: String) {
    val opened by produceState<Result<Pdf>?>(null, path) { value = withContext(Dispatchers.IO) { runCatching { Pdf(path) } } }
    val result = opened ?: return Loading()
    val pdf = result.getOrNull() ?: return NoPreview()
    DisposableEffect(pdf) { onDispose { pdf.close() } }
    var zoom by remember { mutableFloatStateOf(1f) }
    BoxWithConstraints(
        Modifier.fillMaxSize().background(MaterialTheme.colorScheme.surfaceContainerHighest).pointerInput(Unit) {
            // Two fingers zoom; one keeps scrolling the pages.
            awaitEachGesture {
                awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                do {
                    val event = awaitPointerEvent(PointerEventPass.Initial)
                    if (event.changes.count { it.pressed } > 1) {
                        zoom = (zoom * event.calculateZoom()).coerceIn(1f, 4f)
                        event.changes.forEach { it.consume() }
                    }
                } while (event.changes.any { it.pressed })
            }
        }.semantics { contentDescription = tr("PDF preview, {pages} pages", "pages" to pdf.pages) },
    ) {
        val width = maxWidth * zoom
        val pixels = min(2400, constraints.maxWidth * if (zoom > 1.5f) 2 else 1)
        Box(Modifier.fillMaxSize().horizontalScroll(rememberScrollState())) {
            LazyColumn(Modifier.width(width).fillMaxSize(), contentPadding = PaddingValues(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                items(pdf.pages) { index ->
                    val bitmap by produceState<Bitmap?>(null, index, pixels) { value = withContext(Dispatchers.IO) { runCatching { pdf.render(index, pixels) }.getOrNull() } }
                    Box(Modifier.aspectRatio(pdf.ratios[index]).background(Color.White)) {
                        bitmap?.let { Image(it.asImageBitmap(), tr("Page {value}", "value" to index + 1), Modifier.fillMaxSize(), contentScale = ContentScale.FillWidth) }
                    }
                }
            }
        }
    }
}

/** A video or song read in pieces from the computer as it plays. */
@OptIn(UnstableApi::class)
private class RemoteDataSource(private val key: String, private val size: Long) : BaseDataSource(true) {
    private var uri: Uri? = null
    private var position = 0L
    private var remaining = 0L
    private var piece = ByteArray(0)
    private var used = 0
    private var open = false

    override fun open(dataSpec: DataSpec): Long {
        uri = dataSpec.uri
        position = dataSpec.position
        if (position > size) throw IOException(tr("Past the end of the file"))
        remaining = if (dataSpec.length != C.LENGTH_UNSET.toLong()) min(dataSpec.length, size - position) else size - position
        piece = ByteArray(0)
        used = 0
        transferInitializing(dataSpec)
        open = true
        transferStarted(dataSpec)
        return remaining
    }

    private fun fetch(): ByteArray {
        val answer = CompletableFuture<String>()
        Host.scope.launch {
            try {
                answer.complete(Melon.call<String>("files.file.range", params("key" to key, "offset" to position, "length" to min(remaining, 512 * 1024L))))
            } catch (e: Exception) {
                answer.completeExceptionally(e)
            }
        }
        return try {
            Base64.decode(answer.get(60, TimeUnit.SECONDS), Base64.DEFAULT)
        } catch (e: InterruptedException) {
            throw InterruptedIOException()
        } catch (e: Exception) {
            throw IOException(e.cause?.message ?: e.message, e)
        }
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        if (length == 0) return 0
        if (remaining == 0L) return C.RESULT_END_OF_INPUT
        if (used >= piece.size) {
            piece = fetch()
            used = 0
            if (piece.isEmpty()) throw IOException(tr("The computer sent nothing"))
        }
        val n = min(min(length, piece.size - used).toLong(), remaining).toInt()
        piece.copyInto(buffer, offset, used, used + n)
        used += n
        position += n
        remaining -= n
        bytesTransferred(n)
        return n
    }

    override fun getUri(): Uri? = uri

    override fun close() {
        uri = null
        piece = ByteArray(0)
        if (open) { open = false; transferEnded() }
    }
}

/**
 * [player]'s picture over the whole app, in the overlay a web page's full-screen video uses (system bars hidden; Back or
 * the button in the controls leaves). The video goes on playing in the file when it closes.
 */
private class FullScreenPlayer(context: Context, private val player: ExoPlayer) {
    private val view = PlayerView(context).apply {
        setShowNextButton(false)
        setShowPreviousButton(false)
        setBackgroundColor(android.graphics.Color.BLACK)
        contentDescription = tr("Full-screen video")
        setFullscreenButtonClickListener { full -> if (!full) close() }
        setFullscreenButtonState(true)
    }
    val shown get() = WebPages.fullScreen?.first === view

    fun open() {
        if (shown || WebPages.fullScreen != null) return
        view.setFullscreenButtonState(true)
        view.player = player
        WebPages.fullScreen = view to WebChromeClient.CustomViewCallback { view.player = null }
    }

    fun close() {
        if (!shown) return
        WebPages.fullScreen = null
        view.player = null
    }
}

/** The system's player, for the device's copy ([local]) or streamed from the computer ([key] and [size]). */
@OptIn(UnstableApi::class)
@SuppressLint("ClickableViewAccessibility")
@Composable
fun MediaPreview(key: String, name: String, local: String?, size: Long, audio: Boolean) {
    var failed by remember(local) { mutableStateOf(false) }
    if (failed) return NoPreview()
    val context = androidx.compose.ui.platform.LocalContext.current
    val player = remember(key, local) {
        ExoPlayer.Builder(context).build().apply {
            if (local != null) setMediaItem(MediaItem.fromUri(Uri.fromFile(File(local))))
            else setMediaSource(
                ProgressiveMediaSource.Factory(DataSource.Factory { RemoteDataSource(key, size) })
                    .createMediaSource(MediaItem.fromUri(Uri.Builder().scheme("melon-file").authority("stream").appendPath(name).build())),
            )
            addListener(object : Player.Listener {
                override fun onPlayerError(error: PlaybackException) {
                    // A format this phone can't play: copied over and offered to another app instead.
                    if (local == null) Melon.send("files.file.playbackFailed", params("key" to key)) else failed = true
                }
            })
            prepare()
        }
    }
    // A video plays as it opens, and goes full screen each time it is started (sound alone stays in the file).
    val fullScreen = remember(player) { FullScreenPlayer(context, player) }
    if (!audio) {
        DisposableEffect(player) {
            val listener = object : Player.Listener {
                override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
                    if (playWhenReady && reason == Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST) fullScreen.open()
                }
            }
            player.addListener(listener)
            player.playWhenReady = true
            onDispose { player.removeListener(listener) }
        }
    }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    DisposableEffect(player, lifecycle) {
        val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_STOP) player.pause() }
        lifecycle.addObserver(observer)
        onDispose {
            lifecycle.removeObserver(observer)
            fullScreen.close()
            player.release()
        }
    }
    AndroidView(
        factory = {
            PlayerView(it).apply {
                setShowNextButton(false)
                setShowPreviousButton(false)
                if (audio) { controllerShowTimeoutMs = 0; controllerHideOnTouch = false; showController() }
                else setFullscreenButtonClickListener { full -> if (full) { fullScreen.open(); setFullscreenButtonState(false) } }
                contentDescription = if (audio) tr("Audio player") else tr("Video player")
            }
        },
        modifier = Modifier.fillMaxSize().background(Color.Black),
        // One picture at a time: the player in the file lets go while the full-screen one has it.
        update = { it.player = if (fullScreen.shown) null else player },
        onRelease = { it.player = null },
    )
}

/** Text too big to edit, read only: its first part, a line at a time. */
@Composable
fun TextPreview(path: String) {
    val lines by produceState<List<String>?>(null, path) {
        value = withContext(Dispatchers.IO) {
            val limit = 4 * 1024 * 1024
            val file = File(path)
            val bytes = file.inputStream().use { input ->
                val buffer = ByteArray(min(file.length(), limit.toLong()).toInt())
                var n = 0
                while (n < buffer.size) {
                    val got = input.read(buffer, n, buffer.size - n)
                    if (got < 0) break
                    n += got
                }
                String(buffer, 0, n)
            }
            val all = bytes.lineSequence().map { it.take(4000) }.toList()
            if (file.length() > limit) all + tr("… (the rest isn't shown; save or share the file to see it all)") else all
        }
    }
    val shown = lines ?: return Loading()
    SelectionContainer {
        Box(Modifier.fillMaxSize().horizontalScroll(rememberScrollState())) {
            LazyColumn(Modifier.width(1600.dp).fillMaxSize().padding(horizontal = 12.dp)) {
                items(shown) { Text(it.ifEmpty { " " }, fontFamily = FontFamily.Monospace, fontSize = 13.sp, softWrap = false) }
            }
        }
    }
}
