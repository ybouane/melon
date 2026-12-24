package surf.melon.mobile.settings

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay

/** iOS's grouped form, in Material: a sheet of pages that push and pop, sections of rows on cards. */
internal class Pages {
    val stack = mutableStateListOf<Page>()
    fun push(page: Page) { stack.add(page) }
    fun pop() { if (stack.isNotEmpty()) stack.removeAt(stack.lastIndex) }
}

/** A pushed page; `key` tells two apart. */
internal class Page(val key: String, val content: @Composable () -> Unit)

internal val LocalPages = staticCompositionLocalOf<Pages> { error("no pages") }

@Composable
internal fun PageStack(root: @Composable () -> Unit) {
    val pages = remember { Pages() }
    val saved = rememberSaveableStateHolder()
    androidx.compose.runtime.CompositionLocalProvider(LocalPages provides pages) {
        BackHandler(enabled = pages.stack.isNotEmpty()) { pages.pop() }
        val depth = pages.stack.size
        AnimatedContent(
            targetState = depth to pages.stack.lastOrNull(),
            contentKey = { "${it.first}:${it.second?.key}" },
            transitionSpec = {
                val forward = targetState.first > initialState.first
                slideInHorizontally { if (forward) it else -it / 3 } togetherWith slideOutHorizontally { if (forward) -it / 3 else it }
            },
            label = "pages",
        ) { (depthShown, page) ->
            saved.SaveableStateProvider("$depthShown:${page?.key}") {
                Box(Modifier.fillMaxSize().background(sheetColor())) { if (page == null) root() else page.content() }
            }
        }
    }
}

@Composable internal fun sheetColor() = MaterialTheme.colorScheme.surfaceContainer
@Composable internal fun cardColor() = if (isSystemInDarkTheme()) MaterialTheme.colorScheme.surfaceContainerHigh else MaterialTheme.colorScheme.surface
internal val destructive: Color @Composable get() = if (isSystemInDarkTheme()) Color(0xFFFF6961) else Color(0xFFD70015)

/** The bar over a page: back when something is under it (or `leading`), the title, and `trailing`. */
@Composable
internal fun TopBar(title: String, leading: (@Composable () -> Unit)? = null, trailing: (@Composable () -> Unit)? = null) {
    val pages = LocalPages.current
    val canPop = remember { pages.stack.size > 0 }
    Box(Modifier.fillMaxWidth().heightIn(min = 52.dp).padding(horizontal = 8.dp)) {
        Box(Modifier.align(Alignment.CenterStart)) {
            if (canPop) IconButton(onClick = { pages.pop() }) { Icon(Icons.AutoMirrored.Outlined.ArrowBack, "Back") } else leading?.invoke()
        }
        Text(
            title, Modifier.align(Alignment.Center).padding(horizontal = 64.dp), style = MaterialTheme.typography.titleMedium,
            fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis,
        )
        Box(Modifier.align(Alignment.CenterEnd)) { trailing?.invoke() }
    }
}

@Composable
internal fun BarButton(title: String, onClick: () -> Unit) {
    TextButton(onClick = onClick) { Text(title, fontWeight = FontWeight.SemiBold) }
}

/** A page: its bar over scrolling sections. */
@Composable
internal fun FormPage(
    title: String,
    leading: (@Composable () -> Unit)? = null,
    trailing: (@Composable () -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    Column(Modifier.fillMaxSize().imePadding()) {
        TopBar(title, leading, trailing)
        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()), horizontalAlignment = Alignment.CenterHorizontally) {
            Column(Modifier.widthIn(max = 640.dp).fillMaxWidth().padding(horizontal = 16.dp).navigationBarsPadding()) {
                content()
                Spacer(Modifier.size(24.dp))
            }
        }
    }
}

/** A card of rows with a title over it and an explanation under it. */
@Composable
internal fun Section(header: String? = null, footer: String? = null, content: @Composable SectionScope.() -> Unit) {
    Column(Modifier.fillMaxWidth().padding(top = 16.dp)) {
        header?.let {
            Text(it, Modifier.padding(start = 16.dp, bottom = 6.dp), style = MaterialTheme.typography.titleSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        // The gaps between rows show the hairline colour behind them.
        Column(
            Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp)).background(cardColor()).background(MaterialTheme.colorScheme.outlineVariant),
            verticalArrangement = Arrangement.spacedBy(0.5.dp),
        ) { SectionScope.content() }
        footer?.let { Footer(it) }
    }
}

@Composable
internal fun Footer(text: String, color: Color = MaterialTheme.colorScheme.onSurfaceVariant) {
    Text(text, Modifier.padding(start = 16.dp, end = 16.dp, top = 6.dp), style = MaterialTheme.typography.bodySmall, color = color)
}

/** What can go in a [Section]. */
internal object SectionScope {
    @Composable
    fun Divided(content: @Composable () -> Unit) = Box(Modifier.fillMaxWidth().background(cardColor())) { content() }
}

/** A row: an icon, a title, what it says on the right, and a chevron when it opens something. */
@Composable
internal fun SectionScope.FormRow(
    title: String,
    icon: ImageVector? = null,
    value: String? = null,
    titleColor: Color = Color.Unspecified,
    iconTint: Color = MaterialTheme.colorScheme.primary,
    subtitle: String? = null,
    chevron: Boolean = false,
    enabled: Boolean = true,
    tag: String? = null,
    onClick: (() -> Unit)? = null,
    /** `trailing` is long text that takes the rest of the row, not a switch or a small control. */
    longTrailing: Boolean = false,
    /** Under the title: what is too long to sit beside it (iOS wraps a `LabeledContent` this way). */
    below: (@Composable () -> Unit)? = null,
    trailing: (@Composable () -> Unit)? = null,
) = Divided {
    var modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)
    if (onClick != null) modifier = modifier.clickable(enabled = enabled, role = Role.Button, onClick = onClick)
    if (tag != null) modifier = modifier.testTag(tag)
    Row(modifier.padding(horizontal = 16.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
        icon?.let { Icon(it, null, Modifier.padding(end = 14.dp).size(22.dp), tint = if (enabled) iconTint else MaterialTheme.colorScheme.onSurfaceVariant) }
        // The title takes what a switch or a button leaves; beside a value it takes its own width and the value the rest.
        Column((if (value == null && !longTrailing) Modifier.weight(1f) else Modifier).padding(end = 12.dp)) {
            Text(title, color = if (enabled) titleColor else MaterialTheme.colorScheme.onSurfaceVariant)
            subtitle?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
            below?.invoke()
        }
        if (value != null) {
            Text(value, Modifier.weight(1f), textAlign = TextAlign.End, color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 2, overflow = TextOverflow.Ellipsis)
        } else if (trailing != null) {
            Box(if (longTrailing) Modifier.weight(1f) else Modifier, contentAlignment = Alignment.CenterEnd) { trailing() }
        }
        if (chevron) Icon(Icons.AutoMirrored.Outlined.KeyboardArrowRight, null, Modifier.padding(start = 4.dp).size(20.dp),
            tint = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable
internal fun SectionScope.ToggleRow(title: String, on: Boolean, icon: ImageVector? = null, enabled: Boolean = true, tag: String? = null, change: (Boolean) -> Unit) =
    FormRow(title, icon = icon, enabled = enabled, tag = tag, onClick = { change(!on) }) {
        Switch(checked = on, onCheckedChange = change, enabled = enabled)
    }

/** A button row: tinted like a link, red when it destroys something, a spinner while it works. */
@Composable
internal fun SectionScope.ActionRow(
    title: String,
    icon: ImageVector? = null,
    danger: Boolean = false,
    enabled: Boolean = true,
    busy: Boolean = false,
    tag: String? = null,
    /** It opens another page. */
    chevron: Boolean = false,
    onClick: () -> Unit,
) {
    val color = if (danger) destructive else MaterialTheme.colorScheme.primary
    FormRow(title, icon = icon, titleColor = color, iconTint = color, enabled = enabled, tag = tag, onClick = onClick, chevron = chevron,
        trailing = if (busy) ({ CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp) }) else null)
}

@Composable
internal fun SectionScope.TextRow(text: String, color: Color = Color.Unspecified) = Divided {
    Text(text, Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp), color = color)
}

/** A text field that is a row of a section. */
@Composable
internal fun SectionScope.FieldRow(
    value: String,
    placeholder: String,
    change: (String) -> Unit,
    modifier: Modifier = Modifier,
    options: KeyboardOptions = KeyboardOptions.Default,
    actions: KeyboardActions = KeyboardActions.Default,
    style: TextStyle = MaterialTheme.typography.bodyLarge,
    lines: Int = 1,
    transformation: VisualTransformation = VisualTransformation.None,
) = Divided {
    TextField(
        value, change, modifier.fillMaxWidth(), placeholder = { Text(placeholder, style = style) }, textStyle = style,
        singleLine = lines == 1, minLines = lines, keyboardOptions = options, keyboardActions = actions,
        visualTransformation = transformation,
        colors = TextFieldDefaults.colors(
            focusedContainerColor = Color.Transparent, unfocusedContainerColor = Color.Transparent,
            focusedIndicatorColor = Color.Transparent, unfocusedIndicatorColor = Color.Transparent,
        ),
    )
}

internal val statusGreen = Color(0xFF4DCC73)
/** iOS's system orange, for a warning's symbol. */
internal val warningOrange = Color(0xFFFF9500)
internal val statusAmber = Color(0xFFF5B340)
internal val statusRed = Color(0xFFF26159)

internal fun statusColor(color: String): Color? = when (color) {
    "green" -> statusGreen
    "amber" -> statusAmber
    "red" -> statusRed
    else -> null
}

/** A small dot (a spinner while connecting), a short label and, once connected, the route in a quieter tone. */
@Composable
internal fun ConnectionStatusLabel(status: StatusState, style: TextStyle = MaterialTheme.typography.bodyMedium) {
    Row(
        Modifier.semantics(mergeDescendants = true) { contentDescription = status.accessibility },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        if (status.connecting) CircularProgressIndicator(Modifier.size(10.dp), strokeWidth = 1.5.dp)
        else Box(Modifier.size(7.dp).background(statusColor(status.color) ?: MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.45f), CircleShape))
        Text(status.label, style = style, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
        status.route?.let {
            Text(it, style = style, color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.6f), maxLines = 1,
                overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
        }
    }
}

/** Minutes and seconds left, counting down ("9:58"). */
@Composable
internal fun countdown(until: Long): String {
    val left by produceState((until - System.currentTimeMillis()).coerceAtLeast(0), until) {
        while (value > 0) {
            delay(500)
            value = (until - System.currentTimeMillis()).coerceAtLeast(0)
        }
    }
    val seconds = (left + 999) / 1000
    return "%d:%02d".format(seconds / 60, seconds % 60)
}
