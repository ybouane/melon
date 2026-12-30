package surf.melon.mobile.tools.agent

import android.provider.Settings
import android.icu.text.DisplayContext
import android.icu.text.RelativeDateTimeFormatter
import android.icu.text.RelativeDateTimeFormatter.RelativeUnit
import android.icu.util.ULocale
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ListAlt
import androidx.compose.material.icons.automirrored.outlined.CallSplit
import androidx.compose.material.icons.automirrored.outlined.Login
import androidx.compose.material.icons.automirrored.outlined.NoteAdd
import androidx.compose.material.icons.automirrored.outlined.Notes
import androidx.compose.material.icons.automirrored.outlined.PlaylistAdd
import androidx.compose.material.icons.automirrored.outlined.Send
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shadow
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.VectorPath
import androidx.compose.ui.graphics.vector.group
import androidx.compose.ui.graphics.vector.path
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import surf.melon.mobile.ui.symbolIcon
import surf.melon.mobile.core.tr

/** Whether the screen is dark (the theme's background decides, so it follows a forced theme too). */
@Composable fun isDark() = MaterialTheme.colorScheme.background.luminance() < 0.5f

/** iOS's semantic colors, as they look on each appearance. */
object AgentColors {
    val orange @Composable get() = if (isDark()) Color(0xFFFF9F0A) else Color(0xFFFF9500)
    val red @Composable get() = if (isDark()) Color(0xFFFF453A) else Color(0xFFFF3B30)
    val green @Composable get() = if (isDark()) Color(0xFF30D158) else Color(0xFF34C759)
    val secondary @Composable get() = MaterialTheme.colorScheme.onSurfaceVariant
    val tertiary @Composable get() = MaterialTheme.colorScheme.onSurface.copy(alpha = if (isDark()) 0.3f else 0.3f)
    /** iOS's quaternary fill, at the strength a card asks for. */
    @Composable fun fill(strength: Float = 1f) = MaterialTheme.colorScheme.onSurface.copy(alpha = (if (isDark()) 0.14f else 0.07f) * strength)
    val separator @Composable get() = MaterialTheme.colorScheme.outlineVariant
    val accent @Composable get() = MaterialTheme.colorScheme.primary
}

/** Material icons for the SF Symbols the agent screens name. */
fun agentIcon(name: String): ImageVector = if (name == "checkmark.circle.fill") Icons.Filled.CheckCircle else when (name.removeSuffix(".fill")) {
    "square.stack.3d.up" -> Icons.Outlined.Layers
    "checkmark.circle" -> Icons.Outlined.CheckCircle
    "circle.dotted.circle" -> Icons.Outlined.Adjust
    "circle" -> Icons.Outlined.Circle
    "square.and.pencil" -> Icons.Outlined.EditNote
    "doc.text", "doc" -> Icons.Outlined.Description
    "doc.badge.plus" -> Icons.AutoMirrored.Outlined.NoteAdd
    "trash" -> Icons.Outlined.Delete
    "pencil" -> Icons.Outlined.Edit
    "terminal" -> Icons.Outlined.Terminal
    "globe" -> Icons.Outlined.Language
    "person.2" -> Icons.Outlined.Group
    "checklist" -> Icons.Outlined.Checklist
    "wrench.and.screwdriver" -> Icons.Outlined.Build
    "brain" -> Icons.Outlined.Psychology
    "link" -> Icons.Outlined.Link
    "gearshape.2" -> Icons.Outlined.Settings
    "photo" -> Icons.Outlined.Image
    "xmark.circle" -> Icons.Outlined.Cancel
    "xmark.octagon" -> Icons.Outlined.Report
    "xmark" -> Icons.Outlined.Close
    "hand.raised" -> Icons.Outlined.BackHand
    "info.circle" -> Icons.Outlined.Info
    "exclamationmark.triangle" -> Icons.Outlined.Warning
    "rectangle.portrait.and.arrow.right" -> Icons.AutoMirrored.Outlined.Login
    "point.3.connected.trianglepath.dotted" -> Icons.Outlined.Hub
    "arrow.clockwise" -> Icons.Outlined.Refresh
    "arrow.triangle.branch" -> Icons.AutoMirrored.Outlined.CallSplit
    "arrow.triangle.2.circlepath" -> Icons.Outlined.Sync
    "square.and.arrow.down" -> Icons.Outlined.SaveAlt
    "arrow.turn.down.right" -> Icons.Outlined.SubdirectoryArrowRight
    "arrow.up.forward.circle" -> steerIcon
    "text.append" -> Icons.AutoMirrored.Outlined.PlaylistAdd
    "paperplane" -> Icons.AutoMirrored.Outlined.Send
    "stop.circle" -> Icons.Outlined.StopCircle
    "stop" -> Icons.Filled.Stop
    "clock.arrow.circlepath" -> Icons.Outlined.History
    "list.bullet.clipboard" -> Icons.AutoMirrored.Outlined.ListAlt
    "text.alignleft" -> Icons.AutoMirrored.Outlined.Notes
    "search", "magnifyingglass" -> Icons.Outlined.Search
    "sparkle" -> sparkleIcon
    "sparkles" -> Icons.Outlined.AutoAwesome
    else -> symbolIcon(name) ?: Icons.Outlined.Circle
}

/** iOS's arrow.up.forward.circle: Material's arrow in a circle only points straight, so it is turned an eighth. */
private val steerIcon: ImageVector by lazy {
    val up = Icons.Outlined.ArrowCircleUp
    ImageVector.Builder("ArrowCircleUpForward", up.defaultWidth, up.defaultHeight, up.viewportWidth, up.viewportHeight).apply {
        group(rotate = 45f, pivotX = up.viewportWidth / 2, pivotY = up.viewportHeight / 2) {
            for (node in up.root) if (node is VectorPath) addPath(
                node.pathData, node.pathFillType, fill = node.fill, fillAlpha = node.fillAlpha, stroke = node.stroke,
                strokeAlpha = node.strokeAlpha, strokeLineWidth = node.strokeLineWidth, strokeLineCap = node.strokeLineCap,
                strokeLineJoin = node.strokeLineJoin, strokeLineMiter = node.strokeLineMiter,
            )
        }
    }.build()
}

/** iOS's sparkle (Claude's mark in the lists): one four-pointed star, where Material only has a cluster of them. */
private val sparkleIcon: ImageVector by lazy {
    ImageVector.Builder("Sparkle", 24.dp, 24.dp, 24f, 24f).apply {
        path(fill = SolidColor(Color.Black)) {
            moveTo(12f, 2f)
            curveTo(12.9f, 8f, 16f, 11.1f, 22f, 12f)
            curveTo(16f, 12.9f, 12.9f, 16f, 12f, 22f)
            curveTo(11.1f, 16f, 8f, 12.9f, 2f, 12f)
            curveTo(8f, 11.1f, 11.1f, 8f, 12f, 2f)
            close()
        }
    }.build()
}

/** "12s", "1m 05s", "1h 02m" (AgentPresentation.formatElapsed). */
fun formatElapsed(ms: Double): String {
    val s = (ms / 1000).toLong().coerceAtLeast(0)
    val m = s / 60
    if (m == 0L) return tr("{seconds}s", "seconds" to s)
    val h = m / 60
    if (h == 0L) return tr("{minutes}m {seconds}s", "minutes" to m, "seconds" to (s % 60).toString().padStart(2, '0'))
    return tr("{hours}h {minutes}m", "hours" to h, "minutes" to (m % 60).toString().padStart(2, '0'))
}

/** A clock that ticks once a second, redrawing only this text. */
@Composable
fun ElapsedText(
    since: Double, modifier: Modifier = Modifier, prefix: String = "", suffix: String = "",
    style: TextStyle = MaterialTheme.typography.labelMedium, color: Color = AgentColors.secondary, maxLines: Int = 1, brush: Brush? = null,
) {
    val now by produceState(System.currentTimeMillis(), since) {
        while (true) {
            value = System.currentTimeMillis()
            delay(1000 - value % 1000)
        }
    }
    val shown = style.copy(fontFeatureSettings = "tnum")
    Text(
        prefix + formatElapsed(now - since) + suffix, modifier,
        style = if (brush != null) shown.copy(brush = brush) else shown,
        color = if (brush != null) Color.Unspecified else color, maxLines = maxLines, overflow = TextOverflow.Ellipsis,
    )
}

@Composable
fun reduceMotion(): Boolean {
    val context = LocalContext.current
    return remember { Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f }
}

/** A soft light sweep over text while the agent works (still when animations are off): the brush to draw it with. */
@Composable
fun shimmer(active: Boolean, base: Color): Brush? {
    if (!active || reduceMotion()) return null
    val transition = rememberInfiniteTransition(label = "shimmer")
    val x by transition.animateFloat(-300f, 900f, infiniteRepeatable(tween(1600, easing = LinearEasing)), label = "x")
    return Brush.linearGradient(
        listOf(base, base.copy(alpha = 0.45f), base),
        start = androidx.compose.ui.geometry.Offset(x, 0f), end = androidx.compose.ui.geometry.Offset(x + 300f, 0f),
    )
}

@Composable
fun WorkingDot(modifier: Modifier = Modifier) {
    val motion = !reduceMotion()
    val transition = rememberInfiniteTransition(label = "dot")
    val phase by transition.animateFloat(0f, if (motion) 1f else 0f, infiniteRepeatable(tween(800), RepeatMode.Reverse), label = "phase")
    val color = AgentColors.accent
    Box(modifier.size(8.dp).graphicsLayer { scaleX = 1 + 0.35f * phase; scaleY = scaleX; alpha = 1 - 0.45f * phase }.clip(CircleShape).background(color).clearAndSetSemantics {})
}

@Composable
fun TypingDots() {
    if (reduceMotion()) {
        Text("…", color = AgentColors.secondary)
        return
    }
    val transition = rememberInfiniteTransition(label = "typing")
    val t by transition.animateFloat(0f, 3f, infiniteRepeatable(tween(900, easing = LinearEasing)), label = "t")
    val color = AgentColors.secondary
    Row(horizontalArrangement = Arrangement.spacedBy(4.dp), modifier = Modifier.padding(vertical = 4.dp)) {
        repeat(3) { i -> Box(Modifier.size(6.dp).graphicsLayer { alpha = if (t.toInt() == i) 1f else 0.35f }.clip(CircleShape).background(color)) }
    }
}

@Composable
fun Spinner(size: Dp = 14.dp, color: Color = AgentColors.secondary, modifier: Modifier = Modifier) {
    CircularProgressIndicator(modifier.size(size), color = color, strokeWidth = (size / 8).coerceAtLeast(1.5.dp), strokeCap = StrokeCap.Round)
}

/** A tinted rounded surface, where iOS uses a glass card. */
@Composable
fun AgentCard(
    modifier: Modifier = Modifier, tint: Color? = null, radius: Dp = 18.dp, padding: Dp = 14.dp, spacing: Dp = 10.dp,
    content: @Composable ColumnScope.() -> Unit,
) {
    val shape = RoundedCornerShape(radius)
    Column(
        modifier.fillMaxWidth().clip(shape).background(MaterialTheme.colorScheme.surfaceContainer)
            .then(if (tint != null) Modifier.background(tint) else Modifier).padding(padding),
        verticalArrangement = Arrangement.spacedBy(spacing), content = content,
    )
}

/** "5 min. ago", "1 wk. ago", as iOS's short relative style reads (DateUtils gives a date after a week). */
fun relativeTime(ms: Double): String {
    val seconds = ((System.currentTimeMillis() - ms.toLong()) / 1000).coerceAtLeast(0)
    val day = 86_400L
    val (count, unit) = when {
        seconds < 60 -> seconds to RelativeUnit.SECONDS
        seconds < 3600 -> seconds / 60 to RelativeUnit.MINUTES
        seconds < day -> seconds / 3600 to RelativeUnit.HOURS
        seconds < 7 * day -> seconds / day to RelativeUnit.DAYS
        seconds < 30 * day -> seconds / (7 * day) to RelativeUnit.WEEKS
        seconds < 365 * day -> seconds / (30 * day) to RelativeUnit.MONTHS
        else -> seconds / (365 * day) to RelativeUnit.YEARS
    }
    val format = RelativeDateTimeFormatter.getInstance(
        ULocale.forLanguageTag(surf.melon.mobile.core.L10n.language), null, RelativeDateTimeFormatter.Style.SHORT, DisplayContext.CAPITALIZATION_NONE,
    )
    return format.format(count.toDouble(), RelativeDateTimeFormatter.Direction.LAST, unit)
}

/** Terminal output with its SGR colors and weights. */
@Composable
fun ansiString(spans: List<Ansi>): AnnotatedString {
    val palette = listOf(
        MaterialTheme.colorScheme.onSurface, AgentColors.red, AgentColors.green, AgentColors.orange,
        if (isDark()) Color(0xFF0A84FF) else Color(0xFF007AFF), if (isDark()) Color(0xFFBF5AF2) else Color(0xFFAF52DE),
        if (isDark()) Color(0xFF64D2FF) else Color(0xFF32ADE6), AgentColors.secondary,
    )
    val secondary = AgentColors.secondary
    return remember(spans, palette) {
        buildAnnotatedString {
            for (s in spans) {
                val color = s.c?.let { palette.getOrNull(it) } ?: s.rgb?.let { Color(0xFF000000 or it.toLong()) } ?: if (s.d == true) secondary else Color.Unspecified
                pushStyle(
                    SpanStyle(
                        color = color, fontWeight = if (s.b == true) FontWeight.Bold else null,
                        fontStyle = if (s.i == true) FontStyle.Italic else null,
                        textDecoration = if (s.u == true) TextDecoration.Underline else null,
                    ),
                )
                append(s.t)
                pop()
            }
        }
    }
}

/** The monospaced caption iOS uses for output and code. */
val monoStyle = TextStyle(fontFamily = FontFamily.Monospace, fontSize = 12.sp, lineHeight = 16.sp)

/** Claude or Codex, as a small mark. */
@Composable
fun ProviderGlyph(provider: String, name: String) {
    Box(
        Modifier.size(22.dp).clip(RoundedCornerShape(6.dp)).background(AgentColors.fill(1.5f)),
        contentAlignment = Alignment.Center,
    ) {
        androidx.compose.material3.Icon(
            if (provider == "codex") Icons.Outlined.Code else sparkleIcon, name, Modifier.size(14.dp),
            tint = if (provider == "codex") LocalContentColor.current else AgentColors.orange,
        )
    }
}
