package surf.melon.mobile

import android.content.Intent
import android.content.res.Configuration
import android.content.Context
import android.os.Bundle
import android.view.KeyEvent
import android.view.KeyboardShortcutGroup
import android.view.Menu
import android.view.MotionEvent
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import surf.melon.mobile.app.Root
import surf.melon.mobile.browser.WebPages
import surf.melon.mobile.core.Host
import surf.melon.mobile.core.L10n
import surf.melon.mobile.core.Language
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.Native
import surf.melon.mobile.core.params
import surf.melon.mobile.tablet.AppKeys
import surf.melon.mobile.tablet.SecondaryClick
import surf.melon.mobile.tablet.isTabletDevice
import surf.melon.mobile.ui.MelonTheme

/** The one activity. FragmentActivity because the biometric prompt needs one. */
class MainActivity : FragmentActivity() {
    override fun attachBaseContext(base: Context) = super.attachBaseContext(Language.wrap(base))

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Before anything shows a word. Swift reads the same catalog, at start or when the language changes.
        val languageChanged = Language.load(this)
        if (started && languageChanged) {
            Melon.send("app.language", params("language" to L10n.language, "catalog" to Language.catalog(this, L10n.language).orEmpty()))
        }
        enableEdgeToEdge()
        Host.activity = this
        if (!started) {
            started = true
            start()
        }
        Melon.send("app.system", params("on" to dark(resources.configuration)))
        handle(intent)
        setContent { MelonTheme { Root() } }
    }

    private fun start() {
        Host.context = applicationContext
        installHosts(applicationContext)
        // Demo and test switches, as the iPhone app reads them from its environment (debug builds only).
        val env = if (BuildConfig.DEBUG) intent.extras?.keySet().orEmpty().filter { it.startsWith("MELON_") }
            .associateWith { intent.extras?.getString(it).orEmpty() } else emptyMap()
        Native.start(
            params(
                "filesDir" to filesDir.absolutePath, "cacheDir" to cacheDir.absolutePath, "env" to env,
                "tablet" to isTabletDevice(this), "dark" to dark(resources.configuration),
                "language" to L10n.language, "catalog" to Language.catalog(this, L10n.language).orEmpty(),
            ).toString(),
        )
        ProcessLifecycleOwner.get().lifecycle.addObserver(object : DefaultLifecycleObserver {
            override fun onStart(owner: LifecycleOwner) = Melon.send("app.foreground")
            override fun onStop(owner: LifecycleOwner) = Melon.send("app.background")
        })
    }

    // A hardware keyboard's shortcuts, and a mouse's secondary click opening menus (tablet/Input.kt).

    private val secondaryClick = SecondaryClick { super.dispatchTouchEvent(it) }

    override fun dispatchTouchEvent(event: MotionEvent): Boolean = secondaryClick.dispatch(event, window.decorView)

    override fun dispatchGenericMotionEvent(event: MotionEvent): Boolean =
        secondaryClick.takes(event) || super.dispatchGenericMotionEvent(event)

    override fun dispatchKeyEvent(event: KeyEvent): Boolean = AppKeys.dispatch(event) || super.dispatchKeyEvent(event)

    override fun onProvideKeyboardShortcuts(data: MutableList<KeyboardShortcutGroup>, menu: Menu?, deviceId: Int) {
        data.add(AppKeys.group())
    }

    override fun onStop() {
        super.onStop()
        WebPages.flushCookies()
    }

    private fun dark(config: Configuration) = config.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        Melon.send("app.system", params("on" to dark(newConfig)))
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handle(intent)
    }

    /** Links from other apps, and pairing links. */
    private fun handle(intent: Intent) {
        val url = intent.dataString ?: return
        // Reopened from Recents after the app was closed: the link was opened the first time.
        if (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return
        if (intent.action == Intent.ACTION_VIEW) Melon.send("app.openURL", params("url" to url))
        intent.data = null
    }

    override fun onDestroy() {
        if (Host.activity === this) Host.activity = null
        super.onDestroy()
    }

    private companion object { var started = false }
}
