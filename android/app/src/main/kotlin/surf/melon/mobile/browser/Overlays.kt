package surf.melon.mobile.browser

import android.app.Activity
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import surf.melon.mobile.tablet.LinkMenu

/** What a page puts over the whole app: its dialogs, the choice of a file to upload, and a full-screen video. */
@Composable
fun BrowserOverlays() {
    PageDialogHost()
    UploadMenu()
    LinkMenu.Host()
    FullScreenVideo()
}

/** The status and navigation bars' icons over dark or light surfaces (the two can differ: the drawer is under one only). */
@Composable
fun BarIcons(dark: Boolean, navigationDark: Boolean = dark) {
    val view = LocalView.current
    SideEffect {
        val window = (view.context as? Activity)?.window ?: return@SideEffect
        val controller = WindowCompat.getInsetsController(window, view)
        controller.isAppearanceLightStatusBars = !dark
        controller.isAppearanceLightNavigationBars = !navigationDark
    }
}

@Composable
private fun FullScreenVideo() {
    val (video, callback) = WebPages.fullScreen ?: return
    val view = LocalView.current
    fun leave() {
        WebPages.fullScreen = null
        callback.onCustomViewHidden()
    }
    BackHandler { leave() }
    DisposableEffect(video) {
        val window = (view.context as? Activity)?.window
        val controller = window?.let { WindowCompat.getInsetsController(it, view) }
        controller?.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        controller?.hide(WindowInsetsCompat.Type.systemBars())
        view.keepScreenOn = true
        onDispose {
            controller?.show(WindowInsetsCompat.Type.systemBars())
            view.keepScreenOn = false
        }
    }
    AndroidView(
        factory = { FrameLayout(it) },
        modifier = Modifier.fillMaxSize().background(Color.Black),
        update = { holder ->
            if (video.parent !== holder) {
                (video.parent as? ViewGroup)?.removeView(video)
                holder.removeAllViews()
                holder.addView(video, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
                video.visibility = View.VISIBLE
            }
        },
        onRelease = { it.removeAllViews() },
    )
}
