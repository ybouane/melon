package surf.melon.mobile.tools.files

import android.annotation.SuppressLint
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.print.PrintAttributes
import android.print.PrintManager
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import kotlinx.serialization.Serializable

/** What Swift built to be printed: an HTML file's page, or a Markdown file laid out as one. */
@Serializable
data class Paper(val name: String, val html: String)

/** The web view being printed: it has to live until the system has read it. */
private var printing: WebView? = null

/** Loads the page in a web view of its own, then hands it to the system's print screen. [context] must be an activity's. */
@SuppressLint("SetJavaScriptEnabled")
fun printPage(context: Context, paper: Paper) {
    printing = WebView(context).apply {
        settings.javaScriptEnabled = true
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        webViewClient = object : WebViewClient() {
            private var done = false
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true
            override fun onPageFinished(view: WebView, url: String?) {
                if (done) return
                done = true
                // What the page's scripts draw once loaded. (A view's own postDelayed waits for it to be on screen.)
                Handler(Looper.getMainLooper()).postDelayed({
                    val manager = context.getSystemService(Context.PRINT_SERVICE) as PrintManager
                    manager.print(paper.name, view.createPrintDocumentAdapter(paper.name), PrintAttributes.Builder().build())
                }, 500)
            }
        }
        loadDataWithBaseURL(null, paper.html, "text/html", "utf-8", null)
    }
}
