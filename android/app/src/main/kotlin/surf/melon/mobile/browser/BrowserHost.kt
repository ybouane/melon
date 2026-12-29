package surf.melon.mobile.browser

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.Base64
import android.webkit.CookieManager
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.webkit.ProfileStore
import androidx.webkit.WebStorageCompat
import androidx.webkit.WebViewFeature
import java.io.ByteArrayOutputStream
import kotlin.coroutines.resume
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import surf.melon.mobile.MainActivity
import surf.melon.mobile.R
import surf.melon.mobile.core.Host
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.settings.Permissions
import surf.melon.mobile.core.tr

private fun JsonObject.str(name: String) = this[name]?.jsonPrimitive?.contentOrNull
private fun command(p: JsonObject): PageCommand = Melon.json.decodeFromJsonElement(p)
private fun page(p: JsonObject): Page? = WebPages.of(command(p))

/** What Swift asks of this feature. */
fun installBrowserHost(context: Context) {
    Host.on("web.load") { p -> val c = command(p); WebPages.ensure(c)?.load(c) }
    Host.on("web.reload") { p -> page(p)?.webView?.reload() }
    Host.on("web.stop") { p -> page(p)?.stop() }
    Host.on("web.back") { p -> page(p)?.takeIf { it.webView.canGoBack() }?.step(back = true) }
    Host.on("web.forward") { p -> page(p)?.takeIf { it.webView.canGoForward() }?.step(back = false) }
    Host.on("web.close") { p -> page(p)?.let { WebPages.close(it.key) } }
    Host.on("web.zoom") { p ->
        val c = command(p)
        val script = c.viewport ?: return@on
        val page = WebPages.of(c) ?: return@on
        // The next pages start with it, and the one shown takes it now.
        page.setViewportScript(script)
        page.webView.evaluateJavascript(script, null)
    }
    Host.on("web.desktop") { p ->
        val c = command(p)
        val page = WebPages.of(c) ?: return@on
        page.applyVersion(c.desktop, c.viewport)
        page.webView.reload()
    }
    Host.on("web.run") { p -> command(p).script?.let { page(p)?.webView?.evaluateJavascript(it, null) } }
    Host.onAsk("web.eval") { p ->
        val script = command(p).script
        val page = page(p)
        if (script == null || page == null) return@onAsk params("json" to null)
        val result = suspendCancellableCoroutine { answer ->
            page.webView.evaluateJavascript(script) { answer.resume(it) }
        }
        params("json" to result?.takeIf { it != "null" })
    }
    Host.on("web.snapshot") { p ->
        val key = p.str("key") ?: return@on
        val id = p.str("id") ?: return@on
        val picture = WebPages.pages[key]?.picture(600) ?: return@on
        val jpeg = ByteArrayOutputStream().also { picture.compress(Bitmap.CompressFormat.JPEG, 70, it) }.toByteArray()
        Melon.send(
            "web.snapshot.taken",
            params("key" to key, "id" to id, "persist" to (p["persist"]?.jsonPrimitive?.booleanOrNull == true), "data" to Base64.encodeToString(jpeg, Base64.NO_WRAP)),
        )
    }

    Host.on("web.openExternal") { p -> p.str("url")?.let { openExternal(context, it, p.str("key").orEmpty()) } }
    Host.on("web.openAppSettings") {
        start(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", context.packageName, null)))
    }
    Host.onAsk("web.dialog") { p ->
        val choice = PageDialog.choose(
            p.str("title").orEmpty(), p.str("message").orEmpty(), p.str("cancel") ?: tr("Cancel"),
            p["actions"]?.jsonArray?.map { it.jsonPrimitive.content }.orEmpty(), p.str("preferred"),
        )
        params("choice" to choice)
    }
    Host.onAsk("web.systemPermissions") { p ->
        val off = p["names"]?.jsonArray?.map { it.jsonPrimitive.content }.orEmpty().filter { !systemAllows(context, it) }
        params("off" to off)
    }
    Host.onSync("web.notificationsOn") { if (notificationsOn(context)) byteArrayOf(1) else null }
    Host.on("web.notify") { p -> notify(context, p.str("title").orEmpty(), p.str("body").orEmpty(), p.str("tag").orEmpty(), p.str("host").orEmpty()) }
    Host.onAsk("web.clearData") { p -> params("ok" to clearSiteData(p.str("profile").orEmpty(), p.str("host").orEmpty())) }
    Host.on("web.dropPrivateProfiles") { WebPages.dropPrivateProfiles() }

    Host.onSync("asset.text") { name -> context.assets.open(String(name)).use { it.readBytes() } }
    Host.onSync("favicon.normalize", ::normalizeIcon)
    // Icons are asked for as the pages are: many sites refuse an HTTP library's own name.
    Host.onSync("web.userAgent") { chromeUserAgent().toByteArray() }

    Host.on("download.start", Downloads::start)
    Host.on("download.stop") { p -> p.str("id")?.let(Downloads::stop) }
    Host.on("download.delete") { p -> p.str("path")?.let(Downloads::delete) }
    Host.onSync("download.size") { path -> Downloads.size(String(path))?.toString()?.toByteArray() }
    Host.onAsk("download.publish", Downloads::publish)

    // A private run that ended with the app being killed leaves its profile: forgotten now, once the app is up.
    Handler(Looper.getMainLooper()).postDelayed({ runCatching { WebPages.dropPrivateProfiles() } }, 1500)
}

private fun start(intent: Intent): Boolean {
    val activity = Host.activity ?: return false
    return try {
        activity.startActivity(intent)
        true
    } catch (e: ActivityNotFoundException) {
        false
    } catch (e: SecurityException) {
        false
    }
}

/** What a page never hands to another app: Melon's own links (pairing is one of them) and local files. */
private val OWN_SCHEMES = setOf("melon", "melon-pair", "file", "content")
private val WEB_SCHEMES = setOf("http", "https")

/** `mailto:`, `tel:`, app links: handed to the app that takes them. `key` is the page that asked. */
private fun openExternal(context: Context, url: String, key: String) {
    if (!url.startsWith("intent:", ignoreCase = true)) {
        val uri = Uri.parse(url)
        if (uri.scheme?.lowercase() !in OWN_SCHEMES) start(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE))
        return
    }
    val intent = runCatching { Intent.parseUri(url, Intent.URI_INTENT_SCHEME) }.getOrNull() ?: return
    val scheme = intent.data?.scheme?.lowercase()
    if (scheme in OWN_SCHEMES) return
    val fallback = intent.getStringExtra("browser_fallback_url")
    // A page only gets what a link in a browser may reach: activities that offer themselves to browsers.
    intent.addCategory(Intent.CATEGORY_BROWSABLE)
    intent.component = null
    intent.selector = null
    intent.flags = 0
    if (intent.`package` == context.packageName) return
    if (startElsewhere(context, intent, scheme in WEB_SCHEMES)) return
    // No app for it: its web address, in the page that asked (never a new tab, which would leave a private tab or Space).
    val address = listOfNotNull(fallback, intent.dataString.takeIf { intent.`package` == null })
        .firstOrNull { Uri.parse(it).scheme?.lowercase() in WEB_SCHEMES } ?: return
    Melon.send("web.fallback", params("key" to key, "url" to address))
}

/** Starts a page's intent, unless it would only come back to Melon (or another browser), which is no app link. */
private fun startElsewhere(context: Context, intent: Intent, web: Boolean): Boolean {
    if (web && intent.`package` == null) {
        if (Build.VERSION.SDK_INT >= 30) {
            intent.addFlags(Intent.FLAG_ACTIVITY_REQUIRE_NON_BROWSER)
        } else {
            val target = context.packageManager.resolveActivity(intent, PackageManager.MATCH_DEFAULT_ONLY)?.activityInfo?.packageName
            // "android" is the system's chooser, which would offer Melon among the browsers.
            if (target == null || target == context.packageName || target == "android") return false
        }
    }
    return start(intent)
}

private fun notificationsOn(context: Context) = context.getSystemService(NotificationManager::class.java).areNotificationsEnabled()

/** The app's own Android permission behind a site's, asked for if it hasn't been. */
private suspend fun systemAllows(context: Context, name: String): Boolean = when (name) {
    "camera" -> Permissions.request(Manifest.permission.CAMERA)
    "microphone" -> Permissions.request(Manifest.permission.RECORD_AUDIO)
    "location" -> location(context)
    "notifications" -> {
        if (Build.VERSION.SDK_INT >= 33 && !notificationsOn(context)) Permissions.request(Manifest.permission.POST_NOTIFICATIONS)
        notificationsOn(context)
    }
    else -> true
}

private var locationRequests = 0

/** Android wants fine and coarse asked for together; either one is enough. */
private suspend fun location(context: Context): Boolean {
    val names = arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)
    if (names.any { Permissions.granted(context, it) }) return true
    val activity = Host.activity as? ComponentActivity ?: return false
    return suspendCancellableCoroutine { answer ->
        var launcher: androidx.activity.result.ActivityResultLauncher<Array<String>>? = null
        launcher = activity.activityResultRegistry.register("melon.location.${locationRequests++}", ActivityResultContracts.RequestMultiplePermissions()) { result ->
            launcher?.unregister()
            answer.resume(result.values.any { it })
        }
        launcher.launch(names)
    }
}

private fun notify(context: Context, title: String, body: String, tag: String, host: String) {
    val manager = context.getSystemService(NotificationManager::class.java)
    if (!manager.areNotificationsEnabled()) return
    // High, for a banner even with Melon in front (as on the iPhone).
    manager.createNotificationChannel(NotificationChannel("websites", tr("Websites"), NotificationManager.IMPORTANCE_HIGH))
    val open = PendingIntent.getActivity(
        context, 0, Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE,
    )
    val notification = android.app.Notification.Builder(context, "websites")
        .setSmallIcon(R.drawable.ic_notification)
        .setContentTitle(title)
        .setContentText(body)
        .setSubText(host)
        .setContentIntent(open)
        .setAutoCancel(true)
        .build()
    // A site's new notification with the same tag replaces its earlier one.
    manager.notify("$host/${tag.ifEmpty { title + body }}", 1, notification)
}

private suspend fun clearSiteData(profile: String, host: String): Boolean {
    if (host.isEmpty()) return false
    val name = WebPages.profileName(profile)
    val store = name?.let { ProfileStore.getInstance().getProfile(it) }
    if (name != null && store == null) return false
    val cookies = store?.cookieManager ?: CookieManager.getInstance()
    val storage = store?.webStorage ?: android.webkit.WebStorage.getInstance()
    if (WebViewFeature.isFeatureSupported(WebViewFeature.DELETE_BROWSING_DATA)) {
        suspendCancellableCoroutine { done -> WebStorageCompat.deleteBrowsingDataForSite(storage, host) { done.resume(Unit) } }
    } else {
        // An older WebView: the site's storage, and its cookies one by one.
        for (origin in listOf("https://$host", "http://$host")) {
            storage.deleteOrigin(origin)
            cookies.getCookie(origin)?.split(";")?.forEach { cookie ->
                val key = cookie.substringBefore('=').trim()
                cookies.setCookie(origin, "$key=; Max-Age=0; Path=/")
                cookies.setCookie(origin, "$key=; Max-Age=0; Path=/; Domain=.$host; Secure")
            }
        }
        cookies.flush()
    }
    return true
}

/** A site's icon as a PNG no larger than 128 pixels, or nothing when the data is no picture. */
private fun normalizeIcon(data: ByteArray): ByteArray? {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(data, 0, data.size, bounds)
    if (bounds.outWidth <= 0 || bounds.outWidth > 4096 || bounds.outHeight > 4096) return null
    val options = BitmapFactory.Options().apply { inSampleSize = maxOf(1, Integer.highestOneBit(maxOf(bounds.outWidth, bounds.outHeight) / 128)) }
    var bitmap = BitmapFactory.decodeByteArray(data, 0, data.size, options) ?: return null
    val side = maxOf(bitmap.width, bitmap.height)
    if (side > 128) bitmap = Bitmap.createScaledBitmap(bitmap, maxOf(1, bitmap.width * 128 / side), maxOf(1, bitmap.height * 128 / side), true)
    return ByteArrayOutputStream().also { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }.toByteArray()
}
