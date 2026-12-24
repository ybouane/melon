package surf.melon.mobile.tools.files

import androidx.compose.animation.core.Animatable
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.draggable
import androidx.compose.foundation.gestures.rememberDraggableState
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Cancel
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlinx.coroutines.launch

// The pieces the files, git and notes screens share.

/** iOS's grouped list: a gray page with white cards in light, black with dark cards in dark. */
@Composable
fun groupedBackground(): Color = if (isSystemInDarkTheme()) MaterialTheme.colorScheme.background else MaterialTheme.colorScheme.surfaceContainer

val swipeRed = Color(0xFFE5484D)
val swipeOrange = Color(0xFFF08C00)
val swipeGreen = Color(0xFF2E9E54)

/** One row of an inset grouped card: rounded at the card's ends, a hairline between rows. */
@Composable
fun GroupRow(index: Int, count: Int, dividerInset: Int = 16, content: @Composable () -> Unit) {
    val top = if (index == 0) 20.dp else 0.dp
    val bottom = if (index == count - 1) 20.dp else 0.dp
    Column(
        Modifier.padding(horizontal = 16.dp).fillMaxWidth()
            .clip(RoundedCornerShape(topStart = top, topEnd = top, bottomStart = bottom, bottomEnd = bottom))
            .background(MaterialTheme.colorScheme.surface),
    ) {
        content()
        if (index < count - 1) HorizontalDivider(Modifier.padding(start = dividerInset.dp, end = 16.dp), color = MaterialTheme.colorScheme.outlineVariant)
    }
}

class SwipeAction(val label: String, val icon: ImageVector, val color: Color, val run: () -> Unit)

/** iOS's swipe actions: drag a row to show the button; drag it far (where [fullSwipe]) to run it at once. */
@Composable
fun SwipeRow(leading: SwipeAction? = null, trailing: SwipeAction? = null, fullSwipe: Boolean = true, content: @Composable () -> Unit) {
    val scope = rememberCoroutineScope()
    var width by remember { mutableFloatStateOf(1f) }
    val offset = remember { Animatable(0f) }
    val reveal = with(LocalDensity.current) { 84.dp.toPx() }
    fun settle(to: Float) { scope.launch { offset.animateTo(to) } }
    Box(Modifier.fillMaxWidth().onSizeChanged { width = it.width.toFloat() }) {
        val shown = if (offset.value > 0) leading else if (offset.value < 0) trailing else null
        shown?.let { action ->
            Box(Modifier.matchParentSize()) {
                Column(
                    Modifier.align(if (offset.value > 0) Alignment.CenterStart else Alignment.CenterEnd).fillMaxHeight()
                        .width(with(LocalDensity.current) { abs(offset.value).toDp() }).background(action.color)
                        .clickable { settle(0f); action.run() },
                    verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Icon(action.icon, action.label, tint = Color.White)
                    Text(action.label, color = Color.White, style = MaterialTheme.typography.labelSmall, maxLines = 1)
                }
            }
        }
        Box(
            Modifier.offset { IntOffset(offset.value.roundToInt(), 0) }.fillMaxWidth().draggable(
                rememberDraggableState { delta ->
                    val next = (offset.value + delta).coerceIn(if (trailing != null) -width else 0f, if (leading != null) width else 0f)
                    scope.launch { offset.snapTo(next) }
                },
                Orientation.Horizontal,
                onDragStopped = {
                    val action = if (offset.value > 0) leading else trailing
                    when {
                        action != null && fullSwipe && abs(offset.value) > width * 0.55f -> { offset.animateTo(0f); action.run() }
                        abs(offset.value) > reveal / 2 -> offset.animateTo(if (offset.value > 0) reveal else -reveal)
                        else -> offset.animateTo(0f)
                    }
                },
            ),
        ) { content() }
    }
}

/** An explanation in the middle of the screen (iOS's StateView and ContentUnavailableView). */
@Composable
fun Message(
    icon: ImageVector?, title: String, message: String? = null, progress: Boolean = false, actionTitle: String? = null, onAction: () -> Unit = {},
) {
    Column(
        Modifier.fillMaxSize().padding(32.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        if (progress) CircularProgressIndicator(Modifier.size(32.dp))
        else icon?.let { Icon(it, null, Modifier.size(48.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant) }
        Text(title, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center)
        message?.let { Text(it, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center) }
        actionTitle?.let { FilledTonalButton(onClick = onAction) { Text(it) } }
    }
}

/** The search field over a list. */
@Composable
fun SearchField(query: String, prompt: String, onChange: (String) -> Unit) {
    // The field owns its text: the query comes back from Swift late, possibly several keystrokes behind.
    var value by remember { mutableStateOf(TextFieldValue(query)) }
    var seen by remember { mutableStateOf(query) }
    // Texts sent and not yet back: one of them arriving is our own typing, not a new query to show.
    val sent = remember { ArrayDeque<String>() }
    if (query != seen) {
        seen = query
        val echo = sent.indexOf(query)
        if (echo >= 0) repeat(echo + 1) { sent.removeFirst() }
        else {
            sent.clear()
            if (query != value.text) value = TextFieldValue(query, TextRange(query.length))
        }
    }
    fun set(next: TextFieldValue) {
        val changed = next.text != value.text
        value = next
        if (changed) { sent.addLast(next.text); onChange(next.text) }
    }
    Row(
        Modifier.padding(horizontal = 16.dp, vertical = 6.dp).fillMaxWidth().clip(RoundedCornerShape(22.dp))
            // A tint of the text color shows on a page and on a sheet, light or dark.
            .background(MaterialTheme.colorScheme.onSurface.copy(alpha = if (isSystemInDarkTheme()) 0.12f else 0.06f))
            .padding(start = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(Icons.Outlined.Search, null, Modifier.size(20.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        Box(Modifier.weight(1f).padding(horizontal = 10.dp, vertical = 11.dp)) {
            if (value.text.isEmpty()) Text(prompt, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
            BasicTextField(
                value, ::set, Modifier.fillMaxWidth().semantics { contentDescription = prompt }, singleLine = true,
                textStyle = MaterialTheme.typography.bodyLarge.copy(color = MaterialTheme.colorScheme.onSurface),
                cursorBrush = SolidColor(MaterialTheme.colorScheme.primary),
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, imeAction = ImeAction.Search),
            )
        }
        if (value.text.isNotEmpty()) {
            IconButton(onClick = { set(TextFieldValue("")) }, Modifier.size(42.dp)) {
                Icon(Icons.Outlined.Cancel, "Clear search", Modifier.size(20.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        } else Box(Modifier.size(width = 14.dp, height = 42.dp))
    }
}

/** An alert with a text field (rename, new folder, go to folder). The text is selected, so typing replaces it. */
@Composable
fun InputDialog(
    title: String, initial: String, placeholder: String, confirm: String, message: String? = null,
    capitalize: Boolean = false, valid: (String) -> Boolean = { true }, onDismiss: () -> Unit, onConfirm: (String) -> Unit,
) {
    var value by remember { mutableStateOf(TextFieldValue(initial, TextRange(0, initial.length))) }
    val focus = remember { FocusRequester() }
    fun done() { if (valid(value.text)) { onDismiss(); onConfirm(value.text) } }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                message?.let { Text(it) }
                OutlinedTextField(
                    value, { value = it }, Modifier.fillMaxWidth().focusRequester(focus), placeholder = { Text(placeholder) }, singleLine = true,
                    keyboardOptions = KeyboardOptions(
                        capitalization = if (capitalize) KeyboardCapitalization.Sentences else KeyboardCapitalization.None,
                        autoCorrectEnabled = capitalize, imeAction = ImeAction.Done,
                    ),
                    keyboardActions = KeyboardActions(onDone = { done() }),
                )
                androidx.compose.runtime.LaunchedEffect(Unit) { focus.requestFocus() }
            }
        },
        confirmButton = { TextButton(::done, enabled = valid(value.text)) { Text(confirm) } },
        dismissButton = { TextButton(onDismiss) { Text("Cancel") } },
    )
}

/** iOS's confirmation dialog for a destructive action. */
@Composable
fun ConfirmDialog(title: String, message: String?, action: String, onDismiss: () -> Unit, onConfirm: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = message?.let { { Text(it) } },
        confirmButton = { TextButton({ onDismiss(); onConfirm() }) { Text(action, color = MaterialTheme.colorScheme.error) } },
        dismissButton = { TextButton(onDismiss) { Text("Cancel") } },
    )
}

@Composable
fun NoticeDialog(title: String, message: String, onDismiss: () -> Unit) {
    AlertDialog(onDismissRequest = onDismiss, title = { Text(title) }, text = { Text(message) }, confirmButton = { TextButton(onDismiss) { Text("OK") } })
}

/** A sheet's bar: Cancel, the title, and what confirms it. */
@Composable
fun SheetBar(title: String, cancel: () -> Unit, confirm: @Composable () -> Unit = {}) {
    Box(Modifier.fillMaxWidth().padding(horizontal = 8.dp).heightIn(min = 48.dp)) {
        TextButton(cancel, Modifier.align(Alignment.CenterStart)) { Text("Cancel") }
        Text(title, Modifier.align(Alignment.Center), style = MaterialTheme.typography.titleMedium, textAlign = TextAlign.Center)
        Box(Modifier.align(Alignment.CenterEnd)) { confirm() }
    }
}
