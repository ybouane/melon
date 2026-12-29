package surf.melon.mobile.tablet

import android.content.Context
import android.hardware.display.DisplayManager
import android.os.Build
import android.os.SystemClock
import android.view.Display
import android.view.InputDevice
import android.view.KeyEvent
import android.view.KeyboardShortcutGroup
import android.view.KeyboardShortcutInfo
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.Window
import android.view.WindowManager
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.PointerEventType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.window.DialogWindowProvider
import kotlin.math.min
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.core.tr

/** The device is a tablet (or an unfolded foldable), whatever size the app's window has now: iOS's idiom. */
fun isTabletDevice(context: Context): Boolean {
    val display = context.getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY)
    val on = context.createDisplayContext(display)
    val smallest = if (Build.VERSION.SDK_INT >= 30) {
        val bounds = on.createWindowContext(WindowManager.LayoutParams.TYPE_APPLICATION, null)
            .getSystemService(WindowManager::class.java).maximumWindowMetrics.bounds
        min(bounds.width(), bounds.height()) / on.resources.displayMetrics.density
    } else {
        on.resources.configuration.smallestScreenWidthDp.toFloat()
    }
    return smallest >= 600
}

// Hardware keyboard: the iPad's ⌘ shortcuts with Ctrl (or the Search key). Swift decides which press is one.

private fun name(keyCode: Int): String? = when (keyCode) {
    KeyEvent.KEYCODE_T -> "t"
    KeyEvent.KEYCODE_W -> "w"
    KeyEvent.KEYCODE_R -> "r"
    KeyEvent.KEYCODE_S -> "s"
    KeyEvent.KEYCODE_L -> "l"
    KeyEvent.KEYCODE_LEFT_BRACKET -> "["
    KeyEvent.KEYCODE_RIGHT_BRACKET -> "]"
    KeyEvent.KEYCODE_BACKSLASH -> "\\"
    KeyEvent.KEYCODE_SLASH -> "/"
    in KeyEvent.KEYCODE_1..KeyEvent.KEYCODE_9 -> (keyCode - KeyEvent.KEYCODE_0).toString()
    else -> null
}

object AppKeys {
    /** The key whose press was taken: its release and repeats are the app's too. */
    private var held = 0

    /** From the activity's `dispatchKeyEvent`: true when the press was one of the app's shortcuts. */
    fun dispatch(event: KeyEvent): Boolean {
        if (event.keyCode == held) {
            if (event.action == KeyEvent.ACTION_UP) held = 0
            return true
        }
        if (event.action != KeyEvent.ACTION_DOWN || event.repeatCount > 0 || event.isAltPressed) return false
        if (!event.isCtrlPressed && !event.isMetaPressed) return false
        val key = name(event.keyCode) ?: return false
        val taken = Melon.now<Boolean>(
            "pad.shortcut",
            params("key" to key, "ctrl" to event.isCtrlPressed, "meta" to event.isMetaPressed, "shift" to event.isShiftPressed),
        ) ?: false
        if (taken) held = event.keyCode
        return taken
    }

    /** What the system's keyboard shortcuts helper lists (the iPad's ⌘ overlay). */
    fun group(): KeyboardShortcutGroup {
        fun item(title: String, key: Int, modifiers: Int = KeyEvent.META_CTRL_ON) = KeyboardShortcutInfo(title, key, modifiers)
        val shift = KeyEvent.META_CTRL_ON or KeyEvent.META_SHIFT_ON
        return KeyboardShortcutGroup(
            "Melon",
            listOf(
                item(tr("New Tab"), KeyEvent.KEYCODE_T),
                item(tr("Close Tab"), KeyEvent.KEYCODE_W),
                item(tr("Reload"), KeyEvent.KEYCODE_R),
                item(tr("Back"), KeyEvent.KEYCODE_LEFT_BRACKET),
                item(tr("Forward"), KeyEvent.KEYCODE_RIGHT_BRACKET),
                item(tr("Next Tab"), KeyEvent.KEYCODE_RIGHT_BRACKET, shift),
                item(tr("Previous Tab"), KeyEvent.KEYCODE_LEFT_BRACKET, shift),
                item(tr("Spaces"), KeyEvent.KEYCODE_S, shift),
                item(tr("Split View"), KeyEvent.KEYCODE_BACKSLASH),
                item(tr("Sidebar"), KeyEvent.KEYCODE_SLASH),
                item(tr("Tab 1 to 9"), KeyEvent.KEYCODE_1),
                item(tr("Open Location"), KeyEvent.KEYCODE_L),
            ),
        )
    }
}

/**
 * A mouse's (or trackpad's) secondary click opens what a long press opens: every context menu in the app is one. The
 * click is played to the window as a finger that holds still, and lifted as a cancel so nothing is also pressed.
 */
class SecondaryClick(private val deliver: (MotionEvent) -> Boolean) {
    private var swallowing = false
    private var pending: Runnable? = null
    private var on: View? = null

    fun dispatch(event: MotionEvent, view: View): Boolean {
        if (event.actionMasked == MotionEvent.ACTION_DOWN) {
            // A press while the last one is still "held": let that one go first.
            finish()
            swallowing = event.isFromSource(InputDevice.SOURCE_MOUSE) && event.buttonState and MotionEvent.BUTTON_SECONDARY != 0
            if (swallowing) {
                val start = event.downTime
                val down = finger(event, MotionEvent.ACTION_DOWN, start, event.eventTime)
                val cancel = finger(event, MotionEvent.ACTION_CANCEL, start, event.eventTime)
                deliver(down)
                down.recycle()
                on = view
                pending = Runnable {
                    pending = null
                    deliver(cancel)
                    cancel.recycle()
                }.also { view.postDelayed(it, ViewConfiguration.getLongPressTimeout() + 120L) }
                return true
            }
        } else if (swallowing) {
            if (event.actionMasked == MotionEvent.ACTION_UP || event.actionMasked == MotionEvent.ACTION_CANCEL) swallowing = false
            return true
        }
        return deliver(event)
    }

    /**
     * What else of the mouse's the views must not see: the secondary button's own press and release, which a view would
     * answer with a menu of its own, and, while the "finger" is down, the pointer's hovering, which would end the hold.
     */
    fun takes(event: MotionEvent): Boolean =
        (pending != null && event.isFromSource(InputDevice.SOURCE_MOUSE)) ||
            ((event.actionMasked == MotionEvent.ACTION_BUTTON_PRESS || event.actionMasked == MotionEvent.ACTION_BUTTON_RELEASE) &&
                event.actionButton == MotionEvent.BUTTON_SECONDARY)

    private fun finish() {
        val waiting = pending ?: return
        on?.removeCallbacks(waiting)
        waiting.run()
    }

    private fun finger(from: MotionEvent, action: Int, downTime: Long, time: Long): MotionEvent {
        val properties = MotionEvent.PointerProperties().apply { id = 0; toolType = MotionEvent.TOOL_TYPE_FINGER }
        val coordinates = MotionEvent.PointerCoords().also { from.getPointerCoords(0, it) }
        return MotionEvent.obtain(
            downTime, time, action, 1, arrayOf(properties), arrayOf(coordinates), from.metaState, 0, 1f, 1f, from.deviceId, 0,
            InputDevice.SOURCE_TOUCHSCREEN, 0,
        )
    }
}

/** The same in a dialog, which is a window of its own. Put it inside the dialog's content. */
@Composable
internal fun SecondaryClickOpensMenus() {
    val view = LocalView.current
    DisposableEffect(view) {
        val window = (view.parent as? DialogWindowProvider)?.window
        val original = window?.callback
        if (window != null && original != null) {
            window.callback = object : Window.Callback by original {
                private val click = SecondaryClick { original.dispatchTouchEvent(it) }
                override fun dispatchTouchEvent(event: MotionEvent): Boolean = click.dispatch(event, window.decorView)
                override fun dispatchGenericMotionEvent(event: MotionEvent): Boolean =
                    click.takes(event) || original.dispatchGenericMotionEvent(event)
            }
        }
        onDispose { if (window != null && original != null) window.callback = original }
    }
}

/**
 * For a list under pull to refresh: a mouse wheel has no release, so what it scrolls past the top must not reach the
 * pull, which would stay half drawn. Put it before the list's `verticalScroll`.
 */
internal fun Modifier.wheelStopsAtTheTop(): Modifier = composed {
    val wheel = remember { BooleanArray(1) }
    val stop = remember {
        object : NestedScrollConnection {
            override fun onPostScroll(consumed: Offset, available: Offset, source: NestedScrollSource): Offset =
                if (wheel[0] && available.y > 0) Offset(0f, available.y) else Offset.Zero
        }
    }
    pointerInput(Unit) {
        awaitPointerEventScope {
            while (true) {
                val type = awaitPointerEvent(PointerEventPass.Initial).type
                if (type == PointerEventType.Scroll) wheel[0] = true else if (type == PointerEventType.Press) wheel[0] = false
            }
        }
    }.nestedScroll(stop)
}
