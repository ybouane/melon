package surf.melon.mobile.tools.terminal

import android.view.HapticFeedbackConstants
import android.view.SoundEffectConstants
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.waitForUpOrCancellation
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.ArrowForward
import androidx.compose.material.icons.automirrored.outlined.Backspace
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowLeft
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material.icons.outlined.ArrowDownward
import androidx.compose.material.icons.outlined.ArrowUpward
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.ContentPaste
import androidx.compose.material.icons.outlined.Keyboard
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.outlined.KeyboardArrowUp
import androidx.compose.material.icons.outlined.KeyboardCommandKey
import androidx.compose.material.icons.outlined.KeyboardHide
import androidx.compose.material.icons.outlined.RestartAlt
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.ui.DropdownMenu
import surf.melon.mobile.core.tr

@Serializable
data class AccessoryKey(val label: String, val key: String, val text: String? = null, val a11y: String, val repeats: Boolean)

@Serializable
data class KeyboardKey(
    val id: String, val label: String, val top: String? = null, val symbol: String? = null, val weight: Float, val type: String,
    val modifier: Boolean, val repeats: Boolean, val long: Boolean, val flick: Boolean, val mod: String, val uppercase: Boolean,
    val bigTop: Boolean, val a11y: String? = null, val stack: List<KeyboardKey>, val shortcut: Int? = null, val shortcutId: String? = null,
)

@Serializable
data class KeyboardRow(val height: Float, val scrolls: Boolean, val keys: List<KeyboardKey>)

@Serializable
data class KeyboardState(val rows: List<KeyboardRow>)

@Serializable
data class ShortcutGroup(val title: String, val choices: List<Choice>) {
    @Serializable
    data class Choice(val id: String, val title: String)
}

private fun send(name: String, tabId: String, vararg more: Pair<String, Any?>) {
    Melon.now<Handled>(name, params("tabId" to tabId, *more))
}

/** Sizes the iPhone app gives in points: they don't follow the system's font size. */
@Composable
private fun fixed(size: Int): TextUnit = with(LocalDensity.current) { size.dp.toSp() }

/** A key's symbol: SF Symbol names arrive from the shared layouts. Shift and Caps Lock are drawn ([ShiftSymbol]). */
private fun keySymbol(name: String): ImageVector? = when (name) {
    "delete.left" -> Icons.AutoMirrored.Outlined.Backspace
    "chevron.left" -> Icons.AutoMirrored.Outlined.KeyboardArrowLeft
    "chevron.right" -> Icons.AutoMirrored.Outlined.KeyboardArrowRight
    "chevron.up" -> Icons.Outlined.KeyboardArrowUp
    "chevron.down" -> Icons.Outlined.KeyboardArrowDown
    "arrow.left" -> Icons.AutoMirrored.Outlined.ArrowBack
    "arrow.right" -> Icons.AutoMirrored.Outlined.ArrowForward
    "arrow.up" -> Icons.Outlined.ArrowUpward
    "arrow.down" -> Icons.Outlined.ArrowDownward
    "keyboard" -> Icons.Outlined.Keyboard
    "keyboard.chevron.compact.down" -> Icons.Outlined.KeyboardHide
    "command.square" -> Icons.Outlined.KeyboardCommandKey
    "doc.on.clipboard" -> Icons.Outlined.ContentPaste
    else -> null
}

/** The Shift arrow (outlined, filled, or with the Caps Lock bar), which Material's icons lack. */
@Composable
private fun ShiftSymbol(name: String, color: Color) {
    Canvas(Modifier.size(17.dp)) {
        val w = size.width
        val h = size.height
        val bottom = if (name == "capslock.fill") h * 0.72f else h * 0.88f
        val arrow = Path().apply {
            moveTo(w * 0.5f, h * 0.06f)
            lineTo(w * 0.96f, h * 0.50f)
            lineTo(w * 0.70f, h * 0.50f)
            lineTo(w * 0.70f, bottom)
            lineTo(w * 0.30f, bottom)
            lineTo(w * 0.30f, h * 0.50f)
            lineTo(w * 0.04f, h * 0.50f)
            close()
        }
        if (name != "shift") drawPath(arrow, color)
        drawPath(arrow, color, style = Stroke(1.4.dp.toPx()))
        if (name == "capslock.fill") drawRect(color, Offset(w * 0.28f, h * 0.84f), androidx.compose.ui.geometry.Size(w * 0.44f, h * 0.13f))
    }
}

// MARK: The row above the system keyboard

/** The keys a phone keyboard lacks (iOS's TerminalAccessoryBar). */
@Composable
fun AccessoryRow(tabId: String, ctrlOn: Boolean, altOn: Boolean, pad: Boolean, onHide: () -> Unit) {
    val groups by produceState(emptyList<List<AccessoryKey>>()) { value = Melon.call("terminal.accessory") }
    BoxWithConstraints(
        Modifier.fillMaxWidth().height(if (pad) 54.dp else 48.dp).background(MaterialTheme.colorScheme.surface),
        contentAlignment = Alignment.CenterStart,
    ) {
        val viewport = maxWidth
        Row(
            Modifier.horizontalScroll(rememberScrollState()).then(if (pad) Modifier.widthIn(min = viewport) else Modifier)
                .padding(horizontal = 8.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            groups.forEach { group ->
                Row(Modifier.padding(horizontal = if (pad) 4.dp else 0.dp), horizontalArrangement = Arrangement.spacedBy(if (pad) 4.dp else 6.dp)) {
                    group.forEach { key ->
                        val on = (key.key == "ctrl" && ctrlOn) || (key.key == "alt" && altOn)
                        val narrow = pad && key.key == "text"
                        AccessoryButton(key, on, height = if (pad) 42.dp else 36.dp, minWidth = if (narrow) 34.dp else if (pad) 44.dp else 40.dp) {
                            if (key.key == "hide") onHide()
                            else send("terminal.key", tabId, "key" to key.key, "text" to key.text)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun AccessoryButton(key: AccessoryKey, on: Boolean, height: Dp, minWidth: Dp, press: () -> Unit) {
    val view = LocalView.current
    val scope = rememberCoroutineScope()
    val act by rememberUpdatedState(press)
    var down by remember { mutableStateOf(false) }
    val fill = if (on) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.surfaceContainerHigh
    val content = if (on) MaterialTheme.colorScheme.onPrimary else MaterialTheme.colorScheme.onSurface
    val fire = {
        view.playSoundEffect(SoundEffectConstants.CLICK)
        act()
    }
    Box(
        Modifier.height(height).defaultMinSize(minWidth = minWidth).clip(RoundedCornerShape(8.dp))
            .background(if (down) fill.copy(alpha = 0.6f) else fill)
            .semantics {
                contentDescription = key.a11y
                role = Role.Button
                onClick { fire(); true }
            }
            .pointerInput(key) {
                awaitEachGesture {
                    awaitFirstDown()
                    down = true
                    var repeated = false
                    // Arrows repeat while held.
                    val repeat: Job? = if (!key.repeats) null else scope.launch {
                        delay(400)
                        while (true) {
                            repeated = true
                            fire()
                            delay(70)
                        }
                    }
                    // Null when the row scrolled instead.
                    val up = waitForUpOrCancellation()
                    repeat?.cancel()
                    down = false
                    if (up != null && !repeated) {
                        up.consume()
                        fire()
                    }
                }
            }
            .padding(horizontal = 8.dp),
        contentAlignment = Alignment.Center,
    ) {
        val symbol = keySymbol(key.label)
        if (symbol != null) Icon(symbol, null, Modifier.size(18.dp), tint = content)
        else Text(key.label, color = content, fontSize = fixed(if (minWidth >= 44.dp) 17 else 15), fontFamily = FontFamily.Monospace, fontWeight = FontWeight.Medium, maxLines = 1)
    }
}

// MARK: The terminal keyboard

/** The look of the terminal keyboard: flat graphite keys, one green accent for what is active. */
object KeyColors {
    val background = Color(0xFF101214)
    val key = Color(0xFF292C30)
    val keyDown = Color(0xFF3A3F45)
    val modifier = Color(0xFF202327)
    val modifierDown = Color(0xFF30353A)
    val text = Color(0xFFF3F4F5)
    val muted = Color(0xFF858B91)
    val accent = Color(0xFF51FFA1)
    val activeFill = Color(0xFF163126)
}

/** iOS's TerminalKeyboardView: the rows of the shared layouts, sized as the iPhone and iPad size them. */
@Composable
fun TerminalKeyboard(tabId: String, pad: Boolean) {
    val state = Melon.topic<KeyboardState>("terminal.keyboard", params("tabId" to tabId)) ?: return
    val configuration = LocalConfiguration.current
    val navigation = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()
    BoxWithConstraints(Modifier.fillMaxWidth().background(KeyColors.background)) {
        val width = maxWidth.value
        val compact = !pad && configuration.screenHeightDp < 480
        val gap: Float
        val margin: Float
        val keyHeight: Float
        val top: Float
        if (pad) {
            gap = if (width > 1000) 7f else 6f
            margin = 8f
            keyHeight = min(max((width - 2 * margin - 14 * gap) / 15 * 0.92f, 42f), 62f)
            top = 8f
        } else {
            gap = if (compact) 4f else 6f
            margin = 3f
            keyHeight = if (compact) 28f else 38f
            top = if (compact) 4f else 8f
        }
        // Under the last row: the home gesture's area, at least what the iPhone leaves.
        val bottom = max(navigation.value, if (pad) 10f else if (compact) 4f else 6f)
        val available = width - 2 * margin
        Column(Modifier.padding(top = top.dp, bottom = bottom.dp), verticalArrangement = Arrangement.spacedBy(gap.dp)) {
            state.rows.forEach { row ->
                val height = keyHeight * row.height
                if (row.scrolls) {
                    // Seven keys fit; the rest scroll.
                    val keyWidth = (available - 6 * gap) / 7
                    Row(
                        Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = margin.dp),
                        horizontalArrangement = Arrangement.spacedBy(gap.dp),
                    ) {
                        row.keys.forEach { androidx.compose.runtime.key(it.id) { KeyCap(tabId, it, keyWidth.dp, height.dp, pad) } }
                    }
                } else {
                    val total = row.keys.sumOf { it.weight.toDouble() }.toFloat()
                    val unit = (available - (row.keys.size - 1) * gap) / total
                    Row(Modifier.padding(horizontal = margin.dp), horizontalArrangement = Arrangement.spacedBy(gap.dp)) {
                        row.keys.forEach { key ->
                            val keyWidth = (unit * key.weight).dp
                            androidx.compose.runtime.key(key.id) {
                                when {
                                    key.stack.isNotEmpty() -> Column(verticalArrangement = Arrangement.spacedBy(gap.dp)) {
                                        key.stack.forEach { KeyCap(tabId, it, keyWidth, ((height - gap) / 2).dp, pad) }
                                    }
                                    key.type == "spacer" -> Box(Modifier.size(keyWidth, height.dp))
                                    else -> KeyCap(tabId, key, keyWidth, height.dp, pad)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun KeyCap(tabId: String, key: KeyboardKey, width: Dp, height: Dp, pad: Boolean) {
    val view = LocalView.current
    val scope = rememberCoroutineScope()
    val current by rememberUpdatedState(key)
    var down by remember { mutableStateOf(false) }
    var menu by remember { mutableStateOf(false) }

    val active = key.mod != "off"
    val locked = key.mod == "locked"
    val rest = if (locked) KeyColors.accent else if (active) KeyColors.activeFill else if (key.modifier) KeyColors.modifier else KeyColors.key
    val fill = if (down && !active) (if (key.modifier) KeyColors.modifierDown else KeyColors.keyDown) else rest
    val main = if (locked) KeyColors.background else if (active) KeyColors.accent else KeyColors.text
    val sub = if (locked) KeyColors.background else if (active) KeyColors.accent else KeyColors.muted
    val scale by animateFloatAsState(if (down) 0.955f else 1f, tween(90), label = "key")
    val shape = RoundedCornerShape(7.dp)

    fun press(event: String, vararg more: Pair<String, Any?>) = send("terminal.press", tabId, "id" to current.id, "event" to event, *more)
    fun feedback() {
        view.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
        view.playSoundEffect(SoundEffectConstants.CLICK)
    }

    Box(
        Modifier.width(width).height(height)
            .graphicsLayer { scaleX = scale; scaleY = scale }
            .drawBehind {
                if (!active) return@drawBehind
                drawIntoCanvas { canvas ->
                    val glow = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG)
                    glow.color = fill.toArgb()
                    glow.setShadowLayer(7.dp.toPx(), 0f, 0f, KeyColors.accent.copy(alpha = if (locked) 0.7f else 0.55f).toArgb())
                    val r = 7.dp.toPx()
                    canvas.nativeCanvas.drawRoundRect(0f, 0f, size.width, size.height, r, r, glow)
                }
            }
            .clip(shape).background(fill)
            .semantics(mergeDescendants = true) {
                contentDescription = key.a11y ?: key.label.ifEmpty { key.symbol ?: "" }
                role = Role.Button
                onClick {
                    press("down"); if (current.repeats) press("repeat"); press("up", "held" to 0.0)
                    if (!current.repeats) press("tap")
                    true
                }
            }
            .pointerInput(Unit) {
                awaitEachGesture {
                    val first = awaitFirstDown(requireUnconsumed = false)
                    val began = first.uptimeMillis
                    val start = first.position
                    var consumed = false
                    var cancelled = false
                    var release: Offset? = null
                    var releasedAt = began
                    down = true
                    feedback()
                    press("down")
                    var timer: Job? = null
                    if (current.repeats) {
                        consumed = true
                        press("repeat")
                        timer = scope.launch {
                            delay(400)
                            while (true) {
                                press("repeat")
                                delay(60)
                            }
                        }
                    } else if (current.shortcut != null) {
                        timer = scope.launch {
                            delay(500)
                            consumed = true
                            view.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
                            menu = true
                        }
                    } else if (current.long) {
                        timer = scope.launch {
                            delay(450)
                            consumed = true
                            press("long")
                        }
                    }
                    var stepX = 0
                    var stepY = 0
                    while (true) {
                        val change = awaitPointerEvent().changes.firstOrNull { it.id == first.id }
                        if (change == null || change.isConsumed) { cancelled = true; break }
                        releasedAt = change.uptimeMillis
                        if (!change.pressed) {
                            release = change.position
                            change.consume()
                            break
                        }
                        if (current.type == "space") {
                            // Dragging along the space bar steers the cursor: a step every 14 across, 26 up or down.
                            val sx = ((change.position.x - start.x) / 14.dp.toPx()).toInt()
                            val sy = ((change.position.y - start.y) / 26.dp.toPx()).toInt()
                            if (sx != stepX || sy != stepY) {
                                consumed = true
                                press("drag", "dx" to sx - stepX, "dy" to sy - stepY)
                                view.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
                                stepX = sx
                                stepY = sy
                            }
                            change.consume()
                        }
                        // A scrolling row takes the touch over.
                        val last = awaitPointerEvent(PointerEventPass.Final).changes.firstOrNull { it.id == first.id }
                        if (current.type != "space" && last?.isConsumed == true) { cancelled = true; break }
                    }
                    timer?.cancel()
                    down = false
                    press("up", "held" to if (cancelled) 0.0 else (releasedAt - began) / 1000.0)
                    val at = release
                    val slop = 20.dp.toPx()
                    if (!cancelled && !consumed && at != null && at.x > -slop && at.x < size.width + slop && at.y > -slop) {
                        val dx = at.x - start.x
                        val dy = at.y - start.y
                        press(if (current.flick && dy > 14.dp.toPx() && abs(dx) < dy) "flick" else "tap")
                    }
                }
            },
    ) {
        KeyFace(key, height, pad, main, sub, active)
        if (menu) ShortcutMenu(tabId, key) { menu = false }
    }
}

@Composable
private fun KeyFace(key: KeyboardKey, height: Dp, pad: Boolean, main: Color, sub: Color, active: Boolean) {
    val label = if (key.uppercase && key.label.length == 1) key.label.uppercase() else key.label

    @Composable
    fun line(text: String, size: Int, color: Color, from: Float, of: Float) {
        Box(Modifier.offset(y = height * from).fillMaxWidth().height(height * of).padding(horizontal = 2.dp), contentAlignment = Alignment.Center) {
            // The box is where the line sits; the letters may reach past it (the theme's line height is taller than a key's).
            Text(
                text, Modifier.wrapContentHeight(unbounded = true), color = color, maxLines = 1, softWrap = false, textAlign = TextAlign.Center,
                style = TextStyle(fontSize = fixed(size), lineHeight = fixed(size + 3)),
            )
        }
    }

    val symbol = key.symbol
    if (symbol != null) {
        val part = if (label.isEmpty()) 1f else 0.6f
        Box(Modifier.fillMaxWidth().height(height * part), contentAlignment = Alignment.Center) {
            val icon = keySymbol(symbol)
            if (icon != null) Icon(icon, null, Modifier.size(if (pad) 18.dp else 17.dp), tint = main)
            else ShiftSymbol(symbol, main)
        }
        if (label.isNotEmpty()) line(label, if (pad) 13 else 12, main, 0.58f, 0.34f)
    } else if (key.top == null) {
        if (label.isNotEmpty()) line(label, if (label.length > 1) (if (pad) 13 else 12) else (if (pad) 19 else 20), main, 0f, 1f)
    } else if (key.bigTop) {
        line(key.top, if (pad) 15 else 14, main, 0.12f, 0.42f)
        line(label, if (pad) 10 else 9, if (active) main else KeyColors.muted, 0.52f, 0.34f)
    } else {
        line(key.top, if (pad) 11 else 9, sub, 0.08f, 0.3f)
        line(label, if (label.length > 1) (if (pad) 13 else 12) else (if (pad) 19 else 20), main, 0.36f, 0.54f)
    }
}

/** What a shortcut key of the Fn layer does, picked by holding it (iOS's context menu). */
@Composable
private fun ShortcutMenu(tabId: String, key: KeyboardKey, close: () -> Unit) {
    val groups by produceState(emptyList<ShortcutGroup>()) { value = Melon.call("terminal.shortcutMenu") }
    var control by remember { mutableStateOf(false) }
    val index = key.shortcut ?: return

    fun pick(id: String?) {
        send("terminal.shortcut", tabId, "index" to index, "value" to id)
        close()
    }

    @Composable
    fun choice(c: ShortcutGroup.Choice) = DropdownMenuItem(
        text = { Text(c.title) },
        onClick = { pick(c.id) },
        trailingIcon = { if (c.id == key.shortcutId) Icon(Icons.Outlined.Check, tr("Selected")) },
    )

    DropdownMenu(expanded = true, onDismissRequest = close) {
        val controls = groups.firstOrNull { it.title == "Control Keys" }
        if (control) {
            controls?.choices?.forEach { choice(it) }
        } else {
            groups.filter { it.title != "Control Keys" }.forEach { group ->
                group.choices.forEach { choice(it) }
                HorizontalDivider()
            }
            DropdownMenuItem(text = { Text(tr("Control Keys")) }, onClick = { control = true }, trailingIcon = { Icon(Icons.Outlined.ChevronRight, null) })
            DropdownMenuItem(
                text = { Text(tr("Reset Shortcuts"), color = MaterialTheme.colorScheme.error) },
                onClick = { pick(null) },
                trailingIcon = { Icon(Icons.Outlined.RestartAlt, null, tint = MaterialTheme.colorScheme.error) },
            )
        }
    }
}
