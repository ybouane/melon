package surf.melon.mobile.tablet

import android.os.Handler
import android.os.Looper
import android.os.Message
import android.view.HapticFeedbackConstants
import android.webkit.WebView
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import surf.melon.mobile.browser.Page
import surf.melon.mobile.browser.PageCommand
import surf.melon.mobile.core.Host as AppHost
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.drawer.shareLink

/** A long press (or secondary click) on a web page's link: what WebKit offers on the iPhone and iPad on its own. */
object LinkMenu {
    private class Link(val page: Page, val url: String)

    private var shown by mutableStateOf<Link?>(null)

    fun attach(page: Page) {
        val web = page.webView
        web.setOnLongClickListener {
            val hit = web.hitTestResult
            when (hit.type) {
                WebView.HitTestResult.SRC_ANCHOR_TYPE -> show(page, hit.extra.orEmpty())
                // A linked picture: the result is the picture's address, the link's is asked for.
                WebView.HitTestResult.SRC_IMAGE_ANCHOR_TYPE -> {
                    val handler = object : Handler(Looper.getMainLooper()) {
                        override fun handleMessage(message: Message) = show(page, message.data.getString("url").orEmpty())
                    }
                    web.requestFocusNodeHref(handler.obtainMessage())
                }
                else -> return@setOnLongClickListener false
            }
            true
        }
    }

    private fun show(page: Page, url: String) {
        if (!url.startsWith("http://") && !url.startsWith("https://")) return
        page.webView.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
        shown = Link(page, url)
    }

    @Composable
    fun Host() {
        val link = shown ?: return
        val dismiss = { shown = null }
        @Composable
        fun action(title: String, run: () -> Unit) {
            Text(
                title,
                Modifier.fillMaxWidth().clickable {
                    dismiss()
                    run()
                }.padding(vertical = 13.dp, horizontal = 4.dp),
                // The dialog's own text colour is the quiet one, which reads as a disabled row.
                color = MaterialTheme.colorScheme.onSurface,
                style = MaterialTheme.typography.bodyLarge,
            )
        }
        AlertDialog(
            onDismissRequest = dismiss,
            title = { Text(link.url, maxLines = 2, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodyMedium) },
            text = {
                Column {
                    action("Open Link") {
                        Melon.now<PageCommand?>("web.version", params("key" to link.page.key, "url" to link.url))
                            ?.let { link.page.applyVersion(it.desktop, it.viewport) }
                        link.page.webView.loadUrl(link.url)
                    }
                    action("Open in New Tab") { Melon.send("web.openWindow", params("key" to link.page.key, "url" to link.url)) }
                    action("Copy Link") { AppHost.dispatch("clipboard.copy", 0, params("text" to link.url).toString()) }
                    action("Share…") { shareLink(link.url) }
                }
            },
            confirmButton = {},
            dismissButton = { TextButton(onClick = dismiss) { Text("Cancel") } },
        )
    }
}
