package surf.melon.mobile.tools.files

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.Typeface
import android.text.Editable
import android.text.InputType
import android.text.TextWatcher
import android.text.method.ArrowKeyMovementMethod
import android.text.style.BackgroundColorSpan
import android.text.style.ForegroundColorSpan
import android.util.TypedValue
import android.view.GestureDetector
import android.view.Gravity
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import android.widget.OverScroller
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.viewinterop.AndroidView
import kotlin.math.max
import kotlin.math.min
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import surf.melon.mobile.core.Host
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.core.tr

// The code editor: an EditText with a line-number gutter and the iPhone's syntax colors (Swift tokenizes what is on
// screen). The view keeps the text; nothing copies a big file on each keystroke.

/** What stays of an open file while its screen is away (a tab switched, a layout change). */
class EditorState(val key: String) {
    var editing by mutableStateOf(false)
    var dirty by mutableStateOf(false)
    var markdownSource by mutableStateOf(false)
    var markdownEditPreview by mutableStateOf(false)
    var htmlPreview by mutableStateOf(false)
    var findOpen by mutableStateOf(false)
    /** The content the editor holds, as Swift numbers it; -1 before it has any. */
    var loaded by mutableStateOf(-1)
    var draft: CharSequence = ""
    /** The line to scroll to once the file is in. */
    var pendingLine: Int? = null
    var view: CodeEditText? = null

    val text: String get() = draft.toString()

    fun load(content: String, contentID: Int) {
        draft = content
        dirty = false
        loaded = contentID
        view?.show(content)
    }
}

/** An open file's state, by screen key, until the file is closed. */
object EditorStates {
    private val states = HashMap<String, EditorState>()
    operator fun get(key: String): EditorState = states.getOrPut(key) { EditorState(key) }
    fun peek(key: String): EditorState? = states[key]
    fun drop(key: String) { states.remove(key) }
}

@Serializable
private data class Tokens(val ready: Boolean, val stale: Boolean, val start: Int, val end: Int, val tokens: List<Int>)

private class CodeSpan(color: Int) : ForegroundColorSpan(color)
private class FindSpan(color: Int) : BackgroundColorSpan(color)

data class EditorColors(
    val text: Int, val background: Int, val number: Int, val currentNumber: Int, val separator: Int, val selection: Int, val found: Int, val current: Int, val syntax: List<Int>,
)

@SuppressLint("ViewConstructor", "ClickableViewAccessibility", "AppCompatCustomView")
class CodeEditText(context: Context, private val state: EditorState) : EditText(context) {
    private val density = resources.displayMetrics.density
    private val numbers = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        typeface = Typeface.MONOSPACE
        textSize = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, 11f, resources.displayMetrics)
        textAlign = Paint.Align.RIGHT
    }
    private val gutterFill = Paint()
    private val separator = Paint()
    private val lineBounds = Rect()
    private var colors: EditorColors? = null
    private var loading = false
    private var editable = false
    private var wraps = true
    private var lineNumbers = true
    private var configured = false

    private var newlines = IntArray(0)
    private var indexed = false
    private var generation = 0
    private var coveredFrom = 0
    private var coveredTo = 0
    private var highlighting: Job? = null
    private var widest = -1f

    private val scroller = OverScroller(context)
    private val flinger = GestureDetector(context, object : GestureDetector.SimpleOnGestureListener() {
        override fun onFling(e1: MotionEvent?, e2: MotionEvent, velocityX: Float, velocityY: Float): Boolean {
            val l = layout ?: return false
            if (hasSelection()) return false
            val maxY = max(0, l.height + compoundPaddingTop + compoundPaddingBottom - height)
            val maxX = if (wraps) 0 else max(0, (longestLine() + compoundPaddingLeft + compoundPaddingRight).toInt() - width)
            scroller.fling(scrollX, scrollY, -velocityX.toInt(), -velocityY.toInt(), 0, max(maxX, scrollX), 0, max(maxY, scrollY))
            postInvalidateOnAnimation()
            return false
        }
    })

    init {
        // Code reads left to right in every language.
        layoutDirection = LAYOUT_DIRECTION_LTR
        textDirection = TEXT_DIRECTION_LTR
        background = null
        gravity = Gravity.TOP or Gravity.START
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
        importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
        isVerticalScrollBarEnabled = true
        imeOptions = EditorInfo.IME_FLAG_NO_EXTRACT_UI or EditorInfo.IME_FLAG_NO_FULLSCREEN
        contentDescription = tr("File text")
        addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence, start: Int, count: Int, after: Int) {}
            override fun afterTextChanged(s: Editable) {}
            override fun onTextChanged(s: CharSequence, start: Int, before: Int, count: Int) {
                indexed = false
                widest = -1f
                if (loading) return
                state.draft = text
                state.dirty = true
                generation++
                coveredTo = 0
                Melon.send("files.code.edit", params(
                    "key" to state.key, "start" to start, "before" to before,
                    "text" to s.subSequence(start, start + count).toString(), "length" to s.length,
                ))
                updateGutter()
                scheduleHighlight()
            }
        })
    }

    /** Put [content] in the view (a load or a revert), not an edit. */
    fun show(content: CharSequence) {
        loading = true
        setText(content.toString(), android.widget.TextView.BufferType.EDITABLE)
        loading = false
        state.draft = text
        scrollTo(0, 0)
        generation++
        coveredTo = 0
        updateGutter()
        scheduleHighlight(0)
        state.pendingLine?.let { line ->
            state.pendingLine = null
            Host.scope.launch { reveal(line) }
        }
    }

    /** Scroll a line to the upper third of the screen and mark it for a moment. */
    private suspend fun reveal(line: Int) {
        // A file just opened may not be laid out yet.
        repeat(40) { if (layout == null || height == 0) delay(50) }
        val l = layout ?: return
        val s = text ?: return
        index()
        val start = if (line <= 1) 0 else (newlines.getOrNull(line - 2)?.plus(1) ?: s.length)
        val end = newlines.getOrNull(line - 1) ?: s.length
        val mark = BackgroundColorSpan(0x4DFFCC00)
        if (end > start) s.setSpan(mark, start, end, Editable.SPAN_EXCLUSIVE_EXCLUSIVE)
        val top = l.getLineTop(l.getLineForOffset(start)) + totalPaddingTop - height / 3
        val bottom = max(0, l.height + compoundPaddingTop + compoundPaddingBottom - height)
        scrollTo(0, top.coerceIn(0, bottom))
        delay(1600)
        text.removeSpan(mark)
    }

    /** Back with a view made anew: Swift may still hold the text as the last one had it. */
    fun restore() {
        show(state.draft)
        if (state.dirty) Melon.send("files.code.reset", params("key" to state.key, "text" to state.text))
    }

    fun apply(editable: Boolean, wraps: Boolean, lineNumbers: Boolean, colors: EditorColors) {
        val first = !configured
        if (first || this.colors != colors) {
            this.colors = colors
            setTextColor(colors.text)
            setBackgroundColor(colors.background)
            highlightColor = colors.selection
            numbers.color = colors.number
            gutterFill.color = colors.background
            coveredTo = 0
            scheduleHighlight(0)
        }
        var reflow = first
        if (first || this.editable != editable) {
            this.editable = editable
            // Changing how the view is used sets its text again, which is no edit.
            loading = true
            if (editable) {
                setTextIsSelectable(false)
                inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
                showSoftInputOnFocus = true
                isFocusable = true
                isFocusableInTouchMode = true
                isCursorVisible = true
                movementMethod = ArrowKeyMovementMethod.getInstance()
            } else {
                hideKeyboard()
                keyListener = null
                showSoftInputOnFocus = false
                setTextIsSelectable(true)
                isCursorVisible = false
            }
            typeface = Typeface.MONOSPACE
            loading = false
            coveredTo = 0
            scheduleHighlight(0)
            reflow = true
        }
        if (reflow || this.wraps != wraps) {
            this.wraps = wraps
            setHorizontallyScrolling(!wraps)
            if (wraps) scrollTo(0, scrollY)
        }
        this.lineNumbers = lineNumbers
        configured = true
        updateGutter()
    }

    fun beginEditing() {
        requestFocus()
        post { context.getSystemService(InputMethodManager::class.java).showSoftInput(this, 0) }
    }

    fun hideKeyboard() {
        context.getSystemService(InputMethodManager::class.java).hideSoftInputFromWindow(windowToken, 0)
        clearFocus()
    }

    suspend fun insertIndent() {
        val indent = Melon.call<String>("files.code.indent", params("text" to state.text.take(20_000)))
        val from = max(0, min(selectionStart, selectionEnd))
        val to = max(0, max(selectionStart, selectionEnd))
        text.replace(from, to, indent)
        setSelection(from + indent.length)
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {
        if (editable && keyCode == KeyEvent.KEYCODE_TAB && event.hasNoModifiers()) {
            Host.scope.launch { insertIndent() }
            return true
        }
        return super.onKeyDown(keyCode, event)
    }

    override fun onTouchEvent(event: MotionEvent): Boolean {
        if (event.actionMasked == MotionEvent.ACTION_DOWN) {
            scroller.forceFinished(true)
            parent?.requestDisallowInterceptTouchEvent(true)
        }
        flinger.onTouchEvent(event)
        return super.onTouchEvent(event)
    }

    override fun computeScroll() {
        if (scroller.computeScrollOffset()) {
            scrollTo(scroller.currX, scroller.currY)
            postInvalidateOnAnimation()
        }
    }

    override fun onScrollChanged(horiz: Int, vert: Int, oldHoriz: Int, oldVert: Int) {
        super.onScrollChanged(horiz, vert, oldHoriz, oldVert)
        if (vert != oldVert) {
            val (first, last) = visibleLines()
            if (first < coveredFrom || last > coveredTo) scheduleHighlight(60)
        }
    }

    private fun longestLine(): Float {
        val l = layout ?: return 0f
        if (widest < 0) {
            var w = 0f
            for (i in 0 until l.lineCount) w = max(w, l.getLineWidth(i))
            widest = w
        }
        return widest
    }

    private fun index() {
        if (indexed) return
        indexed = true
        val s = text ?: return
        var found = IntArray(256)
        var n = 0
        for (i in s.indices) {
            if (s[i] != '\n') continue
            if (n == found.size) found = found.copyOf(n * 2)
            found[n++] = i
        }
        newlines = found.copyOf(n)
    }

    /** The 0-based line of the file that holds [offset] (wrapping makes more lines on screen than in the file). */
    private fun lineOf(offset: Int): Int {
        index()
        val at = newlines.binarySearch(offset)
        return if (at >= 0) at else -at - 1
    }

    private fun visibleLines(): Pair<Int, Int> {
        val l = layout ?: return 0 to 80
        val top = l.getLineForVertical(max(0, scrollY - totalPaddingTop))
        val bottom = l.getLineForVertical(scrollY + max(height, (density * 600).toInt()))
        return lineOf(l.getLineStart(top)) to lineOf(l.getLineStart(bottom)) + 1
    }

    private fun updateGutter() {
        index()
        val digits = max(2, (newlines.size + 1).toString().length)
        val left = if (lineNumbers) (numbers.measureText("8") * digits + 18 * density).toInt() else (12 * density).toInt()
        val top = (8 * density).toInt()
        if (paddingLeft != left || paddingTop != top) setPadding(left, top, (12 * density).toInt(), (24 * density).toInt())
        invalidate()
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        val l = layout ?: return
        if (!lineNumbers) return
        index()
        val gutter = paddingLeft - 6 * density
        canvas.drawRect(scrollX.toFloat(), scrollY.toFloat(), scrollX + gutter, (scrollY + height).toFloat(), gutterFill)
        separator.color = colors?.separator ?: 0
        canvas.drawRect(scrollX + gutter - 1, scrollY.toFloat(), scrollX + gutter, (scrollY + height).toFloat(), separator)
        // The line the cursor is on is numbered a little darker while typing.
        val caret = if (isFocused && editable && selectionStart >= 0) lineOf(selectionStart) else -1
        val s = text
        var row = l.getLineForVertical(max(0, scrollY - totalPaddingTop))
        while (row < l.lineCount) {
            val baseline = l.getLineBounds(row, lineBounds) + totalPaddingTop
            if (lineBounds.top + totalPaddingTop > scrollY + height) break
            val start = l.getLineStart(row)
            if (start == 0 || (start <= s.length && s[start - 1] == '\n')) {
                val line = lineOf(start)
                numbers.color = (if (line == caret) colors?.currentNumber else colors?.number) ?: 0
                canvas.drawText((line + 1).toString(), scrollX + gutter - 6 * density, baseline.toFloat(), numbers)
            }
            row++
        }
    }

    fun scheduleHighlight(wait: Long = 140) {
        highlighting?.cancel()
        highlighting = Host.scope.launch {
            delay(wait)
            highlight()
        }
    }

    private suspend fun highlight() {
        repeat(40) {
            val colors = colors ?: return
            if (layout == null) { delay(50); return@repeat }
            val asked = generation
            val (first, last) = visibleLines()
            val from = max(0, first - 80)
            val to = last + 80
            val answer = runCatching { Melon.call<Tokens>("files.code.tokens", params("key" to state.key, "from" to from, "to" to to)) }.getOrNull() ?: return
            if (asked != generation) return@repeat
            when {
                answer.stale -> { Melon.send("files.code.reset", params("key" to state.key, "text" to state.text)); delay(80) }
                !answer.ready -> delay(120)
                else -> {
                    val s = text
                    s.getSpans(0, s.length, CodeSpan::class.java).forEach(s::removeSpan)
                    var i = 0
                    while (i + 2 < answer.tokens.size) {
                        val start = answer.tokens[i]
                        val end = start + answer.tokens[i + 1]
                        val color = colors.syntax.getOrNull(answer.tokens[i + 2])
                        if (color != null && start >= 0 && end <= s.length && end > start) s.setSpan(CodeSpan(color), start, end, Editable.SPAN_EXCLUSIVE_EXCLUSIVE)
                        i += 3
                    }
                    coveredFrom = from
                    coveredTo = to
                    return
                }
            }
        }
    }

    /** Where [query] is, ignoring case. */
    fun matches(query: String): List<Int> {
        if (query.isEmpty()) return emptyList()
        val s = state.text
        val found = ArrayList<Int>()
        var at = s.indexOf(query, 0, ignoreCase = true)
        while (at >= 0 && found.size < 5000) {
            found.add(at)
            at = s.indexOf(query, at + query.length, ignoreCase = true)
        }
        return found
    }

    fun showMatches(found: List<Int>, length: Int, current: Int) {
        val colors = colors ?: return
        val s = text
        s.getSpans(0, s.length, FindSpan::class.java).forEach(s::removeSpan)
        found.forEachIndexed { i, at ->
            if (at + length <= s.length && (i == current || found.size < 600)) {
                s.setSpan(FindSpan(if (i == current) colors.current else colors.found), at, at + length, Editable.SPAN_EXCLUSIVE_EXCLUSIVE)
            }
        }
        found.getOrNull(current)?.let { post { bringPointIntoView(min(it + length, s.length)) } }
    }
}

@Composable
fun editorColors(): EditorColors? {
    val dark = isSystemInDarkTheme()
    var table by remember { mutableStateOf<List<List<Long>>?>(null) }
    LaunchedEffect(Unit) { table = Melon.call<List<List<Long>>>("files.code.colors") }
    val scheme = MaterialTheme.colorScheme
    val faint = scheme.onSurfaceVariant.copy(alpha = 0.8f).toArgb()
    return table?.let { rows ->
        EditorColors(
            text = scheme.onSurface.toArgb(), background = scheme.background.toArgb(),
            number = scheme.onSurfaceVariant.copy(alpha = 0.55f).toArgb(), currentNumber = scheme.onSurfaceVariant.toArgb(),
            separator = scheme.outlineVariant.copy(alpha = 0.7f).toArgb(), selection = scheme.primary.copy(alpha = 0.3f).toArgb(),
            found = (if (dark) 0x66B58900L else 0x66FFD54FL).toInt(), current = (if (dark) 0xCCB58900L else 0xFFFFB300L).toInt(),
            syntax = rows.map { if (it.size == 2) (0xFF000000L or it[if (dark) 1 else 0]).toInt() else faint },
        )
    }
}

@Composable
fun CodeEditor(state: EditorState, editable: Boolean, wraps: Boolean, lineNumbers: Boolean, modifier: Modifier = Modifier) {
    val colors = editorColors() ?: return
    AndroidView(
        factory = { context -> CodeEditText(context, state).also { state.view = it; it.apply(editable, wraps, lineNumbers, colors); it.restore() } },
        modifier = modifier,
        onRelease = { if (state.view === it) state.view = null },
        update = { it.apply(editable, wraps, lineNumbers, colors) },
    )
}
