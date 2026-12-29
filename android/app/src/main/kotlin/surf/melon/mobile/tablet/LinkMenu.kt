package surf.melon.mobile.tablet

import android.os.Handler
import android.os.Looper
import android.os.Message
import android.view.HapticFeedbackConstants
import android.webkit.MimeTypeMap
import android.webkit.WebView
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import surf.melon.mobile.browser.Downloads
import surf.melon.mobile.browser.Page
import surf.melon.mobile.browser.PageCommand
import surf.melon.mobile.core.Host as AppHost
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.drawer.shareLink
import surf.melon.mobile.ui.AlertButton
import surf.melon.mobile.ui.AlertDialog
import surf.melon.mobile.core.tr

/** A long press (or secondary click) on a web page's link or picture: what WebKit offers on the iPhone and iPad on its own. */
object LinkMenu {
    private class Link(val page: Page, val url: String?, val image: String?)

    private var shown by mutableStateOf<Link?>(null)

    fun attach(page: Page) {
        val web = page.webView
        web.setOnLongClickListener {
            val hit = web.hitTestResult
            when (hit.type) {
                WebView.HitTestResult.SRC_ANCHOR_TYPE -> show(page, hit.extra, image = null)
                WebView.HitTestResult.IMAGE_TYPE -> show(page, null, hit.extra)
                // A linked picture: the result is the picture's address, the link's is asked for.
                WebView.HitTestResult.SRC_IMAGE_ANCHOR_TYPE -> {
                    val image = hit.extra
                    val handler = object : Handler(Looper.getMainLooper()) {
                        override fun handleMessage(message: Message) = show(page, message.data.getString("url"), image)
                    }
                    web.requestFocusNodeHref(handler.obtainMessage())
                }
                else -> return@setOnLongClickListener false
            }
            true
        }
    }

    private fun show(page: Page, url: String?, image: String?) {
        val link = url?.takeIf { it.startsWith("http://") || it.startsWith("https://") }
        val picture = image?.takeIf { it.startsWith("http://") || it.startsWith("https://") || it.startsWith("data:") }
        if (link == null && picture == null) return
        page.webView.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
        shown = Link(page, link, picture)
    }

    /** Through the usual download question; the file lands in Downloads (iPhone saves to Photos). */
    private fun save(page: Page, image: String) {
        val type = MimeTypeMap.getSingleton().getMimeTypeFromExtension(MimeTypeMap.getFileExtensionFromUrl(image))
        Downloads.started(page, image, page.webView.settings.userAgentString, null, type, 0)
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
            title = { Text(link.url ?: link.image.orEmpty(), maxLines = 2, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodyMedium) },
            text = {
                Column {
                    link.url?.let { url ->
                        action(tr("Open Link")) {
                            Melon.now<PageCommand?>("web.version", params("key" to link.page.key, "url" to url))
                                ?.let { link.page.applyVersion(it.desktop, it.viewport) }
                            link.page.webView.loadUrl(url)
                        }
                        action(tr("Open in New Tab")) { Melon.send("web.openWindow", params("key" to link.page.key, "url" to url)) }
                        action(tr("Copy Link")) { AppHost.dispatch("clipboard.copy", 0, params("text" to url).toString()) }
                        action(tr("Share…")) { shareLink(url) }
                    }
                    link.image?.let { image -> action(tr("Save Image")) { save(link.page, image) } }
                }
            },
            confirmButton = {},
            dismissButton = { AlertButton(onClick = dismiss) { Text(tr("Cancel")) } },
        )
    }
}
