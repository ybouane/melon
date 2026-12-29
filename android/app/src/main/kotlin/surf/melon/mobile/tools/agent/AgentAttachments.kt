package surf.melon.mobile.tools.agent

import android.Manifest
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.ImageDecoder
import android.net.Uri
import android.provider.OpenableColumns
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.InsertDriveFile
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.ContentPaste
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.PhotoCamera
import androidx.compose.material.icons.outlined.PhotoLibrary
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import java.io.File
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import surf.melon.mobile.core.params
import surf.melon.mobile.ui.DropdownMenu
import surf.melon.mobile.core.tr

/** Shares and camera shots go through this provider (its own class, so it doesn't clash with another feature's). */
class AgentFileProvider : FileProvider()

fun agentFileUri(context: Context, file: File): Uri = FileProvider.getUriForFile(context, "${context.packageName}.agentfiles", file)

/** Uploaded base64-encoded in one message, which the server takes up to 16 MB: 11 MB of file fits (iOS's AgentAttachment). */
private const val MAX_BYTES = 11 * 1024 * 1024
private const val MAX_COUNT = 8

/** A picture or file waiting to go with the next message, copied into the cache so Swift can read it. */
class Attachment(val name: String, val path: String, val isImage: Boolean, val thumbnail: ImageBitmap?) {
    val id = UUID.randomUUID().toString()
}

@Stable
class Attachments {
    val items = mutableStateListOf<Attachment>()
    var error by mutableStateOf<String?>(null)

    fun add(a: Attachment) {
        if (items.size >= MAX_COUNT) { error = tr("Up to {maxCount} attachments per message.", "maxCount" to MAX_COUNT); return }
        items.add(a)
    }

    /** As the bridge takes them. */
    fun json(list: List<Attachment> = items): List<JsonElement> = list.map { params("path" to it.path, "name" to it.name, "isImage" to it.isImage) }

    private fun folder(context: Context) = File(context.cacheDir, "agent-attachments/${UUID.randomUUID()}").apply { mkdirs() }

    /** A photo, scaled to at most 2048 px and JPEG-encoded (a phone photo is otherwise many megabytes). */
    private fun scaled(context: Context, source: ImageDecoder.Source, name: String): Attachment {
        val bitmap = ImageDecoder.decodeBitmap(source) { decoder, info, _ ->
            val longest = maxOf(info.size.width, info.size.height)
            if (longest > 2048) decoder.setTargetSize(info.size.width * 2048 / longest, info.size.height * 2048 / longest)
            decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
        }
        val base = name.substringBeforeLast('.').ifEmpty { "photo" }
        val file = File(folder(context), "$base.jpg")
        file.outputStream().use { bitmap.compress(Bitmap.CompressFormat.JPEG, 82, it) }
        return Attachment("$base.jpg", file.path, true, thumbnail(bitmap))
    }

    private fun thumbnail(bitmap: Bitmap): ImageBitmap {
        val short = minOf(bitmap.width, bitmap.height)
        if (short <= 192) return bitmap.asImageBitmap()
        val k = 192f / short
        return Bitmap.createScaledBitmap(bitmap, (bitmap.width * k).toInt(), (bitmap.height * k).toInt(), true).asImageBitmap()
    }

    suspend fun addPhoto(context: Context, uri: Uri, name: String) {
        runCatching { withContext(Dispatchers.IO) { scaled(context, ImageDecoder.createSource(context.contentResolver, uri), name) } }
            .onSuccess(::add).onFailure { error = tr("Couldn't read that photo.") }
    }

    suspend fun addFile(context: Context, uri: Uri) {
        val result = runCatching {
            withContext(Dispatchers.IO) {
                var name = uri.lastPathSegment?.substringAfterLast('/') ?: "file"
                context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                    if (c.moveToFirst()) c.getString(0)?.let { name = it }
                }
                name = name.replace('/', '_')
                val isImage = context.contentResolver.getType(uri)?.startsWith("image/") == true
                val file = File(folder(context), name)
                context.contentResolver.openInputStream(uri)!!.use { input ->
                    file.outputStream().use { output ->
                        val buffer = ByteArray(64 * 1024)
                        var total = 0L
                        while (true) {
                            val n = input.read(buffer)
                            if (n < 0) break
                            total += n
                            require(total <= MAX_BYTES) { tr("{name} is larger than {value} MB.", "name" to name, "value" to MAX_BYTES / 1024 / 1024) }
                            output.write(buffer, 0, n)
                        }
                    }
                }
                if (isImage && file.length() > 4 * 1024 * 1024) return@withContext scaled(context, ImageDecoder.createSource(file), name)
                val thumb = if (isImage) decodePicture(file.readBytes(), 384)?.let(::thumbnail) else null
                Attachment(name, file.path, isImage, thumb)
            }
        }
        result.onSuccess(::add).onFailure { error = it.message ?: tr("Couldn't read that file.") }
    }

    fun clipboardHasImage(context: Context): Boolean {
        val clipboard = context.getSystemService(ClipboardManager::class.java)
        val description = clipboard.primaryClipDescription ?: return false
        return description.hasMimeType("image/*")
    }

    /** Pasted images (the field's Paste, a keyboard's picture, or Paste Image in the + menu). */
    suspend fun paste(context: Context, clip: ClipData) {
        for (i in 0 until clip.itemCount) {
            val uri = clip.getItemAt(i).uri ?: continue
            if (items.size >= MAX_COUNT) { error = tr("Up to {maxCount} attachments per message.", "maxCount" to MAX_COUNT); return }
            runCatching { withContext(Dispatchers.IO) { scaled(context, ImageDecoder.createSource(context.contentResolver, uri), "pasted-${items.size + 1}") } }
                .onSuccess(::add).onFailure { error = tr("Couldn't read the pasted image.") }
        }
    }
}

/** The attachments waiting to go with the next message, with a way to drop each. */
@Composable
fun AttachmentStrip(attachments: Attachments, modifier: Modifier = Modifier) {
    if (attachments.items.isEmpty()) return
    Row(modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 4.dp).padding(top = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        attachments.items.forEach { a ->
            Box(Modifier.semantics { contentDescription = if (a.isImage) tr("Image {name}", "name" to a.name) else tr("File {name}", "name" to a.name) }) {
                Box(Modifier.padding(top = 6.dp, end = 6.dp).size(64.dp).clip(RoundedCornerShape(12.dp)).background(AgentColors.fill()), contentAlignment = Alignment.Center) {
                    val thumbnail = a.thumbnail
                    if (thumbnail != null) Image(thumbnail, null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
                    else Column(Modifier.padding(6.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                        Icon(Icons.AutoMirrored.Outlined.InsertDriveFile, null, Modifier.size(20.dp))
                        Text(a.name, style = MaterialTheme.typography.labelSmall, maxLines = 2, overflow = TextOverflow.Ellipsis, textAlign = TextAlign.Center)
                    }
                }
                Box(
                    Modifier.align(Alignment.TopEnd).size(22.dp).clip(CircleShape).background(Color.Black.copy(alpha = 0.6f))
                        .clickable { attachments.items.remove(a) }.semantics { contentDescription = tr("Remove {name}", "name" to a.name) },
                    contentAlignment = Alignment.Center,
                ) { Icon(Icons.Outlined.Close, null, Modifier.size(14.dp), tint = Color.White) }
            }
        }
    }
}

/** The + button: Photos, the camera, Files, or an image on the clipboard. */
@Composable
fun AttachButton(attachments: Attachments) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var open by remember { mutableStateOf(false) }
    var shot by remember { mutableStateOf<File?>(null) }

    val photos = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(MAX_COUNT)) { uris ->
        scope.launch { uris.forEachIndexed { i, uri -> attachments.addPhoto(context, uri, "photo-${i + 1}") } }
    }
    val files = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        scope.launch { for (uri in uris) attachments.addFile(context, uri) }
    }
    val camera = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { taken ->
        val file = shot ?: return@rememberLauncherForActivityResult
        shot = null
        if (taken) scope.launch { attachments.addPhoto(context, Uri.fromFile(file), "photo"); file.delete() } else file.delete()
    }
    val takePhoto = {
        val dir = File(context.cacheDir, "agent-share").apply { mkdirs() }
        val file = File(dir, "shot-${UUID.randomUUID()}.jpg")
        shot = file
        runCatching { camera.launch(agentFileUri(context, file)) }.onFailure { attachments.error = tr("No camera app is available.") }
        Unit
    }
    // An app that declares the camera permission must hold it to ask the camera app for a picture.
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) takePhoto() else attachments.error = tr("Melon doesn't have access to the camera.")
    }

    Box {
        Box(
            Modifier.size(40.dp).clip(CircleShape).background(MaterialTheme.colorScheme.onSurface.copy(alpha = 0.08f))
                .clickable { open = true }.semantics { contentDescription = tr("Attach images or files") },
            contentAlignment = Alignment.Center,
        ) { Icon(Icons.Outlined.Add, null, Modifier.size(22.dp)) }
        DropdownMenu(open, { open = false }) {
            DropdownMenuItem({ Text(tr("Photo Library")) }, { open = false; photos.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) }, leadingIcon = { Icon(Icons.Outlined.PhotoLibrary, null) })
            if (context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)) {
                DropdownMenuItem({ Text(tr("Take Photo")) }, {
                    open = false
                    val declared = context.packageManager.getPackageInfo(context.packageName, PackageManager.GET_PERMISSIONS)
                        .requestedPermissions.orEmpty().contains(Manifest.permission.CAMERA)
                    if (declared && context.checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) permission.launch(Manifest.permission.CAMERA)
                    else takePhoto()
                }, leadingIcon = { Icon(Icons.Outlined.PhotoCamera, null) })
            }
            DropdownMenuItem({ Text(tr("Choose File")) }, { open = false; files.launch(arrayOf("*/*")) }, leadingIcon = { Icon(Icons.Outlined.Folder, null) })
            if (attachments.clipboardHasImage(context)) {
                DropdownMenuItem({ Text(tr("Paste Image")) }, {
                    open = false
                    context.getSystemService(ClipboardManager::class.java).primaryClip?.let { clip -> scope.launch { attachments.paste(context, clip) } }
                }, leadingIcon = { Icon(Icons.Outlined.ContentPaste, null) })
            }
        }
    }
}
