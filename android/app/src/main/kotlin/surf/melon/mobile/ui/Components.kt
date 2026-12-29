package surf.melon.mobile.ui

import android.graphics.BitmapFactory
import android.provider.Settings
import android.util.Base64
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.withFrameMillis
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlin.math.PI
import kotlin.math.cos
import surf.melon.mobile.core.tr

/** A full-screen explanation with one action (iOS's StateView). */
@Composable
fun StateView(symbol: String, title: String, message: String? = null, progress: Boolean = false, actionTitle: String? = null, onAction: () -> Unit = {}) {
    Column(
        Modifier.fillMaxSize().padding(32.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        if (progress) CircularProgressIndicator(Modifier.size(32.dp))
        else symbolIcon(symbol)?.let { Icon(it, null, Modifier.size(52.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant) }
        Text(title, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center)
        message?.let { Text(it, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center) }
        actionTitle?.let { Box(
                Modifier.padding(top = 4.dp).glassPress().glassPlate(CircleShape).clip(CircleShape).clickable(role = Role.Button, onClick = onAction)
                    .heightIn(min = 46.dp).padding(horizontal = 22.dp), Alignment.Center,
            ) { Text(it, fontWeight = FontWeight.SemiBold) } }
    }
}

/** A Space's icon: its uploaded picture, an emoji, a symbol, else its first letter. */
@Composable
fun SpaceIcon(icon: String?, image: String?, name: String, size: Dp = 18.dp) {
    Box(Modifier.size(size * 1.4f), contentAlignment = Alignment.Center) {
        val picture = remember(image, icon) {
            if (icon?.startsWith("img:") != true || image == null) null
            else Base64.decode(image, Base64.DEFAULT).let { BitmapFactory.decodeByteArray(it, 0, it.size)?.asImageBitmap() }
        }
        val letter = name.take(1).uppercase().ifEmpty { "•" }
        val symbol = symbolIcon(icon)
        when {
            picture != null -> Image(picture, null, Modifier.size(size * 1.2f).clip(RoundedCornerShape(size * 0.34f)), contentScale = ContentScale.Crop)
            !icon.isNullOrEmpty() && !icon.contains('.') && !icon.startsWith("img:") && icon.codePoints().anyMatch { it > 0x2000 } ->
                Text(icon, fontSize = size.value.sp)
            symbol != null -> Icon(symbol, null, Modifier.size(size))
            else -> Text(letter, fontSize = (size.value * 0.8f).sp, fontWeight = FontWeight.Bold)
        }
    }
}

/** 0 to 1 to 0, eased, every 1.8 s, from the frame clock (so it keeps going with system animations off). */
@Composable
private fun pendingPhase(period: Long): Float {
    val time by produceState(0L) { while (true) withFrameMillis { value = it } }
    return (time % period) / period.toFloat()
}

@Composable
private fun stillMotion(): Boolean {
    val context = LocalContext.current
    return remember { Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f }
}

/**
 * The bar for a download whose size isn't known (iOS's IndeterminateBar): a piece going from end to end and back; with
 * system animations off the whole bar pulses gently instead. Only shown while the file is coming in.
 */
@Composable
fun IndeterminateBar(modifier: Modifier = Modifier) {
    val phase = (1 - cos(pendingPhase(1800) * 2 * PI.toFloat())) / 2
    val still = stillMotion()
    val track = MaterialTheme.colorScheme.secondaryContainer
    val tint = MaterialTheme.colorScheme.primary
    Canvas(modifier.fillMaxWidth().height(4.dp).semantics { contentDescription = tr("Downloading, size unknown") }) {
        val round = CornerRadius(size.height / 2)
        drawRoundRect(track, cornerRadius = round)
        val width = size.width * (if (still) 1f else 0.32f)
        drawRoundRect(
            tint, Offset(if (still) 0f else (size.width - width) * phase, 0f), Size(width, size.height), round,
            alpha = if (still) 0.3f + 0.5f * phase else 1f,
        )
    }
}

/** The ring's form of the same: a short arc going round (pulsing in place with system animations off). */
@Composable
fun IndeterminateArc(modifier: Modifier = Modifier, strokeWidth: Dp = 3.dp) {
    val still = stillMotion()
    val phase = pendingPhase(if (still) 1800 else 1000)
    val track = MaterialTheme.colorScheme.secondaryContainer
    val tint = MaterialTheme.colorScheme.primary
    Canvas(modifier.semantics { contentDescription = tr("Downloading, size unknown") }) {
        val inset = strokeWidth.toPx() / 2
        val arc = Size(size.width - inset * 2, size.height - inset * 2)
        val stroke = Stroke(strokeWidth.toPx(), cap = StrokeCap.Round)
        drawArc(track, 0f, 360f, false, Offset(inset, inset), arc, style = stroke)
        drawArc(
            tint, if (still) -90f else phase * 360 - 90, 90f, false, Offset(inset, inset), arc,
            alpha = if (still) 0.65f + 0.35f * cos(phase * 2 * PI.toFloat()) else 1f, style = stroke,
        )
    }
}
