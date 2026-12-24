package surf.melon.mobile.tablet

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import surf.melon.mobile.app.LocalDismissSheet
import surf.melon.mobile.browser.PageOptionsSheet
import surf.melon.mobile.core.AppState

/**
 * The page's options as a popover under their button, as on the iPad and the Mac (a sheet on a screen this size is far
 * from the finger). A tap outside, or back, puts it away.
 */
@Composable
internal fun BoxScope.PageOptionsPopover(app: AppState, dismiss: () -> Unit) {
    Box(Modifier.matchParentSize().pointerInput(Unit) { detectTapGestures { dismiss() } })
    Surface(
        Modifier.align(Alignment.TopEnd).padding(top = 48.dp, end = 56.dp, bottom = 12.dp).width(400.dp).heightIn(max = 620.dp)
            .pointerInput(Unit) { detectTapGestures { } }
            .semantics { paneTitle = "Page options" },
        shape = RoundedCornerShape(24.dp), color = MaterialTheme.colorScheme.surfaceContainer,
        contentColor = MaterialTheme.colorScheme.onSurface, shadowElevation = 12.dp,
    ) {
        CompositionLocalProvider(LocalDismissSheet provides dismiss) {
            Box(Modifier.fillMaxWidth().padding(top = 12.dp)) { PageOptionsSheet(app) }
        }
    }
    BackHandler { dismiss() }
}
