package surf.melon.mobile.address

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.spring
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imeNestedScroll
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ArrowCircleRight
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.Cancel
import androidx.compose.material.icons.outlined.FilterNone
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material.icons.outlined.Warning
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import kotlin.math.roundToInt
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import surf.melon.mobile.browser.Favicon
import surf.melon.mobile.core.AppState
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.ThemeState
import surf.melon.mobile.core.params
import surf.melon.mobile.ui.AlertButton
import surf.melon.mobile.ui.AlertDialog
import surf.melon.mobile.ui.Glass
import surf.melon.mobile.ui.GlassSurface
import surf.melon.mobile.ui.Grabber
import surf.melon.mobile.ui.MelonTheme
import surf.melon.mobile.ui.SpaceBackground
import surf.melon.mobile.ui.argb
import surf.melon.mobile.ui.field
import surf.melon.mobile.ui.glassPlate
import surf.melon.mobile.ui.glassPress
import surf.melon.mobile.ui.symbolIcon
import surf.melon.mobile.core.tr

@Serializable
data class SuggestionRow(val id: String, val title: String, val subtitle: String? = null, val symbol: String, val url: String? = null, val switches: Boolean)

@Serializable data class ToolChip(val kind: String, val symbol: String, val label: String, val description: String)
@Serializable data class FavoriteTile(val id: String, val title: String, val url: String)
@Serializable data class RecentTab(val id: String, val title: String, val url: String)
@Serializable data class TerminalChoice(val id: String, val title: String)

@Serializable
data class AgentRow(val id: String, val title: String, val detail: String, val label: String, val needsYou: Boolean, val attention: String, val running: Boolean)

/** The `address` topic (Features/BrowserAddressFeature.swift). */
@Serializable
data class AddressState(
    val title: String,
    val placeholder: String,
    val isPrivate: Boolean,
    val isPhone: Boolean,
    val spaceId: String,
    val agentMode: Boolean,
    val working: String? = null,
    val failure: String? = null,
    val suggestions: List<SuggestionRow>,
    val rows: List<SuggestionRow>,
    val tools: List<ToolChip>,
    val favorites: List<FavoriteTile>,
    val agents: List<AgentRow>,
    val tabs: List<RecentTab>,
    val theme: ThemeState,
    val mark: Long,
    val overPage: Boolean,
    val inPanel: Boolean,
    val hasRoute: Boolean,
    val padLayout: Boolean,
    val padCommandBar: Boolean,
    val terminals: List<TerminalChoice>,
    val terminalMessage: String,
    val newTerminalTitle: String,
)

@Serializable private data class TextAnswer(val text: String? = null)

/** What is in the field. Swift holds the same text; an address it fills in comes back selected. */
private class Field {
    var value by mutableStateOf(TextFieldValue(""))
    var highlighted by mutableIntStateOf(0)

    fun begin() {
        val text = Melon.now<TextAnswer>("address.begin")?.text.orEmpty()
        value = TextFieldValue(text, TextRange(0, text.length))
        highlighted = 0
    }

    fun change(new: TextFieldValue) {
        if (new.text == value.text) {
            value = new
            return
        }
        highlighted = 0
        val filled = Melon.now<TextAnswer>("address.input", params("text" to new.text))?.text
        // Selected, so the next keystroke replaces what was filled in and Delete removes it.
        value = if (filled != null && filled.length > new.text.length) TextFieldValue(filled, TextRange(new.text.length, filled.length)) else new
    }

    fun clear() = change(TextFieldValue(""))
}

/**
 * The keyboard-first address field (iOS's AddressEntryView). On launch (and after a long time away) it is the whole
 * screen; over a page, an agent or a tool it is a panel, which comes and goes with [slide]. On its way out ([active] is
 * false) it stays as it was.
 */
@Composable
fun AddressEntry(app: AppState, active: Boolean = true, slide: Modifier = Modifier) {
    val latest = Melon.topic<AddressState>("address")
    var state by remember { mutableStateOf(latest) }
    if (active) state = latest
    state?.let { AddressContent(app, it, active, slide) }
}

@Composable
private fun AddressContent(app: AppState, state: AddressState, active: Boolean, slide: Modifier) {
    val field = remember { Field() }
    val focus = remember { FocusRequester() }
    val focusManager = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    // The iPad-style start page has no field of its own: the toolbar opens the command bar.
    val hasField = state.inPanel || !state.padLayout

    // The field comes up (and again for another tab or Space): prefilled or empty, with the keyboard.
    LaunchedEffect(app.focusToken, app.addressOpensNewTab, state.spaceId, state.padCommandBar, hasField, active) {
        if (active) field.begin()
    }
    LaunchedEffect(app.focusToken, app.drawer, app.sheet == null, hasField, active) {
        // Let go of the keyboard while the drawer or a sheet is up.
        if (app.drawer || app.sheet != null || !hasField || !active) {
            focusManager.clearFocus()
        } else {
            delay(80)
            runCatching { focus.requestFocus() }
            keyboard?.show()
        }
    }
    // Sent, or back from agent mode: what Swift emptied is emptied here too.
    LaunchedEffect(state.agentMode, state.working == null) {
        if (state.working == null && field.value.text.isNotEmpty() && state.agentMode) field.value = TextFieldValue("")
    }

    TerminalDialog(state)
    if (state.inPanel) {
        AddressPanel(app, state, field, focus, slide)
    } else {
        StartScreen(app, state, field, focus)
    }
}

/** The screen shows the selected Space's own surface (not This Phone's hero): text takes the Mac's ink for it. */
@Composable
private fun StartScreen(app: AppState, state: AddressState, field: Field, focus: FocusRequester) {
    val onSpaceSurface = !state.overPage && (state.isPrivate || !state.isPhone)
    val dark = if (onSpaceSurface) !state.theme.light else isSystemInDarkTheme()
    val focusManager = LocalFocusManager.current
    val paused = app.drawer || app.sheet != null
    MelonTheme(dark) {
        val hero = remember { MelonHeroField() }
        Box(Modifier.fillMaxSize()) {
            if (onSpaceSurface) {
                SpaceBackground(state.theme, Modifier.fillMaxSize())
            } else {
                MelonHeroBackdrop(hero, paused)
            }
            // Touches stop here: what is under the screen keeps none of them.
            Column(
                Modifier.fillMaxSize().clickable(interactionSource = null, indication = null) { focusManager.clearFocus() }
                    .statusBarsPadding().navigationBarsPadding().imePadding(),
            ) {
                androidx.compose.runtime.CompositionLocalProvider(
                    androidx.compose.material3.LocalContentColor provides MaterialTheme.colorScheme.onSurface,
                ) {
                    Box(Modifier.weight(1f).fillMaxWidth()) {
                        if (state.suggestions.isEmpty() || state.padLayout) {
                            StartContent(state, hero, paused)
                        } else {
                            SuggestionList(state, field)
                        }
                    }
                    if (!state.padLayout) {
                        ToolStrip(state, field, focus)
                        FieldRow(app, state, field, focus)
                    }
                }
            }
        }
    }
}

/**
 * The address panel over the page: the field at its top, what it suggests under it, the page dimmed above it. A tap
 * above it or a swipe down puts it away.
 */
@Composable
private fun AddressPanel(app: AppState, state: AddressState, field: Field, focus: FocusRequester, slide: Modifier) {
    val pad = state.padLayout
    val scope = rememberCoroutineScope()
    val drag = remember { Animatable(0f) }
    fun cancel() = Melon.send("address.cancel")
    Box(Modifier.fillMaxSize(), contentAlignment = if (pad) Alignment.TopCenter else Alignment.BottomCenter) {
        Box(
            Modifier.fillMaxSize().background(Color.Black.copy(alpha = 0.22f))
                .pointerInput(Unit) {
                    var total = 0f
                    detectVerticalDragGestures(onDragStart = { total = 0f }, onDragEnd = { if (total > 40.dp.toPx()) cancel() }) { _, d -> total += d }
                }
                .clickable(interactionSource = null, indication = null, onClickLabel = tr("Close the address panel")) { cancel() },
        )
        GlassSurface(
            slide
                // The tablet's command bar floats near the top of the pane (iOS: 56 pt down), and keeps clear of the keyboard.
                .then(
                    if (pad) Modifier.statusBarsPadding().imePadding().padding(top = 56.dp, start = 16.dp, end = 16.dp, bottom = 16.dp).widthIn(max = 680.dp)
                    else Modifier.statusBarsPadding(),
                )
                .fillMaxWidth()
                .offset { IntOffset(0, maxOf(0f, drag.value).roundToInt()) }
                .pointerInput(Unit) {
                    var total = 0f
                    detectVerticalDragGestures(
                        onDragStart = { total = 0f },
                        onDragEnd = {
                            if (total > 90.dp.toPx()) cancel()
                            scope.launch { drag.animateTo(0f, spring(dampingRatio = 0.85f, stiffness = 385f)) }
                        },
                        onDragCancel = { scope.launch { drag.animateTo(0f) } },
                    ) { change, amount ->
                        change.consume()
                        total += amount
                        scope.launch { drag.snapTo(total) }
                    }
                }
                // Its own empty space doesn't dismiss it.
                .clickable(interactionSource = null, indication = null) {},
            shape = if (pad) RoundedCornerShape(28.dp) else RoundedCornerShape(topStart = 32.dp, topEnd = 32.dp),
            look = Glass.panel().let { if (pad) it else it.copy(lens = 0.dp) },
        ) {
            Column(Modifier.then(if (pad) Modifier else Modifier.navigationBarsPadding().imePadding()).padding(bottom = 6.dp)) {
                if (!pad) {
                    Grabber(Modifier.align(Alignment.CenterHorizontally))
                } else {
                    Spacer(Modifier.height(6.dp))
                }
                FieldRow(app, state, field, focus)
                ToolStrip(state, field, focus)
                if (state.rows.isNotEmpty()) {
                    val max = minOf(state.rows.size * 56 + 8, 340)
                    LazyColumn(Modifier.heightIn(max = max.dp).padding(horizontal = 8.dp)) {
                        itemsIndexed(state.rows, key = { _, r -> r.id }) { i, row ->
                            SuggestionItem(state, row, highlighted = i == field.highlighted && field.value.text.isNotEmpty(), large = true)
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SuggestionList(state: AddressState, field: Field) {
    val list = rememberLazyListState()
    // The field is under the list: it reads from the bottom.
    LaunchedEffect(state.suggestions.size) { if (state.suggestions.isNotEmpty()) list.scrollToItem(state.suggestions.lastIndex) }
    LazyColumn(
        // Scrolling takes the keyboard along, as on the iPhone (the panel over a page keeps it).
        Modifier.fillMaxSize().imeNestedScroll().padding(horizontal = 10.dp), state = list,
        verticalArrangement = Arrangement.spacedBy(2.dp, Alignment.Bottom),
    ) {
        itemsIndexed(state.suggestions, key = { _, r -> r.id }) { i, row ->
            SuggestionItem(state, row, highlighted = i == field.highlighted, large = false)
        }
    }
}

@Composable
private fun SuggestionItem(state: AddressState, row: SuggestionRow, highlighted: Boolean, large: Boolean) {
    val icon = if (large) 22.dp else 20.dp
    Row(
        Modifier.fillMaxWidth()
            .background(if (highlighted) MaterialTheme.colorScheme.onSurface.copy(alpha = 0.08f) else Color.Transparent, RoundedCornerShape(14.dp))
            .clickable { Melon.send("address.choose", params("id" to row.id)) }
            .heightIn(min = if (large) 54.dp else 50.dp)
            .padding(horizontal = if (large) 12.dp else 14.dp, vertical = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(14.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        if (row.url != null) Favicon(row.url, icon, network = !state.isPrivate)
        else Icon(symbolIcon(row.symbol) ?: Icons.Outlined.Search, null, Modifier.size(icon))
        Column(Modifier.weight(1f)) {
            Text(row.title, maxLines = 1, overflow = TextOverflow.Ellipsis, fontWeight = if (large) FontWeight.Medium else null)
            row.subtitle?.let {
                Text(it, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        if (row.switches && !large) {
            Icon(Icons.Outlined.ArrowCircleRight, tr("Switch to tab"), Modifier.size(18.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.6f))
        }
    }
}

@Composable
private fun FieldRow(app: AppState, state: AddressState, field: Field, focus: FocusRequester) {
    val current by rememberUpdatedState(state)
    val rows = if (state.inPanel) state.rows else state.suggestions
    val focusManager = LocalFocusManager.current
    fun submit() = Melon.send("address.submit", params("highlighted" to if (rows.isEmpty()) -1 else field.highlighted))
    fun leaveAgentMode() {
        Melon.send("address.agentMode", params("on" to false))
        field.value = TextFieldValue("")
    }
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 14.dp).padding(top = 6.dp, bottom = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.weight(1f).heightIn(min = 52.dp).glassPlate(CircleShape).clip(CircleShape), propagateMinConstraints = true) {
            Row(Modifier.padding(horizontal = 16.dp), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                if (state.agentMode) {
                    Surface(
                        onClick = ::leaveAgentMode, shape = CircleShape, color = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.1f),
                        modifier = Modifier.semantics { contentDescription = tr("Agent request. Goes back to search") },
                    ) {
                        Row(Modifier.height(28.dp).padding(horizontal = 9.dp), verticalAlignment = Alignment.CenterVertically) {
                            Icon(Icons.Outlined.AutoAwesome, null, Modifier.size(15.dp))
                            Spacer(Modifier.width(5.dp))
                            Text(tr("Agent"), style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.SemiBold)
                        }
                    }
                } else {
                    Icon(
                        if (state.isPrivate) Icons.Outlined.VisibilityOff else Icons.Outlined.Search, null,
                        Modifier.size(20.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                val style = (if (state.inPanel) MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.Normal) else MaterialTheme.typography.bodyLarge)
                    .copy(color = MaterialTheme.colorScheme.onSurface)
                BasicTextField(
                    field.value, field::change,
                    Modifier.weight(1f).focusRequester(focus).onPreviewKeyEvent { event ->
                        if (event.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
                        val count = if (current.inPanel) current.rows.size else current.suggestions.size
                        when (event.key) {
                            Key.DirectionDown -> field.highlighted = minOf(field.highlighted + 1, maxOf(0, count - 1))
                            Key.DirectionUp -> field.highlighted = maxOf(0, field.highlighted - 1)
                            Key.Escape -> if (current.agentMode) leaveAgentMode() else Melon.send("address.cancel")
                            Key.Enter, Key.NumPadEnter -> submit()
                            // Backspace on an empty agent request goes back to search.
                            Key.Backspace -> if (current.agentMode && field.value.text.isEmpty()) leaveAgentMode() else return@onPreviewKeyEvent false
                            else -> return@onPreviewKeyEvent false
                        }
                        true
                    },
                    textStyle = style.copy(textDirection = androidx.compose.ui.text.style.TextDirection.Ltr), singleLine = true, cursorBrush = SolidColor(MaterialTheme.colorScheme.primary),
                    keyboardOptions = KeyboardOptions(
                        capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = KeyboardType.Uri, imeAction = ImeAction.Go,
                    ),
                    keyboardActions = KeyboardActions(onGo = { submit() }),
                    decorationBox = { inner ->
                        Box {
                            if (field.value.text.isEmpty()) {
                                Text(state.placeholder, style = style, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                            inner()
                        }
                    },
                )
                if (field.value.text.isNotEmpty()) {
                    IconButton(onClick = field::clear, Modifier.size(28.dp)) {
                        Icon(Icons.Outlined.Cancel, tr("Clear"), Modifier.size(19.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
            }
        }
        if (!state.inPanel) {
            if (state.hasRoute) {
                TextButton(onClick = {
                    focusManager.clearFocus()
                    Melon.send("address.cancel")
                }) { Text(tr("Cancel")) }
            } else if (!app.drawer) {
                Box(
                    Modifier.size(52.dp).glassPress(1.12f).glassPlate(CircleShape).clip(CircleShape)
                        .clickable(role = Role.Button) { Melon.send("app.drawer", params("on" to true)) }.semantics { contentDescription = tr("Spaces and tabs") },
                    contentAlignment = Alignment.Center,
                ) { Icon(Icons.Outlined.FilterNone, null) }
            }
        }
    }
}

/** In a computer's Space, with nothing typed: its tools, one tap away. Also what is starting, or why it didn't. */
@Composable
private fun ToolStrip(state: AddressState, field: Field, focus: FocusRequester) {
    when {
        state.working != null -> Box(Modifier.padding(top = 6.dp).padding(horizontal = 16.dp).glassPlate(CircleShape)) {
            Row(Modifier.height(34.dp).padding(horizontal = 14.dp), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp)
                Text(state.working, style = MaterialTheme.typography.labelLarge)
            }
        }
        state.failure != null -> Row(
            Modifier.padding(horizontal = 20.dp).padding(top = 6.dp), horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(Icons.Outlined.Warning, null, Modifier.size(16.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
            Text(state.failure, maxLines = 2, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        state.tools.isNotEmpty() -> Row(
            Modifier.fillMaxWidth().padding(top = 4.dp).horizontalScroll(rememberScrollState()).padding(horizontal = 14.dp, vertical = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            state.tools.forEach { tool ->
                Box(
                    Modifier.glassPress().glassPlate(CircleShape).clip(CircleShape).clickable(role = Role.Button) {
                        if (tool.kind == "agents") {
                            Melon.send("address.agentMode", params("on" to true))
                            field.value = TextFieldValue("")
                            runCatching { focus.requestFocus() }
                        } else {
                            Melon.send("address.openTool", params("id" to tool.kind))
                        }
                    }.semantics { contentDescription = tool.description },
                ) {
                    Row(Modifier.height(38.dp).padding(horizontal = 14.dp), horizontalArrangement = Arrangement.spacedBy(7.dp), verticalAlignment = Alignment.CenterVertically) {
                        symbolIcon(tool.symbol)?.let { Icon(it, null, Modifier.size(18.dp)) }
                        Text(tool.label, style = MaterialTheme.typography.labelLarge)
                    }
                }
            }
        }
    }
}

/** A Terminal first offers the Space's terminals already open on its computer. */
@Composable
private fun TerminalDialog(state: AddressState) {
    if (state.terminals.isEmpty()) return
    fun choose(id: String) = Melon.send("address.terminal", params("id" to id))
    AlertDialog(
        onDismissRequest = { choose("") },
        title = { Text(tr("Open a Terminal")) },
        text = { Text(state.terminalMessage) },
        confirmButton = {
            state.terminals.forEach { t -> AlertButton(onClick = { choose(t.id) }) { Text(t.title) } }
            AlertButton(onClick = { choose("new") }) { Text(state.newTerminalTitle) }
        },
        dismissButton = { AlertButton(onClick = { choose("") }) { Text(tr("Cancel")) } },
    )
}
