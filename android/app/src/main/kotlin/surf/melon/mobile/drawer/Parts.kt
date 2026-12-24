package surf.melon.mobile.drawer

import android.content.Intent
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import surf.melon.mobile.core.Host
import surf.melon.mobile.ui.symbolIcon

/** A site's icon; a globe until there is one. `network` is off for private tabs: only an icon already kept is shown. */
@Composable
fun SiteIcon(url: String?, size: Dp = 18.dp, tint: Color = MaterialTheme.colorScheme.onSurfaceVariant, network: Boolean = true) {
    surf.melon.mobile.browser.Favicon(url, size, tint, network)
}

/** A tab's leading glyph: the site's icon, or the tool's symbol; an agent tab carries its session's badge. */
@Composable
fun TabGlyph(symbol: String?, url: String?, badge: BadgeState?, size: Dp = 18.dp, tint: Color = MaterialTheme.colorScheme.onSurface) {
    Box(Modifier.size(size), contentAlignment = Alignment.Center) {
        val icon = symbol?.let(::symbolIcon)
        if (icon != null) Icon(icon, null, Modifier.size(size), tint = tint) else SiteIcon(url, size, tint.copy(alpha = 0.7f))
        if (badge != null) {
            val dot = if (size.value * 0.5f > 8f) size * 0.5f else 8.dp
            AgentStatusDot(badge, dot, Modifier.align(Alignment.TopEnd).offset(size * 0.22f, -(size * 0.22f)))
        }
    }
}

/**
 * The agent badge, as on the Mac's tabs and Spaces (iOS's AgentStatusDot): amber waiting for you, red stopped with an
 * error, green finished and not seen, white while it only works; "!" or a spinner on it, a white rim around it.
 */
@Composable
fun AgentStatusDot(badge: BadgeState, size: Dp = 9.dp, modifier: Modifier = Modifier) {
    val fill = when (badge.attention) {
        "needsYou" -> Color(0xFFFF9F0A)
        "failed" -> Color(0xFFFF453A)
        "done" -> Color(0xFF30D158)
        else -> Color.White
    }
    val ink = if (badge.attention == "failed") Color.White else Color.Black.copy(alpha = 0.85f)
    Box(
        modifier.size(size).shadow(1.5.dp, CircleShape).background(Color.White, CircleShape).padding(1.dp)
            .background(fill, CircleShape)
            .then(if (badge.attention == "none") Modifier.border(0.5.dp, Color.Black.copy(alpha = 0.18f), CircleShape) else Modifier),
        contentAlignment = Alignment.Center,
    ) {
        if (badge.attention == "needsYou" || (badge.attention == "failed" && !badge.running)) {
            Canvas(Modifier.size(size * 0.62f)) {
                val w = this.size.width * 0.22f
                drawLine(ink, Offset(center.x, this.size.height * 0.08f), Offset(center.x, this.size.height * 0.56f), w, StrokeCap.Round)
                drawCircle(ink, w / 2, Offset(center.x, this.size.height * 0.88f))
            }
        } else if (badge.running) {
            val angle by rememberInfiniteTransition(label = "badge").animateFloat(
                0f, 360f, infiniteRepeatable(tween(900, easing = LinearEasing), RepeatMode.Restart), label = "spin",
            )
            Canvas(Modifier.size(size * 0.54f)) {
                val width = maxOf(1.1.dp.toPx(), size.toPx() * 0.15f)
                drawArc(ink, angle, 252f, false, style = Stroke(width, cap = StrokeCap.Round))
            }
        }
    }
}

/** The connection dot: green connected, amber on the way, red offline or refused, faint when not connected. */
@Composable
fun ConnectionDot(kind: String, idle: Color, size: Dp = 7.dp) {
    Box(Modifier.size(size + 3.dp), contentAlignment = Alignment.Center) {
        if (kind == "connecting") {
            CircularProgressIndicator(Modifier.size(size + 2.dp), color = idle.copy(alpha = 1f), strokeWidth = 1.5.dp)
        } else {
            val color = when (kind) {
                "connected" -> Color(0xFF4DCC73)
                "waiting" -> Color(0xFFF5B340)
                "trouble" -> Color(0xFFF26159)
                else -> idle
            }
            Box(Modifier.size(size).background(color, CircleShape))
        }
    }
}

/** One menu entry, as iOS's `Button(title, systemImage:)`. */
@Composable
fun MenuItem(title: String, icon: ImageVector?, destructive: Boolean = false, onClick: () -> Unit) {
    val color = if (destructive) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurface
    DropdownMenuItem(
        text = { Text(title, color = color) },
        leadingIcon = icon?.let { { Icon(it, null, tint = color) } },
        onClick = onClick,
    )
}

fun shareLink(url: String) {
    val activity = Host.activity ?: return
    val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, url)
    activity.startActivity(Intent.createChooser(send, null))
}
