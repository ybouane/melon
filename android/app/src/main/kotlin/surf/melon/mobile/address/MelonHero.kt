package surf.melon.mobile.address

import android.graphics.BitmapFactory
import android.provider.Settings
import android.view.HapticFeedbackConstants
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.VectorConverter
import androidx.compose.animation.core.spring
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChange
import androidx.compose.ui.input.pointer.util.VelocityTracker
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.hypot
import kotlin.math.sin
import kotlin.random.Random
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import surf.melon.mobile.core.tr

private fun now() = System.nanoTime() / 1e9

/**
 * What the start screen's watermelon and its backdrop share (iOS's MelonHero.swift): where the logo is, how far it's
 * being dragged, and the seeds and juice it throws. Distances are in dp.
 */
class MelonHeroField {
    class Particle(
        val seed: Boolean, val origin: Offset, val velocity: Offset, val born: Double, val life: Double, val size: Float, val spin: Float,
    )
    class Ripple(val origin: Offset, val born: Double, val strength: Float)

    var logoCenter = Offset.Zero
    var drag = Offset.Zero
    var smoothedDrag = Offset.Zero
    val particles = ArrayList<Particle>()
    val ripples = ArrayList<Ripple>()

    fun burst(count: Int, speed: ClosedFloatingPointRange<Float>, toward: Offset? = null) {
        val now = now()
        particles.removeAll { now - it.born > it.life }
        repeat(count) {
            val angle = if (toward != null && toward != Offset.Zero) {
                atan2(toward.y, toward.x) + random(-0.7f, 0.7f)
            } else {
                random(-PI.toFloat(), 0f) + random(-0.35f, 0.35f) // mostly upward, like a splash
            }
            val v = random(speed.start, speed.endInclusive)
            val seed = Random.nextInt(5) < 2
            particles.add(
                Particle(
                    seed, logoCenter, Offset(cos(angle) * v, sin(angle) * v), now, random(0.9f, 1.5f).toDouble(),
                    if (seed) random(7f, 11f) else random(3f, 7f), random(-9f, 9f),
                ),
            )
        }
        ripples.removeAll { now - it.born > 1.2 }
        ripples.add(Ripple(logoCenter, now, minOf(1f, count / 24f)))
    }

    private fun random(from: Float, to: Float) = from + Random.nextFloat() * (to - from)
}

@Composable
private fun reduceMotion(): Boolean {
    val context = LocalContext.current
    return remember { Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f }
}

/** Seconds, updated every frame while it runs; 0 and still with Reduce Motion. */
@Composable
private fun frameTime(running: Boolean): () -> Double {
    val time = remember { mutableFloatStateOf(0f) }
    val start = remember { now() }
    LaunchedEffect(running) {
        while (running) {
            withFrameNanos { time.floatValue = (now() - start).toFloat() }
        }
    }
    return { start + time.floatValue }
}

/** A watermelon seed: a teardrop pointing up, `size` tall. */
private fun seedPath(size: Float): Path {
    val h = size / 2
    val w = size * 0.36f
    return Path().apply {
        moveTo(0f, -h)
        cubicTo(w * 0.6f, -h * 0.4f, w * 1.5f, h, 0f, h)
        cubicTo(-w * 1.5f, h, -w * 0.6f, -h * 0.4f, 0f, -h)
    }
}

/**
 * The living backdrop: a slow watermelon-colored wash (flesh, rind, cream) that leans toward the logo while it's dragged,
 * seeds drifting up through it, and the splash of seeds and juice when the logo is tapped.
 */
@Composable
fun MelonHeroBackdrop(field: MelonHeroField, paused: Boolean) {
    val dark = MaterialTheme.colorScheme.surface.luminance() < 0.5f
    val still = reduceMotion()
    val time = frameTime(!paused && !still)
    var origin by remember { mutableStateOf(Offset.Zero) }
    Canvas(Modifier.fillMaxSize().onGloballyPositioned { origin = it.positionInRoot() }) {
        val clock = time()
        val t = if (still) 0.0 else clock % 10_000
        drawWash(field, dark, t)
        drawSeeds(field, dark, t)
        val at = Offset(origin.x / density, origin.y / density)
        drawRipples(field, dark, clock, at)
        drawParticles(field, dark, clock, at)
    }
}

/** iOS's mesh gradient, as soft spots of its colors over a vertical blend. */
private fun DrawScope.drawWash(field: MelonHeroField, dark: Boolean, t: Double) {
    val flesh = if (dark) Color(0.27f, 0.06f, 0.09f) else Color(1f, 0.80f, 0.81f)
    val blush = if (dark) Color(0.17f, 0.05f, 0.07f) else Color(1f, 0.93f, 0.92f)
    val cream = if (dark) Color(0.07f, 0.06f, 0.06f) else Color(1f, 0.985f, 0.96f)
    val rind = if (dark) Color(0.04f, 0.15f, 0.08f) else Color(0.80f, 0.94f, 0.83f)
    val mint = if (dark) Color(0.05f, 0.10f, 0.07f) else Color(0.93f, 0.98f, 0.93f)
    drawRect(Brush.verticalGradient(0f to blush, 0.45f to cream, 1f to mint))
    field.smoothedDrag += (field.drag - field.smoothedDrag) * 0.12f
    val dx = field.smoothedDrag.x / 900f
    val dy = field.smoothedDrag.y / 1400f
    fun wave(speed: Double, phase: Double, amplitude: Float) = (sin(t * speed + phase) * amplitude).toFloat()
    fun spot(color: Color, x: Float, y: Float, radius: Float) {
        val center = Offset(x * size.width, y * size.height)
        val r = radius * size.width
        drawCircle(Brush.radialGradient(listOf(color, color.copy(alpha = 0f)), center, r), r, center)
    }
    spot(flesh, 0.5f + wave(0.31, 0.0, 0.18f), 0f, 0.75f)
    spot(flesh, 0.5f + wave(0.23, 2.0, 0.12f) + dx, 0.36f + wave(0.29, 3.0, 0.08f) + dy, 0.85f)
    spot(rind, 0.5f + wave(0.25, 5.0, 0.2f), 1f, 0.95f)
}

private fun DrawScope.drawSeeds(field: MelonHeroField, dark: Boolean, t: Double) {
    val color = if (dark) Color.White.copy(alpha = 0.07f) else Color(0.25f, 0.08f, 0.08f, 0.075f)
    val width = size.width / density
    val height = size.height / density
    for (i in 0 until 18) {
        fun r(k: Int): Double {
            val x = sin((i * 97 + k * 31) * 12.9898) * 43758.5453
            return x - floor(x)
        }
        val depth = 0.4 + r(1) * 0.8
        val travel = height + 60.0
        val y = height + 30 - ((r(2) * travel + t * (6 + 10 * depth)) % travel)
        val x = r(3) * width + sin(t * (0.3 + r(4) * 0.4) + r(5) * 6) * 16 + field.smoothedDrag.x * depth * -0.08
        val s = (5 + depth * 6).toFloat()
        val spin = Math.toDegrees(sin(t * 0.5 + r(6) * 6) * 0.7).toFloat()
        val px = density
        withTransform({
            translate(x.toFloat() * px, (y + field.smoothedDrag.y * depth * -0.06).toFloat() * px)
            rotate(spin, Offset.Zero)
        }) { drawPath(seedPath(s * density), color) }
    }
}

private fun DrawScope.drawRipples(field: MelonHeroField, dark: Boolean, t: Double, origin: Offset) {
    for (ripple in field.ripples) {
        val age = t - ripple.born
        if (age < 0 || age >= 1.1) continue
        val p = (age / 1.1).toFloat()
        val radius = 60 + p * 260 * (0.6f + ripple.strength * 0.4f)
        val center = (ripple.origin - origin) * density
        val tint = if (dark) Color(1f, 0.42f, 0.45f) else Color(0.95f, 0.3f, 0.35f)
        drawCircle(tint.copy(alpha = (1 - p) * 0.35f), radius * density, center, style = Stroke((2 + (1 - p) * 6) * density))
    }
}

private fun DrawScope.drawParticles(field: MelonHeroField, dark: Boolean, t: Double, origin: Offset) {
    val gravity = 1100f
    val seedColor = if (dark) Color(0.12f, 0.08f, 0.08f) else Color(0.1f, 0.07f, 0.07f)
    val juice = Color(0.96f, 0.27f, 0.33f)
    for (p in field.particles) {
        val age = (t - p.born).toFloat()
        if (age < 0 || age >= p.life) continue
        val x = p.origin.x - origin.x + p.velocity.x * age
        val y = p.origin.y - origin.y + p.velocity.y * age + 0.5f * gravity * age * age
        val fade = minOf(1f, ((p.life - age) / (p.life * 0.4)).toFloat())
        val px = density
        withTransform({
            translate(x * px, y * px)
            if (p.seed) {
                val vy = p.velocity.y + gravity * age
                rotate(Math.toDegrees(atan2(vy, p.velocity.x) + PI / 2 + p.spin * age * 0.15).toFloat(), Offset.Zero)
            }
        }) {
            if (p.seed) {
                val s = p.size * density
                drawPath(seedPath(s), seedColor, alpha = fade)
                drawOval(Color.White.copy(alpha = 0.5f * fade), Offset(-s * 0.12f, -s * 0.28f), Size(s * 0.16f, s * 0.3f))
            } else {
                val r = p.size * (1 - (age / p.life.toFloat()) * 0.4f) * density
                drawCircle(juice.copy(alpha = 0.85f * fade), r, Offset.Zero)
                drawOval(Color.White.copy(alpha = 0.55f * fade), Offset(-r * 0.45f, -r * 0.55f), Size(r * 0.6f, r * 0.5f))
            }
        }
    }
}

/**
 * The watermelon. It floats; drag it and it tilts and leans after your finger, then springs home; tap it and it squishes
 * and splashes seeds and juice; tap it quickly a few times and it does a flip.
 */
@Composable
fun MelonHeroLogo(field: MelonHeroField, size: Dp, paused: Boolean) {
    val context = LocalContext.current
    val view = LocalView.current
    val scope = rememberCoroutineScope()
    val still = reduceMotion()
    val time = frameTime(!paused && !still)
    val image = remember { context.assets.open("melon-hero.png").use { BitmapFactory.decodeStream(it) }.asImageBitmap() }
    val offset = remember { Animatable(Offset.Zero, Offset.VectorConverter) }
    val squash = remember { Animatable(1f) }
    val spin = remember { Animatable(0f) }
    var pressed by remember { mutableStateOf(false) }
    val press = remember { Animatable(1f) }
    val taps = remember { ArrayList<Double>() }

    fun tap() {
        val now = now()
        taps.removeAll { now - it >= 1.6 }
        taps.add(now)
        scope.launch {
            squash.animateTo(0.78f, spring(dampingRatio = 0.5f, stiffness = 2700f))
        }
        scope.launch {
            delay(100)
            squash.animateTo(1f, spring(dampingRatio = 0.32f, stiffness = 224f))
        }
        if (taps.size >= 4) {
            taps.clear()
            view.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
            scope.launch { spin.animateTo(spin.targetValue + 360f, spring(dampingRatio = 0.62f, stiffness = 49f)) }
            if (!still) field.burst(40, 380f..820f)
        } else {
            view.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
            if (!still) field.burst(14 + taps.size * 5, 260f..560f)
        }
    }

    Box(
        Modifier.size(size * 1.3f, size * 1.25f)
            .onGloballyPositioned {
                val c = it.boundsInRoot().center
                val d = view.resources.displayMetrics.density
                field.logoCenter = Offset(c.x / d, c.y / d)
            }
            .semantics {
                contentDescription = "Melon"
                role = Role.Button
                onClick(tr("Squishes the watermelon")) { tap(); true }
            }
            .pointerInput(Unit) {
                awaitEachGesture {
                    val down = awaitFirstDown()
                    down.consume()
                    pressed = true
                    scope.launch { press.animateTo(0.94f, spring(dampingRatio = 0.6f)) }
                    view.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY)
                    var total = Offset.Zero
                    val velocity = VelocityTracker()
                    var cancelled = false
                    while (true) {
                        val event = awaitPointerEvent()
                        val change = event.changes.firstOrNull { it.id == down.id } ?: break
                        if (change.isConsumed) { cancelled = true; break }
                        velocity.addPosition(change.uptimeMillis, change.position)
                        if (!change.pressed) break
                        total += change.positionChange()
                        change.consume()
                        // The farther you pull, the harder it pulls back.
                        fun rubber(d: Float) = d / (1 + abs(d) / 160f)
                        val o = Offset(rubber(total.x / density), rubber(total.y / density))
                        field.drag = o
                        scope.launch { offset.snapTo(o) }
                    }
                    pressed = false
                    scope.launch { press.animateTo(1f, spring(dampingRatio = 0.55f)) }
                    field.drag = Offset.Zero
                    if (!cancelled) {
                        if (hypot(total.x, total.y) / density < 10) {
                            tap()
                        } else {
                            val v = velocity.calculateVelocity()
                            val speed = hypot(v.x, v.y) / density
                            view.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
                            // Seeds fly off the way it was thrown.
                            if (speed > 250 && !still) {
                                field.burst(minOf(30f, 6 + speed / 120).toInt(), 220f..minOf(900f, 300 + speed * 0.35f), Offset(v.x, v.y))
                            }
                        }
                    }
                    scope.launch { offset.animateTo(Offset.Zero, spring(dampingRatio = 0.36f, stiffness = 160f)) }
                }
            },
        contentAlignment = Alignment.Center,
    ) {
        // The ground's shadow: it shrinks as the melon floats up or is lifted away. The glow is the flesh's color.
        Canvas(Modifier.fillMaxSize()) {
            val t = if (still) 0.0 else time()
            val bob = (sin(t * 1.7) * 5).toFloat()
            val o = offset.value
            val scale = 1 - (bob + 5) / 60 - minOf(0.3f, hypot(o.x, o.y) / 500)
            val center = Offset(this.size.width / 2 + o.x * 0.4f * density, this.size.height / 2 + size.toPx() * 0.52f)
            val w = size.toPx() * 0.62f * scale
            val h = size.toPx() * 0.11f * scale
            withTransform({
                translate(center.x, center.y)
                scale(1f, h / maxOf(1f, w), Offset.Zero)
            }) {
                drawCircle(Brush.radialGradient(listOf(Color.Black.copy(alpha = 0.22f), Color.Transparent), Offset.Zero, w * 0.65f), w * 0.65f, Offset.Zero)
            }
            val glow = Offset(this.size.width / 2 + o.x * density, this.size.height / 2 + (o.y + bob + 6) * density)
            val r = size.toPx() * 0.66f
            val red = Color(0.95f, 0.25f, 0.3f)
            drawCircle(Brush.radialGradient(listOf(red.copy(alpha = if (pressed) 0.45f else 0.22f), red.copy(alpha = 0f)), glow, r), r, glow)
        }
        Image(
            image, null,
            Modifier.size(size).graphicsLayer {
                val t = if (still) 0.0 else time()
                val bob = (sin(t * 1.7) * 5).toFloat()
                val sway = (sin(t * 1.1) * 2.5).toFloat()
                val o = offset.value
                transformOrigin = TransformOrigin(0.5f, 1f)
                scaleX = press.value / squash.value
                scaleY = press.value * squash.value
                rotationY = o.x / 3.2f + spin.value
                rotationX = -o.y / 3.2f
                rotationZ = sway + o.x / 12f
                translationX = o.x * density
                translationY = (o.y + bob) * density
                cameraDistance = 12f
            },
        )
    }
}

