package surf.melon.mobile.browser

import android.Manifest
import android.net.Uri
import android.webkit.MimeTypeMap
import android.webkit.ValueCallback
import android.webkit.WebChromeClient.FileChooserParams
import androidx.activity.ComponentActivity
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContract
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.FolderOpen
import androidx.compose.material.icons.outlined.PhotoCamera
import androidx.compose.material.icons.outlined.PhotoLibrary
import androidx.compose.material.icons.outlined.Videocam
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.ListItem
import androidx.compose.material3.ListItemDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import java.io.File
import kotlinx.coroutines.launch
import surf.melon.mobile.core.Host
import surf.melon.mobile.settings.Permissions
import surf.melon.mobile.ui.ModalBottomSheet
import surf.melon.mobile.core.tr

/** A page's file field, offered the ways iOS offers it: the photo library, the camera, or a file. */
object Uploads {
    class Choice(val images: Boolean, val videos: Boolean, val types: Array<String>, val multiple: Boolean)

    /** The menu on screen, if any. */
    var choice by mutableStateOf<Choice?>(null)
        private set

    private var callback: ValueCallback<Array<Uri>>? = null
    private var next = 0

    fun choose(result: ValueCallback<Array<Uri>>, params: FileChooserParams) {
        answer(null)
        callback = result
        val types = params.acceptTypes.orEmpty().flatMap { it.split(',') }.map { it.trim() }.filter { it.isNotEmpty() }
            .mapNotNull { if (it.startsWith(".")) MimeTypeMap.getSingleton().getMimeTypeFromExtension(it.drop(1).lowercase()) else it }
            .distinct()
        val images = types.isEmpty() || types.any { it.startsWith("image/") }
        val videos = types.isEmpty() || types.any { it.startsWith("video/") }
        val request = Choice(images, videos, if (types.isEmpty()) arrayOf("*/*") else types.toTypedArray(), params.mode == FileChooserParams.MODE_OPEN_MULTIPLE)
        when {
            // `capture` asks for the camera itself.
            params.isCaptureEnabled && images -> camera(video = false)
            params.isCaptureEnabled && videos -> camera(video = true)
            !images && !videos -> files(request)
            else -> choice = request
        }
    }

    private fun answer(uris: List<Uri>?) {
        choice = null
        callback?.onReceiveValue(uris?.takeIf { it.isNotEmpty() }?.toTypedArray())
        callback = null
    }

    fun cancel() = answer(null)

    private fun <I, O> launch(contract: ActivityResultContract<I, O>, input: I, result: (O) -> Unit) {
        choice = null
        val activity = Host.activity as? ComponentActivity ?: return answer(null)
        var launcher: androidx.activity.result.ActivityResultLauncher<I>? = null
        launcher = activity.activityResultRegistry.register("melon.upload.${next++}", contract) {
            launcher?.unregister()
            result(it)
        }
        runCatching { launcher.launch(input) }.onFailure { answer(null) }
    }

    fun photos(request: Choice) {
        val only = when {
            request.images && !request.videos -> ActivityResultContracts.PickVisualMedia.ImageOnly
            request.videos && !request.images -> ActivityResultContracts.PickVisualMedia.VideoOnly
            else -> ActivityResultContracts.PickVisualMedia.ImageAndVideo
        }
        if (request.multiple) {
            launch(ActivityResultContracts.PickMultipleVisualMedia(), PickVisualMediaRequest(only)) { answer(it) }
        } else {
            launch(ActivityResultContracts.PickVisualMedia(), PickVisualMediaRequest(only)) { answer(listOfNotNull(it)) }
        }
    }

    fun files(request: Choice) {
        if (request.multiple) {
            launch(ActivityResultContracts.OpenMultipleDocuments(), request.types) { answer(it) }
        } else {
            launch(ActivityResultContracts.OpenDocument(), request.types) { answer(listOfNotNull(it)) }
        }
    }

    fun camera(video: Boolean) {
        choice = null
        Host.scope.launch {
            // The app declares the camera (pairing codes), so Android wants it granted even to open the camera app.
            if (!Permissions.request(Manifest.permission.CAMERA)) return@launch answer(null)
            val folder = File(Host.context.cacheDir, "captures").apply { mkdirs() }
            // Yesterday's captures have long been uploaded.
            folder.listFiles()?.filter { System.currentTimeMillis() - it.lastModified() > 86_400_000 }?.forEach { it.delete() }
            val file = File(folder, "${if (video) "video" else "photo"}-${System.currentTimeMillis()}.${if (video) "mp4" else "jpg"}")
            val uri = browserFileUri(file)
            if (video) {
                launch(ActivityResultContracts.CaptureVideo(), uri) { answer(if (file.length() > 0) listOf(uri) else null) }
            } else {
                launch(ActivityResultContracts.TakePicture(), uri) { ok -> answer(if (ok || file.length() > 0) listOf(uri) else null) }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun UploadMenu() {
    val request = Uploads.choice ?: return
    ModalBottomSheet(onDismissRequest = Uploads::cancel) {
        Column(Modifier.navigationBarsPadding()) {
            UploadRow(Icons.Outlined.PhotoLibrary, tr("Photo Library")) { Uploads.photos(request) }
            if (request.images) UploadRow(Icons.Outlined.PhotoCamera, tr("Take Photo")) { Uploads.camera(video = false) }
            if (request.videos) UploadRow(Icons.Outlined.Videocam, tr("Take Video")) { Uploads.camera(video = true) }
            UploadRow(Icons.Outlined.FolderOpen, tr("Choose File")) { Uploads.files(request) }
        }
    }
}

@Composable
private fun UploadRow(icon: ImageVector, title: String, onClick: () -> Unit) {
    ListItem(
        headlineContent = { Text(title) },
        leadingContent = { Icon(icon, null) },
        colors = ListItemDefaults.colors(containerColor = Color.Transparent),
        modifier = Modifier.clickable(onClick = onClick),
    )
}
