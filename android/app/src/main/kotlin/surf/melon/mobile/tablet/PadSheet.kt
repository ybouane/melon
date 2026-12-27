package surf.melon.mobile.tablet

import android.view.View
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import surf.melon.mobile.ui.KeepBarIcons

/**
 * The app's sheets on a tablet: a card in the middle of the window (the iPad's form sheet), not a panel from the bottom
 * edge. A tap outside, or back, closes it unless it must not be lost (`locked`).
 */
@Composable
internal fun PadSheet(locked: () -> Boolean, dismiss: () -> Unit, content: @Composable () -> Unit) {
    val close by rememberUpdatedState(dismiss)
    Dialog(
        onDismissRequest = { if (!locked()) close() },
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        SecondaryClickOpensMenus()
        KeepBarIcons()
        Box(
            Modifier.fillMaxSize().pointerInput(Unit) { detectTapGestures { if (!locked()) close() } }.safeDrawingPadding()
                .padding(24.dp),
            Alignment.Center,
        ) {
            Surface(
                Modifier.widthIn(max = 640.dp).fillMaxWidth().heightIn(max = 780.dp).pointerInput(Unit) { detectTapGestures { } },
                shape = RoundedCornerShape(28.dp), color = MaterialTheme.colorScheme.surfaceContainer,
                contentColor = MaterialTheme.colorScheme.onSurface, shadowElevation = 12.dp,
            ) {
                Column(Modifier.fillMaxSize().padding(top = 16.dp)) { content() }
            }
        }
    }
}
