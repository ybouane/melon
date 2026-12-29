package surf.melon.mobile.drawer

import android.graphics.BitmapFactory
import android.util.Base64
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animate
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.calculateTargetValue
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.splineBasedDecay
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.FlingBehavior
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.ScrollScope
import androidx.compose.foundation.gestures.draggable
import androidx.compose.foundation.gestures.rememberDraggableState
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Layers
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onPlaced
import androidx.compose.ui.layout.positionInParent
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlin.math.abs
import kotlin.math.exp
import kotlin.math.ln
import kotlin.math.ln1p
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.ThemeState
import surf.melon.mobile.core.params
import surf.melon.mobile.ui.DropdownMenu
import surf.melon.mobile.ui.accentColor
import surf.melon.mobile.ui.field
import surf.melon.mobile.core.tr

private val Spacing = 20.dp
/** How far below the carousel's top a snapped card rests: room for the card leaving to glide away above it. */
private val Rest = 44.dp
private val TopFade = 46.dp
private val BottomFade = 120.dp

/**
 * This Phone's (or Private's) tabs as a vertical carousel of page cards, most recently used first (iOS's TabCarousel).
 * Cards snap into place; one leaving at the top eases back into a strip above the current one, cards below lean back.
 * [leading] scrolls above the cards (pinned tabs, a note).
 */
@Composable
fun TabCarousel(
    page: PageState,
    theme: ThemeState,
    modifier: Modifier = Modifier,
    leading: @Composable ColumnScope.() -> Unit = {},
) {
    val isPrivate = page.kind == "private"
    val scroll = rememberScrollState()
    val scope = rememberCoroutineScope()
    val density = LocalDensity.current
    // Where each card sits in the scroll content, for the snapping and the deck effect.
    val tops = remember { HashMap<String, Float>() }
    // Cards closed while the carousel is up: Undo grows one back from the side it was thrown to.
    val thrown = remember { HashMap<String, Float>() }
    val scrollGuard = remember { LongArray(1) }
    LaunchedEffect(scroll) {
        var moved = false
        snapshotFlow { scroll.isScrollInProgress }.collect {
            if (moved) scrollGuard[0] = System.currentTimeMillis()
            moved = moved || it
        }
    }
    val ids = page.tabs.map { it.id }

    BoxWithConstraints(modifier.fillMaxWidth()) {
        val width = maxOf(maxWidth - 32.dp, 100.dp)
        val cardHeight = minOf(maxOf(240.dp, maxHeight * 0.64f), width * 1.45f)
        val area = maxHeight
        val step = with(density) { (cardHeight + Spacing).toPx() }
        val rest = with(density) { Rest.toPx() }
        val fling = remember(ids, step) {
            object : FlingBehavior {
                val decay = splineBasedDecay<Float>(density)
                override suspend fun ScrollScope.performFling(initialVelocity: Float): Float {
                    val points = listOf(0f) + ids.mapNotNull { tops[it] }.map { it - rest }
                    var last = scroll.value.toFloat()
                    val projected = decay.calculateTargetValue(0f, initialVelocity) + last
                    val target = points.minBy { abs(it - projected) }.coerceIn(0f, scroll.maxValue.toFloat())
                    animate(last, target, initialVelocity, spring(dampingRatio = 1f, stiffness = Spring.StiffnessMediumLow)) { value, _ ->
                        scrollBy(value - last)
                        last = value
                    }
                    return 0f
                }
            }
        }
        Box(
            Modifier.fillMaxSize()
                .graphicsLayer { compositingStrategy = CompositingStrategy.Offscreen }
                .drawWithContent {
                    drawContent()
                    val top = TopFade.toPx()
                    drawRect(
                        Brush.verticalGradient(0f to Color.Transparent, 0.45f to Color.Black.copy(alpha = 0.55f), 1f to Color.Black, endY = top),
                        size = size.copy(height = top), blendMode = BlendMode.DstIn,
                    )
                    val bottom = BottomFade.toPx()
                    drawRect(
                        Brush.verticalGradient(
                            0f to Color.Black, 0.6f to Color.Black.copy(alpha = 0.35f), 1f to Color.Transparent,
                            startY = size.height - bottom, endY = size.height,
                        ),
                        topLeft = androidx.compose.ui.geometry.Offset(0f, size.height - bottom), size = size.copy(height = bottom),
                        blendMode = BlendMode.DstIn,
                    )
                },
        ) {
            Column(Modifier.fillMaxSize().verticalScroll(scroll, flingBehavior = fling).padding(horizontal = 16.dp)) {
                Spacer(Modifier.height(Rest))
                leading()
                if (page.tabs.isEmpty()) {
                    EmptyCarousel(isPrivate, theme, area * 0.6f)
                } else {
                    page.tabs.forEach { tab ->
                        key(tab.id) {
                            CardSlot(
                                tab, page, theme, cardHeight,
                                thrownTo = thrown[tab.id],
                                canOpen = { !scroll.isScrollInProgress && System.currentTimeMillis() - scrollGuard[0] > 250 },
                                onRestored = {
                                    thrown.remove(tab.id)
                                    scope.launch { tops[tab.id]?.let { scroll.animateScrollTo((it - rest).roundToInt()) } }
                                },
                                onPlaced = { tops[tab.id] = it },
                                deck = {
                                    val top = tops[tab.id] ?: return@CardSlot null
                                    top - rest - scroll.value
                                },
                                step = step,
                                onClosed = { side ->
                                    thrown[tab.id] = side
                                    Melon.send("drawer.closeCard", params("kind" to page.kind, "id" to tab.id))
                                },
                            )
                        }
                    }
                }
                // Room under the last card so it can still snap up to the top.
                Spacer(Modifier.height(if (page.tabs.isEmpty()) 24.dp else maxOf(24.dp, area - cardHeight - Rest - 24.dp)))
            }
        }
    }
}

@Composable
private fun EmptyCarousel(isPrivate: Boolean, theme: ThemeState, minHeight: Dp) {
    Column(
        Modifier.fillMaxWidth().heightIn(min = minHeight).padding(horizontal = 24.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Icon(if (isPrivate) Icons.Outlined.VisibilityOff else Icons.Outlined.Layers, null, Modifier.size(52.dp), tint = LocalMuted.current)
        Text(if (isPrivate) tr("No Private Tabs") else tr("No Open Tabs"), style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold)
        Text(
            if (isPrivate) tr("Pages you open here aren't saved, synced or added to history.")
            else if (deviceNoun() == "tablet") tr("Pages you open on this tablet show up here, newest first.") else tr("Pages you open on this phone show up here, newest first."),
            color = LocalMuted.current, textAlign = TextAlign.Center, style = MaterialTheme.typography.bodyMedium,
        )
    }
}

/** A card with its gap; closing throws it aside, then the slot closes before the tab is really closed. */
@Composable
private fun CardSlot(
    tab: CardState,
    page: PageState,
    theme: ThemeState,
    height: Dp,
    thrownTo: Float?,
    canOpen: () -> Boolean,
    onRestored: () -> Unit,
    onPlaced: (Float) -> Unit,
    deck: () -> Float?,
    step: Float,
    onClosed: (Float) -> Unit,
) {
    val density = LocalDensity.current
    val far = with(density) { 560.dp.toPx() }
    val restoring = remember { thrownTo }
    val x = remember { Animatable(restoring?.let { it * far } ?: 0f) }
    val open = remember { Animatable(if (restoring != null) 0f else 1f) }
    var closing by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    var placed by remember { mutableFloatStateOf(0f) }

    LaunchedEffect(Unit) {
        if (restoring == null) return@LaunchedEffect
        launch { open.animateTo(1f, spring(dampingRatio = 0.82f, stiffness = 140f)) }
        launch { x.animateTo(0f, spring(dampingRatio = 0.8f, stiffness = 120f)) }
        onRestored()
    }

    fun close(side: Float, velocity: Float = 0f) {
        if (closing) return
        closing = true
        haptic("tap")
        scope.launch {
            val speed = min(max(abs(velocity), with(density) { 1200.dp.toPx() }), with(density) { 3200.dp.toPx() })
            val duration = (max(far - abs(x.value), far * 0.36f) / speed * 1000).roundToInt() + 120
            val thrown = launch { x.animateTo(side * far, tween(duration)) }
            delay(150)
            open.animateTo(0f, spring(dampingRatio = 0.9f, stiffness = 200f))
            thrown.cancel()
            onClosed(side)
        }
    }

    Box(
        Modifier.fillMaxWidth()
            .onPlaced { coords ->
                placed = coords.positionInParent().y
                onPlaced(placed)
            }
            .height((height + Spacing) * open.value)
            // The deck: a card scrolled past its place leaves at the scroll's speed and eases into a slower climb behind
            // the next one; cards below lean back and straighten as they come up (iOS's `TabCarousel.deck`).
            .graphicsLayer {
                placed
                val y = deck() ?: return@graphicsLayer
                fun ramp(v: Float): Float {
                    val t = v.coerceIn(0f, 1f)
                    return t * t * t * (t * (6 * t - 15) + 10)
                }
                fun softplus(v: Float) = max(v, 0f) + ln1p(exp(-abs(v)))
                val knee = 120.dp.toPx()
                val drift = 0.14f
                fun glide(v: Float) = drift * v + (1 - drift) * knee * (softplus(v / knee) - ln(2f))
                val leaving = max(-y, 0f) / step
                val waiting = max(y, 0f) / step
                val gone = ramp((leaving - 0.95f) / 0.9f)
                val top = glide(y) + (step - glide(step)) * ramp(y / step)
                val sink = ramp(leaving / 0.9f)
                val rise = ramp(waiting / 1.1f)
                translationY = top - y
                val scale = 1 - 0.06f * sink - 0.05f * gone - 0.05f * ramp(waiting / 1.2f)
                scaleX = scale
                scaleY = scale
                transformOrigin = TransformOrigin(0.5f, 0f)
                rotationX = -(14 * sink + 8 * gone + 12 * rise)
                cameraDistance = 14f
                alpha = 1 - gone
            },
    ) {
        TabCard(
            tab, page, theme, height,
            Modifier.fillMaxWidth()
                .graphicsLayer {
                    val dx = x.value
                    val points = dx / this.density
                    translationX = dx
                    rotationY = points / 16
                    rotationZ = points / 36
                    val scale = 1 - min(abs(points) / 3000, 0.08f)
                    scaleX = scale
                    scaleY = scale
                    transformOrigin = TransformOrigin(0.5f, 1f)
                    alpha = 1 - min(abs(points) / 460, 0.8f)
                }
                .draggable(
                    rememberDraggableState { delta -> scope.launch { x.snapTo(x.value + delta) } },
                    Orientation.Horizontal,
                    enabled = !closing,
                    onDragStopped = { velocity ->
                        val points = with(density) { x.value.toDp() }.value
                        val speed = velocity / density.density
                        if (abs(points) > 110 || abs(speed) > 900) close(if (x.value < 0) -1f else 1f, velocity)
                        else scope.launch { x.animateTo(0f, spring(dampingRatio = 0.65f, stiffness = 250f)) }
                    },
                ),
            canOpen = canOpen,
            close = { close(-1f) },
        )
    }
}

/** One tab: favicon, title and address on top, then the page as it last looked; the current one ringed in the accent. */
@Composable
private fun TabCard(tab: CardState, page: PageState, theme: ThemeState, height: Dp, modifier: Modifier, canOpen: () -> Boolean, close: () -> Unit) {
    val isPrivate = page.kind == "private"
    val shape = RoundedCornerShape(26.dp)
    var menu by remember { mutableStateOf(false) }
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val scale by animateFloatAsState(if (pressed) 0.97f else 1f, spring(dampingRatio = 0.7f, stiffness = 600f), label = "press")
    fun open() = Melon.send("drawer.open", params("kind" to page.kind, "id" to tab.id))
    val colors = MaterialTheme.colorScheme
    Box(modifier) {
        Column(
            Modifier.fillMaxWidth().height(height)
                .graphicsLayer { scaleX = scale; scaleY = scale }
                .shadow(if (tab.selected) 8.dp else 6.dp, shape)
                .clip(shape)
                .background(colors.surfaceContainer)
                .border(if (tab.selected) 2.5.dp else 0.75.dp, if (tab.selected) theme.accentColor else LocalInk.current.copy(alpha = 0.1f), shape)
                .combinedClickable(
                    interaction, null,
                    onLongClick = { haptic("tap"); menu = true },
                    onClick = { if (canOpen()) open() },
                )
                .semantics(mergeDescendants = true) {
                    contentDescription = if (tab.title == tab.address) tab.address else "${tab.title}, ${tab.address}"
                    stateDescription = if (tab.selected) tr("Current tab") else ""
                    customActions = listOf(CustomAccessibilityAction(tr("Close Tab")) { close(); true })
                },
        ) {
            Row(
                Modifier.fillMaxWidth().height(54.dp).background(colors.surfaceContainerHigh.copy(alpha = 0.6f)).padding(start = 12.dp, end = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(11.dp),
            ) {
                Box(Modifier.size(30.dp).background(colors.onSurface.copy(alpha = 0.07f), RoundedCornerShape(8.dp)), Alignment.Center) {
                    SiteIcon(tab.url, 18.dp, network = !isPrivate)
                }
                Column(Modifier.weight(1f)) {
                    Text(tab.title, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis, color = colors.onSurface)
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        if (tab.secure) Icon(Icons.Outlined.Lock, null, Modifier.size(11.dp), tint = colors.onSurfaceVariant)
                        Text(tab.address, fontSize = 12.sp, lineHeight = 16.sp, maxLines = 1, overflow = TextOverflow.MiddleEllipsis, color = colors.onSurfaceVariant)
                    }
                }
                Box(
                    Modifier.size(30.dp).clip(CircleShape).background(colors.onSurface.copy(alpha = 0.07f))
                        .combinedClickable(onClick = close).semantics { contentDescription = tr("Close tab") },
                    Alignment.Center,
                ) { Icon(Icons.Outlined.Close, null, Modifier.size(16.dp), tint = colors.onSurfaceVariant) }
            }
            HorizontalDivider(color = colors.outlineVariant)
            Preview(tab, theme, isPrivate, Modifier.fillMaxWidth().weight(1f))
        }
        DropdownMenu(menu, { menu = false }) { PhoneTabMenu(tab, page.kind, page.moveTargets, { menu = false }, close) }
    }
}

@Composable
private fun Preview(tab: CardState, theme: ThemeState, isPrivate: Boolean, modifier: Modifier) {
    val data = Melon.topic<String?>("drawer.snapshot", params("id" to tab.id))
    val image = remember(data) { decode(data) }
    val accent = theme.accentColor
    if (image != null) {
        Image(image, null, modifier.background(MaterialTheme.colorScheme.background), contentScale = ContentScale.Crop, alignment = Alignment.TopCenter)
    } else {
        Column(
            modifier.background(Brush.linearGradient(listOf(accent.copy(alpha = 0.28f), accent.copy(alpha = 0.08f)))).padding(horizontal = 24.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterVertically),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Box(Modifier.background(MaterialTheme.colorScheme.surface.copy(alpha = 0.5f), RoundedCornerShape(22.dp)).padding(16.dp)) {
                SiteIcon(tab.url, 44.dp, network = !isPrivate)
            }
            Text(tab.address, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

private fun decode(data: String?): ImageBitmap? {
    val bytes = data?.let { Base64.decode(it, Base64.DEFAULT) } ?: return null
    return BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap()
}
