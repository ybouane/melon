package surf.melon.mobile.drawer

import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.DesktopWindows
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.PopupProperties
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.ThemeState
import surf.melon.mobile.core.params
import surf.melon.mobile.ui.DropdownMenu
import surf.melon.mobile.ui.accentColor
import surf.melon.mobile.ui.glassPlate
import surf.melon.mobile.ui.glassPress
import surf.melon.mobile.ui.pill
import surf.melon.mobile.core.tr
import surf.melon.mobile.core.trn

/** What the rows of one Space share. */
class SidebarContext(
    val spaceId: String,
    val theme: ThemeState,
    /** The tablet's compact flat rows. */
    val compact: Boolean,
    val reorder: ReorderState,
)

@Composable
fun SectionTitle(title: String) {
    Text(
        title.uppercase(),
        Modifier.padding(start = 10.dp, end = 10.dp, bottom = 4.dp).semantics { heading() },
        fontSize = 11.sp, fontWeight = FontWeight.SemiBold, letterSpacing = 0.6.sp, color = LocalMuted.current,
    )
}

/** The common look of a row: glyph, title, the selected one on a soft plate. */
@Composable
fun RowChrome(
    title: String,
    selected: Boolean,
    compact: Boolean,
    theme: ThemeState,
    modifier: Modifier = Modifier,
    subtitle: String? = null,
    color: Color = LocalInk.current.copy(alpha = 0.93f),
    leading: @Composable () -> Unit,
    trailing: @Composable () -> Unit = {},
) {
    val shape = RoundedCornerShape(if (compact) 10.dp else 12.dp)
    // The open tab lies on glass on the phone, on the Mac's soft plate in the tablet's sidebar.
    val plate = if (!selected) Modifier else if (compact) Modifier.background(LocalInk.current.copy(alpha = 0.14f), shape) else Modifier.glassPlate(shape, LocalInk.current)
    Row(
        Modifier.fillMaxWidth().heightIn(min = if (compact) 40.dp else 46.dp).then(plate).clip(shape).then(modifier)
            .padding(horizontal = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(if (compact) 10.dp else 12.dp),
    ) {
        Box(Modifier.width(if (compact) 20.dp else 22.dp), Alignment.Center) { leading() }
        Column(Modifier.weight(1f)) {
            Text(title, fontSize = if (compact) 14.sp else 17.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, color = color)
            if (subtitle != null && !compact) {
                Text(subtitle, fontSize = 12.sp, lineHeight = 16.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, color = LocalMuted.current)
            }
        }
        trailing()
    }
}

@Composable
fun CloseButton(onClick: () -> Unit) {
    Box(
        Modifier.size(32.dp).clip(CircleShape).clickable(onClick = onClick).semantics { contentDescription = tr("Close tab") },
        Alignment.Center,
    ) { Icon(Icons.Outlined.Close, null, Modifier.size(16.dp), tint = LocalMuted.current) }
}

/** The landing gap and bar, the hold-and-drag gesture and the row's place in [ReorderState]. */
@Composable
private fun Reorderable(
    context: SidebarContext,
    row: RowState,
    folders: List<RowRef>,
    horizontal: Boolean = false,
    menu: (@Composable (dismiss: () -> Unit) -> Unit)? = null,
    content: @Composable (Modifier) -> Unit,
) {
    val reorder = context.reorder
    val ref = RowRef(context.spaceId, row.group, row.rowId)
    val entry = remember(context.spaceId, row.group, row.rowId) { reorder.entry(ref) }
    DisposableEffect(entry) { onDispose { reorder.forget(entry) } }
    entry.row = ref
    entry.folders = folders
    entry.horizontal = horizontal
    entry.preview = { content(Modifier) }

    var open by remember { mutableStateOf(false) }
    var focusable by remember { mutableStateOf(false) }
    val mark = reorder.mark?.takeIf { it.row == ref }
    val gap by animateDpAsState(if (mark != null) 18.dp else 0.dp, label = "gap")
    val accent = context.theme.accentColor
    val after = mark?.after == true
    Box(
        Modifier
            .onGloballyPositioned { entry.outer = it }
            .padding(
                top = if (!horizontal && !after) gap else 0.dp, bottom = if (!horizontal && after) gap else 0.dp,
                start = if (horizontal && !after) gap else 0.dp, end = if (horizontal && after) gap else 0.dp,
            ),
    ) {
        Box(
            Modifier.onGloballyPositioned { entry.inner = it }.alpha(if (reorder.dragged === entry) 0.4f else 1f)
                .semantics {
                    if (row.draggable) {
                        customActions = listOf(
                            CustomAccessibilityAction(tr("Move Up")) { step(ref, -1); true },
                            CustomAccessibilityAction(tr("Move Down")) { step(ref, 1); true },
                        )
                    }
                },
        ) {
            content(
                Modifier.holdAndDrag(
                    reorder, entry.takeIf { row.draggable },
                    onHold = { if (menu != null) { focusable = false; open = true } },
                    onLift = { open = false },
                    onRelease = { focusable = true },
                ),
            )
        }
        if (menu != null) {
            DropdownMenu(open, { open = false }, properties = PopupProperties(focusable = focusable)) { menu { open = false } }
        }
        if (mark != null) {
            val bar = Modifier.background(accent, CircleShape)
            if (horizontal) {
                Box(Modifier.align(if (after) Alignment.CenterEnd else Alignment.CenterStart).offset(x = if (after) 14.dp else -14.dp).width(3.dp).height(40.dp).then(bar))
            } else {
                Box(Modifier.align(if (after) Alignment.BottomCenter else Alignment.TopCenter).offset(y = if (after) 10.dp else -10.dp).fillMaxWidth().height(3.dp).then(bar))
            }
        }
    }
}

private fun step(row: RowRef, offset: Int) = Melon.send("drawer.step", params("row" to row.json(), "offset" to offset))

private fun openSynced(id: String) = Melon.send("drawer.open", params("kind" to "synced", "id" to id))

/** A section's rows: tabs, split groups and folders (with theirs, indented). */
@Composable
fun SyncedRows(context: SidebarContext, rows: List<RowState>, depth: Int = 0, folders: List<RowRef> = emptyList()) {
    rows.forEach { row ->
        key(row.rowId) {
            val indent = Modifier.padding(start = 16.dp * depth)
            when (row.type) {
                "folder" -> {
                    // One block with its contents, so a row dropped after a folder lands below all of it.
                    Reorderable(context, row, folders) { _ ->
                        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Box(indent) { FolderRow(context, row) }
                            AnimatedVisibility(row.collapsed != true, enter = expandVertically() + fadeIn(), exit = shrinkVertically() + fadeOut()) {
                                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                    SyncedRows(
                                        context, row.children.orEmpty(), depth + 1,
                                        listOf(RowRef(context.spaceId, row.group, row.rowId)) + folders,
                                    )
                                }
                            }
                        }
                    }
                }
                "split" -> Box(indent) { Reorderable(context, row, folders) { SplitRow(context, row, it) } }
                else -> Box(indent) {
                    Reorderable(context, row, folders, menu = { SyncedTabMenu(row, it) }) { SyncedTabRow(context, row, it) }
                }
            }
        }
    }
}

@Composable
private fun SyncedTabRow(context: SidebarContext, row: RowState, modifier: Modifier) {
    val id = row.tabId ?: return
    RowChrome(
        row.title, row.selected, context.compact, context.theme,
        Modifier.clickable { openSynced(id) }.then(modifier)
            .semantics { if (row.phoneOnly) stateDescription = tr("Opened on this device, not synced") },
        subtitle = row.subtitle,
        leading = { TabGlyph(row.symbol, row.url, row.badge, tint = LocalInk.current) },
        trailing = {
            if (row.closable) CloseButton { Melon.send("drawer.close", params("kind" to "synced", "id" to id)) }
            else Icon(Icons.Outlined.DesktopWindows, tr("On your computer"), Modifier.padding(end = 8.dp).size(16.dp), tint = LocalFaint.current)
        },
    )
}

/** Two panes, side by side or stacked (SF's rectangle.split.2x1 / 1x2). */
@Composable
private fun SplitGlyph(stacked: Boolean, color: Color) {
    Canvas(Modifier.size(18.dp)) {
        val stroke = Stroke(1.6.dp.toPx())
        val inset = stroke.width / 2
        val top = size.height * 0.12f
        drawRoundRect(color, Offset(inset, top), Size(size.width - inset * 2, size.height - top * 2), CornerRadius(3.dp.toPx()), stroke)
        if (stacked) drawLine(color, Offset(inset, size.height / 2), Offset(size.width - inset, size.height / 2), stroke.width)
        else drawLine(color, Offset(size.width / 2, top), Offset(size.width / 2, size.height - top), stroke.width)
    }
}

/** A split group: ONE row with a split glyph; tapping offers its views. */
@Composable
private fun SplitRow(context: SidebarContext, row: RowState, modifier: Modifier) {
    var picking by remember { mutableStateOf(false) }
    val leaves = row.leaves.orEmpty()
    Box {
        RowChrome(
            row.title, row.selected, context.compact, context.theme,
            Modifier.clickable { picking = true }.then(modifier)
                .semantics { contentDescription = tr("Split view: {value}. Choose which view to open", "value" to leaves.joinToString { it.title }) },
            leading = {
                SplitGlyph(row.vertical == true, LocalInk.current)
            },
            trailing = {
                Row(horizontalArrangement = Arrangement.spacedBy((-3).dp), modifier = Modifier.padding(end = 8.dp)) {
                    leaves.take(3).forEach { TabGlyph(it.symbol, it.url, it.badge, size = 14.dp, tint = LocalMuted.current) }
                }
            },
        )
        DropdownMenu(picking, { picking = false }, Modifier.widthIn(min = 240.dp, max = 320.dp)) {
            Text(
                tr("Select a view"), Modifier.padding(start = 16.dp, end = 16.dp, top = 6.dp, bottom = 6.dp),
                fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            leaves.forEach { leaf ->
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable {
                        picking = false
                        leaf.tabId?.let(::openSynced)
                    }.padding(horizontal = 16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    TabGlyph(leaf.symbol, leaf.url, leaf.badge, size = 20.dp)
                    Text(leaf.title, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
    }
}

@Composable
private fun FolderRow(context: SidebarContext, row: RowState) {
    val collapsed = row.collapsed == true
    val down = if (LocalLayoutDirection.current == LayoutDirection.Rtl) -90f else 90f
    val turn by animateFloatAsState(if (collapsed) 0f else down, label = "chevron")
    RowChrome(
        row.title, false, context.compact, context.theme,
        Modifier.clickable { Melon.send("drawer.toggleFolder", params("spaceId" to context.spaceId, "folderId" to row.folderId)) }
            .semantics {
                contentDescription = trn(row.count ?: 0, "Folder {name}, 1 item", "Folder {name}, {count} items", "name" to row.title)
                stateDescription = if (collapsed) tr("Collapsed") else tr("Expanded")
            },
        leading = { Icon(if (collapsed) Icons.Outlined.Folder else Icons.Filled.Folder, null, Modifier.size(20.dp), tint = LocalMuted.current) },
        trailing = {
            Icon(Icons.AutoMirrored.Outlined.KeyboardArrowRight, null, Modifier.padding(end = 7.dp).size(18.dp).rotate(turn), tint = LocalFaint.current)
        },
    )
}

/** Favorites: four tiles a row, icons only. */
@Composable
fun FavoritesGrid(context: SidebarContext, favorites: List<RowState>) {
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        favorites.chunked(4).forEach { line ->
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                line.forEach { row ->
                    key(row.rowId) {
                        Box(Modifier.weight(1f)) {
                            Reorderable(context, row, emptyList(), horizontal = true, menu = { EverywhereItem(row, it) }) { modifier ->
                                Box(
                                    Modifier.fillMaxWidth().height(56.dp).glassPress()
                                        .glassPlate(RoundedCornerShape(16.dp), LocalInk.current, if (row.selected) context.theme.pill else Color.Transparent)
                                        .clip(RoundedCornerShape(16.dp))
                                        .clickable { row.tabId?.let(::openSynced) }.then(modifier)
                                        .semantics { contentDescription = row.title },
                                    Alignment.Center,
                                ) { TabGlyph(row.symbol, row.url, row.badge, size = 24.dp, tint = LocalInk.current) }
                            }
                        }
                    }
                }
                repeat(4 - line.size) { Spacer(Modifier.weight(1f)) }
            }
        }
    }
}

@Composable
fun NewTabRow(context: SidebarContext) {
    RowChrome(
        tr("New Tab"), false, context.compact, context.theme,
        Modifier.clickable { Melon.send("drawer.newTab", params("spaceId" to context.spaceId)) },
        color = LocalMuted.current,
        leading = { Icon(Icons.Outlined.Add, null, Modifier.size(20.dp), tint = LocalMuted.current) },
    )
}
