package surf.melon.mobile.notes

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Rect
import android.os.Handler
import android.os.Looper
import android.view.ActionMode
import android.view.Menu
import android.view.MenuItem
import android.view.View
import android.view.ViewGroup
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.viewinterop.AndroidView
import java.util.UUID
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import surf.melon.mobile.core.Host
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.ui.drawnOnce
import surf.melon.mobile.core.tr

// The notes editor page (the iPhone's own build of it) in a web view. Swift's `NoteEditorSession` talks to it: what the
// page posts goes to Swift, and Swift's scripts run in the page.

private val main = Handler(Looper.getMainLooper())

/** The pages on show, by key, for what Swift asks of them. */
private val pages = HashMap<String, EditorPage>()

/** What the editor uses that the system WebView of an older phone may lack (it isn't always kept up to date). */
private const val OLDER_WEBVIEWS = """
const add = (o, k, value) => { if (!(k in o)) Object.defineProperty(o, k, { value, writable: true, configurable: true }) };
function at(i) { i = Math.trunc(i) || 0; return this[i < 0 ? this.length + i : i] }
[Array, String, Object.getPrototypeOf(Int8Array)].forEach((c) => add(c.prototype, "at", at));
add(Object, "hasOwn", (o, k) => Object.prototype.hasOwnProperty.call(o, k));
add(Array.prototype, "findLast", function (f, t) { for (let i = this.length - 1; i >= 0; i--) if (f.call(t, this[i], i, this)) return this[i] });
add(Array.prototype, "findLastIndex", function (f, t) { for (let i = this.length - 1; i >= 0; i--) if (f.call(t, this[i], i, this)) return i; return -1 });
add(Array.prototype, "toSorted", function (f) { return this.slice().sort(f) });
add(Array.prototype, "toReversed", function () { return this.slice().reverse() });
"""

/** The page as built for iOS, plus the one thing it expects of WebKit: its message handler. */
private val source: String by lazy {
    val page = Host.context.assets.open("notes-editor/index.html").bufferedReader().use { it.readText() }
    val shim = "<script>window.webkit={messageHandlers:{notes:{postMessage:function(m){melonNotesNative.post(JSON.stringify(m))}}}};(()=>{$OLDER_WEBVIEWS})()</script>"
    page.replaceFirst("<head>", "<head>$shim")
}

private class EditorPage(val key: String) {
    var web: WebView? = null

    fun load() {
        val web = web ?: return
        Melon.send("notes.editor.loading", params("key" to key))
        web.loadDataWithBaseURL("file:///android_asset/notes-editor/index.html", source, "text/html", "utf-8", null)
    }

    @JavascriptInterface
    fun post(message: String) {
        main.post { if (pages[key] === this) Melon.send("notes.editor.message", params("key" to key, "message" to message)) }
    }

    /** Let the page hand over what it hasn't yet, then end the session. */
    fun close() {
        val web = web
        var done = false
        fun finish() {
            if (done) return
            done = true
            Melon.send("notes.editor.close", params("key" to key))
            pages.remove(key)
            web?.destroy()
            this.web = null
        }
        if (web == null) return finish()
        // What the page posts while flushing is delivered before the session ends.
        web.evaluateJavascript("window.dispatchEvent(new Event('pagehide'))") { main.postDelayed({ finish() }, 150) }
        main.postDelayed({ finish() }, 1500)
    }
}

private const val SHOW_CARET = """(() => {
  const s = getSelection();
  if (!s || !s.rangeCount) return;
  let r = s.getRangeAt(0).getBoundingClientRect();
  if (!r.height) {
    const n = s.focusNode;
    r = (n.nodeType === 1 ? n : n.parentElement).getBoundingClientRect();
  }
  const over = r.bottom + 28 - innerHeight;
  if (over > 0) scrollBy({ top: over, behavior: "smooth" });
})()"""

/** The system's selection menu goes under the selection: above it is the editor's own formatting toolbar. */
private class EditorWebView(context: Context) : WebView(context) {
    /** Scrolled into the note, told on change. */
    var onScrolled: (Boolean) -> Unit = {}
    private var scrolled = false

    init {
        defaultFocusHighlightEnabled = false
        if (surf.melon.mobile.BuildConfig.DEBUG) setWebContentsDebuggingEnabled(true)
    }

    /**
     * Only a note with more below than the large header takes up counts: a shorter one would have nothing left to scroll
     * once the editor grew, spring back to the top, and flip the header back and forth (as on the iPhone).
     */
    override fun onScrollChanged(l: Int, t: Int, oldl: Int, oldt: Int) {
        super.onScrollChanged(l, t, oldl, oldt)
        val density = resources.displayMetrics.density
        val now = when {
            !scrolled && t > 32 * density && computeVerticalScrollRange() - height > 160 * density -> true
            scrolled && t <= 1 -> false
            else -> scrolled
        }
        if (now != scrolled) {
            scrolled = now
            onScrolled(now)
        }
    }

    /** The keyboard came up over the line being edited: bring it back into view. */
    override fun onSizeChanged(w: Int, h: Int, ow: Int, oh: Int) {
        super.onSizeChanged(w, h, ow, oh)
        if (h < oh && hasFocus()) postDelayed({ evaluateJavascript(SHOW_CARET, null) }, 120)
    }

    override fun startActionMode(callback: ActionMode.Callback, type: Int): ActionMode? {
        val below = object : ActionMode.Callback2() {
            override fun onCreateActionMode(mode: ActionMode, menu: Menu) = callback.onCreateActionMode(mode, menu)
            override fun onPrepareActionMode(mode: ActionMode, menu: Menu) = callback.onPrepareActionMode(mode, menu)
            override fun onActionItemClicked(mode: ActionMode, item: MenuItem) = callback.onActionItemClicked(mode, item)
            override fun onDestroyActionMode(mode: ActionMode) = callback.onDestroyActionMode(mode)

            override fun onGetContentRect(mode: ActionMode, view: View, outRect: Rect) {
                if (callback is ActionMode.Callback2) callback.onGetContentRect(mode, view, outRect)
                else super.onGetContentRect(mode, view, outRect)
                // The menu sits above the rectangle it is given: hand it one far enough under the selection (past its
                // handles) that the menu lands below the text.
                outRect.top = outRect.bottom + (96 * resources.displayMetrics.density).toInt()
                outRect.bottom = outRect.top + 1
            }
        }
        return super.startActionMode(below, type)
    }
}

/** [noteId]'s text. */
// JavascriptInterface: lint loses EditorPage's type through `remember`; its `post` is annotated.
@SuppressLint("SetJavaScriptEnabled", "JavascriptInterface")
@Composable
fun NoteEditorWeb(noteId: String, spaceId: String, modifier: Modifier = Modifier, onScrolled: (Boolean) -> Unit = {}) {
    val scrolled by rememberUpdatedState(onScrolled)
    val dark = isSystemInDarkTheme()
    var renderer by remember { mutableIntStateOf(0) }
    key(noteId, renderer) {
        val page: EditorPage = remember { EditorPage(UUID.randomUUID().toString()) }
        DisposableEffect(page) { onDispose { page.close() } }
        AndroidView(
            factory = { context: Context ->
                EditorWebView(context).apply {
                    drawnOnce()
                    this.onScrolled = { scrolled(it) }
                    // Sized by its parent: with wrap-content params the page's viewport height (vh) is zero.
                    layoutParams = ViewGroup.LayoutParams(MATCH_PARENT, MATCH_PARENT)
                    settings.javaScriptEnabled = true
                    settings.allowFileAccess = false
                    settings.allowContentAccess = false
                    setBackgroundColor(0)
                    addJavascriptInterface(page, "melonNotesNative")
                    webViewClient = object : WebViewClient() {
                        // The page stays put; links open as tabs (Swift checks them).
                        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                            val url = request.url.toString()
                            if (request.hasGesture() && (url.startsWith("http://") || url.startsWith("https://"))) {
                                val message = buildJsonObject { put("type", JsonPrimitive("openLink")); put("url", url) }
                                Melon.send("notes.editor.message", params("key" to page.key, "message" to message.toString()))
                            }
                            return true
                        }

                        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                            page.web = null
                            view.destroy()
                            renderer++
                            return true
                        }
                    }
                    page.web = this
                    pages[page.key] = page
                    Melon.send("notes.editor.open", params("key" to page.key, "noteId" to noteId, "spaceId" to spaceId, "dark" to dark))
                }
            },
            modifier = modifier.semantics { contentDescription = tr("Note text") },
        )
        // The page takes its theme when it loads.
        LaunchedEffect(page, dark) { Melon.send("notes.editor.theme", params("key" to page.key, "dark" to dark)) }
    }
}

/** What Swift asks of this feature. */
fun installNotesHost(context: Context) {
    Host.onSync("notes.emojiData") { context.assets.open("emoji-data.json").use { it.readBytes() } }
    Host.on("notes.editor.load") { p -> pages[p.getValue("key").jsonPrimitive.content]?.load() }
    Host.on("notes.editor.script") { p ->
        pages[p.getValue("key").jsonPrimitive.content]?.web?.evaluateJavascript(p.getValue("js").jsonPrimitive.content, null)
    }
}
