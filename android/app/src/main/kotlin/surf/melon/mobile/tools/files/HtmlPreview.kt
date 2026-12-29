package surf.melon.mobile.tools.files

import android.annotation.SuppressLint
import android.os.Handler
import android.os.Looper
import android.view.ViewGroup
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.QuestionMark
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.ByteArrayInputStream
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.ui.drawnOnce
import surf.melon.mobile.core.tr

/** The page Swift built: with web content or without, and whether that is allowed for good in this Space. */
@Serializable
private data class Page(val html: String, val web: Boolean, val always: Boolean)

/** What the page's helper script said, once Swift has checked it is the helper speaking. */
@Serializable
private data class Heard(val blocked: Boolean = false, val file: String? = null, val mail: String? = null)

/**
 * An HTML file run in a sandbox, as the desktop editor's Preview does (iOS's HTMLPreview): the page Swift builds runs in
 * a web view that shares nothing with browsing and can't navigate anywhere. A tapped link is told by the page's helper
 * script; [onOpen] shows a file of the Space it names.
 */
@SuppressLint("SetJavaScriptEnabled", "JavascriptInterface")
@Composable
fun HtmlPreview(key: String, contentID: Int, onOpen: (String) -> Unit) {
    var once by remember(key) { mutableStateOf(false) }
    var changed by remember(key) { mutableIntStateOf(0) } // "Always" or "Stop" was tapped
    var blocked by remember(key, contentID) { mutableStateOf(false) }
    val page by produceState<Page?>(null, key, contentID, once, changed) {
        value = runCatching { Melon.call<Page>("files.file.html", params("key" to key, "web" to once)) }.getOrNull()
    }
    var crashed by remember(key, contentID) { mutableStateOf(false) }
    val shown = page ?: return Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
    if (crashed) return Message(Icons.Outlined.QuestionMark, tr("No Preview"), tr("The page stopped working. Show the source to read it."))
    val scope = rememberCoroutineScope()
    val links = LocalUriHandler.current
    val open by rememberUpdatedState(onOpen)
    val said by rememberUpdatedState { message: String ->
        scope.launch {
            val heard = runCatching { Melon.call<Heard>("files.file.htmlSaid", params("key" to key, "message" to message)) }.getOrNull()
            if (heard?.blocked == true) blocked = true
            heard?.file?.let { open(it) }
            heard?.mail?.let { runCatching { links.openUri(it) } }
        }
        Unit
    }
    Column(Modifier.fillMaxSize()) {
        if (shown.web || blocked) Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp)) {
            Text(
                if (!shown.web) tr("This page tried to load content from the web.")
                else if (shown.always) tr("Web content is allowed in this Space.") else tr("Web content is allowed."),
                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Row {
                if (shown.web) TextButton({
                    Melon.send("files.file.htmlStop", params("key" to key))
                    once = false
                    blocked = false
                    changed++
                }) { Text(tr("Stop Allowing")) }
                else {
                    TextButton({ once = true }) { Text(tr("Allow Once")) }
                    TextButton({
                        Melon.send("files.file.htmlAlways", params("key" to key))
                        changed++
                    }) { Text(tr("Always in This Space")) }
                }
            }
        }
        PageView(shown.html, Modifier.weight(1f).fillMaxWidth(), { said(it) }) { crashed = true }
    }
}

/** What the page calls (`window.melonPreview.post`): it can only hand over a string. */
private class Speaker(private val heard: (String) -> Unit) {
    @JavascriptInterface
    fun post(message: String) {
        Handler(Looper.getMainLooper()).post { heard(message) }
    }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun PageView(html: String, modifier: Modifier, heard: (String) -> Unit, crashed: () -> Unit) {
    val speak by rememberUpdatedState(heard)
    val gone by rememberUpdatedState(crashed)
    AndroidView(
        factory = { context ->
            WebView(context).apply {
                drawnOnce()
                // Sized by its parent: with wrap-content params the page's viewport height (vh) is zero.
                layoutParams = ViewGroup.LayoutParams(MATCH_PARENT, MATCH_PARENT)
                if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
                    // Before anything loads: its own cookies and storage, none of the Space's sign-ins.
                    WebViewCompat.setProfile(this, "melon-file-preview")
                } else {
                    CookieManager.getInstance().setAcceptThirdPartyCookies(this, false)
                }
                settings.javaScriptEnabled = true
                settings.javaScriptCanOpenWindowsAutomatically = false
                settings.allowFileAccess = false
                settings.allowContentAccess = false
                settings.cacheMode = WebSettings.LOAD_NO_CACHE
                settings.useWideViewPort = true
                addJavascriptInterface(Speaker { speak(it) }, "melonPreview")
                webViewClient = object : WebViewClient() {
                    // The page is loaded once and goes nowhere after: links, refreshes and form posts don't navigate.
                    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true
                    // Without this the app dies with the web view's renderer (a page can use up its memory).
                    override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean { gone(); return true }
                    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                        if (request.isForMainFrame && request.url.scheme != "data") {
                            WebResourceResponse("text/plain", "utf-8", 204, "No Content", emptyMap(), ByteArrayInputStream(ByteArray(0)))
                        } else null
                }
            }
        },
        modifier = modifier.semantics { contentDescription = tr("HTML preview") },
        update = { if (it.tag != html) { it.tag = html; it.loadDataWithBaseURL(null, html, "text/html", "utf-8", null) } },
        onRelease = { it.destroy() },
    )
}
