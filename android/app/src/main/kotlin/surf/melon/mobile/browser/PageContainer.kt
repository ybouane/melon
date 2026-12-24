package surf.melon.mobile.browser

import android.animation.Animator
import android.animation.AnimatorListenerAdapter
import android.animation.ValueAnimator
import android.annotation.SuppressLint
import android.content.Context
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.provider.Settings
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.VelocityTracker
import android.view.View
import android.view.animation.DecelerateInterpolator
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.TextView
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.ComposeView
import kotlin.math.abs
import kotlin.math.hypot
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import surf.melon.mobile.core.Host
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.tablet.LinkMenu

@Serializable private data class Judgement(val kind: String, val back: Boolean = false)

@Serializable private data class Placement(val offset: Double, val progress: Double, val armed: Boolean, val commit: Boolean, val parallax: Double)

/**
 * A page's WebView and the gestures around it: back and forward by swiping anywhere on the page (iOS's
 * PageSwipeController; MelonKit's PageSwipe decides), the vertical swipe that moves the toolbar, and pull to reload.
 */
@SuppressLint("ViewConstructor", "ClickableViewAccessibility")
class PageContainer(context: Context, private val page: Page) : FrameLayout(context) {
    private val web = page.webView
    private val density = resources.displayMetrics.density

    /** How far a pull at the top has gone, 0…1 and a little beyond; the spinner follows it. */
    var pull by mutableFloatStateOf(0f)
        private set
    var refreshing by mutableStateOf(false)
        private set

    private enum class Mode { Watching, Swiping, Refused, Pulling }

    private var mode = Mode.Refused
    private var startX = 0f
    private var startY = 0f
    private var startScroll = 0
    private var downTime = 0L
    private var restedFor = -1.0
    private var waitingSince = 0L
    private var back = false
    private var pullStartY = 0f
    private var velocity: VelocityTracker? = null

    private var preview: View? = null
    private var dim: View? = null
    private var shadow: View? = null
    private var chevron: TextView? = null
    private var armed = false
    private var dx = 0f

    private var cover: View? = null
    private var coverJob: Job? = null
    private var animator: ValueAnimator? = null

    init {
        addView(web, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
        LinkMenu.attach(page)
    }

    private val reduceMotion: Boolean
        get() = Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f

    private val dark: Boolean
        get() = page.isPrivate || resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES

    private val surface: Int get() = if (dark) 0xFF1C1C1E.toInt() else 0xFFF2F2F7.toInt()

    // MARK: Touch

    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> down(event)
            MotionEvent.ACTION_POINTER_DOWN -> {
                if (mode == Mode.Swiping) springBack()
                if (mode == Mode.Pulling) releasePull(false)
                mode = Mode.Refused
            }
            MotionEvent.ACTION_MOVE -> {
                if (move(event)) return true
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                val taken = mode == Mode.Swiping || mode == Mode.Pulling
                up(event)
                if (taken) return true
            }
        }
        // Once the swipe (or pull) has the touch, the page hears no more of it.
        if (mode == Mode.Swiping || mode == Mode.Pulling) return true
        super.dispatchTouchEvent(event)
        return true
    }

    private fun down(e: MotionEvent) {
        animator?.end()
        page.report.reset()
        web.touching = true
        web.pulledPastTop = false
        startX = e.x
        startY = e.y
        startScroll = web.scrollY
        downTime = e.eventTime
        restedFor = -1.0
        waitingSince = 0
        mode = Mode.Watching
        velocity?.recycle()
        velocity = VelocityTracker.obtain().also { it.addMovement(e) }
        Melon.send("web.touch", params("key" to page.key))
    }

    /** True when the event is the chrome's. */
    private fun move(e: MotionEvent): Boolean {
        velocity?.addMovement(e)
        val x = e.x - startX
        val y = e.y - startY
        if (restedFor < 0 && hypot(x, y) >= 8 * density) restedFor = (e.eventTime - downTime) / 1000.0
        when (mode) {
            Mode.Swiping -> {
                follow(x)
                return true
            }
            Mode.Pulling -> {
                pull = ((e.y - pullStartY) / (PULL * density)).coerceIn(0f, 1.5f)
                return true
            }
            else -> {}
        }
        if (e.pointerCount > 1) return false
        if (abs(y) > 10 * density) {
            Melon.send(
                "web.swiped",
                params("key" to page.key, "dx" to x / density, "dy" to y / density, "scrolled" to (abs(web.scrollY - startScroll) > 2 * density)),
            )
        }
        // Pulled down at the top of the page: reload on letting go.
        if (web.pulledPastTop && y > 0 && abs(y) > abs(x) * 1.3f && !refreshing && startScroll <= 0) {
            pullStartY = e.y
            cancelPage(e)
            mode = Mode.Pulling
            return true
        }
        if (mode == Mode.Watching) judge(e, x, y)
        return mode == Mode.Swiping
    }

    private fun judge(e: MotionEvent, x: Float, y: Float) {
        if (hypot(x, y) < 8 * density) return
        val canBack = web.canGoBack()
        val canForward = web.canGoForward()
        if (!canBack && !canForward) {
            mode = Mode.Refused
            return
        }
        val report = page.report
        val verdict = Melon.now<Judgement>(
            "web.swipe.judge",
            params(
                "startX" to startX / density, "width" to width / density, "dx" to x / density, "dy" to y / density,
                "restedFor" to maxOf(0.0, restedFor), "touchCount" to e.pointerCount, "canGoBack" to canBack,
                "canGoForward" to canForward, "pageScrollsLeft" to web.scrollsSideways(-1),
                "pageScrollsRight" to web.scrollsSideways(1), "isZoomed" to web.zoomedIn(),
                "started" to report.started, "claimed" to report.claimed, "moved" to report.moved, "consumed" to report.consumed,
                "waited" to if (waitingSince > 0) (e.eventTime - waitingSince) / 1000.0 else 0.0,
            ),
        ) ?: return
        when (verdict.kind) {
            "refuse" -> mode = Mode.Refused
            // Waiting for the page's word on the touch, which keeps hearing it until then.
            "wait" -> if (waitingSince == 0L) waitingSince = e.eventTime
            "take" -> {
                back = verdict.back
                cancelPage(e)
                mode = Mode.Swiping
                parent?.requestDisallowInterceptTouchEvent(true)
                start()
                follow(x)
            }
        }
    }

    /** The page's script spoke up. One that claims the touch gets it back. */
    fun reportChanged() {
        if (mode == Mode.Swiping && (page.report.claimed || page.report.consumed)) {
            springBack()
            mode = Mode.Refused
        }
    }

    private fun cancelPage(e: MotionEvent) {
        val cancel = MotionEvent.obtain(e)
        cancel.action = MotionEvent.ACTION_CANCEL
        super.dispatchTouchEvent(cancel)
        cancel.recycle()
    }

    private fun up(e: MotionEvent) {
        val x = e.x - startX
        val speed = velocity?.let {
            it.addMovement(e)
            it.computeCurrentVelocity(1000)
            it.xVelocity
        } ?: 0f
        velocity?.recycle()
        velocity = null
        web.touching = false
        when (mode) {
            Mode.Swiping -> {
                val cancelled = e.actionMasked == MotionEvent.ACTION_CANCEL
                if (!cancelled && placement(x, speed)?.commit == true) commit() else springBack()
            }
            Mode.Pulling -> releasePull(e.actionMasked == MotionEvent.ACTION_UP && pull >= 1f)
            else -> {}
        }
        mode = Mode.Refused
    }

    private fun releasePull(reload: Boolean) {
        if (reload) {
            performHapticFeedback(HapticFeedbackConstants.CONTEXT_CLICK)
            refreshing = true
            Melon.send("web.reload", params("key" to page.key))
            // The page's own progress takes over; the spinner goes once the reload is under way.
            Host.scope.launch {
                delay(600)
                refreshing = false
                pull = 0f
            }
        } else {
            pull = 0f
        }
    }

    // MARK: Following the finger

    private fun placement(x: Float, speed: Float = 0f): Placement? = Melon.now<Placement>(
        "web.swipe.move",
        params("dx" to x / density, "width" to width / density, "back" to back, "velocity" to speed / density),
    )

    private fun full() = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)

    private fun start() {
        removeCover()
        armed = false
        val list = web.copyBackForwardList()
        val index = list.currentIndex + if (back) -1 else 1
        val item = if (index in 0 until list.size) list.getItemAtIndex(index) else null
        val picture = item?.let { page.shot(index, it.url) }

        val preview = FrameLayout(context).apply { setBackgroundColor(surface) }
        if (picture != null) {
            preview.addView(PictureView(context, picture), full())
        } else if (item != null) {
            // No picture of it (the app restarted since): a card for the page instead of a blank screen.
            preview.addView(
                ComposeView(context).apply { setContent { SwipePageCard(item.title.orEmpty(), item.url, page.isPrivate) } },
                full(),
            )
        }
        val dim = View(context).apply {
            setBackgroundColor(Color.BLACK)
            alpha = 0f
        }
        val shadow = View(context).apply {
            background = GradientDrawable(GradientDrawable.Orientation.RIGHT_LEFT, intArrayOf(0x38000000, 0))
        }
        val shadowWidth = (12 * density).toInt()
        val shadowParams = LayoutParams(shadowWidth, LayoutParams.MATCH_PARENT)
        if (reduceMotion) {
            preview.alpha = 0f
            addView(preview, full())
            chevron = chevronView().also { addView(it, LayoutParams((44 * density).toInt(), (44 * density).toInt())) }
        } else if (back) {
            addView(preview, 0, full())
            addView(dim, 1, full())
            addView(shadow, 2, shadowParams)
        } else {
            addView(dim, full())
            addView(shadow, shadowParams)
            addView(preview, full())
        }
        this.preview = preview
        this.dim = dim
        this.shadow = shadow
    }

    private fun follow(x: Float) {
        dx = x
        val p = placement(x) ?: return
        if (p.armed != armed) {
            armed = p.armed
            performHapticFeedback(if (armed) HapticFeedbackConstants.CONTEXT_CLICK else HapticFeedbackConstants.CLOCK_TICK)
        }
        if (reduceMotion) {
            chevron?.let {
                it.x = (if (back) 40 * density else width - 40 * density) - it.layoutParams.width / 2f
                it.y = height / 2f - it.layoutParams.height / 2f
                it.alpha = minOf(1.0, p.progress / 0.35).toFloat()
                styleChevron(it, armed)
            }
            return
        }
        place((p.offset * density).toFloat(), p.progress.toFloat(), p.parallax.toFloat())
    }

    /** Where everything sits when the page is `offset` pixels along and `progress` of the way. */
    private fun place(offset: Float, progress: Float, parallax: Float) {
        val w = width.toFloat()
        val shadowWidth = 12 * density
        if (back) {
            web.translationX = offset
            shadow?.translationX = offset - shadowWidth
            preview?.translationX = -w * parallax * (1 - progress)
            dim?.alpha = 0.16f * (1 - progress)
        } else {
            preview?.translationX = w + offset
            shadow?.translationX = w + offset - shadowWidth
            web.translationX = if (offset < 0) offset * parallax else 0f
            dim?.alpha = 0.16f * progress
        }
    }

    private fun animate(from: Float, to: Float, duration: Long, step: (Float) -> Unit, done: () -> Unit) {
        animator = ValueAnimator.ofFloat(from, to).apply {
            this.duration = duration
            interpolator = DecelerateInterpolator(1.6f)
            addUpdateListener { step(it.animatedValue as Float) }
            addListener(object : AnimatorListenerAdapter() {
                override fun onAnimationEnd(animation: Animator) {
                    animator = null
                    done()
                }
            })
            start()
        }
    }

    private fun commit() {
        if (!armed) performHapticFeedback(HapticFeedbackConstants.CONTEXT_CLICK)
        val finish = {
            val kept = preview
            // Stepping also photographs the page being left, for swiping the other way later.
            web.translationX = 0f
            page.step(back)
            dim?.let(::removeView)
            shadow?.let(::removeView)
            chevron?.let(::removeView)
            preview = null
            dim = null
            shadow = null
            chevron = null
            // Keep the picture over the page until the page it goes to has drawn.
            if (kept != null) {
                kept.translationX = 0f
                kept.alpha = 1f
                kept.bringToFront()
                cover = kept
                scheduleCover(2500)
            }
            Unit
        }
        if (reduceMotion) {
            preview?.animate()?.alpha(1f)?.setDuration(180)?.withEndAction { finish() }?.start() ?: finish()
            return
        }
        val parallax = placement(dx)?.parallax?.toFloat() ?: 0.3f
        val w = width.toFloat()
        val from = if (back) web.translationX else (preview?.translationX ?: w)
        animate(from, if (back) w else 0f, 240, { value ->
            if (back) place(value, value / w, parallax) else place(value - w, 1 - value / w, parallax)
        }) { finish() }
    }

    private fun springBack() {
        if (preview == null) return
        if (reduceMotion) {
            chevron?.animate()?.alpha(0f)?.setDuration(150)?.withEndAction { reset() }?.start() ?: reset()
            return
        }
        val parallax = placement(dx)?.parallax?.toFloat() ?: 0.3f
        val w = width.toFloat()
        val from = if (back) web.translationX else (preview?.translationX ?: w)
        animate(from, if (back) 0f else w, 260, { value ->
            if (back) place(value, value / w, parallax) else place(value - w, 1 - value / w, parallax)
        }) { reset() }
    }

    private fun reset() {
        listOfNotNull(preview, dim, shadow, chevron).forEach(::removeView)
        preview = null
        dim = null
        shadow = null
        chevron = null
        web.translationX = 0f
    }

    // MARK: The picture left over the page after a step

    /** The page committed: the picture can go once it has had a moment to draw. */
    fun committed() {
        if (cover != null) scheduleCover(350)
    }

    fun covered(on: Boolean) {
        if (!on && cover != null) scheduleCover(100)
    }

    private fun scheduleCover(ms: Long) {
        coverJob?.cancel()
        coverJob = Host.scope.launch {
            delay(ms)
            val view = cover ?: return@launch
            cover = null
            view.animate().alpha(0f).setDuration(200).withEndAction { removeView(view) }.start()
        }
    }

    fun removeCover() {
        coverJob?.cancel()
        cover?.let(::removeView)
        cover = null
    }

    private fun chevronView() = TextView(context).apply {
        text = if (back) "\u2039" else "\u203A"
        textSize = 26f
        typeface = Typeface.DEFAULT_BOLD
        gravity = Gravity.CENTER
        includeFontPadding = false
        elevation = 6 * density
        alpha = 0f
    }.also { styleChevron(it, false) }

    private fun styleChevron(view: TextView, armed: Boolean) {
        val ink = if (dark) Color.WHITE else Color.BLACK
        val paper = if (dark) 0xFF2C2C2E.toInt() else Color.WHITE
        view.background = GradientDrawable().apply {
            shape = GradientDrawable.OVAL
            setColor(if (armed) ink else paper)
        }
        view.setTextColor(if (armed) paper else ink)
    }

    private class PictureView(context: Context, picture: android.graphics.Bitmap) : ImageView(context) {
        init {
            setImageBitmap(picture)
            scaleType = ScaleType.MATRIX
        }

        // Fill the width, from the top.
        override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
            val d = drawable ?: return
            val scale = w.toFloat() / maxOf(1, d.intrinsicWidth)
            imageMatrix = Matrix().apply { setScale(scale, scale) }
        }
    }

    private companion object {
        const val PULL = 90f
    }
}
