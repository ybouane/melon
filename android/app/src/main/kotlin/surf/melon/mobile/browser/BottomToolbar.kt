package surf.melon.mobile.browser

import android.content.Intent
import android.view.HapticFeedbackConstants
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.ArrowForward
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.FilterNone
import androidx.compose.material.icons.outlined.FindInPage
import androidx.compose.material.icons.outlined.History
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.MoreHoriz
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material.icons.outlined.Star
import androidx.compose.material.icons.outlined.StarBorder
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.tablet.isTabletDevice
import surf.melon.mobile.ui.DropdownMenu
import surf.melon.mobile.ui.Glass
import surf.melon.mobile.ui.argb
import surf.melon.mobile.ui.controlTint
import surf.melon.mobile.ui.glass
import surf.melon.mobile.ui.glassPress
import surf.melon.mobile.core.tr

/** The Space's tone in the glass of the controls over its pages. */
private val PageState.barTint: Color get() = tint?.controlTint ?: Color.Transparent

/** The page loading as a fill across the address bar, fading out once it's done. */
@Composable
private fun Modifier.addressProgress(state: PageState): Modifier {
    var shown by remember(state.key) { mutableStateOf(state.isLoading) }
    LaunchedEffect(state.isLoading) {
        if (state.isLoading) shown = true else { delay(500); shown = false }
    }
    val width by animateFloatAsState(if (shown) maxOf(0.06, state.progress).toFloat() else 0f, tween(if (shown) 300 else 0), label = "progress")
    val alpha by animateFloatAsState(if (state.isLoading) 1f else 0f, tween(if (state.isLoading) 150 else 450), label = "fade")
    val tint = argb(state.accent)
    return drawBehind {
        if (alpha <= 0f) return@drawBehind
        val w = size.width * width
        drawRect(Brush.horizontalGradient(listOf(tint.copy(alpha = 0.32f), tint.copy(alpha = 0.62f)), endX = maxOf(1f, w)), size = Size(w, size.height), alpha = alpha)
        val line = 2.5.dp.toPx()
        drawRect(tint, Offset(0f, size.height - line), Size(w, line), alpha = alpha)
    }
}

/**
 * The bar: `[•••] [ address ] [tabs]` (iOS's BottomToolbar). It goes away while the page scrolls down, on a swipe up on
 * the page, or when dragged down; a sideways swipe on the address steps through the Space's tabs.
 */
@Composable
fun BottomToolbar(state: PageState) {
    val current by rememberUpdatedState(state)
    val scope = rememberCoroutineScope()
    val dragY = remember(state.key) { Animatable(0f) }
    Row(
        Modifier.fillMaxWidth().padding(start = 14.dp, end = 14.dp, bottom = 6.dp)
            .offset { IntOffset(0, dragY.value.roundToInt()) }
            .pointerInput(state.key) {
                var total = 0f
                detectVerticalDragGestures(
                    onDragStart = { total = 0f },
                    onDragEnd = {
                        if (total > 34.dp.toPx()) Melon.send("web.chrome", params("key" to current.key, "collapsed" to true))
                        scope.launch { dragY.animateTo(0f, spring(dampingRatio = 0.8f, stiffness = 439f)) }
                    },
                    onDragCancel = { scope.launch { dragY.animateTo(0f, spring(dampingRatio = 0.8f, stiffness = 439f)) } },
                ) { change, amount ->
                    change.consume()
                    total += amount
                    // Gives way a little and no further.
                    val limit = 60.dp.toPx()
                    val y = total.coerceAtLeast(0f)
                    scope.launch { dragY.snapTo(limit * (1 - 1 / (y * 0.55f / limit + 1))) }
                }
            },
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        MenuButton(state)
        AddressPill(state, Modifier.weight(1f))
        TabsButton(state)
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun CircleControl(state: PageState, icon: ImageVector, label: String, modifier: Modifier) {
    Box(Modifier.size(50.dp).glassPress(1.12f).glass(CircleShape, Glass.control(state.barTint)).clip(CircleShape)) {
        Box(modifier.semantics { contentDescription = label }, contentAlignment = Alignment.Center) { Icon(icon, null, tint = MaterialTheme.colorScheme.onSurface) }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun MenuButton(state: PageState) {
    var menu by remember { mutableStateOf(false) }
    Box {
        CircleControl(
            state, Icons.Outlined.MoreHoriz, tr("Page options"),
            Modifier.size(50.dp).combinedClickable(
                role = Role.Button,
                onLongClick = { menu = true },
                onClick = { Melon.send("app.sheet", params("kind" to "pageOptions")) },
            ),
        )
        PageMenu(state, menu) { menu = false }
    }
}

/** The long press on •••. */
@Composable
private fun PageMenu(state: PageState, expanded: Boolean, dismiss: () -> Unit) {
    val context = LocalContext.current
    DropdownMenu(expanded, dismiss) {
        fun act(block: () -> Unit): () -> Unit = {
            dismiss()
            block()
        }
        Row(Modifier.padding(horizontal = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            IconButton(onClick = act { state.send("web.back") }, enabled = state.canGoBack) { Icon(Icons.AutoMirrored.Outlined.ArrowBack, tr("Back")) }
            IconButton(onClick = act { state.send("web.forward") }, enabled = state.canGoForward) { Icon(Icons.AutoMirrored.Outlined.ArrowForward, tr("Forward")) }
            if (state.isLoading) {
                IconButton(onClick = act { state.send("web.stop") }) { Icon(Icons.Outlined.Close, tr("Stop")) }
            } else {
                IconButton(onClick = act { state.send("web.reload") }) { Icon(Icons.Outlined.Refresh, tr("Reload")) }
            }
        }
        if (state.isWeb) {
            HorizontalDivider()
            MenuRow(Icons.Outlined.Share, tr("Share"), act { shareLink(context, state) })
            MenuRow(Icons.Outlined.Description, tr("Reader"), act { Melon.send("app.sheet", params("kind" to "reader")) })
            MenuRow(Icons.Outlined.FindInPage, tr("Find on Page"), act { FindBar.open(state.key) })
            if (!state.isPrivate) {
                MenuRow(
                    if (state.isFavorite) Icons.Outlined.Star else Icons.Outlined.StarBorder,
                    if (state.isFavorite) tr("Remove from Favorites") else tr("Add to Favorites"),
                    act { state.send("web.favorite") },
                )
            }
            MenuRow(Icons.Outlined.ContentCopy, tr("Copy Link"), act { state.send("web.copyLink") })
        }
        HorizontalDivider()
        MenuRow(Icons.Outlined.Add, tr("New Tab"), act { Melon.send("app.newTab") })
        if (!state.isPrivate) MenuRow(Icons.Outlined.VisibilityOff, tr("New Private Tab"), act { Melon.send("web.private") })
        MenuRow(Icons.Outlined.Download, tr("Downloads"), act { Melon.send("web.downloads") })
        MenuRow(Icons.Outlined.History, tr("History"), act { Melon.send("app.sheet", params("kind" to "history")) })
        HorizontalDivider()
        DropdownMenuItem(
            text = { Text(tr("Close Tab"), color = MaterialTheme.colorScheme.error) },
            leadingIcon = { Icon(Icons.Outlined.Close, null, tint = MaterialTheme.colorScheme.error) },
            onClick = act { state.send("web.closeTab") },
        )
    }
}

@Composable
private fun MenuRow(icon: ImageVector, title: String, onClick: () -> Unit) {
    DropdownMenuItem(text = { Text(title) }, leadingIcon = { Icon(icon, null) }, onClick = onClick)
}

fun shareLink(context: android.content.Context, state: PageState) {
    val url = state.url ?: return
    val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, url).putExtra(Intent.EXTRA_SUBJECT, state.title)
    // The share sheet's preview shows the page's title over the address, as iOS's does.
    if (state.title.isNotEmpty()) send.putExtra(Intent.EXTRA_TITLE, state.title)
    context.startActivity(Intent.createChooser(send, null))
}

@Composable
private fun AddressPill(state: PageState, modifier: Modifier) {
    val current by rememberUpdatedState(state)
    val scope = rememberCoroutineScope()
    val view = LocalView.current
    val dragX = remember { Animatable(0f) }
    val label = tr("Address, {value}", "value" to state.host.ifEmpty { tr("empty") })
    fun switch(offset: Int, then: (Boolean) -> Unit = {}) {
        scope.launch {
            val switched = runCatching { Melon.call<Boolean>("web.switchTab", params("offset" to offset)) }.getOrDefault(false)
            then(switched)
        }
    }
    Box(modifier.height(50.dp).glassPress(1.03f).glass(CircleShape, Glass.control(state.barTint)).clip(CircleShape)) {
        Box(
            Modifier.fillMaxSize()
                .addressProgress(state)
                .pointerInput(Unit) {
                    var total = 0f
                    detectHorizontalDragGestures(
                        onDragStart = { total = 0f },
                        onDragEnd = {
                            val dx = total
                            if (abs(dx) > 70.dp.toPx()) {
                                switch(if (dx < 0) 1 else -1) { switched ->
                                    if (switched) view.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
                                    scope.launch {
                                        if (switched) dragX.snapTo(-dx / 2)
                                        dragX.animateTo(0f, spring(dampingRatio = 0.85f, stiffness = 385f))
                                    }
                                }
                            } else {
                                scope.launch { dragX.animateTo(0f, spring(dampingRatio = 0.85f, stiffness = 385f)) }
                            }
                        },
                        onDragCancel = { scope.launch { dragX.animateTo(0f) } },
                    ) { change, amount ->
                        change.consume()
                        total += amount
                        val canGo = if (total < 0) current.hasNext else current.hasPrevious
                        val x = if (canGo) total else total / 4
                        scope.launch { dragX.snapTo(x) }
                    }
                }
                .clickable(role = Role.Button, onClickLabel = tr("Search or enter an address")) {
                    Melon.send("app.address", params("on" to true))
                }
                .semantics {
                    contentDescription = label
                    customActions = listOf(
                        CustomAccessibilityAction(tr("Next tab")) { switch(1); true },
                        CustomAccessibilityAction(tr("Previous tab")) { switch(-1); true },
                    )
                },
            contentAlignment = Alignment.Center,
        ) {
            Row(
                Modifier.padding(horizontal = 16.dp).graphicsLayer {
                    translationX = dragX.value
                    alpha = 1 - minOf(0.6f, abs(dragX.value) / 240.dp.toPx())
                },
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (state.isPrivate) Icon(Icons.Outlined.VisibilityOff, null, Modifier.size(15.dp))
                else if (state.secure) Icon(Icons.Outlined.Lock, null, Modifier.size(13.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                val text = if (state.blocked != null) state.display else state.host.ifEmpty { tr("Search or enter address") }
                Text(
                    text, maxLines = 1, softWrap = false, overflow = addressOverflow(state.url, whole = state.blocked != null),
                    fontWeight = FontWeight.Medium, style = MaterialTheme.typography.bodyLarge,
                    color = if (state.host.isEmpty()) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.onSurface,
                )
            }
        }
    }
}

/** One tap: the Spaces drawer. Two: a new tab on This Phone, address field open. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun TabsButton(state: PageState) {
    // A screen reader can't double tap a button: the quick new tab is one of its actions, named as on the iPhone.
    val context = LocalContext.current
    val newTab = remember { if (isTabletDevice(context)) tr("New Tab on This Tablet") else tr("New Tab on This Phone") }
    CircleControl(
        state, Icons.Outlined.FilterNone, state.tabsLabel,
        Modifier.size(50.dp).combinedClickable(
            role = Role.Button,
            onDoubleClick = { Melon.send("app.quickTab") },
            onClick = { Melon.send("app.drawer", params("on" to true)) },
        ).semantics { customActions = listOf(CustomAccessibilityAction(newTab) { Melon.send("app.quickTab"); true }) },
    )
}

/**
 * A web host is cut from its start, so the end of the domain (who the page is) stays. Anything else, such as a whole or
 * a `data:` address, is cut from its end.
 */
fun addressOverflow(url: String?, whole: Boolean = false): TextOverflow =
    if (!whole && url != null && (url.startsWith("https://") || url.startsWith("http://"))) TextOverflow.StartEllipsis else TextOverflow.Ellipsis

/** The bar while the page is read: a slim address bar at the top. Tap it for the full bar. */
@Composable
fun MiniAddressBar(state: PageState) {
    val host = state.host.ifEmpty { "Melon" }
    Box(
        Modifier.padding(top = 2.dp, bottom = 6.dp).glassPress().glass(CircleShape, Glass.control().copy(lens = 8.dp, shadow = 7.dp)).clip(CircleShape)
            .clickable(role = Role.Button) { Melon.send("web.chrome", params("key" to state.key, "collapsed" to false)) }
            .semantics { contentDescription = tr("Address, {value}", "value" to state.host.ifEmpty { tr("empty") }) },
    ) {
        Row(
            Modifier.addressProgress(state).height(28.dp).padding(horizontal = 14.dp),
            horizontalArrangement = Arrangement.spacedBy(5.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (state.isPrivate) Icon(Icons.Outlined.VisibilityOff, null, Modifier.size(12.dp))
            else if (state.secure) Icon(Icons.Outlined.Lock, null, Modifier.size(11.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
            Text(
                host, maxLines = 1, softWrap = false, overflow = addressOverflow(state.url),
                style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.SemiBold,
            )
        }
    }
}
