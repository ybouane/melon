package surf.melon.mobile.settings

import android.Manifest
import android.util.Log
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.ReaderException
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import java.util.concurrent.Executors
import surf.melon.mobile.core.tr

/** The camera looking for a QR code (CameraX frames read by ZXing). Each new code is reported once. */
@Composable
internal fun QrScanner(modifier: Modifier, denied: () -> Unit, found: (String) -> Unit) {
    val context = LocalContext.current
    val owner = LocalLifecycleOwner.current
    val report by rememberUpdatedState(found)
    val refused by rememberUpdatedState(denied)
    var allowed by remember { mutableStateOf(Permissions.granted(context, Manifest.permission.CAMERA)) }
    val preview = remember { PreviewView(context).apply { implementationMode = PreviewView.ImplementationMode.COMPATIBLE } }

    LaunchedEffect(Unit) {
        if (!allowed) {
            allowed = Permissions.request(Manifest.permission.CAMERA)
            if (!allowed) refused()
        }
    }
    DisposableEffect(allowed) {
        if (!allowed) return@DisposableEffect onDispose {}
        val frames = Executors.newSingleThreadExecutor()
        val future = ProcessCameraProvider.getInstance(context)
        var closed = false
        var bound: Pair<ProcessCameraProvider, Array<androidx.camera.core.UseCase>>? = null
        future.addListener({
            if (closed) return@addListener
            try {
                val provider = future.get()
                val view = Preview.Builder().build().also { it.surfaceProvider = preview.surfaceProvider }
                val analysis = ImageAnalysis.Builder().setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST).build()
                var last: String? = null
                analysis.setAnalyzer(frames) { image ->
                    val code = image.use(::decode)
                    if (code != null && code != last) {
                        last = code
                        context.mainExecutor.execute { if (!closed) report(code) }
                    }
                }
                val selector = if (provider.hasCamera(CameraSelector.DEFAULT_BACK_CAMERA)) CameraSelector.DEFAULT_BACK_CAMERA
                else CameraSelector.DEFAULT_FRONT_CAMERA
                provider.bindToLifecycle(owner, selector, view, analysis)
                bound = provider to arrayOf(view, analysis)
            } catch (e: Exception) {
                Log.w("Melon", "camera: ${e.message}")
            }
        }, context.mainExecutor)
        onDispose {
            closed = true
            bound?.let { (provider, uses) -> provider.unbind(*uses) }
            frames.shutdown()
        }
    }
    Box(modifier.background(Color.Black).semantics { contentDescription = tr("Camera viewfinder for the pairing code") }) {
        if (allowed) AndroidView({ preview }, Modifier.fillMaxSize())
    }
}

/** A QR code in the frame's brightness plane (which way up doesn't matter to a QR code). */
private fun decode(image: ImageProxy): String? {
    val plane = image.planes[0]
    val buffer = plane.buffer
    val data = ByteArray(buffer.remaining()).also { buffer.get(it) }
    val stride = plane.rowStride
    // The last row may be shorter than the stride.
    val source = PlanarYUVLuminanceSource(data.copyOf(stride * image.height), stride, image.height, 0, 0, image.width, image.height, false)
    val hints = mapOf(DecodeHintType.TRY_HARDER to true, DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE))
    return try {
        QRCodeReader().decode(BinaryBitmap(HybridBinarizer(source)), hints).text
    } catch (_: ReaderException) {
        null
    }
}
