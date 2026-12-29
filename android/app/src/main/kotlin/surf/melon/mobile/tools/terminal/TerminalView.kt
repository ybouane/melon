package surf.melon.mobile.tools.terminal

import android.annotation.SuppressLint
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.Typeface
import android.graphics.drawable.Drawable
import android.text.InputType
import android.view.ActionMode
import android.view.GestureDetector
import android.view.HapticFeedbackConstants
import android.view.KeyCharacterMap
import android.view.KeyEvent
import android.view.Menu
import android.view.MenuItem
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.View
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputMethodManager
import android.widget.EdgeEffect
import android.widget.OverScroller
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.round
import kotlin.math.roundToInt
import kotlinx.serialization.Serializable
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.Native
import surf.melon.mobile.core.params
import surf.melon.mobile.core.tr

@Serializable
data class Handled(val handled: Boolean)

@Serializable
private data class Selected(val changed: Boolean, val selected: Boolean)

/**
 * The terminal surface (iOS's TerminalSurfaceView): draws the visible lines, scrolls them, selects with a long press,
 * zooms with a pinch, and is the keyboard's target, both for the system keyboard and hardware keys. What the lines say
 * and what each key sends is Swift's.
 */
@SuppressLint("ViewConstructor")
class TerminalView(context: Context, private val tabId: String) : View(context) {
    var dark = false
        set(value) { if (field != value) { field = value; invalidate() } }
    var accent = 0
        set(value) { if (field != value) { field = value; invalidate() } }
    /** The keyboard is up for this terminal: the cursor is solid. */
    var typing = false
        set(value) { if (field != value) { field = value; invalidate() } }
    /** The system keyboard is in use (not the terminal keyboard), so this view takes text. */
    var systemKeyboard = true
        set(value) {
            if (field == value) return
            field = value
            finishComposing()
            inputManager.restartInput(this)
        }
    var onTap: () -> Unit = {}

    private val density = resources.displayMetrics.density
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.SUBPIXEL_TEXT_FLAG or Paint.LINEAR_TEXT_FLAG).apply {
        typeface = Typeface.MONOSPACE
        textSize = 100f
    }
    /** A cell's width and the font's line height, over the font size. */
    private val ratio = paint.measureText("W") / 100f
    private val lineRatio = paint.fontSpacing / 100f
    private val fill = Paint()
    private var frame: TerminalFrame? = null
    private var scrollTop = 0f   // dp
    private var follow = true
    private var listener: AutoCloseable? = null
    private val inputManager get() = context.getSystemService(InputMethodManager::class.java)

    init {
        isFocusable = true
        isFocusableInTouchMode = true
        setWillNotDraw(false)
        // It holds the focus all the time; the system would grey it as soon as a hardware key is pressed.
        defaultFocusHighlightEnabled = false
        contentDescription = tr("Terminal")
        importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_YES
    }

    private fun call(name: String, vararg more: Pair<String, Any?>) =
        Melon.now<Handled>(name, params("tabId" to tabId, *more))

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        listener = Melon.listen("terminal.dirty|$tabId") { postInvalidateOnAnimation() }
        invalidate()
    }

    override fun onDetachedFromWindow() {
        listener?.close()
        listener = null
        actionMode?.finish()
        removeCallbacks(autoScroll)
        super.onDetachedFromWindow()
    }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        reportSize()
        invalidate()
    }

    /** Tells Swift the area and the font's proportions; it sizes the PTY to what fits. */
    private fun reportSize() {
        if (width == 0 || height == 0) return
        call("terminal.layout", "width" to width / density, "height" to height / density, "ratio" to ratio, "lineRatio" to lineRatio)
    }

    // MARK: Drawing

    private fun pull(): TerminalFrame? {
        val request = params(
            "tabId" to tabId, "width" to width / density, "height" to height / density, "ratio" to ratio,
            "lineRatio" to lineRatio, "scrollTop" to scrollTop, "follow" to follow, "dark" to dark,
        )
        val bytes = Native.query("terminal.frame", request.toString().toByteArray()) ?: return null
        return TerminalFrame(bytes)
    }

    private fun maxTop(f: TerminalFrame) = max(0f, f.lineCount * f.lineHeight + 8 - height / density)

    private fun cellWidth(f: TerminalFrame) = f.fontSize * ratio   // dp

    override fun onDraw(canvas: Canvas) {
        val f = pull() ?: return
        frame = f
        scrollTop = f.scrollTop
        follow = scrollTop >= maxTop(f) - f.lineHeight * 2
        paint.textSize = f.fontSize * density
        val cell = cellWidth(f) * density
        val line = f.lineHeight * density
        val left = 6 * density
        val metrics = paint.fontMetrics
        val baseline = (line - (metrics.descent - metrics.ascent)) / 2 - metrics.ascent

        f.lines.forEachIndexed { i, runs ->
            val index = f.first + i
            val top = (index * f.lineHeight + 4 - scrollTop) * density
            for (run in runs) {
                val x = left + run.col * cell
                if (run.bg != 0) {
                    fill.color = run.bg
                    fillCells(canvas, x, top, x + run.cells * cell, top + line)
                }
                drawRun(canvas, run, x, top + baseline, run.cells * cell)
            }
            if (f.hasSelection && index in f.selStartLine..f.selEndLine) {
                val from = if (index == f.selStartLine) f.selStartCol else 0
                val to = if (index == f.selEndLine) f.selEndCol else f.cols - 1
                if (from <= to) {
                    fill.color = accent and 0xFFFFFF or 0x4D000000
                    fillCells(canvas, left + from * cell, top, left + (to + 1) * cell, top + line)
                }
            }
            if (f.cursorVisible && index == f.cursorLine) {
                val x = left + f.cursorCol * cell
                fill.color = accent and 0xFFFFFF or (if (typing) 0xBF000000.toInt() else 0x59000000)
                fillCells(canvas, x, top, x + cell, top + line)
                if (composing.isNotEmpty()) drawComposing(canvas, x, top, baseline, line)
            }
        }
        if (f.hasSelection) drawHandles(canvas, f)
        drawEdges(canvas)
        if (!f.hasSelection && actionMode != null && !selecting) post { actionMode?.finish() }
    }

    /** Edges on whole pixels, so neighbouring cells leave no seam between them. */
    private fun fillCells(canvas: Canvas, left: Float, top: Float, right: Float, bottom: Float) =
        canvas.drawRect(round(left), round(top), round(right), round(bottom), fill)

    private fun drawRun(canvas: Canvas, run: TerminalRun, x: Float, y: Float, width: Float) {
        if (run.text.isBlank() && !run.underline && !run.strike) return
        paint.color = run.fg
        paint.isFakeBoldText = run.bold
        paint.textSkewX = if (run.italic) -0.18f else 0f
        paint.isUnderlineText = run.underline
        paint.isStrikeThruText = run.strike
        val first = run.text[0].code
        if (first >= 0x80) {
            // Another font's glyph: kept inside its cells, and box drawing stretched to them so lines join.
            val measured = paint.measureText(run.text)
            if (measured > 0 && (measured > width || first in 0x2500..0x259F)) paint.textScaleX = width / measured
        }
        canvas.drawText(run.text, x, y, paint)
        paint.textScaleX = 1f
    }

    private fun drawComposing(canvas: Canvas, x: Float, top: Float, baseline: Float, line: Float) {
        paint.isFakeBoldText = false
        paint.textSkewX = 0f
        paint.isStrikeThruText = false
        paint.isUnderlineText = true
        val text = composing.toString()
        val w = paint.measureText(text)
        val left = min(x, max(0f, width - w))
        fill.color = if (dark) 0xFF2C2C2E.toInt() else 0xFFE5E5EA.toInt()
        canvas.drawRect(left, top, left + w, top + line, fill)
        paint.color = if (dark) 0xFFEBEBEB.toInt() else 0xFF1A1A1A.toInt()
        canvas.drawText(text, left, top + baseline, paint)
    }

    // MARK: Scrolling

    private val scroller = OverScroller(context)
    private val topEdge = EdgeEffect(context)
    private val bottomEdge = EdgeEffect(context)

    private fun scrollTo(dp: Float) {
        val f = frame ?: return
        scrollTop = dp.coerceIn(0f, maxTop(f))
        follow = scrollTop >= maxTop(f) - f.lineHeight * 2
        actionMode?.invalidateContentRect()
        invalidate()
    }

    override fun computeScroll() {
        if (!scroller.computeScrollOffset()) return
        val f = frame ?: return
        val y = scroller.currY / density
        if (y < 0 && topEdge.isFinished) topEdge.onAbsorb(scroller.currVelocity.toInt())
        if (y > maxTop(f) && bottomEdge.isFinished) bottomEdge.onAbsorb(scroller.currVelocity.toInt())
        scrollTo(y)
        if (y < 0 || y > maxTop(f)) scroller.forceFinished(true)
        postInvalidateOnAnimation()
    }

    private fun drawEdges(canvas: Canvas) {
        var again = false
        if (!topEdge.isFinished) {
            topEdge.setSize(width, height)
            again = topEdge.draw(canvas)
        }
        if (!bottomEdge.isFinished) {
            val saved = canvas.save()
            canvas.rotate(180f, width / 2f, height / 2f)
            bottomEdge.setSize(width, height)
            again = bottomEdge.draw(canvas) || again
            canvas.restoreToCount(saved)
        }
        if (again) postInvalidateOnAnimation()
    }

    // MARK: Gestures

    private val gestures = GestureDetector(context, object : GestureDetector.SimpleOnGestureListener() {
        override fun onDown(e: MotionEvent): Boolean {
            scroller.forceFinished(true)
            return true
        }

        override fun onSingleTapUp(e: MotionEvent): Boolean {
            performClick()
            return true
        }

        override fun onScroll(e1: MotionEvent?, e2: MotionEvent, distanceX: Float, distanceY: Float): Boolean {
            val f = frame ?: return true
            val target = scrollTop + distanceY / density
            if (target < 0) topEdge.onPullDistance(-distanceY / height, e2.x / width)
            if (target > maxTop(f)) bottomEdge.onPullDistance(distanceY / height, 1 - e2.x / width)
            scrollTo(target)
            return true
        }

        override fun onFling(e1: MotionEvent?, e2: MotionEvent, velocityX: Float, velocityY: Float): Boolean {
            val f = frame ?: return true
            scroller.fling(0, (scrollTop * density).roundToInt(), 0, -velocityY.roundToInt(), 0, 0, 0, (maxTop(f) * density).roundToInt(), 0, height / 6)
            postInvalidateOnAnimation()
            return true
        }

        override fun onLongPress(e: MotionEvent) = startSelection(e.x, e.y)
    })

    private var pinchStart = 0.0
    private var pinchScale = 1.0
    private var pinched = false
    private val scale = ScaleGestureDetector(context, object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
        override fun onScaleBegin(detector: ScaleGestureDetector): Boolean {
            pinchStart = Melon.now<Double>("terminal.fontSize", params("tabId" to tabId)) ?: 12.0
            pinchScale = 1.0
            pinched = true
            return true
        }

        override fun onScale(detector: ScaleGestureDetector): Boolean {
            pinchScale *= detector.scaleFactor
            // Zooming changes how many columns fit: the PTY follows (debounced by the controller).
            call("terminal.pinch", "start" to pinchStart, "scale" to pinchScale)
            reportSize()
            return true
        }
    }).apply { isQuickScaleEnabled = false }

    override fun performClick(): Boolean {
        super.performClick()
        // A tap puts a selection away (and nothing else).
        if (frame?.hasSelection == true) clearSelection() else onTap()
        return true
    }

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(event: MotionEvent): Boolean {
        if (event.actionMasked == MotionEvent.ACTION_DOWN) {
            parent?.requestDisallowInterceptTouchEvent(true)
            pinched = false
            if (grabHandle(event.x, event.y)) return true
        }
        if (selecting) {
            when (event.actionMasked) {
                MotionEvent.ACTION_MOVE -> {
                    dragX = event.x
                    dragY = event.y
                    dragSelection()
                    removeCallbacks(autoScroll)
                    if (nearEdge()) postOnAnimation(autoScroll)
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> endSelection()
            }
            return true
        }
        scale.onTouchEvent(event)
        if (event.pointerCount > 1 || pinched) {
            // The second finger makes it a pinch: no scroll, tap or long press from this touch.
            val cancel = MotionEvent.obtain(event).apply { action = MotionEvent.ACTION_CANCEL }
            gestures.onTouchEvent(cancel)
            cancel.recycle()
        } else {
            gestures.onTouchEvent(event)
        }
        if (event.actionMasked == MotionEvent.ACTION_UP || event.actionMasked == MotionEvent.ACTION_CANCEL) {
            topEdge.onRelease()
            bottomEdge.onRelease()
            invalidate()
        }
        return true
    }

    // MARK: Selection

    private var selecting = false
    private var dragX = 0f
    private var dragY = 0f
    /** From the finger to the cell the dragged handle marks (the handle sits below the text). */
    private var grabX = 0f
    private var grabY = 0f
    private var actionMode: ActionMode? = null

    private val handleLeft: Drawable? = themeDrawable(android.R.attr.textSelectHandleLeft)
    private val handleRight: Drawable? = themeDrawable(android.R.attr.textSelectHandleRight)

    private fun themeDrawable(attribute: Int): Drawable? {
        val values = context.obtainStyledAttributes(intArrayOf(attribute))
        return try { values.getDrawable(0)?.mutate() } finally { values.recycle() }
    }

    private fun select(action: String, x: Float = 0f, y: Float = 0f, start: Boolean = false): Boolean {
        val f = frame ?: return false
        val line = floor((y / density + scrollTop - 4) / f.lineHeight).toInt()
        val col = floor((x / density - 6) / cellWidth(f)).toInt()
        val result = Melon.now<Selected>(
            "terminal.select", params("tabId" to tabId, "action" to action, "line" to line, "col" to col, "start" to start),
        ) ?: return false
        invalidate()
        return result.changed
    }

    private fun clearSelection() {
        actionMode?.finish()
        select("clear")
    }

    private fun startSelection(x: Float, y: Float) {
        if (frame == null || pinched) return
        actionMode?.finish()
        selecting = true
        grabX = 0f
        grabY = 0f
        select("press", x, y)
        performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
    }

    private fun dragSelection() {
        if (select("drag", dragX + grabX, dragY + grabY)) performHapticFeedback(HapticFeedbackConstants.TEXT_HANDLE_MOVE)
    }

    private fun endSelection() {
        selecting = false
        removeCallbacks(autoScroll)
        select("end")
        post { if (frame?.hasSelection == true) showMenu() }
    }

    /** Where a handle points: the selection's bottom-left (start) or bottom-right (end) corner, in pixels. */
    private fun corner(f: TerminalFrame, start: Boolean): Pair<Float, Float> {
        val line = if (start) f.selStartLine else f.selEndLine
        val col = if (start) f.selStartCol else f.selEndCol + 1
        return (6 + col * cellWidth(f)) * density to ((line + 1) * f.lineHeight + 4 - scrollTop) * density
    }

    private fun handleBounds(f: TerminalFrame, start: Boolean): Rect? {
        val drawable = (if (start) handleLeft else handleRight) ?: return null
        val (x, y) = corner(f, start)
        if (y < 0 || y - f.lineHeight * density > height) return null
        val w = drawable.intrinsicWidth
        // The platform's handles point with the corner a quarter in from their inner side.
        val left = (x - if (start) w * 0.75f else w * 0.25f).roundToInt()
        return Rect(left, y.roundToInt(), left + w, y.roundToInt() + drawable.intrinsicHeight)
    }

    private fun drawHandles(canvas: Canvas, f: TerminalFrame) {
        for (start in listOf(true, false)) {
            val bounds = handleBounds(f, start) ?: continue
            val drawable = (if (start) handleLeft else handleRight) ?: continue
            drawable.setTint(accent)
            drawable.bounds = bounds
            drawable.draw(canvas)
        }
    }

    private fun grabHandle(x: Float, y: Float): Boolean {
        val f = frame?.takeIf { it.hasSelection } ?: return false
        val slop = (12 * density).roundToInt()
        for (start in listOf(false, true)) {
            val bounds = handleBounds(f, start) ?: continue
            bounds.inset(-slop, -slop)
            if (!bounds.contains(x.roundToInt(), y.roundToInt())) continue
            val line = if (start) f.selStartLine else f.selEndLine
            val col = if (start) f.selStartCol else f.selEndCol
            grabX = (6 + (col + 0.5f) * cellWidth(f)) * density - x
            grabY = ((line + 0.5f) * f.lineHeight + 4 - scrollTop) * density - y
            actionMode?.finish()
            selecting = true
            select("grab", start = start)
            return true
        }
        return false
    }

    private fun nearEdge() = dragY < 36 * density || dragY > height - 36 * density

    /** Dragging near the top or bottom scrolls, so a selection can reach beyond what's on screen. */
    private val autoScroll = object : Runnable {
        override fun run() {
            if (!selecting || !nearEdge()) return
            val y = dragY / density
            val h = height / density
            val step = if (y < 36) -max(2f, (36 - y) / 3) else max(2f, (y - h + 36) / 3)
            val before = scrollTop
            scrollTo(scrollTop + step)
            if (scrollTop != before) {
                dragSelection()
                postOnAnimation(this)
            }
        }
    }

    private fun showMenu() {
        actionMode?.finish()
        actionMode = startActionMode(object : ActionMode.Callback2() {
            override fun onCreateActionMode(mode: ActionMode, menu: Menu): Boolean {
                menu.add(Menu.NONE, 1, 1, tr("Copy"))
                menu.add(Menu.NONE, 2, 2, tr("Select All"))
                if (hasClipboardText()) menu.add(Menu.NONE, 3, 3, tr("Paste"))
                return true
            }

            override fun onPrepareActionMode(mode: ActionMode, menu: Menu) = false

            override fun onActionItemClicked(mode: ActionMode, item: MenuItem): Boolean {
                when (item.itemId) {
                    1 -> {
                        call("terminal.key", "key" to "copy")
                        mode.finish()
                    }
                    2 -> {
                        select("all")
                        mode.invalidateContentRect()
                    }
                    3 -> {
                        mode.finish()
                        select("clear")
                        call("terminal.key", "key" to "paste")
                    }
                }
                invalidate()
                return true
            }

            override fun onDestroyActionMode(mode: ActionMode) {
                if (actionMode === mode) actionMode = null
            }

            override fun onGetContentRect(mode: ActionMode, view: View, outRect: Rect) {
                val f = frame?.takeIf { it.hasSelection }
                if (f == null) {
                    outRect.set(0, 0, width, 1)
                    return
                }
                val (startX, startY) = corner(f, true)
                val (endX, endY) = corner(f, false)
                val line = f.lineHeight * density
                val one = f.selStartLine == f.selEndLine
                val top = (startY - line).coerceIn(0f, height - 1f)
                val bottom = (endY + (handleRight?.intrinsicHeight ?: 0)).coerceIn(top + 1, height.toFloat())
                outRect.set(if (one) startX.toInt() else 0, top.toInt(), if (one) endX.toInt() else width, bottom.toInt())
            }
        }, ActionMode.TYPE_FLOATING)
    }

    private fun hasClipboardText(): Boolean {
        val clipboard = context.getSystemService(ClipboardManager::class.java)
        return clipboard.primaryClipDescription?.let {
            it.hasMimeType(ClipDescription.MIMETYPE_TEXT_PLAIN) || it.hasMimeType(ClipDescription.MIMETYPE_TEXT_HTML)
        } == true
    }

    // MARK: Keyboard

    fun showKeyboard() {
        requestFocus()
        if (systemKeyboard) post { inputManager.showSoftInput(this, 0) } else inputManager.hideSoftInputFromWindow(windowToken, 0)
    }

    fun hideKeyboard() {
        finishComposing()
        inputManager.hideSoftInputFromWindow(windowToken, 0)
    }

    /** What the input method is still composing: shown at the cursor, sent when it is committed. */
    private val composing = StringBuilder()

    private fun finishComposing() {
        if (composing.isEmpty()) return
        val text = composing.toString()
        composing.clear()
        send(text)
        invalidate()
    }

    private fun send(text: String) {
        if (text.isNotEmpty()) call("terminal.text", "text" to text)
    }

    private fun delete(count: Int) = repeat(count) { call("terminal.delete") }

    override fun onCheckIsTextEditor() = systemKeyboard

    override fun onCreateInputConnection(outAttrs: EditorInfo): InputConnection? {
        if (!systemKeyboard) return null
        // Terminal-friendly: no autocorrect, suggestions or capitals (and so no composing on most keyboards).
        outAttrs.inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD or
            InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
        outAttrs.imeOptions = EditorInfo.IME_FLAG_NO_EXTRACT_UI or EditorInfo.IME_FLAG_NO_FULLSCREEN or
            EditorInfo.IME_FLAG_FORCE_ASCII or EditorInfo.IME_ACTION_NONE
        composing.clear()
        return object : BaseInputConnection(this, false) {
            override fun commitText(text: CharSequence, newCursorPosition: Int): Boolean {
                composing.clear()
                send(text.toString())
                invalidate()
                return true
            }

            override fun setComposingText(text: CharSequence, newCursorPosition: Int): Boolean {
                composing.clear()
                composing.append(text)
                invalidate()
                return true
            }

            override fun setComposingRegion(start: Int, end: Int) = true

            override fun finishComposingText(): Boolean {
                this@TerminalView.finishComposing()
                return true
            }

            override fun deleteSurroundingText(beforeLength: Int, afterLength: Int): Boolean {
                delete(beforeLength.coerceIn(0, 1000))
                return true
            }

            override fun deleteSurroundingTextInCodePoints(beforeLength: Int, afterLength: Int) =
                deleteSurroundingText(beforeLength, afterLength)

            override fun performEditorAction(actionCode: Int): Boolean {
                this@TerminalView.finishComposing()
                send("\r")
                return true
            }

            override fun performContextMenuAction(id: Int): Boolean {
                if (id == android.R.id.paste || id == android.R.id.pasteAsPlainText) call("terminal.key", "key" to "paste")
                return true
            }
        }
    }

    private var deadKey = 0

    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {
        // Meta (and Ctrl+Shift, as terminals do) for the clipboard; other Meta shortcuts stay with the system.
        val clipboard = event.isMetaPressed || (event.isCtrlPressed && event.isShiftPressed)
        if (clipboard && keyCode == KeyEvent.KEYCODE_C) return true.also { call("terminal.key", "key" to "copy"); invalidate() }
        if (clipboard && keyCode == KeyEvent.KEYCODE_V) return true.also { call("terminal.key", "key" to "paste") }
        if (clipboard && keyCode == KeyEvent.KEYCODE_A) return true.also {
            select("all")
            post { if (frame?.hasSelection == true) showMenu() }
        }
        if (event.isMetaPressed) return super.onKeyDown(keyCode, event)
        val name = when (keyCode) {
            KeyEvent.KEYCODE_DPAD_UP -> "up"
            KeyEvent.KEYCODE_DPAD_DOWN -> "down"
            KeyEvent.KEYCODE_DPAD_LEFT -> "left"
            KeyEvent.KEYCODE_DPAD_RIGHT -> "right"
            KeyEvent.KEYCODE_ESCAPE -> "escape"
            KeyEvent.KEYCODE_TAB -> "tab"
            KeyEvent.KEYCODE_MOVE_HOME -> "home"
            KeyEvent.KEYCODE_MOVE_END -> "end"
            KeyEvent.KEYCODE_PAGE_UP -> "pageUp"
            KeyEvent.KEYCODE_PAGE_DOWN -> "pageDown"
            KeyEvent.KEYCODE_FORWARD_DEL -> "deleteForward"
            else -> null
        }
        if (name != null) return hardware(name, "", event)
        when (keyCode) {
            KeyEvent.KEYCODE_DEL -> return true.also { delete(1) }
            KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> return true.also { send("\r") }
            in KeyEvent.KEYCODE_F1..KeyEvent.KEYCODE_F12 ->
                return true.also { call("terminal.key", "key" to "f${keyCode - KeyEvent.KEYCODE_F1 + 1}") }
        }
        // AltGr types characters of its own; the left Alt is Meta.
        val altGr = event.metaState and KeyEvent.META_ALT_RIGHT_ON != 0 &&
            event.unicodeChar != 0 && event.unicodeChar != event.getUnicodeChar(event.metaState and KeyEvent.META_ALT_MASK.inv())
        if (event.isCtrlPressed || (event.isAltPressed && !altGr)) {
            val plain = event.getUnicodeChar(event.metaState and (KeyEvent.META_CTRL_MASK or KeyEvent.META_ALT_MASK).inv())
            if (plain == 0) return super.onKeyDown(keyCode, event)
            return hardware("char", String(Character.toChars(plain)), event)
        }
        var code = event.unicodeChar
        if (code == 0) return super.onKeyDown(keyCode, event)
        if (code and KeyCharacterMap.COMBINING_ACCENT != 0) {
            deadKey = code and KeyCharacterMap.COMBINING_ACCENT_MASK
            return true
        }
        if (deadKey != 0) {
            val combined = KeyCharacterMap.getDeadChar(deadKey, code)
            if (combined != 0) code = combined
            deadKey = 0
        }
        finishComposing()
        send(String(Character.toChars(code)))
        return true
    }

    private fun hardware(name: String, chars: String, event: KeyEvent): Boolean {
        finishComposing()
        val handled = call(
            "terminal.hardware", "name" to name, "chars" to chars, "shift" to event.isShiftPressed,
            "ctrl" to event.isCtrlPressed, "alt" to event.isAltPressed,
        )?.handled == true
        // Keys a terminal has no sequence for are still its own: they mustn't move the focus away.
        return handled || event.keyCode == KeyEvent.KEYCODE_TAB
    }
}
