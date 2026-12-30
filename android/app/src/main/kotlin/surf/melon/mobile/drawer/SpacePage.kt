package surf.melon.mobile.drawer

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.AccountCircle
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.DisabledByDefault
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.EditNote
import androidx.compose.material.icons.outlined.History
import androidx.compose.material.icons.outlined.MarkEmailUnread
import androidx.compose.material.icons.outlined.MoreHoriz
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.StarBorder
import androidx.compose.material.icons.outlined.Terminal
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlin.math.roundToInt
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import surf.melon.mobile.core.AppState
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.ThemeState
import surf.melon.mobile.core.params
import surf.melon.mobile.tablet.wheelStopsAtTheTop
import surf.melon.mobile.ui.DropdownMenu
import surf.melon.mobile.ui.MelonTheme
import surf.melon.mobile.ui.accentColor
import surf.melon.mobile.ui.faint
import surf.melon.mobile.ui.glassPlate
import surf.melon.mobile.ui.glassPress
import surf.melon.mobile.ui.ink
import surf.melon.mobile.ui.muted
import surf.melon.mobile.ui.pill
import surf.melon.mobile.ui.text
import surf.melon.mobile.core.tr

/** Text and controls over a Space's surface: its ink, and a Material scheme to match for menus. */
@Composable
fun SpaceInk(theme: ThemeState, content: @Composable () -> Unit) {
    MelonTheme(dark = !theme.inkIsDark) {
        CompositionLocalProvider(
            LocalInk provides theme.ink, LocalMuted provides theme.muted, LocalFaint provides theme.faint,
            LocalContentColor provides theme.text, content = content,
        )
    }
}

/**
 * One Space's page: This Phone and Private as a carousel of cards, a synced Space as its sidebar's rows. [sidebar] is the
 * tablet's flat look (rows everywhere). Nothing here assumes the drawer around it.
 */
@Composable
fun SpacePage(app: AppState, spaceId: String, modifier: Modifier = Modifier, sidebar: Boolean = false) {
    val page = Melon.topic<PageState>("drawer.page", params("spaceId" to spaceId))
    val theme = app.themeOf(spaceId)
    SpaceInk(theme) {
        Box(modifier.fillMaxSize()) {
            if (page == null) return@Box
            // Fold choices of folders and Spaces that are gone, and pictures of closed tabs.
            val folderIds = page.pinnedRows.mapNotNull { it.folderId }
            LaunchedEffect(spaceId, folderIds) { Melon.send("drawer.prune", params("spaceId" to spaceId)) }
            when {
                page.kind == "synced" -> SyncedPage(page, theme, sidebar)
                sidebar -> LocalRowsPage(page, theme)
                else -> CarouselPage(page, theme)
            }
        }
    }
}

// Header

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SpaceHeader(page: PageState, modifier: Modifier = Modifier) {
    Row(modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        Column(
            Modifier.weight(1f)
                .then(
                    if (!page.hasSettings) Modifier else Modifier.clip(RoundedCornerShape(10.dp)).clickable(onClickLabel = tr("Opens Space Settings")) {
                        openSheet("spaceSettings", page.id)
                    },
                )
                .semantics(mergeDescendants = true) { heading() },
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(page.name, fontSize = 22.sp, lineHeight = 28.sp, fontWeight = FontWeight.Bold, maxLines = 2, overflow = TextOverflow.Ellipsis)
            // One line when it fits; a long computer name or status moves to its own line instead of being cut.
            FlowRow(
                Modifier.semantics { page.status?.let { contentDescription = "${page.subtitle}, ${it.accessibility}" } },
                horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(2.dp),
                itemVerticalAlignment = Alignment.CenterVertically,
            ) {
                Text(page.subtitle, fontSize = 12.sp, maxLines = 2, overflow = TextOverflow.Ellipsis, color = LocalMuted.current)
                page.status?.let { status ->
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        ConnectionDot(status.kind, LocalMuted.current.copy(alpha = 0.45f))
                        Text(status.short, fontSize = 12.sp, maxLines = 1, color = LocalMuted.current)
                        status.route?.let { Text(it, fontSize = 12.sp, maxLines = 1, color = LocalFaint.current) }
                    }
                }
            }
        }
        SpaceMenu(page)
    }
}

/** The Space's ••• menu: quick actions only. */
@Composable
fun SpaceMenu(page: PageState, flat: Boolean = false) {
    var open by remember { mutableStateOf(false) }
    fun item(run: () -> Unit): () -> Unit = { open = false; run() }
    fun send(name: String, vararg pairs: Pair<String, Any?>) = Melon.send(name, params(*pairs))
    Box {
        Box(
            Modifier.size(if (flat) 36.dp else 48.dp)
                .then(if (flat) Modifier else Modifier.glassPress(1.12f).glassPlate(CircleShape, LocalInk.current)).clip(CircleShape)
                .clickable { open = true }.semantics { contentDescription = tr("{name} options", "name" to page.name) },
            Alignment.Center,
        ) { Icon(Icons.Outlined.MoreHoriz, null, tint = if (flat) LocalMuted.current else LocalInk.current) }
        DropdownMenu(open, { open = false }, Modifier.widthIn(min = 240.dp)) {
            MenuItem(tr("New Tab"), Icons.Outlined.Add, onClick = item { send("drawer.newTab", "spaceId" to page.id) })
            if (page.hasTools) {
                MenuItem(tr("New Terminal"), Icons.Outlined.Terminal, onClick = item { send("drawer.newTool", "spaceId" to page.id, "tool" to "terminal") })
                MenuItem(tr("New Agent Session"), Icons.Outlined.AutoAwesome, onClick = item { send("drawer.newTool", "spaceId" to page.id, "tool" to "agents") })
            }
            if (page.hasNotes) MenuItem(tr("Notes"), Icons.Outlined.EditNote, onClick = item { send("drawer.notes", "spaceId" to page.id) })
            page.connectTitle?.let { MenuItem(it, Icons.Outlined.Refresh, onClick = item { send("drawer.reconnect", "spaceId" to page.id) }) }
            HorizontalDivider()
            MenuItem(
                if (page.privateActive) tr("Close Private Browsing") else tr("Private Browsing"), Icons.Outlined.VisibilityOff,
                onClick = item { send("drawer.private", "on" to !page.privateActive) },
            )
            HorizontalDivider()
            MenuItem(tr("History"), Icons.Outlined.History, onClick = item { openSheet("history") })
            MenuItem(tr("Favorites"), Icons.Outlined.StarBorder, onClick = item { openSheet("favorites") })
            MenuItem(tr("Downloads"), Icons.Outlined.Download, onClick = item { openSheet("downloads") })
            MenuItem(tr("Archive"), Icons.Outlined.Archive, onClick = item { openSheet("archive") })
            if (page.canCloseAll) {
                HorizontalDivider()
                MenuItem(tr("Close All Tabs"), Icons.Outlined.DisabledByDefault, destructive = true, onClick = item { send("drawer.closeAll") })
            }
            HorizontalDivider()
            if (page.hasSettings) MenuItem(tr("Space Settings…"), Icons.Outlined.Tune, onClick = item { openSheet("spaceSettings", page.id) })
            page.signIn?.let {
                MenuItem(
                    it, if (it == tr("Sign In to Melon")) Icons.Outlined.AccountCircle else Icons.Outlined.MarkEmailUnread,
                    onClick = item { openSheet("account") },
                )
            }
            MenuItem(tr("Settings…"), Icons.Outlined.Settings, onClick = item { openSheet("settings") })
        }
    }
}

private fun openSheet(kind: String, arg: String? = null) = Melon.send("app.sheet", params("kind" to kind, "arg" to arg))

// This Phone and Private: the carousel

@Composable
private fun CarouselPage(page: PageState, theme: ThemeState) {
    val isPrivate = page.kind == "private"
    Column(Modifier.fillMaxSize()) {
        Column(
            Modifier.padding(start = 16.dp, end = 16.dp, top = 22.dp, bottom = 6.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            SpaceHeader(page)
            Row(Modifier.fillMaxWidth().padding(horizontal = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(
                    if (page.tabs.isEmpty()) tr("TABS") else tr("TABS · {size}", "size" to page.tabs.size),
                    Modifier.weight(1f).semantics { heading() },
                    fontSize = 11.sp, fontWeight = FontWeight.SemiBold, letterSpacing = 0.6.sp, color = LocalMuted.current,
                )
                if (page.showsArchive) {
                    Row(
                        Modifier.heightIn(min = 36.dp).clip(CircleShape).clickable { openSheet("archive") }.padding(horizontal = 10.dp),
                        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Icon(Icons.Outlined.Archive, null, Modifier.size(17.dp), tint = LocalMuted.current)
                        Text(tr("Archive"), fontSize = 15.sp, color = LocalMuted.current)
                    }
                    Spacer(Modifier.width(6.dp))
                }
                Row(
                    Modifier.heightIn(min = 38.dp).glassPress().glassPlate(CircleShape, LocalInk.current).clip(CircleShape)
                        .clickable { Melon.send("drawer.newTab", params("spaceId" to page.id)) }.padding(horizontal = 14.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Icon(Icons.Outlined.Add, null, Modifier.size(18.dp))
                    Text(tr("New Tab"), fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                }
            }
        }
        TabCarousel(page, theme, Modifier.weight(1f)) {
            if (isPrivate) {
                PrivateNote(Modifier.padding(horizontal = 6.dp).padding(bottom = 16.dp))
            } else if (page.pinned.isNotEmpty()) {
                PinnedChips(page, theme)
                Spacer(Modifier.height(16.dp))
            }
        }
    }
}

@Composable
private fun PrivateNote(modifier: Modifier = Modifier) {
    Row(modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(
            tr("Not saved, synced or added to history. Closing Private Browsing clears its cookies and website data."),
            Modifier.weight(1f), fontSize = 13.sp, lineHeight = 18.sp, color = LocalMuted.current,
        )
        Box(
            Modifier.heightIn(min = 38.dp).glassPress().glassPlate(CircleShape, LocalInk.current).clip(CircleShape)
                .clickable { Melon.send("drawer.private", params("on" to false)) }.padding(horizontal = 14.dp)
                .semantics { contentDescription = tr("Close Private Browsing") },
            Alignment.Center,
        ) { Text(tr("Close All"), fontSize = 15.sp, fontWeight = FontWeight.SemiBold, color = MaterialTheme.colorScheme.error) }
    }
}

/** Pinned phone tabs as one row of chips above the carousel. */
@Composable
private fun PinnedChips(page: PageState, theme: ThemeState) {
    Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        page.pinned.forEach { tab ->
            var menu by remember(tab.id) { mutableStateOf(false) }
            Box {
                Row(
                    Modifier.heightIn(min = 40.dp).glassPress()
                        .glassPlate(CircleShape, LocalInk.current, if (tab.selected) theme.accentColor.copy(alpha = 0.4f) else Color.Transparent).clip(CircleShape)
                        .combinedClickable(
                            onLongClick = { haptic("tap"); menu = true },
                            onClick = { Melon.send("drawer.open", params("kind" to "phone", "id" to tab.id)) },
                        )
                        .padding(horizontal = 12.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(Icons.Outlined.PushPin, tr("Pinned"), Modifier.size(13.dp), tint = LocalMuted.current)
                    SiteIcon(tab.url, 18.dp, LocalMuted.current)
                    Text(tab.title, Modifier.widthIn(max = 160.dp), fontSize = 15.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                DropdownMenu(menu, { menu = false }) {
                    PhoneTabMenu(tab, "phone", page.moveTargets, { menu = false }) {
                        Melon.send("drawer.close", params("kind" to "phone", "id" to tab.id))
                    }
                }
            }
        }
    }
}

// This Tablet and Private: flat rows

@Composable
private fun LocalRowsPage(page: PageState, theme: ThemeState) {
    val isPrivate = page.kind == "private"
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 10.dp).padding(bottom = 24.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        SidebarHeader(page)
        if (page.pinned.isNotEmpty()) {
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                SectionTitle(tr("Pinned"))
                page.pinned.forEach { LocalRow(page, it, theme) }
            }
        }
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            SectionTitle(tr("Tabs"))
            RowChrome(
                tr("New Tab"), false, true, theme, Modifier.clickable { Melon.send("drawer.newTab", params("spaceId" to page.id)) },
                color = LocalMuted.current, leading = { Icon(Icons.Outlined.Add, null, Modifier.size(20.dp), tint = LocalMuted.current) },
            )
            page.tabs.forEach { LocalRow(page, it, theme) }
        }
        if (isPrivate) {
            PrivateNote(Modifier.padding(horizontal = 10.dp))
        } else if (page.showsArchive) {
            Row(
                Modifier.padding(horizontal = 4.dp).heightIn(min = 36.dp).clip(CircleShape).clickable { openSheet("archive") }.padding(horizontal = 6.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(Icons.Outlined.Archive, null, Modifier.size(17.dp), tint = LocalMuted.current)
                Text(tr("Archive"), fontSize = 14.sp, color = LocalMuted.current)
            }
        }
    }
}

@Composable
private fun LocalRow(page: PageState, tab: CardState, theme: ThemeState) {
    var menu by remember(tab.id) { mutableStateOf(false) }
    val kind = page.kind
    fun close() = Melon.send("drawer.close", params("kind" to kind, "id" to tab.id))
    Box {
        RowChrome(
            tab.title, tab.selected, true, theme,
            Modifier.combinedClickable(
                onLongClick = { haptic("tap"); menu = true },
                onClick = { Melon.send("drawer.open", params("kind" to kind, "id" to tab.id)) },
            ),
            leading = { SiteIcon(tab.url, 18.dp, LocalMuted.current, network = kind != "private") },
            trailing = { CloseButton(::close) },
        )
        DropdownMenu(menu, { menu = false }) { PhoneTabMenu(tab, kind, page.moveTargets, { menu = false }, ::close) }
    }
}

/** The Space's name over its tabs in the tablet sidebar: icon, name, connection dot, menu. */
@Composable
private fun SidebarHeader(page: PageState) {
    Row(Modifier.fillMaxWidth().heightIn(min = 40.dp).padding(horizontal = 10.dp), verticalAlignment = Alignment.CenterVertically) {
        Row(
            Modifier.weight(1f)
                .then(if (page.hasSettings) Modifier.clip(RoundedCornerShape(10.dp)).clickable { openSheet("spaceSettings", page.id) } else Modifier)
                .semantics(mergeDescendants = true) { heading() },
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            SpaceChipIcon(page.kind, page.icon, page.image, page.name, 16.dp)
            Text(page.name, Modifier.weight(1f, fill = false), fontSize = 15.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            page.status?.let { ConnectionDot(it.kind, LocalMuted.current.copy(alpha = 0.45f)) }
        }
        SpaceMenu(page, flat = true)
    }
}

// A synced Space

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SyncedPage(page: PageState, theme: ThemeState, sidebar: Boolean) {
    val scope = rememberCoroutineScope()
    val reorder = remember(page.id) { ReorderState(scope) }
    val context = SidebarContext(page.id, theme, sidebar, reorder)
    val scroll = rememberScrollState()
    var refreshing by remember { mutableStateOf(false) }
    var origin by remember { mutableStateOf(Offset.Zero) }
    var height by remember { mutableIntStateOf(0) }
    val density = LocalDensity.current

    // Near the top or bottom edge, a dragged row scrolls the list along.
    LaunchedEffect(reorder.dragged) {
        val edge = with(density) { 56.dp.toPx() }
        val speed = with(density) { 9.dp.toPx() }
        while (reorder.dragged != null) {
            val y = reorder.pointer.y - origin.y
            val delta = if (y < edge) -speed else if (y > height - edge) speed else 0f
            if (delta != 0f && scroll.scrollBy(delta) != 0f) reorder.look()
            delay(16)
        }
    }

    Box(
        Modifier.fillMaxSize().onGloballyPositioned {
            origin = it.positionInWindow()
            height = it.size.height
        },
    ) {
        PullToRefreshBox(
            refreshing,
            onRefresh = {
                refreshing = true
                scope.launch {
                    runCatching { Melon.callRaw("drawer.refresh") }
                    refreshing = false
                }
            },
            modifier = Modifier.fillMaxSize(),
        ) {
            Column(
                Modifier.fillMaxSize().wheelStopsAtTheTop().verticalScroll(scroll).padding(horizontal = if (sidebar) 10.dp else 16.dp).padding(bottom = 24.dp),
                verticalArrangement = Arrangement.spacedBy(if (sidebar) 10.dp else 18.dp),
            ) {
                if (sidebar) SidebarHeader(page) else SpaceHeader(page, Modifier.padding(top = 22.dp))
                if (page.favorites.isNotEmpty()) FavoritesGrid(context, page.favorites)
                if (page.pinnedRows.isNotEmpty()) {
                    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        SectionTitle(tr("Pinned"))
                        SyncedRows(context, page.pinnedRows)
                    }
                }
                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    SectionTitle(tr("Tabs"))
                    SyncedRows(context, page.rows)
                    NewTabRow(context)
                }
            }
        }
        // The picked row, following the finger.
        reorder.dragged?.let { entry ->
            val at = reorder.pointer - reorder.grab - origin
            val pad = with(density) { 6.dp.roundToPx() }
            Box(
                Modifier.offset { IntOffset(at.x.roundToInt() - pad, at.y.roundToInt() - pad) }
                    .width(with(density) { reorder.size.width.toDp() } + 12.dp)
                    .height(with(density) { reorder.size.height.toDp() } + 12.dp)
                    .shadow(10.dp, RoundedCornerShape(14.dp))
                    .clip(RoundedCornerShape(14.dp))
                    .background(MaterialTheme.colorScheme.surfaceContainerHigh)
                    .padding(6.dp),
            ) { entry.preview() }
        }
    }
}
