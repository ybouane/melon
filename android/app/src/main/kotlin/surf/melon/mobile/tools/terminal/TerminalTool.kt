package surf.melon.mobile.tools.terminal

import android.content.ClipboardManager
import android.content.Context
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.CloseFullscreen
import androidx.compose.material.icons.outlined.Keyboard
import androidx.compose.material.icons.outlined.KeyboardCommandKey
import androidx.compose.material.icons.outlined.KeyboardHide
import androidx.compose.material.icons.outlined.Sync
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.PopupProperties
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.jsonPrimitive
import surf.melon.mobile.core.AppState
import surf.melon.mobile.core.Host
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.tools.ToolScaffold
import surf.melon.mobile.tools.ToolState
import surf.melon.mobile.ui.DropdownMenu
import surf.melon.mobile.ui.GlassSurface
import surf.melon.mobile.ui.StateView
import surf.melon.mobile.core.tr

@Serializable
data class TerminalState(
    val phase: String, val code: Int? = null, val message: String? = null, val title: String? = null, val foreignSized: Boolean,
    val computer: String, val keyboardMode: String, val capsAction: String, val ctrl: Boolean, val alt: Boolean,
)

/** Terminals on screen that take `terminal.hide` (a long press on the terminal keyboard's keyboard key). */
private val hiders = HashMap<String, () -> Unit>()

/** The terminal tool (iOS's TerminalToolView): the shared PTY of a tab, its keyboard button and what covers it. */
@Composable
fun TerminalTool(app: AppState, tabId: String, tool: ToolState) {
    key(tabId) { Terminal(app, tabId, tool) }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun Terminal(app: AppState, tabId: String, tool: ToolState) {
    // Swift keeps the attach loop while this is on screen.
    remember { Melon.now<Handled>("terminal.open", params("tabId" to tabId)) }
    DisposableEffect(Unit) {
        onDispose { Melon.now<Handled>("terminal.close", params("tabId" to tabId)) }
    }
    val state = Melon.topic<TerminalState?>("terminal", params("tabId" to tabId))
    var shown by rememberSaveable { mutableStateOf(false) }
    var view by remember { mutableStateOf<TerminalView?>(null) }
    val mode = state?.keyboardMode ?: "system"
    val pad = LocalConfiguration.current.smallestScreenWidthDp >= 600

    fun tell(name: String, vararg more: Pair<String, Any?>) = Melon.now<Handled>(name, params("tabId" to tabId, *more))

    DisposableEffect(Unit) {
        hiders[tabId] = { shown = false }
        onDispose {
            hiders.remove(tabId)
            view?.hideKeyboard()
        }
    }
    LaunchedEffect(shown, mode, view) {
        val terminal = view ?: return@LaunchedEffect
        terminal.systemKeyboard = mode == "system"
        if (shown) {
            tell("terminal.used")
            terminal.showKeyboard()
        } else {
            terminal.hideKeyboard()
        }
    }
    // The drawer, a sheet or the address field over the terminal puts the keyboard away. Otherwise the terminal holds
    // the focus, keyboard up or not: a hardware keyboard's Return would press whichever button had it.
    LaunchedEffect(app.drawer, app.sheet, app.addressActive, view) {
        if (app.drawer || app.sheet != null || app.addressActive) {
            shown = false
            view?.clearFocus()
        } else {
            view?.requestFocus()
        }
    }
    // The system keyboard follows the focus too: it can come up on its own (the terminal is a text field to it), and
    // it is dismissed by its own button or the back gesture.
    val imeVisible = WindowInsets.isImeVisible
    var imeWasUp by remember { mutableStateOf(false) }
    LaunchedEffect(imeVisible) {
        if (mode == "system") {
            if (imeVisible && !imeWasUp && view?.isFocused == true) shown = true
            if (!imeVisible && imeWasUp) shown = false
        }
        imeWasUp = imeVisible
    }
    BackHandler(enabled = shown) { shown = false }

    ToolScaffold(
        app, tool,
        titleContent = {
            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                Text(tool.title, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.titleMedium)
                state?.title?.takeIf { it.isNotEmpty() }?.let {
                    Text(it, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
        },
        actions = {
            KeyboardButton(shown, state, toggle = { shown = !shown }, hide = { shown = false }) { name, value -> tell(name, "value" to value) }
        },
        bottomBar = {
            if (shown && state != null) {
                if (mode == "system") {
                    Box(Modifier.background(MaterialTheme.colorScheme.surface).windowInsetsPadding(WindowInsets.ime.union(WindowInsets.navigationBars))) {
                        AccessoryRow(tabId, state.ctrl, state.alt, pad) { shown = false }
                    }
                } else {
                    TerminalKeyboard(tabId, pad)
                }
            }
        },
    ) {
        Box(Modifier.fillMaxSize()) {
            val dark = MaterialTheme.colorScheme.background.luminance() < 0.5f
            val accent = MaterialTheme.colorScheme.primary.toArgb()
            AndroidView(
                factory = { context -> TerminalView(context, tabId).also { view = it } },
                modifier = Modifier.fillMaxSize(),
                update = {
                    it.dark = dark
                    it.accent = accent
                    it.typing = shown
                    it.onTap = { shown = !shown }
                },
            )
            state?.let { Overlay(it, fit = { tell("terminal.used") }, reattach = { tell("terminal.reattach") }) }
        }
    }
}

/** Tap: the keyboard, up or down. Hold: which keyboard, and what Caps Lock does. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun KeyboardButton(shown: Boolean, state: TerminalState?, toggle: () -> Unit, hide: () -> Unit, choose: (String, String) -> Unit) {
    var menu by remember { mutableStateOf(false) }
    Box {
        Box(
            Modifier.size(44.dp).clip(CircleShape)
                .combinedClickable(onLongClickLabel = tr("Choose the letters or the terminal keyboard"), onLongClick = { menu = true }, onClick = toggle)
                .semantics { contentDescription = if (shown) tr("Hide keyboard") else tr("Show keyboard") },
            contentAlignment = Alignment.Center,
        ) { Icon(if (shown) Icons.Outlined.KeyboardHide else Icons.Outlined.Keyboard, null, tint = MaterialTheme.colorScheme.onSurface) }
        // Not focusable, so that the system keyboard stays up under the menu.
        BackHandler(enabled = menu) { menu = false }
        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }, properties = PopupProperties(focusable = false)) {
            @Composable
            fun item(title: String, selected: Boolean, icon: @Composable (() -> Unit)? = null, pick: () -> Unit) = DropdownMenuItem(
                text = { Text(title) },
                leadingIcon = icon,
                trailingIcon = { if (selected) Icon(Icons.Outlined.Check, tr("Selected")) },
                onClick = { menu = false; pick() },
            )
            val mode = state?.keyboardMode ?: "system"
            item(tr("Letters Keyboard"), mode == "system", { Icon(Icons.Outlined.Keyboard, null) }) { choose("terminal.keyboardMode", "system") }
            item(tr("Terminal Keyboard"), mode == "terminal", { Icon(Icons.Outlined.KeyboardCommandKey, null) }) { choose("terminal.keyboardMode", "terminal") }
            HorizontalDivider()
            val caps = state?.capsAction ?: "caps"
            for ((value, title) in listOf("caps" to tr("Caps Lock"), "ctrl" to tr("Control"), "esc" to tr("Escape"))) {
                item(title, caps == value) { choose("terminal.capsAction", value) }
            }
            if (shown) {
                HorizontalDivider()
                item(tr("Hide Keyboard"), false, { Icon(Icons.Outlined.KeyboardHide, null) }, hide)
            }
        }
    }
}

@Composable
private fun Overlay(state: TerminalState, fit: () -> Unit, reattach: () -> Unit) {
    Box(Modifier.fillMaxSize()) {
        when (state.phase) {
            "attaching" -> Column(Modifier.align(Alignment.Center), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(10.dp)) {
                CircularProgressIndicator(Modifier.size(28.dp))
                Text(tr("Attaching…"), color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            "reconnecting" -> Capsule(Modifier.align(Alignment.TopCenter).padding(top = 6.dp)) {
                Icon(Icons.Outlined.Sync, null, Modifier.size(16.dp))
                Text(tr("Reconnecting…"), style = MaterialTheme.typography.labelLarge)
            }
            "exited" -> Capsule(Modifier.align(Alignment.BottomCenter).padding(bottom = 24.dp)) {
                Text(state.code?.let { tr("Process exited ({it})", "it" to it) } ?: tr("Process exited"), style = MaterialTheme.typography.labelLarge)
                FilledTonalButton(onClick = reattach) { Text(tr("Reattach")) }
            }
            "failed" -> Box(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background)) {
                StateView("apple.terminal", tr("Can't Attach"), state.message, actionTitle = tr("Try Again"), onAction = reattach)
            }
            // The computer is using it at its own width: a tap gives it back this device's.
            "live" -> if (state.foreignSized) {
                Capsule(Modifier.align(Alignment.TopCenter).padding(top = 6.dp), onClick = fit) {
                    Icon(Icons.Outlined.CloseFullscreen, null, Modifier.size(16.dp))
                    Text(tr("Sized for {computer} · Fit to Phone", "computer" to state.computer), style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.Medium, maxLines = 1)
                }
            }
        }
    }
}

@Composable
private fun Capsule(modifier: Modifier, onClick: (() -> Unit)? = null, content: @Composable () -> Unit) {
    GlassSurface(modifier) {
        Row(Modifier.then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier).padding(horizontal = 14.dp, vertical = 6.dp).height(34.dp), Arrangement.spacedBy(10.dp), Alignment.CenterVertically) { content() }
    }
}

/** What Swift asks of this feature. */
fun installTerminalHost(context: Context) {
    Host.onSync("terminal.clipboard") {
        val clip = context.getSystemService(ClipboardManager::class.java).primaryClip
        clip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(context)?.toString()?.toByteArray()
    }
    Host.on("terminal.hide") { p -> p["tabId"]?.jsonPrimitive?.content?.let { hiders[it]?.invoke() } }
}
