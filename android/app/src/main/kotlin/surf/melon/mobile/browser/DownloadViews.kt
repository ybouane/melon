package surf.melon.mobile.browser

import android.view.HapticFeedbackConstants
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ArrowDownward
import androidx.compose.material.icons.outlined.Cancel
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Warning
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.DialogProperties
import kotlin.math.roundToInt
import kotlinx.coroutines.delay
import kotlinx.serialization.Serializable
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.ui.AlertButton
import surf.melon.mobile.ui.AlertDialog
import surf.melon.mobile.ui.Glass
import surf.melon.mobile.ui.GlassSurface
import surf.melon.mobile.ui.IndeterminateArc
import surf.melon.mobile.core.tr

@Serializable
data class DownloadState(
    val id: String,
    val filename: String,
    /** "running", "finished", "failed" or "cancelled". */
    val state: String,
    val fraction: Double,
    /** Running, and the server didn't say how big it is. */
    val indeterminate: Boolean = false,
    val text: String,
    val path: String? = null,
)

@Serializable data class DownloadAsk(val id: String, val title: String, val message: String)

@Serializable data class DownloadToastState(val request: DownloadAsk? = null, val toast: DownloadState? = null)

/** "Do you want to download “x.zip”?", as Safari asks. */
@Composable
fun DownloadPrompt() {
    val request = Melon.topic<DownloadToastState>("downloads.toast")?.request ?: return
    fun answer(download: Boolean) = Melon.send("downloads.answer", params("id" to request.id, "download" to download))
    AlertDialog(
        // Its buttons answer it.
        onDismissRequest = {},
        properties = DialogProperties(dismissOnBackPress = false, dismissOnClickOutside = false),
        title = { Text(request.title) },
        text = if (request.message.isEmpty()) null else ({ Text(request.message) }),
        confirmButton = { AlertButton(onClick = { answer(true) }) { Text(tr("Download")) } },
        dismissButton = { AlertButton(onClick = { answer(false) }) { Text(tr("Cancel")) } },
    )
}

/**
 * The download under way over the page: the file, its progress and a stop button; once done, "Downloaded" with Open for a
 * few seconds. Tapping it opens Downloads; swiping it down lets it go.
 */
@Composable
fun DownloadToast() {
    val item = Melon.topic<DownloadToastState>("downloads.toast")?.toast
    var last by remember { mutableStateOf<DownloadState?>(null) }
    if (item != null) last = item
    val view = LocalView.current
    LaunchedEffect(item?.id, item?.state) {
        val shown = item ?: return@LaunchedEffect
        if (shown.state == "running") return@LaunchedEffect
        if (shown.state == "finished") view.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
        delay(if (shown.state == "finished") 5000 else 4000)
        Melon.send("downloads.dismissToast", params("id" to shown.id))
    }
    AnimatedVisibility(item != null, enter = slideInVertically { it } + fadeIn(), exit = slideOutVertically { it } + fadeOut()) {
        last?.let { Toast(it) }
    }
}

@Composable
private fun Toast(item: DownloadState) {
    var dragY by remember(item.id) { mutableFloatStateOf(0f) }
    fun send(name: String) = Melon.send(name, params("id" to item.id))
    GlassSurface(
        Modifier.fillMaxWidth().padding(horizontal = 20.dp).padding(bottom = 10.dp)
            .offset { IntOffset(0, dragY.roundToInt()) }
            .pointerInput(item.id) {
                detectVerticalDragGestures(
                    onDragEnd = {
                        if (dragY > 30.dp.toPx()) send("downloads.dismissToast")
                        dragY = 0f
                    },
                    onDragCancel = { dragY = 0f },
                ) { change, amount ->
                    change.consume()
                    dragY = maxOf(0f, dragY + amount)
                }
            },
        shape = RoundedCornerShape(22.dp), look = Glass.panel(),
    ) {
        Row(
            Modifier.clickable { send("downloads.fromToast") }.padding(start = 12.dp, end = 8.dp, top = 8.dp, bottom = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically,
        ) {
            StateIcon(item)
            Column(Modifier.weight(1f)) {
                Text(item.filename, maxLines = 1, overflow = TextOverflow.MiddleEllipsis, fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.bodyMedium)
                Text(
                    item.text, maxLines = 1, style = MaterialTheme.typography.bodySmall,
                    color = if (item.state == "failed") MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            when (item.state) {
                "running" -> IconButton(onClick = { send("downloads.cancel") }) { Icon(Icons.Outlined.Close, tr("Stop Download")) }
                "finished" -> FilledTonalButton(onClick = {
                    item.path?.let { Downloads.open(it, item.filename) }
                    send("downloads.dismissToast")
                    Melon.send("downloads.seen")
                }) { Text(tr("Open")) }
                else -> {}
            }
        }
    }
}

@Composable
private fun StateIcon(item: DownloadState) {
    Box(Modifier.size(32.dp), contentAlignment = Alignment.Center) {
        when (item.state) {
            "running" -> {
                if (item.indeterminate) IndeterminateArc(Modifier.size(28.dp))
                else CircularProgressIndicator(progress = { maxOf(0.03f, item.fraction.toFloat()) }, Modifier.size(28.dp), strokeWidth = 3.dp)
                Icon(Icons.Outlined.ArrowDownward, null, Modifier.size(15.dp), tint = MaterialTheme.colorScheme.primary)
            }
            "finished" -> Icon(Icons.Outlined.CheckCircle, null, tint = Color(0xFF34C759))
            "failed" -> Icon(Icons.Outlined.Warning, null, tint = MaterialTheme.colorScheme.error)
            else -> Icon(Icons.Outlined.Cancel, null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}
