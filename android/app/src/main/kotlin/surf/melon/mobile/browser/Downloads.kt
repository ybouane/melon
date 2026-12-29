package surf.melon.mobile.browser

import android.content.ActivityNotFoundException
import android.content.ContentValues
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.util.Base64
import android.webkit.CookieManager
import android.webkit.MimeTypeMap
import android.webkit.URLUtil
import androidx.core.content.FileProvider
import androidx.webkit.ProfileStore
import java.io.File
import java.io.IOException
import java.net.URLDecoder
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.Call
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import surf.melon.mobile.core.Host
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.core.tr

/** The files the app's own providers hand to other apps (downloads on Android 9, camera captures). */
class BrowserFileProvider : FileProvider()

fun browserFileUri(file: File): Uri = FileProvider.getUriForFile(Host.context, "${Host.context.packageName}.browser", file)

private fun JsonObject.str(name: String) = this[name]?.jsonPrimitive?.contentOrNull

/**
 * Downloads (Swift's DownloadManager decides and keeps the list): OkHttp fetches into a staging folder with the page's
 * cookies; a finished file goes to the phone's Downloads folder.
 */
object Downloads {
    private val calls = ConcurrentHashMap<String, Call>()
    private val client = OkHttpClient()
    /** `blob:` addresses only exist inside the page that made them: which page that was. */
    private val blobPages = HashMap<String, String>()
    /** Where a blob's bytes go, by download id. */
    private val blobTargets = HashMap<String, String>()

    fun started(page: Page, url: String, userAgent: String?, disposition: String?, mimeType: String?, length: Long) {
        if (url.startsWith("blob:")) blobPages[url] = page.key
        val mime = mimeType.orEmpty().substringBefore(';').trim()
        Melon.send(
            "web.download",
            params(
                "key" to page.key, "url" to url, "filename" to filename(url, disposition, mime, page.downloadNames.remove(url)),
                "mimeType" to mime, "userAgent" to userAgent.orEmpty(), "length" to maxOf(0L, length),
            ),
        )
    }

    private fun filename(url: String, disposition: String?, mime: String, asked: String?): String {
        // RFC 5987's encoded name, which URLUtil doesn't read.
        val encoded = disposition?.let { Regex("filename\\*\\s*=\\s*(?:UTF-8|utf-8)''([^;]+)").find(it)?.groupValues?.get(1) }
        // The server's plain name, before URLUtil: it swaps the extension to fit the content type
        // ("notes.txt" sent as application/octet-stream becomes "notes.bin"), which iOS doesn't.
        val plain = disposition?.let { Regex("filename\\s*=\\s*(?:\"([^\"]*)\"|([^;]+))", RegexOption.IGNORE_CASE).find(it) }
            ?.let { it.groupValues[1].ifEmpty { it.groupValues[2] }.trim() }?.takeIf { it.isNotEmpty() }
        val named = encoded?.let { runCatching { URLDecoder.decode(it.replace("+", "%2B"), "UTF-8") }.getOrNull() }
            ?: plain ?: asked?.takeIf { it.isNotBlank() }
        val extension = MimeTypeMap.getSingleton().getExtensionFromMimeType(mime)
        val name = named ?: if (url.startsWith("data:") || url.startsWith("blob:")) {
            tr("Download") + extension?.let { ".$it" }.orEmpty()
        } else {
            URLUtil.guessFileName(url, disposition, mime.ifEmpty { null })
        }
        return name.replace('/', '-').replace('\\', '-').trim().trimStart('.').ifEmpty { tr("Download") }.take(150)
    }

    fun start(p: JsonObject) {
        val id = p.str("id") ?: return
        val url = p.str("url") ?: return
        val path = p.str("path") ?: return
        when {
            url.startsWith("data:") -> Host.scope.launch {
                done(id, runCatching { withContext(Dispatchers.IO) { File(path).writeBytes(decodeData(url)) } }.exceptionOrNull())
            }
            url.startsWith("blob:") -> fetchBlob(id, url, path)
            else -> fetch(id, url, path, p.str("userAgent").orEmpty(), p.str("profile").orEmpty(), p.str("referer"))
        }
    }

    private fun decodeData(url: String): ByteArray {
        val comma = url.indexOf(',')
        require(comma > 0)
        val body = url.substring(comma + 1)
        return if (url.substring(0, comma).endsWith(";base64")) Base64.decode(Uri.decode(body), Base64.DEFAULT) else Uri.decode(body).toByteArray()
    }

    private fun fetchBlob(id: String, url: String, path: String) {
        val page = blobPages.remove(url)?.let { WebPages.pages[it] } ?: return done(id, IOException(tr("The page is gone.")))
        blobTargets[id] = path
        page.webView.evaluateJavascript(
            """
            (function () {
              var send = function (data) { window.__melonBridge.postMessage(JSON.stringify({ t: 'blob', id: ${jsonString(id)}, data: data })); };
              fetch(${jsonString(url)}).then(function (r) { return r.blob(); }).then(function (b) {
                if (b.size > 100 * 1024 * 1024) return send(null);
                var reader = new FileReader();
                reader.onload = function () { send(reader.result); };
                reader.onerror = function () { send(null); };
                reader.readAsDataURL(b);
              }).catch(function () { send(null); });
            })();
            """.trimIndent(),
            null,
        )
    }

    /** A blob's bytes, sent back by the page. */
    fun blob(id: String, data: String?) {
        val path = blobTargets.remove(id) ?: return
        if (data == null) return done(id, IOException(tr("Couldn’t read the file from the page.")))
        Host.scope.launch {
            done(id, runCatching { withContext(Dispatchers.IO) { File(path).writeBytes(decodeData(data)) } }.exceptionOrNull())
        }
    }

    /** The page's cookies go with the request, and those the server sets on the way are kept, as the page would. */
    private class Jar(private val cookies: CookieManager) : CookieJar {
        override fun loadForRequest(url: HttpUrl): List<Cookie> =
            cookies.getCookie(url.toString())?.split(";")?.mapNotNull { Cookie.parse(url, it.trim()) }.orEmpty()

        override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
            cookies.forEach { this.cookies.setCookie(url.toString(), it.toString()) }
        }
    }

    private fun fetch(id: String, url: String, path: String, userAgent: String, profile: String, referer: String?) {
        val cookies = WebPages.profileName(profile)?.let { ProfileStore.getInstance().getProfile(it)?.cookieManager } ?: CookieManager.getInstance()
        val call = runCatching {
            val request = Request.Builder().url(url).header("User-Agent", userAgent)
            if (referer != null && referer.startsWith("http")) {
                // As a page's default referrer policy sends it to another site: the origin only.
                val from = Uri.parse(referer)
                val to = Uri.parse(url)
                request.header("Referer", if (from.host == to.host && from.scheme == to.scheme) referer else "${from.scheme}://${from.encodedAuthority}/")
            }
            client.newBuilder().cookieJar(Jar(cookies)).build().newCall(request.build())
        }.getOrElse { return done(id, it) }
        calls[id] = call
        Host.scope.launch {
            val error = runCatching {
                withContext(Dispatchers.IO) {
                    call.execute().use { response ->
                        if (!response.isSuccessful) throw IOException(tr("The server answered {code}.", "code" to response.code))
                        val body = response.body
                        val expected = body.contentLength()
                        var received = 0L
                        var reported = 0L
                        body.byteStream().use { input ->
                            File(path).outputStream().use { output ->
                                val buffer = ByteArray(64 * 1024)
                                while (true) {
                                    val n = input.read(buffer)
                                    if (n < 0) break
                                    output.write(buffer, 0, n)
                                    received += n
                                    val now = System.currentTimeMillis()
                                    if (now - reported > 250) {
                                        reported = now
                                        val (got, total) = received to expected
                                        Host.scope.launch { Melon.send("download.progress", params("id" to id, "received" to got, "expected" to total)) }
                                    }
                                }
                            }
                        }
                        val total = received
                        Host.scope.launch { Melon.send("download.progress", params("id" to id, "received" to total, "expected" to total)) }
                    }
                }
            }.exceptionOrNull()
            if (calls.remove(id) != null) done(id, error)
        }
    }

    private fun done(id: String, error: Throwable?) =
        Melon.send("download.done", params("id" to id, "error" to error?.let { it.message ?: tr("Download failed") }, "cancelled" to false))

    fun stop(id: String) {
        calls.remove(id)?.cancel()
        blobTargets.remove(id)
    }

    // MARK: Where a finished file is kept

    /** Moves a complete file into the Downloads folder: where it is now, and under what name. */
    suspend fun publish(p: JsonObject): JsonElement = withContext(Dispatchers.IO) {
        val staged = File(p.str("path") ?: throw IOException(tr("No file")))
        val name = p.str("name") ?: staged.name
        val mime = p.str("mimeType")?.takeIf { it.isNotEmpty() && it != "application/octet-stream" }
            ?: MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase())
            ?: "application/octet-stream"
        if (Build.VERSION.SDK_INT >= 29) {
            val resolver = Host.context.contentResolver
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, name)
                put(MediaStore.Downloads.MIME_TYPE, mime)
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: throw IOException(tr("Couldn’t save the file."))
            try {
                resolver.openOutputStream(uri)!!.use { out -> staged.inputStream().use { it.copyTo(out) } }
                resolver.update(uri, ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }, null, null)
            } catch (e: Exception) {
                resolver.delete(uri, null, null)
                throw e
            }
            staged.delete()
            // The Downloads folder renames a file whose name is taken.
            val kept = resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
                if (it.moveToFirst()) it.getString(0) else null
            } ?: name
            params("path" to uri.toString(), "name" to kept)
        } else {
            // Android 9 needs a storage permission for the shared folder: the app's own Downloads folder instead.
            val folder = Host.context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: throw IOException(tr("No storage"))
            var target = File(folder, name)
            var n = 2
            while (target.exists()) {
                val base = name.substringBeforeLast('.')
                val ext = name.substringAfterLast('.', "")
                target = File(folder, if (ext.isEmpty()) "$base $n" else "$base $n.$ext")
                n++
            }
            staged.copyTo(target)
            staged.delete()
            params("path" to target.path, "name" to target.name)
        }
    }

    fun size(path: String): Long? = runCatching {
        if (!path.startsWith("content:")) return File(path).takeIf { it.isFile }?.length()
        Host.context.contentResolver.openFileDescriptor(Uri.parse(path), "r")?.use { it.statSize }
    }.getOrNull()

    fun delete(path: String) {
        runCatching {
            if (path.startsWith("content:")) Host.context.contentResolver.delete(Uri.parse(path), null, null) else File(path).delete()
        }
    }

    private fun shareable(path: String): Uri = if (path.startsWith("content:")) Uri.parse(path) else browserFileUri(File(path))

    private fun typeOf(uri: Uri, name: String) = Host.context.contentResolver.getType(uri)
        ?: MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase()) ?: "*/*"

    /** Opens a downloaded file with whatever app reads it. */
    fun open(path: String, name: String) {
        val activity = Host.activity ?: return
        val uri = shareable(path)
        val intent = Intent(Intent.ACTION_VIEW).setDataAndType(uri, typeOf(uri, name)).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        try {
            activity.startActivity(intent)
        } catch (e: ActivityNotFoundException) {
            PageDialog.alert(name, tr("No app on this phone opens this kind of file."))
        }
    }

    fun share(path: String, name: String) {
        val activity = Host.activity ?: return
        val uri = shareable(path)
        val send = Intent(Intent.ACTION_SEND).setType(typeOf(uri, name)).putExtra(Intent.EXTRA_STREAM, uri)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        send.clipData = android.content.ClipData.newRawUri(name, uri)
        activity.startActivity(Intent.createChooser(send, null))
    }
}
