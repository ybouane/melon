package surf.melon.mobile.ui

import android.graphics.RenderEffect
import android.graphics.RuntimeShader
import android.graphics.Shader
import android.os.Build
import android.provider.Settings
import android.view.View
import android.view.ViewTreeObserver
import android.webkit.WebView
import androidx.annotation.RequiresApi
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.spring
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.geometry.isSpecified
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.ClipOp
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Outline
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.addOutline
import androidx.compose.ui.graphics.asAndroidPath
import androidx.compose.ui.graphics.asComposeRenderEffect
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.drawscope.ContentDrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.layer.GraphicsLayer
import androidx.compose.ui.graphics.layer.drawLayer
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.graphics.rememberGraphicsLayer
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.positionOnScreen
import androidx.compose.ui.node.CompositionLocalConsumerModifierNode
import androidx.compose.ui.node.DrawModifierNode
import androidx.compose.ui.node.GlobalPositionAwareModifierNode
import androidx.compose.ui.node.ModifierNodeElement
import androidx.compose.ui.node.currentValueOf
import androidx.compose.ui.node.invalidateDraw
import androidx.compose.ui.node.requireGraphicsContext
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min
import kotlinx.coroutines.launch

// Glass, after iOS's Liquid Glass: what is behind a panel shows through it blurred, under a veil and a tint, with a bright
// rim and (Android 13 and up) the edge bending the picture like a lens. What can be behind is marked with
// `backdropSource`; a panel over it takes `glass`. Android 9 to 11 can't blur, so there (and where the system's "disable
// blurs" is on) the panel is nearly opaque in the same color.

/** Something glass can sit over: what [backdropSource] last drew. */
class Backdrop internal constructor(internal val layer: GraphicsLayer) {
    internal var coordinates: LayoutCoordinates? = null
    internal var drawn = false
    internal val panes = LinkedHashSet<GlassNode>()
}

@Composable
fun rememberBackdrop(): Backdrop {
    val layer = rememberGraphicsLayer()
    return remember(layer) { Backdrop(layer) }
}

/** What the glass in this part of the app sits over. */
val LocalBackdrop = compositionLocalOf<Backdrop?> { null }

/** The whole window, for what comes up over it in a window of its own: menus, alerts, sheets. */
val LocalWindowBackdrop = compositionLocalOf<Backdrop?> { null }

/** The person (or the maker of the device) turned blurs off. */
@Composable
fun canBlur(): Boolean {
    val context = LocalContext.current
    return remember {
        Build.VERSION.SDK_INT >= 31 && Settings.Global.getInt(context.contentResolver, "disable_window_blurs", 0) != 1
    }
}

/** What this draws can be seen through the glass over it. The glass must not be inside it. */
fun Modifier.backdropSource(backdrop: Backdrop): Modifier = if (Build.VERSION.SDK_INT >= 31) this then SourceElement(backdrop) else this

/**
 * A web page draws itself for the size it is last drawn at: seen again through a small pane, it would drop what is outside
 * the pane. Drawn once into a layer of its own, the screen and the glass both show that picture.
 */
fun WebView.drawnOnce() {
    if (Build.VERSION.SDK_INT >= 31) setLayerType(View.LAYER_TYPE_HARDWARE, null)
}

private data class SourceElement(val backdrop: Backdrop) : ModifierNodeElement<SourceNode>() {
    override fun create() = SourceNode(backdrop)
    override fun update(node: SourceNode) {
        node.backdrop = backdrop
    }
}

private class SourceNode(var backdrop: Backdrop) :
    Modifier.Node(), DrawModifierNode, GlobalPositionAwareModifierNode, CompositionLocalConsumerModifierNode, ViewTreeObserver.OnPreDrawListener {
    private var observer: ViewTreeObserver? = null

    override fun onAttach() {
        observer = currentValueOf(LocalView).viewTreeObserver.also { it.addOnPreDrawListener(this) }
    }

    override fun onDetach() {
        val watched = observer?.takeIf { it.isAlive } ?: currentValueOf(LocalView).viewTreeObserver
        watched.removeOnPreDrawListener(this)
        observer = null
        backdrop.drawn = false
        backdrop.coordinates = null
    }

    override fun onGloballyPositioned(coordinates: LayoutCoordinates) {
        backdrop.coordinates = coordinates
    }

    override fun ContentDrawScope.draw() {
        backdrop.layer.record { this@draw.drawContent() }
        backdrop.drawn = true
        drawLayer(backdrop.layer)
    }

    /**
     * A web page or a list under the glass redraws without this node drawing again, and a layer drawn in two places is
     * only marked changed in the first. Recording the panes' pictures again in every frame that is about to be drawn
     * anyway keeps them current, and asks for no frame of its own.
     */
    override fun onPreDraw(): Boolean {
        if (backdrop.panes.isNotEmpty()) for (pane in backdrop.panes.toList()) pane.refresh()
        return true
    }
}

@Immutable
data class GlassLook(
    /** Over the blurred picture: what keeps text on the glass readable. */
    val veil: Color,
    /** Over the veil: a Space's color, a selected control. */
    val tint: Color = Color.Transparent,
    val blur: Dp = 10.dp,
    /** How far in from the edge the picture bends. 0: no lens (a panel wider than the screen). */
    val lens: Dp = 0.dp,
    val rim: Boolean = true,
    val shadow: Dp = 0.dp,
    val dark: Boolean = false,
    /** Without blur: the veil's color, this opaque. */
    val solid: Float = 0.94f,
)

object Glass {
    /** iOS's `.regular` glass for floating controls (the bottom toolbar, capsules, round buttons). */
    @Composable
    fun control(tint: Color = Color.Transparent, dark: Boolean = MaterialTheme.colorScheme.background.luminance() < 0.5f) = GlassLook(
        veil = if (dark) Color(0xFF1E1E21).copy(alpha = 0.58f) else Color.White.copy(alpha = 0.52f),
        tint = tint, blur = 7.dp, lens = 14.dp, shadow = 10.dp, dark = dark,
    )

    /** Larger panes: menus, alerts, sheets, toasts. */
    @Composable
    fun panel(tint: Color = Color.Transparent, dark: Boolean = MaterialTheme.colorScheme.background.luminance() < 0.5f) = GlassLook(
        veil = if (dark) Color(0xFF1C1C1F).copy(alpha = 0.70f) else Color(0xFFFAFAFC).copy(alpha = 0.74f),
        tint = tint, blur = 26.dp, lens = 12.dp, shadow = 18.dp, dark = dark, solid = 0.985f,
    )
}

/** This is a pane of glass over [backdrop]. It draws the glass only: clip and pad the content yourself. */
@Composable
fun Modifier.glass(shape: Shape, look: GlassLook, backdrop: Backdrop? = LocalBackdrop.current): Modifier =
    this then GlassElement(backdrop.takeIf { canBlur() }, shape, look)

private data class GlassElement(val backdrop: Backdrop?, val shape: Shape, val look: GlassLook) : ModifierNodeElement<GlassNode>() {
    override fun create() = GlassNode(backdrop, shape, look)
    override fun update(node: GlassNode) = node.update(backdrop, shape, look)
}

internal class GlassNode(private var backdrop: Backdrop?, private var shape: Shape, private var look: GlassLook) :
    Modifier.Node(), DrawModifierNode, GlobalPositionAwareModifierNode, CompositionLocalConsumerModifierNode, ViewTreeObserver.OnPreDrawListener {
    private var observer: ViewTreeObserver? = null
    private var picture: GraphicsLayer? = null
    private var coordinates: LayoutCoordinates? = null
    private var effectKey: Any? = null
    private var outlineKey: Any? = null
    private var outline: Outline? = null
    private val path = Path()
    private var size = Size.Zero

    fun update(backdrop: Backdrop?, shape: Shape, look: GlassLook) {
        if (backdrop !== this.backdrop) {
            this.backdrop?.panes?.remove(this)
            if (isAttached) backdrop?.panes?.add(this)
        }
        this.backdrop = backdrop
        this.shape = shape
        this.look = look
        invalidateDraw()
    }

    override fun onAttach() {
        backdrop?.panes?.add(this)
        // A pane in a window of its own (a sheet sliding up) moves while the window behind it stands still.
        if (Build.VERSION.SDK_INT >= 31 && backdrop != null) observer = currentValueOf(LocalView).viewTreeObserver.also { it.addOnPreDrawListener(this) }
    }

    override fun onPreDraw(): Boolean {
        refresh()
        return true
    }

    override fun onDetach() {
        backdrop?.panes?.remove(this)
        if (observer != null) (observer?.takeIf { it.isAlive } ?: currentValueOf(LocalView).viewTreeObserver).removeOnPreDrawListener(this)
        observer = null
        picture?.let { requireGraphicsContext().releaseGraphicsLayer(it) }
        picture = null
        coordinates = null
        effectKey = null
    }

    override fun onGloballyPositioned(coordinates: LayoutCoordinates) {
        this.coordinates = coordinates
    }

    /** Record what is behind the pane now. Does nothing until the pane has been drawn once. */
    fun refresh() {
        val source = backdrop?.takeIf { it.drawn && !it.layer.isReleased } ?: return
        val from = source.coordinates?.takeIf { it.isAttached } ?: return
        val at = coordinates?.takeIf { it.isAttached } ?: return
        val picture = picture?.takeIf { !it.isReleased } ?: return
        if (size.width < 1f || size.height < 1f) return
        val place = from.positionOnScreen() - at.positionOnScreen()
        if (!place.isSpecified) return
        val density = currentValueOf(androidx.compose.ui.platform.LocalDensity)
        val direction = currentValueOf(androidx.compose.ui.platform.LocalLayoutDirection)
        picture.record(density, direction, IntSize(ceil(size.width).toInt(), ceil(size.height).toInt())) {
            translate(place.x, place.y) { drawLayer(source.layer) }
        }
    }

    override fun ContentDrawScope.draw() {
        this@GlassNode.size = size
        if (size.width < 2f || size.height < 2f) return drawContent()
        val key = listOf(shape, size, layoutDirection, density)
        if (key != outlineKey) {
            outlineKey = key
            outline = shape.createOutline(size, layoutDirection, this).also {
                path.reset()
                path.addOutline(it)
            }
        }
        if (look.shadow > 0.dp) drawShadow()
        val seen = backdrop?.takeIf { it.drawn } != null && Build.VERSION.SDK_INT >= 31
        if (seen) {
            if (picture == null) picture = requireGraphicsContext().createGraphicsLayer()
            val picture = picture!!
            if (Build.VERSION.SDK_INT >= 31) {
                val wanted = listOf(size, look.blur, look.lens, density, outline)
                if (wanted != effectKey) {
                    effectKey = wanted
                    picture.renderEffect = GlassEffects.make(size, look.blur.toPx(), look.lens.toPx(), radius(), look.dark).asComposeRenderEffect()
                }
            }
            refresh()
            clipPath(path) {
                drawLayer(picture)
                drawRect(look.veil)
                drawRect(look.tint)
            }
        } else {
            drawPath(path, look.tint.compositeOver(look.veil.copy(alpha = look.solid)))
        }
        drawContent()
        if (look.rim) drawRim()
    }

    private fun radius(): Float = when (val o = outline) {
        is Outline.Rounded -> min(o.roundRect.topLeftCornerRadius.x, min(size.width, size.height) / 2)
        else -> 0f
    }

    /** Outside the pane only: under see-through glass a shadow would darken it. */
    private fun ContentDrawScope.drawShadow() {
        val blur = look.shadow.toPx()
        clipPath(path, ClipOp.Difference) {
            drawIntoCanvas { canvas ->
                val paint = shadowPaint
                paint.color = Color.Black.copy(alpha = 0.01f).toArgb()
                paint.setShadowLayer(blur, 0f, blur * 0.22f, Color.Black.copy(alpha = if (look.dark) 0.34f else 0.15f).toArgb())
                canvas.nativeCanvas.drawPath(path.asAndroidPath(), paint)
            }
        }
    }

    private val shadowPaint = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG)

    /** Light caught on the edge: brightest at the top left and, less, at the bottom right, over a hairline of shade. */
    private fun ContentDrawScope.drawRim() {
        val line = max(1f, 0.9f * density)
        val shade = if (look.dark) Color.Black.copy(alpha = 0.30f) else Color.Black.copy(alpha = 0.10f)
        clipPath(path) {
            drawPath(path, shade, style = Stroke(line))
            val bright = if (look.dark) 0.42f else 0.95f
            val low = if (look.dark) 0.07f else 0.30f
            drawPath(
                path,
                Brush.linearGradient(
                    0f to Color.White.copy(alpha = bright), 0.38f to Color.White.copy(alpha = low),
                    0.66f to Color.White.copy(alpha = low), 1f to Color.White.copy(alpha = bright * 0.72f),
                    start = Offset.Zero, end = Offset(min(size.width, size.height * 2.4f), size.height),
                ),
                style = Stroke(line * 2.6f), blendMode = BlendMode.SrcOver, alpha = 0.75f,
            )
        }
    }
}

@RequiresApi(31)
private object GlassEffects {
    private const val LENS = """
        uniform shader content;
        uniform float2 size;
        uniform float radius;
        uniform float depth;
        float edge(float2 p, float2 h) {
            float2 q = abs(p) - h + radius;
            return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - radius;
        }
        half4 main(float2 p) {
            float2 h = size * 0.5;
            float2 c = p - h;
            float d = edge(c, h);
            float t = clamp(1.0 + d / depth, 0.0, 1.0);
            if (t <= 0.0) return content.eval(p);
            float2 e = float2(0.75, 0.0);
            float2 n = float2(edge(c + e.xy, h) - edge(c - e.xy, h), edge(c + e.yx, h) - edge(c - e.yx, h));
            float l = length(n);
            n = l > 0.0001 ? n / l : float2(0.0);
            float bend = (1.0 - sqrt(max(0.0, 1.0 - t * t))) * depth * 1.5;
            return content.eval(clamp(p - n * bend, float2(0.5), size - 0.5));
        }
    """

    fun make(size: Size, blur: Float, lens: Float, radius: Float, dark: Boolean): RenderEffect {
        // Colors behind the glass come through richer, as on iOS.
        val matrix = android.graphics.ColorMatrix().apply { setSaturation(if (dark) 1.5f else 1.7f) }
        val rich = RenderEffect.createColorFilterEffect(android.graphics.ColorMatrixColorFilter(matrix))
        val blurred = RenderEffect.createBlurEffect(blur, blur, rich, Shader.TileMode.MIRROR)
        if (lens <= 0f || Build.VERSION.SDK_INT < 33 || size.width < 2f || size.height < 2f) return blurred
        return bent(blurred, size, lens, radius)
    }

    @RequiresApi(33)
    private fun bent(under: RenderEffect, size: Size, lens: Float, radius: Float): RenderEffect {
        val shader = RuntimeShader(LENS)
        shader.setFloatUniform("size", size.width, size.height)
        shader.setFloatUniform("radius", radius)
        shader.setFloatUniform("depth", min(lens, min(size.width, size.height) / 2))
        return RenderEffect.createChainEffect(RenderEffect.createRuntimeShaderEffect(shader, "content"), under)
    }
}

/**
 * Glass on glass (a button on the drawer's panel): iOS doesn't look through twice either. A light fill with the rim.
 * [ink] is the color of the text around it.
 */
@Composable
fun Modifier.glassPlate(shape: Shape, ink: Color = MaterialTheme.colorScheme.onSurface, tint: Color = Color.Transparent): Modifier {
    val dark = ink.luminance() > 0.5f
    return this then GlassElement(
        null, shape,
        GlassLook(
            veil = if (dark) Color.White else Color.White, tint = tint, rim = true, dark = dark,
            solid = if (dark) 0.11f else 0.55f, shadow = if (dark) 0.dp else 5.dp,
        ),
    )
}

/** Glass gives under the finger: it swells a little and springs back (iOS's `.interactive()`). */
fun Modifier.glassPress(scale: Float = 1.06f): Modifier = composed {
    val scope = rememberCoroutineScope()
    val pressed = remember { Animatable(0f) }
    graphicsLayer {
        val s = 1f + (scale - 1f) * pressed.value
        scaleX = s
        scaleY = s
    }.pointerInput(Unit) {
        awaitEachGesture {
            awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
            scope.launch { pressed.animateTo(1f, spring(dampingRatio = 0.6f, stiffness = 900f)) }
            do {
                val event = awaitPointerEvent(PointerEventPass.Final)
            } while (event.changes.any { it.pressed })
            scope.launch { pressed.animateTo(0f, spring(dampingRatio = 0.45f, stiffness = 420f)) }
        }
    }
}

/** A capsule or circle of glass for a control: the glass, its press and its clip. */
@Composable
fun Modifier.glassControl(shape: Shape = CircleShape, tint: Color = Color.Transparent, backdrop: Backdrop? = LocalBackdrop.current): Modifier =
    this.glassPress().glass(shape, Glass.control(tint), backdrop).clip(shape)
