package surf.melon.mobile.browser

import android.annotation.SuppressLint
import android.content.Context
import android.content.MutableContextWrapper
import android.graphics.Bitmap
import android.graphics.Canvas
import android.net.Uri
import android.net.http.SslError
import android.os.Build
import android.os.Message
import android.view.ContextThemeWrapper
import android.view.View
import android.view.ViewGroup
import android.webkit.GeolocationPermissions
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.webkit.ProfileStore
import androidx.webkit.ScriptHandler
import androidx.webkit.UserAgentMetadata
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import org.json.JSONObject
import surf.melon.mobile.core.Host
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.settings.LocalNetwork
import surf.melon.mobile.ui.drawnOnce
import surf.melon.mobile.core.tr

/** What Swift's WebPage sends with a command (Platform/WebPage.swift). */
@Serializable
private data class ShownDialog(val title: String, val stop: String? = null)

@Serializable
data class PageCommand(
    val key: String,
    val gen: Int,
    val profile: String,
    val url: String? = null,
    val desktop: Boolean? = null,
    val viewport: String? = null,
    val script: String? = null,
)

@Serializable
private data class Verdict(val action: String, val desktop: Boolean? = null, val viewport: String? = null)

/** The chrome's WebViews, one per live page, kept while Swift keeps the page. */
object WebPages {
    val pages = mutableStateMapOf<String, Page>()

    /** A video (or other element) gone full screen, over everything. */
    var fullScreen by mutableStateOf<Pair<View, WebChromeClient.CustomViewCallback>?>(null)

    val profilesSupported: Boolean get() = WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)

    fun of(command: PageCommand): Page? = pages[command.key]?.takeIf { it.gen == command.gen }

    /** The WebView for a command, made now if there is none (or only one of an earlier page of the tab). */
    fun ensure(command: PageCommand): Page? {
        pages[command.key]?.let { if (it.gen == command.gen) return it else close(command.key) }
        // Without separate profiles a private tab would share cookies and history with the rest.
        if (command.profile.startsWith("private-") && !profilesSupported) {
            Host.scope.launch {
                PageDialog.alert(tr("Private Browsing Isn't Available"), tr("Update Android System WebView to use private tabs."))
            }
            return null
        }
        return Page(Host.activity ?: Host.context, command.key, command.gen, command.profile).also { pages[command.key] = it }
    }

    fun close(key: String) {
        val page = pages.remove(key) ?: return
        page.destroy()
    }

    /** Private browsing ended: forget what its pages stored. Also run at launch, for a run that ended without. */
    fun dropPrivateProfiles() {
        if (!profilesSupported) return
        val store = ProfileStore.getInstance()
        for (name in store.allProfileNames.filter { it.startsWith("private-") }) {
            if (pages.values.any { it.profile == name }) continue
            try {
                store.deleteProfile(name)
            } catch (e: IllegalStateException) {
                // Loaded in this process: WebView only deletes it on a later launch. Empty it now.
                store.getProfile(name)?.let { clearEverything(it.cookieManager, it.webStorage) }
            }
        }
    }

    @SuppressLint("RequiresFeature")
    private fun clearEverything(cookies: android.webkit.CookieManager, storage: android.webkit.WebStorage) {
        cookies.removeAllCookies(null)
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DELETE_BROWSING_DATA)) {
            androidx.webkit.WebStorageCompat.deleteBrowsingData(storage) {}
        } else {
            storage.deleteAllData()
        }
    }

    fun profileName(profile: String): String? = if (profile == "default" || !profilesSupported) null else profile

    /** The profiles pages have used in this run, null for the default one: their cookies are the ones to save. */
    val usedProfiles = mutableSetOf<String?>()

    /** WebView writes cookies to disk only every so often, so a force stop could sign the person out of a site. */
    fun flushCookies() {
        for (name in usedProfiles) {
            val cookies = if (name == null) android.webkit.CookieManager.getInstance()
            else ProfileStore.getInstance().getProfile(name)?.cookieManager
            cookies?.flush()
        }
    }
}

/** Chrome's user agent: WebView's own says it is embedded, which many sites answer with a refused sign-in. */
fun chromeUserAgent(): String = WebSettings.getDefaultUserAgent(Host.context).replace("; wv", "").replace("Version/4.0 ", "")

/** The scripts every frame of every page starts with: permissions and the back/forward swipe's report (iOS's own files). */
private val documentStart: String by lazy {
    fun script(name: String) = Host.context.assets.open("page-scripts/$name.js").bufferedReader().use { it.readText() }
    """
    (function () {
      var bridge = window.__melonBridge;
      if (!bridge || window.__melonStarted) return;
      Object.defineProperty(window, '__melonStarted', { value: true });
      var next = 0, waiting = {};
      var post = function (m) { try { bridge.postMessage(JSON.stringify(m)); } catch (e) {} };
      bridge.onmessage = function (e) {
        try { var a = JSON.parse(e.data), done = waiting[a.id]; if (done) { delete waiting[a.id]; done(a.value); } } catch (_) {}
      };
      var ask = function (msg) {
        return new Promise(function (resolve) { var id = ++next; waiting[id] = resolve; post({ t: 'perm', id: id, msg: msg }); });
      };
      (${script("site-permissions")}
      )(ask, { geolocation: false });
      (${script("page-swipe")}
      )(function (m) { post({ t: 'swipe', msg: m }); });
      // The name a link wants its file saved under (WebView doesn't pass it on).
      var named = function (a) { if (a && a.hasAttribute && a.hasAttribute('download') && a.download) post({ t: 'name', href: a.href, name: a.download }); };
      addEventListener('click', function (e) { named(e.target && e.target.closest && e.target.closest('a[download]')); }, true);
      var click = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () { if (!this.isConnected) named(this); return click.apply(this, arguments); };
    })();
    """.trimIndent()
}

/** What the page's script said about the current touch. */
class SwipeReport {
    var started = false
    var claimed = false
    var moved = false
    var consumed = false
    fun reset() { started = false; claimed = false; moved = false; consumed = false }
}

private val HISTORY_SHOTS = 8

/** One tab's WebView and what surrounds it. */
@SuppressLint("SetJavaScriptEnabled", "RequiresFeature")
class Page(activity: Context, val key: String, val gen: Int, val profile: String) {
    val isPrivate = key.startsWith("private:")
    // Private pages are dark, as the chrome around them is; the rest follow the system.
    private val theme = when {
        isPrivate -> android.R.style.Theme_DeviceDefault_NoActionBar
        Build.VERSION.SDK_INT >= 29 -> android.R.style.Theme_DeviceDefault_DayNight
        else -> android.R.style.Theme_DeviceDefault_Light_NoActionBar
    }
    private var themed = ContextThemeWrapper(activity, theme)
    private val wrapper = MutableContextWrapper(themed)
    val webView = MelonWebView(wrapper).apply {
        drawnOnce()
        defaultFocusHighlightEnabled = false
        thinScrollBar()
    }
    val container: PageContainer
    val report = SwipeReport()

    private var viewport: ScriptHandler? = null
    private var viewportSource: String? = null
    private var pending = false
    private var failed = false
    private var loadingUrl: String? = null
    /** The names links asked for, by address. */
    val downloadNames = HashMap<String, String>()
    /** Pictures of pages left behind, for the swipe back to them: "index url" to picture. */
    private val shots = LinkedHashMap<String, Bitmap>()

    var isLoading = false
        private set
    var progress = 0.0
        private set

    init {
        WebPages.profileName(profile)?.let {
            ProfileStore.getInstance().getOrCreateProfile(it)
            WebViewCompat.setProfile(webView, it)
        }
        webView.page = this
        WebPages.usedProfiles.add(WebPages.profileName(profile))
        with(webView.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            useWideViewPort = true
            loadWithOverviewMode = true
            setSupportZoom(true)
            builtInZoomControls = true
            displayZoomControls = false
            setSupportMultipleWindows(true)
            javaScriptCanOpenWindowsAutomatically = false
            setGeolocationEnabled(true)
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            userAgentString = userAgent(false)
        }
        webView.profileCookies().setAcceptThirdPartyCookies(webView, false)
        if (Build.VERSION.SDK_INT >= 31) webView.scrollCaptureHint = View.SCROLL_CAPTURE_HINT_INCLUDE
        if (surf.melon.mobile.BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)
        webView.webViewClient = client()
        webView.webChromeClient = chrome()
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(webView, "__melonBridge", setOf("*")) { _, message, origin, mainFrame, reply ->
                val json = runCatching { Melon.json.parseToJsonElement(message.data.orEmpty()).jsonObject }.getOrNull() ?: return@addWebMessageListener
                when (json["t"]?.jsonPrimitive?.contentOrNull) {
                    "perm" -> Host.scope.launch {
                        val id = json["id"]?.jsonPrimitive?.longOrNull ?: return@launch
                        val msg = json["msg"] as? JsonObject ?: return@launch
                        val value = runCatching {
                            Melon.callRaw(
                                "web.pageMessage",
                                JsonObject(msg + params("key" to key, "origin" to originOf(origin))),
                            )
                        }.getOrDefault("false")
                        runCatching { reply.postMessage("""{"id":$id,"value":$value}""") }
                    }
                    "swipe" -> swipeMessage(json["msg"] as? JsonObject ?: return@addWebMessageListener)
                    "name" -> {
                        val href = json["href"]?.jsonPrimitive?.contentOrNull ?: return@addWebMessageListener
                        downloadNames[href] = json["name"]?.jsonPrimitive?.contentOrNull.orEmpty().take(200)
                    }
                    "blob" -> Downloads.blob(json["id"]?.jsonPrimitive?.contentOrNull.orEmpty(), json["data"]?.jsonPrimitive?.contentOrNull)
                }
            }
        }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            WebViewCompat.addDocumentStartJavaScript(webView, documentStart, setOf("*"))
        }
        webView.setDownloadListener { url, userAgent, disposition, mime, length ->
            Downloads.started(this, url, userAgent, disposition, mime, length)
        }
        container = PageContainer(wrapper, this)
    }

    /** Shown (or not) by the current activity. */
    fun attach(activity: Context) {
        if (themed.baseContext === activity) return
        themed = ContextThemeWrapper(activity, theme)
        wrapper.baseContext = themed
    }

    fun destroy() {
        (container.parent as? ViewGroup)?.removeView(container)
        container.removeCover()
        shots.clear()
        if (isPrivate) webView.clearCache(true)
        webView.stopLoading()
        (webView.parent as? ViewGroup)?.removeView(webView)
        webView.destroy()
    }

    // MARK: Loading

    private fun userAgent(desktop: Boolean): String {
        if (!desktop) return chromeUserAgent()
        val base = WebSettings.getDefaultUserAgent(Host.context)
        val chrome = Regex("Chrome/[0-9.]+").find(base)?.value ?: "Chrome/140.0.0.0"
        return "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) $chrome Safari/537.36"
    }

    /** The site's version and layout width, before its next page starts. */
    fun applyVersion(desktop: Boolean?, script: String?): Boolean {
        var changed = false
        if (desktop != null) {
            val agent = userAgent(desktop)
            if (webView.settings.userAgentString != agent) {
                webView.settings.userAgentString = agent
                changed = true
            }
            if (WebViewFeature.isFeatureSupported(WebViewFeature.USER_AGENT_METADATA)) {
                val metadata = WebSettingsCompat.getUserAgentMetadata(webView.settings)
                WebSettingsCompat.setUserAgentMetadata(
                    webView.settings,
                    UserAgentMetadata.Builder(metadata).setMobile(!desktop).setPlatform(if (desktop) "Linux" else "Android").build(),
                )
            }
        }
        if (script != null) setViewportScript(script)
        return changed
    }

    fun setViewportScript(script: String) {
        if (script == viewportSource || !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return
        viewport?.remove()
        // Only the page's own frame: `window.top` is checked, as addDocumentStartJavaScript runs in every one.
        viewport = WebViewCompat.addDocumentStartJavaScript(webView, "if (window === window.top) { $script }", setOf("*"))
        viewportSource = script
    }

    fun load(command: PageCommand) {
        val url = command.url ?: return
        applyVersion(command.desktop, command.viewport)
        failed = false
        isLoading = true
        progress = 0.05
        loadingUrl = url
        webView.loadUrl(url)
    }

    fun stop() {
        webView.stopLoading()
        isLoading = false
        report()
    }

    /** Back or forward, with the picture and version of the page it goes to. */
    fun step(back: Boolean) {
        val list = webView.copyBackForwardList()
        val target = list.getItemAtIndex(list.currentIndex + if (back) -1 else 1) ?: return
        capture()
        Melon.now<PageCommand?>("web.version", params("key" to key, "url" to target.url))?.let { applyVersion(it.desktop, it.viewport) }
        if (back) webView.goBack() else webView.goForward()
    }

    // MARK: Pictures

    /** What the page shows now, at most `maxWidth` pixels wide. */
    fun picture(maxWidth: Int = 1080): Bitmap? {
        val w = webView.width
        val h = webView.height
        // A failed load shows WebView's own error page under Melon's: not a picture of this tab.
        if (w < 10 || h < 10 || failed) return null
        val scale = minOf(1f, maxWidth.toFloat() / w)
        return runCatching {
            val bitmap = Bitmap.createBitmap((w * scale).toInt(), (h * scale).toInt(), Bitmap.Config.RGB_565)
            val canvas = Canvas(bitmap)
            canvas.drawColor(android.graphics.Color.WHITE)
            canvas.scale(scale, scale)
            canvas.translate(-webView.scrollX.toFloat(), -webView.scrollY.toFloat())
            // The page only, not where it is scrolled to.
            webView.isVerticalScrollBarEnabled = false
            webView.draw(canvas)
            webView.isVerticalScrollBarEnabled = true
            bitmap
        }.getOrNull()
    }

    /** Photographs the page on screen for the history entry it belongs to (shown behind the page when swiping back). */
    fun capture() {
        if (!webView.isAttachedToWindow) return
        val list = webView.copyBackForwardList()
        val item = list.currentItem ?: return
        val picture = picture(720) ?: return
        val shot = "${list.currentIndex} ${item.url}"
        shots.remove(shot)
        shots[shot] = picture
        while (shots.size > HISTORY_SHOTS) shots.remove(shots.keys.first())
    }

    fun shot(index: Int, url: String): Bitmap? = shots["$index $url"]

    // MARK: Reporting

    fun report() {
        val url = webView.url
        Melon.send(
            "web.state",
            params(
                "key" to key, "gen" to gen, "url" to url, "title" to title(), "canGoBack" to webView.canGoBack(),
                "canGoForward" to webView.canGoForward(), "isLoading" to isLoading, "progress" to progress,
            ),
        )
    }

    /** WebView stands the address in for a page without a title; iOS's is empty then. */
    private fun title(): String {
        // A failed load is titled by WebView's own error page ("Webpage not available"), under Melon's.
        if (failed) return ""
        val title = webView.title.orEmpty()
        val url = webView.url.orEmpty()
        return if (title.isEmpty() || url == title || url.substringAfter("://") == title || url.substringAfter("://").removeSuffix("/") == title) "" else title
    }

    private fun swipeMessage(m: JsonObject) {
        when (m["t"]?.jsonPrimitive?.contentOrNull) {
            "start" -> {
                report.started = true
                if (m["claims"]?.jsonPrimitive?.booleanOrNull == true) report.claimed = true
            }
            "move" -> report.moved = true
            "consumed" -> report.consumed = true
            else -> return
        }
        container.reportChanged()
    }

    private fun originOf(uri: Uri) = mapOf("scheme" to uri.scheme.orEmpty(), "host" to uri.host.orEmpty(), "port" to maxOf(0, uri.port))

    private fun commit(url: String) {
        pending = false
        if (failed) return
        Melon.send("web.committed", params("key" to key, "gen" to gen, "url" to url, "title" to title()))
        container.committed()
    }

    private fun fail(url: String, kind: String, code: String) {
        if (failed) return
        failed = true
        pending = false
        isLoading = false
        Melon.send("web.failed", params("key" to key, "gen" to gen, "url" to url, "kind" to kind, "code" to code))
    }

    private fun client() = object : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val url = request.url.toString()
            val web = request.url.scheme == "http" || request.url.scheme == "https"
            if (!request.isForMainFrame && web) return false
            val verdict = Melon.now<Verdict>(
                "web.navigate",
                params("key" to key, "url" to url, "mainFrame" to request.isForMainFrame, "tapped" to request.hasGesture()),
            ) ?: return false
            if (verdict.action == "stop") return true
            if (!request.isForMainFrame) return false
            // Leaving this page: keep a picture of it to show behind the page when swiping back to it.
            capture()
            failed = false
            loadingUrl = url
            // A new user agent only takes effect on a load of our own.
            if (applyVersion(verdict.desktop, verdict.viewport)) {
                view.loadUrl(url)
                return true
            }
            return false
        }

        override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
            pending = true
            failed = false
            loadingUrl = url
            isLoading = true
            report()
        }

        override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) {
            if (pending) commit(url) else report()
        }

        override fun onPageCommitVisible(view: WebView, url: String) {
            if (pending) commit(url)
            container.covered(false)
        }

        override fun onPageFinished(view: WebView, url: String) {
            if (pending) commit(url)
            isLoading = false
            progress = 1.0
            report()
            if (!failed) Melon.send("web.finished", params("key" to key, "gen" to gen, "url" to url, "title" to title()))
            container.covered(false)
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (!request.isForMainFrame) return
            val code = error.description?.toString().orEmpty()
            if (code.contains("ERR_ABORTED") || error.errorCode == ERROR_UNSUPPORTED_SCHEME) return
            val connect = error.errorCode in listOf(ERROR_CONNECT, ERROR_TIMEOUT, ERROR_IO, ERROR_FAILED_SSL_HANDSHAKE)
            val url = request.url.toString()
            fail(url, if (connect) "connect" else "other", code)
            // Android 17 keeps the local network behind a permission: asked for when a page there needs it, as the
            // iPhone does. Refused, the error stays up.
            if (code.contains("LOCAL_NETWORK_PERMISSION")) Host.scope.launch {
                if (LocalNetwork.ensure() && WebPages.pages[key] === this@Page && loadingUrl == url) view.loadUrl(url)
            }
        }

        override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
            handler.cancel()
            val failing = error.url ?: return
            // Only the page itself shows the error; a subresource with a bad certificate just doesn't load.
            if (failing == loadingUrl || failing == view.url) fail(failing, "certificate", "SSL")
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            val (k, g) = key to gen
            if (WebPages.pages[k] === this@Page) WebPages.close(k)
            Melon.send("web.gone", params("key" to k, "gen" to g))
            return true
        }
    }

    private fun chrome() = object : WebChromeClient() {
        override fun onProgressChanged(view: WebView, newProgress: Int) {
            progress = newProgress / 100.0
            if (newProgress >= 100) isLoading = false
            report()
        }

        override fun onReceivedTitle(view: WebView, title: String?) = report()

        override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message): Boolean {
            if (!isUserGesture) return false
            // target=_blank and window.open: open as a new tab of the same Space. A throwaway WebView learns the address.
            val temp = WebView(view.context)
            WebPages.profileName(profile)?.let { WebViewCompat.setProfile(temp, it) }
            var done = false
            fun open(url: String) {
                if (done) return
                done = true
                temp.stopLoading()
                Host.scope.launch {
                    temp.destroy()
                    Melon.send("web.openWindow", params("key" to key, "url" to url))
                }
            }
            temp.webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(v: WebView, request: WebResourceRequest): Boolean {
                    open(request.url.toString())
                    return true
                }

                override fun onPageStarted(v: WebView, url: String, favicon: Bitmap?) = open(url)
            }
            (resultMsg.obj as WebView.WebViewTransport).webView = temp
            resultMsg.sendToTarget()
            return true
        }

        override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, fileChooserParams: FileChooserParams): Boolean {
            Uploads.choose(callback, fileChooserParams)
            return true
        }

        override fun onPermissionRequest(request: PermissionRequest) {
            val asked = request.resources.mapNotNull {
                when (it) {
                    PermissionRequest.RESOURCE_VIDEO_CAPTURE -> it to "camera"
                    PermissionRequest.RESOURCE_AUDIO_CAPTURE -> it to "microphone"
                    else -> null
                }
            }
            val kinds = asked.map { it.second }
            // Protected video plays as it does everywhere else; anything Melon has no question for is refused.
            val protectedMedia = request.resources.filter { it == PermissionRequest.RESOURCE_PROTECTED_MEDIA_ID }
            if (kinds.isEmpty()) {
                if (protectedMedia.isEmpty()) request.deny() else request.grant(protectedMedia.toTypedArray())
                return
            }
            Host.scope.launch {
                val allowed = runCatching {
                    Melon.call<Boolean>("web.permission", params("key" to key, "kinds" to kinds, "origin" to originOf(request.origin)))
                }.getOrDefault(false)
                runCatching { if (allowed) request.grant(asked.map { it.first }.toTypedArray()) else request.deny() }
            }
        }

        override fun onGeolocationPermissionsShowPrompt(origin: String, callback: GeolocationPermissions.Callback) {
            Host.scope.launch {
                val allowed = runCatching {
                    Melon.call<Boolean>("web.permission", params("key" to key, "kinds" to listOf("location"), "origin" to originOf(Uri.parse(origin))))
                }.getOrDefault(false)
                // Not retained: Melon's own per-site choice decides each time.
                callback.invoke(origin, allowed, false)
            }
        }

        override fun onJsAlert(view: WebView, url: String?, message: String?, result: JsResult): Boolean {
            pageDialog(url, message, cancel = null, result = result) { result.confirm() }
            return true
        }

        override fun onJsConfirm(view: WebView, url: String?, message: String?, result: JsResult): Boolean {
            pageDialog(url, message, cancel = tr("Cancel"), result = result) { result.confirm() }
            return true
        }

        override fun onJsPrompt(view: WebView, url: String?, message: String?, defaultValue: String?, result: JsPromptResult): Boolean {
            pageDialog(url, message, cancel = tr("Cancel"), text = defaultValue.orEmpty(), result = result) { result.confirm(it) }
            return true
        }

        override fun onShowCustomView(view: View, callback: CustomViewCallback) {
            WebPages.fullScreen = view to callback
        }

        override fun onHideCustomView() {
            WebPages.fullScreen = null
        }
    }

    /** One alert, confirm or prompt: Swift titles and counts them (PageDialogGate), and says once they're stopped. */
    private fun pageDialog(url: String?, message: String?, cancel: String?, text: String? = null, result: JsResult, ok: (String) -> Unit) {
        Host.scope.launch {
            val shown = runCatching { Melon.call<ShownDialog?>("web.dialog", params("key" to key, "frame" to url.orEmpty())) }.getOrNull()
            if (shown == null) {
                result.cancel()
                return@launch
            }
            val actions = listOfNotNull("OK", shown.stop)
            PageDialog.show(PageDialog(shown.title, message.orEmpty(), cancel, actions, preferred = "OK", text = text, onDismiss = { result.cancel() }) { action, typed ->
                if (action == "OK") {
                    ok(typed)
                } else {
                    if (action != null) Melon.send("web.dialogStop", params("key" to key, "frame" to url.orEmpty()))
                    result.cancel()
                }
            })
        }
    }
}

/** A slim rounded bar at the edge, as iOS has, rather than Android's wide block. */
private fun WebView.thinScrollBar() {
    val dp = resources.displayMetrics.density
    scrollBarSize = (6 * dp).toInt()
    isHorizontalScrollBarEnabled = false
    if (android.os.Build.VERSION.SDK_INT >= 29) {
        val thumb = android.graphics.drawable.GradientDrawable().apply {
            cornerRadius = 2 * dp
            setColor(0x66808080)
            setSize((3 * dp).toInt(), 0)
        }
        verticalScrollbarThumbDrawable = android.graphics.drawable.InsetDrawable(thumb, 0, (3 * dp).toInt(), (3 * dp).toInt(), (3 * dp).toInt())
        verticalScrollbarTrackDrawable = null
    }
}

/** The WebView with what the chrome needs to know about its scrolling. */
class MelonWebView(context: Context) : WebView(context) {
    var page: Page? = null
    var touching = false
    /** The page itself tried to scroll past its top during this touch (not an area inside it). */
    var pulledPastTop = false
    private var userScrollAt = 0L
    private var pendingDy = 0f
    private var sendScheduled = false

    fun profileCookies(): android.webkit.CookieManager {
        val name = page?.profile?.let(WebPages::profileName)
        return name?.let { ProfileStore.getInstance().getProfile(it)?.cookieManager } ?: android.webkit.CookieManager.getInstance()
    }

    override fun onOverScrolled(scrollX: Int, scrollY: Int, clampedX: Boolean, clampedY: Boolean) {
        super.onOverScrolled(scrollX, scrollY, clampedX, clampedY)
        if (clampedY && scrollY <= 0 && touching) pulledPastTop = true
    }

    override fun onScrollChanged(l: Int, t: Int, oldl: Int, oldt: Int) {
        super.onScrollChanged(l, t, oldl, oldt)
        // Only the person's own scrolling (and its fling) moves the toolbar, not a page scrolling itself.
        val now = android.os.SystemClock.uptimeMillis()
        if (!touching && now - userScrollAt > 120) return
        userScrollAt = now
        pendingDy += t - oldt
        if (sendScheduled) return
        sendScheduled = true
        postOnAnimation {
            sendScheduled = false
            val density = resources.displayMetrics.density
            val range = computeVerticalScrollRange()
            val extent = computeVerticalScrollExtent()
            Melon.send(
                "web.scroll",
                params(
                    "key" to (page?.key ?: ""), "y" to scrollY / density, "dy" to pendingDy / density,
                    "maxY" to maxOf(0, range - extent) / density, "isScrollable" to (range > extent + 120 * density),
                ),
            )
            pendingDy = 0f
        }
    }

    fun scrollsSideways(direction: Int) = canScrollHorizontally(direction)
    fun zoomedIn(): Boolean = computeHorizontalScrollRange() > computeHorizontalScrollExtent() + 1
    override fun computeHorizontalScrollRange(): Int = super.computeHorizontalScrollRange()
    override fun computeHorizontalScrollExtent(): Int = super.computeHorizontalScrollExtent()
}

/** For the pictures the chrome sends Swift. */
fun jsonString(value: String): String = JSONObject.quote(value)
