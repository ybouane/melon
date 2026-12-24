package surf.melon.mobile.settings

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.PersistableBundle
import android.os.SystemClock
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner

/**
 * A username or password on the clipboard: marked sensitive (no preview) and removed after 90 seconds, as the iPhone's
 * expiring pasteboard item is. Android only lets the app in front look at the clipboard, so one that expired while Melon
 * was away is removed when it comes back.
 */
internal object SecretClipboard {
    private const val LABEL = "melon-secret"
    private var expires = 0L
    private var observing = false
    private val main = Handler(Looper.getMainLooper())

    fun copy(context: Context, value: String) {
        val app = context.applicationContext
        val clip = ClipData.newPlainText(LABEL, value)
        clip.description.extras = PersistableBundle().apply { putBoolean("android.content.extra.IS_SENSITIVE", true) }
        app.getSystemService(ClipboardManager::class.java).setPrimaryClip(clip)
        expires = SystemClock.elapsedRealtime() + 90_000
        main.postDelayed({ expire(app) }, 90_100)
        if (!observing) {
            observing = true
            ProcessLifecycleOwner.get().lifecycle.addObserver(object : DefaultLifecycleObserver {
                // The window needs focus before the clipboard can be read.
                override fun onResume(owner: LifecycleOwner) { main.postDelayed({ expire(app) }, 500) }
            })
        }
    }

    private fun expire(context: Context) {
        if (expires == 0L || SystemClock.elapsedRealtime() < expires) return
        val manager = context.getSystemService(ClipboardManager::class.java)
        val label = manager.primaryClipDescription?.label ?: return
        if (label == LABEL) manager.clearPrimaryClip()
        expires = 0
    }
}
