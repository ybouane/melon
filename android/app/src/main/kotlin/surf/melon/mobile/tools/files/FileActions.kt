package surf.melon.mobile.tools.files

import android.Manifest
import android.content.ClipData
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import java.io.File
import java.util.UUID
import kotlin.coroutines.resume
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.jsonPrimitive
import surf.melon.mobile.core.Host
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.ui.Glass
import surf.melon.mobile.ui.GlassSurface
import surf.melon.mobile.ui.IndeterminateBar
import surf.melon.mobile.core.tr

// Saving, sharing and uploading a Space's files, with one progress card while bytes move (iOS's FileActions and its
// presenter): Swift does the transfers, this shows them and hands files to Android.

@Serializable
data class TransferState(val title: String, val fraction: Double, val indeterminate: Boolean = false, val detail: String)

@Serializable
data class Handoff(val path: String, val name: String)

@Serializable
data class ActionsState(val transfer: TransferState? = null, val message: String? = null, val export: Handoff? = null, val share: Handoff? = null)

/** Its own class, so it can't collide with another feature's provider in the manifest. */
class FilesProvider : FileProvider()

fun mimeOf(name: String): String =
    MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase()) ?: "application/octet-stream"

private fun uriFor(context: Context, file: File): Uri = FileProvider.getUriForFile(context, "${context.packageName}.files", file)

private fun send(context: Context, file: File) {
    val uri = uriFor(context, file)
    val intent = Intent(Intent.ACTION_SEND).setType(mimeOf(file.name)).putExtra(Intent.EXTRA_STREAM, uri)
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    intent.clipData = ClipData.newRawUri(file.name, uri)
    context.startActivity(Intent.createChooser(intent, file.name).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
}

/** Android's stand-in for Quick Look: another app shows what this one can't. */
fun openWith(context: Context, path: String) {
    val file = File(path)
    val intent = Intent(Intent.ACTION_VIEW).setDataAndType(uriFor(context, file), mimeOf(file.name))
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    runCatching { context.startActivity(Intent.createChooser(intent, tr("Open With")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
}

private class CreateFile : ActivityResultContracts.CreateDocument("application/octet-stream") {
    override fun createIntent(context: Context, input: String): Intent = super.createIntent(context, input).setType(mimeOf(input))
}

/** The progress card, the Save to Files and Share pickers, and errors of the [owner]'s actions. */
@Composable
fun ActionsLayer(owner: String, actions: ActionsState) {
    val context = LocalContext.current
    var saving by rememberSaveable { mutableStateOf<String?>(null) }
    val save = rememberLauncherForActivityResult(CreateFile()) { uri ->
        val source = saving
        saving = null
        if (uri == null || source == null) return@rememberLauncherForActivityResult
        Host.scope.launch(Dispatchers.IO) {
            val error = runCatching {
                context.contentResolver.openOutputStream(uri, "wt")!!.use { out -> File(source).inputStream().use { it.copyTo(out) } }
            }.exceptionOrNull()
            if (error != null) withContext(Dispatchers.Main) { Toast.makeText(context, tr("Couldn't save: {message}", "message" to error.message), Toast.LENGTH_LONG).show() }
        }
    }
    actions.export?.let { handoff ->
        LaunchedEffect(handoff) {
            saving = handoff.path
            Melon.send("files.handled", params("owner" to owner, "what" to "export"))
            save.launch(handoff.name)
        }
    }
    actions.share?.let { handoff ->
        LaunchedEffect(handoff) {
            Melon.send("files.handled", params("owner" to owner, "what" to "share"))
            send(context, File(handoff.path))
        }
    }
    actions.message?.let { NoticeDialog(tr("Files"), it) { Melon.send("files.dismissMessage", params("owner" to owner)) } }
    Box(Modifier.fillMaxSize()) {
        var last by remember { mutableStateOf<TransferState?>(null) }
        actions.transfer?.let { last = it }
        AnimatedVisibility(
            actions.transfer != null, Modifier.align(Alignment.BottomCenter),
            enter = slideInVertically { it }, exit = slideOutVertically { it * 2 },
        ) { last?.let { TransferCard(it) { Melon.send("files.stopTransfer", params("owner" to owner)) } } }
    }
}

@Composable
private fun TransferCard(transfer: TransferState, cancel: () -> Unit) {
    GlassSurface(Modifier.padding(horizontal = 16.dp, vertical = 12.dp).fillMaxWidth(), RoundedCornerShape(22.dp), Glass.panel()) {
        Row(Modifier.padding(14.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(transfer.title, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.MiddleEllipsis, style = MaterialTheme.typography.bodyMedium)
                if (transfer.indeterminate) IndeterminateBar() else LinearProgressIndicator({ transfer.fraction.toFloat() }, Modifier.fillMaxWidth())
                Text(transfer.detail, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            IconButton(cancel) { Icon(Icons.Outlined.Close, tr("Stop")) }
        }
    }
}

/** Copy what a picker returned into the app, each under its own name, for Swift to upload (and then delete). */
fun copyPicked(context: Context, uris: List<Uri>, done: (paths: List<String>, error: String?) -> Unit) {
    if (uris.isEmpty()) return
    Host.scope.launch {
        var failure: String? = null
        val paths = withContext(Dispatchers.IO) {
            uris.mapNotNull { uri ->
                try {
                    val name = context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
                        ?.use { c -> if (c.moveToFirst()) c.getString(0) else null }
                        ?: uri.lastPathSegment ?: "file"
                    val folder = File(context.cacheDir, "Uploads/${UUID.randomUUID()}").apply { mkdirs() }
                    val target = File(folder, name.replace('/', '_'))
                    context.contentResolver.openInputStream(uri)!!.use { input -> target.outputStream().use { input.copyTo(it) } }
                    target.path
                } catch (e: Exception) {
                    failure = e.message ?: tr("Couldn't read that file.")
                    null
                }
            }
        }
        done(paths, failure)
    }
}

private suspend fun allowStorage(): Boolean {
    val activity = Host.activity as? androidx.activity.ComponentActivity ?: return false
    if (activity.checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED) return true
    return suspendCancellableCoroutine { answer ->
        var launcher: ActivityResultLauncher<String>? = null
        launcher = activity.activityResultRegistry.register("melon-storage", ActivityResultContracts.RequestPermission()) {
            launcher?.unregister()
            answer.resume(it)
        }
        launcher.launch(Manifest.permission.WRITE_EXTERNAL_STORAGE)
    }
}

/** "Save to Photos": the picture or video goes into the gallery, in a Melon album. */
private suspend fun saveMedia(context: Context, file: File, video: Boolean) {
    val folder = if (video) Environment.DIRECTORY_MOVIES else Environment.DIRECTORY_PICTURES
    val collection = if (video) MediaStore.Video.Media.EXTERNAL_CONTENT_URI else MediaStore.Images.Media.EXTERNAL_CONTENT_URI
    val mime = mimeOf(file.name)
    if (!mime.startsWith(if (video) "video/" else "image/")) error(tr("Photos can't store this kind of file."))
    if (Build.VERSION.SDK_INT < 29) {
        if (!allowStorage()) error(tr("Melon isn't allowed to add to your photo library. You can allow it in Settings ▸ Apps ▸ Melon."))
        withContext(Dispatchers.IO) {
            val album = File(Environment.getExternalStoragePublicDirectory(folder), "Melon").apply { mkdirs() }
            var target = File(album, file.name)
            var n = 2
            while (target.exists()) target = File(album, "${file.nameWithoutExtension} ${n++}.${file.extension}")
            file.copyTo(target)
            MediaScannerConnection.scanFile(context, arrayOf(target.path), arrayOf(mime), null)
        }
        return
    }
    withContext(Dispatchers.IO) {
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, file.name)
            put(MediaStore.MediaColumns.MIME_TYPE, mime)
            put(MediaStore.MediaColumns.RELATIVE_PATH, "$folder/Melon")
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }
        val uri = context.contentResolver.insert(collection, values) ?: error(tr("Photos can't store this kind of file."))
        try {
            context.contentResolver.openOutputStream(uri)!!.use { out -> file.inputStream().use { it.copyTo(out) } }
        } catch (e: Exception) {
            context.contentResolver.delete(uri, null, null)
            throw e
        }
        context.contentResolver.update(uri, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
    }
}

/** What Swift asks of this feature. */
fun installFilesHost(context: Context) {
    Host.onAsk("files.saveMedia") { p ->
        saveMedia(context, File(p.getValue("path").jsonPrimitive.content), p["video"]?.jsonPrimitive?.booleanOrNull == true)
        JsonPrimitive(true)
    }
}
