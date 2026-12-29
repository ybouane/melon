package surf.melon.mobile.ui

import android.app.Activity
import android.content.ContextWrapper
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.CenterAlignedTopAppBar
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.LocalMinimumInteractiveComponentSize
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheetProperties
import androidx.compose.material3.SheetState
import androidx.compose.material3.Text
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldColors
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.compose.ui.window.PopupProperties
import androidx.core.view.WindowCompat
import surf.melon.mobile.core.tr

// Material's menus, alerts and sheets, on glass. Same names and parameters: a file uses these by importing them from here.

private val MenuShape = RoundedCornerShape(24.dp)
private val AlertShape = RoundedCornerShape(32.dp)

@Composable
private fun isDark() = MaterialTheme.colorScheme.background.luminance() < 0.5f

@Composable
fun DropdownMenu(
    expanded: Boolean, onDismissRequest: () -> Unit, modifier: Modifier = Modifier,
    properties: PopupProperties = PopupProperties(focusable = true), content: @Composable ColumnScope.() -> Unit,
) {
    val backdrop = LocalWindowBackdrop.current
    androidx.compose.material3.DropdownMenu(
        expanded, onDismissRequest,
        Modifier.glass(MenuShape, Glass.panel().copy(shadow = 0.dp), backdrop).then(modifier).widthIn(min = 200.dp),
        properties = properties, shape = MenuShape, containerColor = Color.Transparent, tonalElevation = 0.dp, shadowElevation = 6.dp,
    ) {
        CompositionLocalProvider(LocalContentColor provides MaterialTheme.colorScheme.onSurface) { content() }
    }
}

/** An alert over a lightly dimmed screen. */
@Composable
fun AlertDialog(
    onDismissRequest: () -> Unit, confirmButton: @Composable () -> Unit, modifier: Modifier = Modifier,
    dismissButton: (@Composable () -> Unit)? = null, title: (@Composable () -> Unit)? = null, text: (@Composable () -> Unit)? = null,
    properties: DialogProperties = DialogProperties(),
) {
    val backdrop = LocalWindowBackdrop.current
    androidx.compose.material3.AlertDialog(
        onDismissRequest,
        confirmButton = {
            LightDim()
            AlertButtons(confirmButton, dismissButton ?: {})
        },
        modifier = modifier.glass(AlertShape, Glass.panel(), backdrop), title = title, text = text, shape = AlertShape,
        containerColor = Color.Transparent, titleContentColor = MaterialTheme.colorScheme.onSurface,
        textContentColor = MaterialTheme.colorScheme.onSurfaceVariant, tonalElevation = 0.dp, properties = properties,
    )
}

/** An alert's button, iOS's wide capsule. Goes in the alert's button slots, as many as needed. */
@Composable
fun AlertButton(onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true, content: @Composable RowScope.() -> Unit) {
    val ink = MaterialTheme.colorScheme.onSurface
    Row(
        modifier.heightIn(min = 48.dp).clip(CircleShape).background(ink.copy(alpha = 0.1f)).clickable(enabled, role = Role.Button, onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 10.dp),
        Arrangement.Center, Alignment.CenterVertically,
    ) {
        CompositionLocalProvider(
            LocalContentColor provides ink.copy(alpha = if (enabled) 1f else 0.38f),
            LocalTextStyle provides MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.Medium, textAlign = TextAlign.Center),
        ) { content() }
    }
}

/** Two buttons share a line, the one that cancels first; more of them, or long ones, go one under the other, cancel last. */
@Composable
private fun AlertButtons(confirm: @Composable () -> Unit, cancel: @Composable () -> Unit) {
    Layout(contents = listOf(confirm, cancel), Modifier.fillMaxWidth()) { (confirms, cancels), constraints ->
        val gap = 10.dp.roundToPx()
        val width = constraints.maxWidth
        val half = (width - gap) / 2
        val all = confirms + cancels
        val sideBySide = all.size == 2 && all.all { it.maxIntrinsicWidth(Constraints.Infinity) <= half }
        val each = if (sideBySide) half else width
        val placed = (if (sideBySide) cancels + confirms else all).map { it.measure(Constraints(minWidth = each, maxWidth = each)) }
        val height = if (sideBySide) placed.maxOf { it.height } else placed.sumOf { it.height } + gap * (placed.size - 1).coerceAtLeast(0)
        layout(width, height) {
            var at = 0
            placed.forEach {
                if (sideBySide) it.placeRelative(at, 0) else it.placeRelative(0, at)
                at += gap + if (sideBySide) it.width else it.height
            }
        }
    }
}

/** A dialog's window keeps the status bar icons of the screen it is over, which shows around it. */
@Composable
internal fun KeepBarIcons() {
    val view = LocalView.current
    LaunchedEffect(view) {
        val window = (view.parent as? DialogWindowProvider)?.window ?: return@LaunchedEffect
        val under = generateSequence(view.context) { (it as? ContextWrapper)?.baseContext }.firstNotNullOfOrNull { it as? Activity }?.window ?: return@LaunchedEffect
        // Material sets its own as the window comes up.
        withFrameNanos { }
        WindowCompat.getInsetsController(window, view).isAppearanceLightStatusBars =
            WindowCompat.getInsetsController(under, under.decorView).isAppearanceLightStatusBars
    }
}

/** iOS dims an alert's background far less than Android does. */
@Composable
internal fun LightDim() {
    val window = (LocalView.current.parent as? DialogWindowProvider)?.window
    val amount = if (isDark()) 0.36f else 0.2f
    SideEffect { window?.setDimAmount(amount) }
}

/**
 * A sheet from the bottom. [glass]: a short one, see-through as iOS's are; a tall one is opaque, and what comes up over it
 * looks through to it.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ModalBottomSheet(
    onDismissRequest: () -> Unit, modifier: Modifier = Modifier, sheetState: SheetState = rememberModalBottomSheetState(),
    glass: Boolean = false, containerColor: Color = MaterialTheme.colorScheme.surfaceContainer,
    contentColor: Color = MaterialTheme.colorScheme.onSurface, properties: ModalBottomSheetProperties = ModalBottomSheetProperties(),
    content: @Composable ColumnScope.() -> Unit,
) {
    val under = LocalWindowBackdrop.current
    val own = rememberBackdrop()
    val shape = RoundedCornerShape(topStart = 34.dp, topEnd = 34.dp)
    androidx.compose.material3.ModalBottomSheet(
        // A tall one stops under the status bar.
        onDismissRequest, modifier.statusBarsPadding(), sheetState, shape = shape, containerColor = Color.Transparent, contentColor = contentColor, tonalElevation = 0.dp,
        scrimColor = Color.Black.copy(alpha = if (isDark()) 0.4f else 0.2f), dragHandle = null,
        contentWindowInsets = { WindowInsets(0) }, properties = properties,
    ) {
        KeepBarIcons()
        Column(
            Modifier.fillMaxWidth()
                .then(
                    if (glass) Modifier.glass(shape, Glass.panel().copy(lens = 0.dp, shadow = 0.dp), under)
                    else Modifier.backdropSource(own).background(containerColor),
                )
                // Above the keyboard too: the panel reaches behind it, what is on it stays in sight.
                .windowInsetsPadding(WindowInsets.navigationBars.union(WindowInsets.ime)),
        ) {
            Box(Modifier.fillMaxWidth(), Alignment.Center) { Grabber(Modifier.semantics { contentDescription = tr("Drag handle") }) }
            CompositionLocalProvider(LocalWindowBackdrop provides if (glass) under else own, LocalBackdrop provides null) { content() }
        }
    }
}

@Composable
fun Grabber(modifier: Modifier = Modifier, color: Color = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.26f)) {
    Box(modifier.padding(top = 10.dp, bottom = 9.dp).size(36.dp, 5.dp).background(color, CircleShape))
}

/** A rounded field without an outline, as iOS's are. */
@Composable
fun OutlinedTextField(
    value: String, onValueChange: (String) -> Unit, modifier: Modifier = Modifier, label: (@Composable () -> Unit)? = null,
    placeholder: (@Composable () -> Unit)? = null, leadingIcon: (@Composable () -> Unit)? = null, singleLine: Boolean = false, minLines: Int = 1,
    maxLines: Int = if (singleLine) 1 else Int.MAX_VALUE, keyboardOptions: KeyboardOptions = KeyboardOptions.Default,
    keyboardActions: KeyboardActions = KeyboardActions.Default, shape: Shape = RoundedCornerShape(16.dp),
) = TextField(
    value, onValueChange, modifier, label = label, placeholder = placeholder, leadingIcon = leadingIcon, singleLine = singleLine, minLines = minLines,
    maxLines = maxLines, keyboardOptions = keyboardOptions, keyboardActions = keyboardActions, shape = shape, colors = fieldColors(),
)

@Composable
fun OutlinedTextField(
    value: TextFieldValue, onValueChange: (TextFieldValue) -> Unit, modifier: Modifier = Modifier, label: (@Composable () -> Unit)? = null,
    placeholder: (@Composable () -> Unit)? = null, singleLine: Boolean = false, keyboardOptions: KeyboardOptions = KeyboardOptions.Default, keyboardActions: KeyboardActions = KeyboardActions.Default,
) = TextField(
    value, onValueChange, modifier, label = label, placeholder = placeholder, singleLine = singleLine, keyboardOptions = keyboardOptions,
    keyboardActions = keyboardActions, shape = RoundedCornerShape(16.dp), colors = fieldColors(),
)

@Composable
private fun fieldColors(): TextFieldColors {
    val fill = if (isDark()) Color.White.copy(alpha = 0.10f) else Color.White.copy(alpha = 0.86f)
    return TextFieldDefaults.colors(
        focusedContainerColor = fill, unfocusedContainerColor = fill, disabledContainerColor = fill, errorContainerColor = fill,
        focusedIndicatorColor = Color.Transparent, unfocusedIndicatorColor = Color.Transparent, disabledIndicatorColor = Color.Transparent,
        errorIndicatorColor = Color.Transparent,
    )
}

/** A screen's bar: the title in the middle, and what is on either side in capsules of glass (iOS 26's navigation bar). */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun GlassTopBar(
    background: Color, navigation: @Composable () -> Unit = {}, actions: @Composable RowScope.() -> Unit = {}, title: @Composable () -> Unit,
) {
    CenterAlignedTopAppBar(
        title = title,
        navigationIcon = { BarGroup(Modifier.padding(start = 8.dp)) { navigation() } },
        actions = { BarGroup(Modifier.padding(end = 8.dp), actions) },
        // Both sides in the label colour, as on iPhone; only a disabled action is grey.
        colors = TopAppBarDefaults.topAppBarColors(
            containerColor = background, scrolledContainerColor = background, navigationIconContentColor = MaterialTheme.colorScheme.onSurface,
            actionIconContentColor = MaterialTheme.colorScheme.onSurface,
        ),
    )
}

/** A sheet's bar, laid out the same way. */
@Composable
fun SheetBar(title: String, modifier: Modifier = Modifier, leading: @Composable RowScope.() -> Unit = {}, trailing: @Composable RowScope.() -> Unit = {}) {
    Box(modifier.fillMaxWidth().heightIn(min = 52.dp).padding(horizontal = 12.dp, vertical = 4.dp)) {
        BarGroup(Modifier.align(Alignment.CenterStart), leading)
        Text(
            title, Modifier.align(Alignment.Center).padding(horizontal = 76.dp), maxLines = 1, overflow = TextOverflow.Ellipsis,
            style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold,
        )
        BarGroup(Modifier.align(Alignment.CenterEnd), trailing)
    }
}

/** A word in a bar's capsule (Done, Cancel). */
@Composable
fun BarText(title: String, enabled: Boolean = true, onClick: () -> Unit) {
    Box(Modifier.heightIn(min = 44.dp).clickable(enabled, role = Role.Button, onClick = onClick).padding(horizontal = 16.dp), Alignment.Center) {
        Text(title, fontWeight = FontWeight.SemiBold, color = MaterialTheme.colorScheme.onSurface.copy(alpha = if (enabled) 1f else 0.35f), maxLines = 1)
    }
}

/** Buttons sharing one capsule. With none in it, it draws nothing. */
@Composable
fun BarGroup(modifier: Modifier, content: @Composable RowScope.() -> Unit) {
    Row(modifier.glassPress().glassPlate(CircleShape).clip(CircleShape), verticalAlignment = Alignment.CenterVertically) {
        CompositionLocalProvider(LocalMinimumInteractiveComponentSize provides 44.dp) { content() }
    }
}

/** What scrolls out at the top fades instead of being cut off (iOS 26's soft scroll edge). [strength]: 0 to 1. */
fun Modifier.softTop(height: Dp = 18.dp, strength: () -> Float = { 1f }): Modifier =
    graphicsLayer { compositingStrategy = CompositingStrategy.Offscreen }.drawWithContent {
        drawContent()
        val s = strength().coerceIn(0f, 1f)
        if (s > 0f) {
            val h = height.toPx()
            drawRect(
                Brush.verticalGradient(listOf(Color.Black.copy(alpha = 1f - s), Color.Black), 0f, h),
                size = Size(size.width, h), blendMode = BlendMode.DstIn,
            )
        }
    }

/** A floating pane or capsule of glass with [content] in it. */
@Composable
fun GlassSurface(
    modifier: Modifier = Modifier, shape: androidx.compose.ui.graphics.Shape = CircleShape, look: GlassLook = Glass.control(),
    backdrop: Backdrop? = LocalBackdrop.current, content: @Composable BoxScope.() -> Unit,
) {
    Box(modifier.glass(shape, look, backdrop).clip(shape), propagateMinConstraints = true) {
        CompositionLocalProvider(LocalContentColor provides MaterialTheme.colorScheme.onSurface) { content() }
    }
}
