package surf.melon.mobile.drawer

import android.view.HapticFeedbackConstants
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.remember
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import surf.melon.mobile.core.AppState
import surf.melon.mobile.core.Host
import surf.melon.mobile.core.ThemeState
import surf.melon.mobile.tablet.isTabletDevice

// The Space's ink over its surface, for everything the drawer and the tablet sidebar draw on it.
val LocalInk = compositionLocalOf { Color.Black }
val LocalMuted = compositionLocalOf { Color.Black.copy(alpha = 0.6f) }
val LocalFaint = compositionLocalOf { Color.Black.copy(alpha = 0.45f) }

fun AppState.themeOf(spaceId: String): ThemeState = space(spaceId)?.theme ?: theme

@Composable
fun deviceNoun(): String {
    val context = LocalContext.current
    return remember { if (isTabletDevice(context)) "tablet" else "phone" }
}

fun haptic(kind: String) {
    Host.activity?.window?.decorView?.performHapticFeedback(
        if (kind == "select") HapticFeedbackConstants.CLOCK_TICK else HapticFeedbackConstants.KEYBOARD_TAP,
    )
}
