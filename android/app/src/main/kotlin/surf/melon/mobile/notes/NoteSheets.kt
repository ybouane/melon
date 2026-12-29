package surf.melon.mobile.notes

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Cancel
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.DirectionsCar
import androidx.compose.material.icons.outlined.Eco
import androidx.compose.material.icons.outlined.EmojiEmotions
import androidx.compose.material.icons.outlined.FavoriteBorder
import androidx.compose.material.icons.outlined.Flag
import androidx.compose.material.icons.outlined.Inbox
import androidx.compose.material.icons.outlined.Lightbulb
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material.icons.outlined.Restaurant
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.SearchOff
import androidx.compose.material.icons.outlined.Shuffle
import androidx.compose.material.icons.outlined.SportsSoccer
import androidx.compose.material.icons.outlined.WavingHand
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.tools.files.Message
import surf.melon.mobile.tools.files.SearchField
import surf.melon.mobile.tools.files.SheetBar
import surf.melon.mobile.ui.DropdownMenu
import surf.melon.mobile.ui.ModalBottomSheet
import surf.melon.mobile.core.tr
import surf.melon.mobile.core.trn

// Change Icon and Move… (iOS's NotesSheets).

@Serializable
private data class EmojiGroup(val name: String, val symbol: String, val emoji: List<List<String>>)

@Serializable
private data class Catalog(val groups: List<EmojiGroup>, val recent: List<String>)

@Serializable
private data class Typed(val icon: String? = null)

private fun categoryIcon(symbol: String) = when (symbol.removeSuffix(".fill")) {
    "clock" -> Icons.Outlined.Schedule
    "face.smiling" -> Icons.Outlined.EmojiEmotions
    "hand.wave" -> Icons.Outlined.WavingHand
    "leaf" -> Icons.Outlined.Eco
    "fork.knife" -> Icons.Outlined.Restaurant
    "car" -> Icons.Outlined.DirectionsCar
    "soccerball" -> Icons.Outlined.SportsSoccer
    "lightbulb" -> Icons.Outlined.Lightbulb
    "heart" -> Icons.Outlined.FavoriteBorder
    else -> Icons.Outlined.Flag
}

/** Every emoji by name or category (recent picks first), a random one, or none. Typing an emoji picks it too. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NoteIconPicker(current: String?, pick: (String?) -> Unit, dismiss: () -> Unit) {
    var catalog by remember { mutableStateOf<Catalog?>(null) }
    var query by remember { mutableStateOf("") }
    var hits by remember { mutableStateOf<List<String>>(emptyList()) }
    var menu by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val grid = rememberLazyGridState()

    fun choose(emoji: String) {
        Melon.send("notes.emojiPicked", params("emoji" to emoji))
        pick(emoji)
        dismiss()
    }
    LaunchedEffect(Unit) { catalog = Melon.call<Catalog>("notes.emoji") }
    LaunchedEffect(query) {
        if (query.isEmpty()) return@LaunchedEffect
        // An emoji typed from the keyboard picks it.
        Melon.call<Typed>("notes.typedIcon", params("query" to query)).icon?.let { choose(it); return@LaunchedEffect }
        hits = Melon.call<List<String>>("notes.emojiSearch", params("query" to query))
    }

    val sheet = rememberModalBottomSheetState()
    ModalBottomSheet(dismiss, Modifier.statusBarsPadding(), sheetState = sheet, containerColor = MaterialTheme.colorScheme.surface) {
        SheetBar(tr("Change Icon"), dismiss) {
            Box {
                IconButton({ menu = true }) { Icon(Icons.Outlined.MoreVert, tr("More")) }
                DropdownMenu(menu, { menu = false }) {
                    DropdownMenuItem({ Text(tr("Random Emoji")) }, leadingIcon = { Icon(Icons.Outlined.Shuffle, null) }, onClick = {
                        menu = false
                        catalog?.groups?.randomOrNull()?.emoji?.randomOrNull()?.firstOrNull()?.let(::choose)
                    })
                    if (current != null) DropdownMenuItem(
                        { Text(tr("Remove Icon"), color = MaterialTheme.colorScheme.error) }, onClick = { menu = false; pick(null); dismiss() },
                        leadingIcon = { Icon(Icons.Outlined.Cancel, null, tint = MaterialTheme.colorScheme.error) },
                    )
                }
            }
        }
        // Searching takes the whole height, as on the iPhone: at half height the keyboard would cover the results.
        Box(Modifier.onFocusChanged { if (it.hasFocus) scope.launch { sheet.expand() } }) { SearchField(query, tr("Search emoji")) { query = it } }
        val shown = catalog
        // Full height from the start: a sheet that opens short and grows would stay at its full height, not half.
        if (shown == null) {
            Box(Modifier.fillMaxSize())
            return@ModalBottomSheet
        }
        val names = remember(shown) { shown.groups.flatMap { it.emoji }.associate { it[0] to it[1] } }
        val searching = query.isNotBlank()
        val sections: List<Pair<String, List<String>>> =
            if (searching) listOf(trn(hits.size, "{count} Match", "{count} Matches") to hits)
            else (if (shown.recent.isEmpty()) emptyList() else listOf(tr("Recent") to shown.recent)) +
                shown.groups.map { g -> g.name to g.emoji.map { it[0] } }
        if (!searching) {
            val tabs = (if (shown.recent.isEmpty()) emptyList() else listOf(tr("Recent") to "clock")) + shown.groups.map { it.name to it.symbol }
            Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp)) {
                tabs.forEachIndexed { i, (name, symbol) ->
                    IconButton(
                        { scope.launch { grid.animateScrollToItem(sections.take(i).sumOf { it.second.size + 1 }) } },
                        Modifier.weight(1f),
                    ) { Icon(categoryIcon(symbol), name, Modifier.size(20.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant) }
                }
            }
            HorizontalDivider()
        }
        if (searching && hits.isEmpty()) {
            Box(Modifier.fillMaxSize().imePadding()) { Message(Icons.Outlined.SearchOff, tr("No Results for “{query}”", "query" to query), tr("Check the spelling or try a new search.")) }
        } else {
            LazyVerticalGrid(
                GridCells.Adaptive(48.dp), Modifier.fillMaxSize().imePadding(), grid,
                contentPadding = PaddingValues(start = 12.dp, end = 12.dp, bottom = 12.dp),
                horizontalArrangement = Arrangement.spacedBy(4.dp), verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                for ((title, emoji) in sections) {
                    item(key = title, span = { GridItemSpan(maxLineSpan) }) {
                        Text(
                            title, Modifier.padding(vertical = 8.dp), style = MaterialTheme.typography.labelLarge,
                            fontWeight = FontWeight.SemiBold, color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    items(emoji, key = { "$title $it" }) { e ->
                        Box(
                            Modifier.heightIn(min = 48.dp).clip(RoundedCornerShape(10.dp))
                                .background(if (e == current) MaterialTheme.colorScheme.primary.copy(alpha = 0.18f) else Color.Transparent)
                                .clickable { choose(e) }
                                .semantics { contentDescription = names[e] ?: e; selected = e == current },
                            contentAlignment = Alignment.Center,
                        ) { Text(e, fontSize = 28.sp) }
                    }
                }
            }
        }
    }
}

@Serializable
private data class MoveTarget(val id: String, val title: String, val icon: String? = null, val depth: Int, val current: Boolean)

@Serializable
private data class MoveTargets(val title: String, val top: Boolean, val rows: List<MoveTarget>)

/** Move…: the Space's folders (outside the node's own subtree) and the top level. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NoteMoveSheet(id: String, tint: Color, dismiss: () -> Unit) {
    var targets by remember { mutableStateOf<MoveTargets?>(null) }
    LaunchedEffect(id) { targets = Melon.call<MoveTargets>("notes.moveTargets", params("id" to id)) }
    fun move(parent: String?) {
        Melon.send("notes.move", params("id" to id, "parentId" to parent))
        dismiss()
    }
    ModalBottomSheet(dismiss, Modifier.statusBarsPadding(), sheetState = rememberModalBottomSheetState()) {
        val t = targets
        SheetBar(t?.title ?: tr("Move"), dismiss)
        if (t == null) {
            Box(Modifier.fillMaxSize())
            return@ModalBottomSheet
        }
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = 32.dp)) {
            item { MoveRow(tr("Top Level"), 0, t.top, { Icon(Icons.Outlined.Inbox, null, tint = tint) }) { move(null) } }
            items(t.rows, key = { it.id }) { row ->
                MoveRow(row.title, row.depth, row.current, { NoteGlyph(row.icon, isFolder = true, expanded = false, tint = tint) }) { move(row.id) }
            }
        }
    }
}

@Composable
private fun MoveRow(title: String, depth: Int, selected: Boolean, glyph: @Composable () -> Unit, pick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().clickable(onClick = pick).heightIn(min = 52.dp).padding(start = (24 + depth * 18).dp, end = 24.dp)
            .semantics(mergeDescendants = true) { if (selected) contentDescription = tr("{title}, current location", "title" to title) },
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(Modifier.width(28.dp), contentAlignment = Alignment.Center) { glyph() }
        Column(Modifier.weight(1f)) { Text(title) }
        if (selected) Icon(Icons.Outlined.Check, null, tint = MaterialTheme.colorScheme.primary)
    }
}
