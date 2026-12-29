package surf.melon.mobile.drawer

import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.spring
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Smartphone
import androidx.compose.material.icons.outlined.TabletAndroid
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.PointerEventType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onPlaced
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.layout.positionInParent
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlin.math.abs
import surf.melon.mobile.core.tr
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.ThemeState
import surf.melon.mobile.core.params
import surf.melon.mobile.ui.SpaceIcon
import surf.melon.mobile.ui.glassPlate
import surf.melon.mobile.ui.glassPress
import surf.melon.mobile.ui.pill

/** A Space's icon in the switcher and headers: the device, the eye for Private, else the Space's own. */
@Composable
fun SpaceChipIcon(kind: String, icon: String?, image: String?, name: String, size: Dp) {
    val symbol = when {
        kind == "phone" -> if (deviceNoun() == "tablet") Icons.Outlined.TabletAndroid else Icons.Outlined.Smartphone
        kind == "private" -> Icons.Outlined.VisibilityOff
        else -> null
    }
    if (symbol != null) Box(Modifier.size(size * 1.4f), Alignment.Center) { Icon(symbol, null, Modifier.size(size * 1.15f)) }
    else SpaceIcon(icon, image, name, size)
}

private fun kindOf(id: String) = if (id == "phone" || id == "private") id else "synced"

/**
 * The Space selector: icon and name per Space, the current one on a plate. Tap a Space, or slide a finger sideways
 * anywhere on the row: every 44 dp of travel moves one Space (the rules are iOS's `SpaceScrubGesture`). [sidebar] is the
 * tablet's foot: just the icons, scrolling by hand.
 */
@Composable
fun SpaceSwitcher(state: SwitcherState, theme: ThemeState, modifier: Modifier = Modifier, sidebar: Boolean = false) {
    val scroll = rememberScrollState()
    var width by remember { mutableIntStateOf(0) }
    val places = remember { mutableStateMapOf<String, Pair<Float, Int>>() }
    // The row follows the selection.
    LaunchedEffect(state.selected, width, places[state.selected]) {
        val (x, w) = places[state.selected] ?: return@LaunchedEffect
        scroll.animateScrollTo((x + w / 2 - width / 2).toInt().coerceIn(0, scroll.maxValue))
    }
    val gestures = if (sidebar) {
        Modifier
            // Ten or more Spaces scroll along the foot, fading out at the edge that has more.
            .graphicsLayer { compositingStrategy = CompositingStrategy.Offscreen }
            .drawWithContent {
                drawContent()
                val fade = 24.dp.toPx()
                val before = if (scroll.value > 1) Color.Transparent else Color.Black
                val after = if (scroll.value < scroll.maxValue - 1) Color.Transparent else Color.Black
                drawRect(Brush.horizontalGradient(listOf(before, Color.Black), endX = fade), size = size.copy(width = fade), blendMode = BlendMode.DstIn)
                drawRect(
                    Brush.horizontalGradient(listOf(Color.Black, after), startX = size.width - fade, endX = size.width),
                    topLeft = androidx.compose.ui.geometry.Offset(size.width - fade, 0f), size = size.copy(width = fade), blendMode = BlendMode.DstIn,
                )
            }
    } else {
        Modifier.pointerInput(Unit) {
            awaitEachGesture {
                val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                var sliding = false
                try {
                    while (true) {
                        val event = awaitPointerEvent(PointerEventPass.Initial)
                        val change = event.changes.firstOrNull { it.id == down.id } ?: break
                        if (!change.pressed) {
                            if (sliding) change.consume()
                            break
                        }
                        val moved = change.position - down.position
                        val dx = moved.x / density
                        val dy = moved.y / density
                        if (abs(dx) >= 8 && abs(dx) > abs(dy) * 1.2f) sliding = true
                        // A slide is never a tap on the chip it ends over.
                        if (sliding) change.consume()
                        Melon.send("drawer.scrub", params("phase" to "move", "dx" to dx, "dy" to dy))
                    }
                } finally {
                    Melon.send("drawer.scrub", params("phase" to "end", "dx" to 0, "dy" to 0))
                }
            }
        }
    }
    // A mouse wheel scrolls the tablet's row of icons sideways.
    val wheel = if (!sidebar) Modifier else Modifier.pointerInput(Unit) {
        awaitPointerEventScope {
            while (true) {
                val event = awaitPointerEvent()
                if (event.type != PointerEventType.Scroll) continue
                val change = event.changes.first()
                scroll.dispatchRawDelta(change.scrollDelta.y * 48.dp.toPx())
                change.consume()
            }
        }
    }
    Box(modifier.fillMaxWidth().onSizeChanged { width = it.width }.then(gestures).then(wheel)) {
        Row(
            Modifier.fillMaxWidth().horizontalScroll(scroll, enabled = sidebar)
                .padding(horizontal = if (sidebar) 10.dp else 16.dp, vertical = if (sidebar) 6.dp else 8.dp),
            horizontalArrangement = Arrangement.spacedBy(if (sidebar) 4.dp else 6.dp),
        ) {
            state.spaces.forEach { chip ->
                key(chip.id) {
                    val selected = chip.id == state.selected
                    val shape = if (sidebar) RoundedCornerShape(10.dp) else CircleShape
                    val plate = when {
                        sidebar -> if (selected) LocalInk.current.copy(alpha = 0.16f) else Color.Transparent
                        // On neutral light glass the name alone tells it apart, as on the iPhone.
                        selected && !(theme.style == "liquid" && theme.light) -> theme.pill
                        else -> Color.Transparent
                    }
                    Row(
                        Modifier.onPlaced { places[chip.id] = it.positionInParent().x to it.size.width }
                            .height(if (sidebar) 40.dp else 44.dp).widthIn(min = 44.dp)
                            .then(if (sidebar) Modifier.clip(shape).background(plate) else Modifier.glassPress().glassPlate(shape, LocalInk.current, plate).clip(shape))
                            .clickable { Melon.send("drawer.tapSpace", params("spaceId" to chip.id)) }
                            .animateContentSize(spring(dampingRatio = 0.82f, stiffness = 380f))
                            .padding(horizontal = if (sidebar) 8.dp else if (selected) 14.dp else 10.dp)
                            .semantics(mergeDescendants = true) {
                                contentDescription = listOfNotNull(chip.name, chip.badge?.label?.let { tr("agents: {label}", "label" to it) }).joinToString(", ")
                                this.selected = selected
                            },
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
                    ) {
                        Box {
                            SpaceChipIcon(kindOf(chip.id), chip.icon, chip.image, chip.name, 17.dp)
                            // The Space's agents, rolled up as on the Mac's switcher.
                            chip.badge?.let { AgentStatusDot(it, 11.dp, Modifier.align(Alignment.TopEnd).offset(3.dp, (-3).dp)) }
                        }
                        if (selected && !sidebar) Text(chip.name, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, softWrap = false)
                    }
                }
            }
        }
    }
}
