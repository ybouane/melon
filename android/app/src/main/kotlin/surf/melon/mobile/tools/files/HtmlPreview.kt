package surf.melon.mobile.tools.files

import android.annotation.SuppressLint
import android.view.ViewGroup
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.QuestionMark
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.viewinterop.AndroidView
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.ByteArrayInputStream
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.ui.drawnOnce

/**
 * An HTML file run in a sandbox, as the desktop editor's Preview does (iOS's HTMLPreview): the page Swift builds runs in
 * a web view that shares nothing with browsing and can't navigate anywhere.
 */
@SuppressLint("SetJavaScriptEnabled")
@Composable
fun HtmlPreview(key: String, contentID: Int) {
    val page by produceState<String?>(null, key, contentID) {
        value = runCatching { Melon.call<String>("files.file.html", params("key" to key)) }.getOrNull()
    }
    var crashed by remember(key, contentID) { mutableStateOf(false) }
    val html = page ?: return Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
    if (crashed) return Message(Icons.Outlined.QuestionMark, "No Preview", "The page stopped working. Show the source to read it.")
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
                webViewClient = object : WebViewClient() {
                    // The page is loaded once and goes nowhere after: links, refreshes and form posts do nothing.
                    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true
                    // Without this the app dies with the web view's renderer (a page can use up its memory).
                    override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean { crashed = true; return true }
                    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                        if (request.isForMainFrame && request.url.scheme != "data") {
                            WebResourceResponse("text/plain", "utf-8", 204, "No Content", emptyMap(), ByteArrayInputStream(ByteArray(0)))
                        } else null
                }
            }
        },
        modifier = Modifier.fillMaxSize().semantics { contentDescription = "HTML preview" },
        update = { if (it.tag != html) { it.tag = html; it.loadDataWithBaseURL(null, html, "text/html", "utf-8", null) } },
        onRelease = { it.destroy() },
    )
}
