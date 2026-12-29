package surf.melon.mobile.tools.files

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.UnfoldMore
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.serialization.Serializable
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.ui.DropdownMenu
import surf.melon.mobile.ui.OutlinedTextField
import surf.melon.mobile.ui.glassPlate
import surf.melon.mobile.core.tr

// Searching inside files (iOS's ContentSearchView): the filters and the matching lines, in the folder's list.

@Serializable
data class GrepState(
    val summary: String,
    val files: List<GrepFile>,
    val types: List<GrepType>,
    val caseSensitive: Boolean,
    val word: Boolean,
    val regex: Boolean,
    val ignored: Boolean,
    val include: String,
    val exclude: String,
)

@Serializable
data class GrepFile(val path: String, val name: String, val inside: String, val count: Int, val closed: Boolean, val matches: List<GrepMatch>)

@Serializable
data class GrepMatch(val line: Int, val column: Int, val text: String, val ranges: List<List<Int>>)

@Serializable
data class GrepType(val ext: String, val count: Int, val on: Boolean)

/** Under the search field: the names of files, or what is in them. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SearchScopes(inFiles: Boolean, pick: (Boolean) -> Unit) {
    SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth().padding(horizontal = 16.dp)) {
        listOf(tr("Names"), tr("In Files")).forEachIndexed { i, label ->
            SegmentedButton(
                selected = inFiles == (i == 1), onClick = { pick(i == 1) },
                shape = SegmentedButtonDefaults.itemShape(i, 2), icon = {},
            ) { Text(label) }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
fun LazyListScope.contentSearch(
    tabId: String, state: GrepState, folders: Boolean, toggleFolders: () -> Unit, open: (String, Int?) -> Unit,
    copy: (String, String) -> Unit,
) {
    item(key = "filters") { Filters(tabId, state, folders, toggleFolders) }
    state.files.forEach { file ->
        item(key = "file:${file.path}") {
            Row(
                Modifier.fillMaxWidth().clickable { Melon.send("files.grep.fold", params("tabId" to tabId, "path" to file.path)) }
                    .padding(start = 24.dp, end = 32.dp, top = 14.dp, bottom = 6.dp),
                Arrangement.spacedBy(6.dp), Alignment.CenterVertically,
            ) {
                val muted = MaterialTheme.colorScheme.onSurfaceVariant
                Icon(if (file.closed) Icons.Outlined.ChevronRight else Icons.Outlined.ExpandMore, if (file.closed) tr("Show matches") else tr("Hide matches"), Modifier.size(18.dp), tint = muted)
                Text(file.name, fontWeight = FontWeight.SemiBold, maxLines = 1, style = MaterialTheme.typography.bodyMedium)
                Text(file.inside, Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.StartEllipsis, style = MaterialTheme.typography.bodySmall, color = muted)
                Text("${file.count}", style = MaterialTheme.typography.bodySmall, color = muted)
            }
        }
        items(file.matches, key = { "match:${file.path}:${it.line}" }) { match ->
            val first = match.line == file.matches.first().line
            val last = match.line == file.matches.last().line
            GroupRow(if (first) 0 else 1, if (last) (if (first) 1 else 2) else 3, dividerInset = 54) {
                MatchRow(match, { open(file.path, match.line) }, { copy(tr("Line"), match.text) }, { copy(tr("Path"), file.path) })
            }
        }
    }
}

@Composable
private fun Filters(tabId: String, state: GrepState, folders: Boolean, toggleFolders: () -> Unit) {
    fun set(name: String, value: Any) = Melon.send("files.grep.options", params("tabId" to tabId, name to value))
    Column(Modifier.fillMaxWidth()) {
        Row(
            Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 4.dp),
            Arrangement.spacedBy(8.dp), Alignment.CenterVertically,
        ) {
            Chip(state.caseSensitive, tr("Match case"), { set("caseSensitive", !state.caseSensitive) }) { Text(tr("Aa"), fontFamily = FontFamily.Monospace) }
            Chip(state.word, tr("Whole word"), { set("word", !state.word) }) { Text("ab", fontFamily = FontFamily.Monospace) }
            Chip(state.regex, tr("Regular expression"), { set("regex", !state.regex) }) { Text(".*", fontFamily = FontFamily.Monospace) }
            var types by remember { mutableStateOf(false) }
            LaunchedEffect(tabId) { Melon.send("files.grep.types", params("tabId" to tabId)) }
            Box {
                val picked = state.types.filter { it.on }.joinToString(" ") { ".${it.ext}" }
                Chip(picked.isNotEmpty(), tr("File types"), { types = true }) {
                    Text(picked.ifEmpty { tr("All types") })
                    Icon(Icons.Outlined.UnfoldMore, null, Modifier.size(16.dp))
                }
                // Stays open while types are picked.
                DropdownMenu(types, { types = false }) {
                    DropdownMenuItem({ Text(tr("All Types")) }, onClick = { set("type", ""); types = false })
                    state.types.forEach { t ->
                        DropdownMenuItem(
                            { Text(".${t.ext} (${t.count})") }, onClick = { set("type", t.ext) },
                            trailingIcon = { if (t.on) Icon(Icons.Outlined.Check, tr("Picked")) },
                        )
                    }
                }
            }
            Chip(state.include.isNotEmpty() || state.exclude.isNotEmpty() || state.ignored, tr("Folders"), toggleFolders) {
                Text(tr("Folders"))
                Icon(if (folders) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore, null, Modifier.size(16.dp))
            }
        }
        if (folders) {
            Globs(state.include, tr("Only in: src, *.test.ts")) { set("include", it) }
            Globs(state.exclude, tr("Leave out: dist, *.min.js")) { set("exclude", it) }
            Row(Modifier.fillMaxWidth().padding(horizontal = 24.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(tr("Ignored files"), Modifier.weight(1f))
                Switch(state.ignored, { set("ignored", it) }, Modifier.semantics { contentDescription = tr("Ignored files") })
            }
        }
        Text(
            state.summary, Modifier.padding(start = 32.dp, end = 32.dp, top = 4.dp),
            style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

/** A folder or glob filter. The field owns its text: it comes back from Swift late. */
@Composable
private fun Globs(start: String, prompt: String, change: (String) -> Unit) {
    var text by remember { mutableStateOf(start) }
    OutlinedTextField(
        text, { text = it; change(it) }, Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 3.dp), singleLine = true,
        placeholder = { Text(prompt) },
        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false),
    )
}

@Composable
private fun Chip(on: Boolean, label: String, action: () -> Unit, content: @Composable () -> Unit) {
    val accent = MaterialTheme.colorScheme.primary
    Row(
        Modifier.glassPlate(CircleShape, tint = if (on) accent.copy(alpha = 0.3f) else Color.Transparent).clip(CircleShape)
            .clickable(role = Role.Button, onClick = action).semantics { contentDescription = label; selected = on }
            .padding(horizontal = 14.dp, vertical = 7.dp).widthIn(min = 20.dp),
        Arrangement.spacedBy(4.dp, Alignment.CenterHorizontally), Alignment.CenterVertically,
    ) { content() }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun MatchRow(match: GrepMatch, open: () -> Unit, copyLine: () -> Unit, copyPath: () -> Unit) {
    var menu by remember { mutableStateOf(false) }
    Row(
        Modifier.fillMaxWidth().combinedClickable(onClick = open, onLongClick = { menu = true }).padding(horizontal = 12.dp, vertical = 9.dp),
        Arrangement.spacedBy(10.dp),
    ) {
        val mono = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace)
        Text("${match.line}", Modifier.widthIn(min = 32.dp), style = mono, textAlign = TextAlign.End, color = MaterialTheme.colorScheme.outline)
        // A long line is cut around its first match.
        val cut = if (match.column > 1 && match.ranges.firstOrNull()?.firstOrNull() == 0) "…" else ""
        val marked = buildAnnotatedString {
            append(cut + match.text)
            match.ranges.forEach { r ->
                if (r.size == 2 && r[0] >= 0 && r[1] > r[0] && r[1] <= match.text.length) {
                    addStyle(SpanStyle(background = Color(0x59FFCC00), fontWeight = FontWeight.Bold), r[0] + cut.length, r[1] + cut.length)
                }
            }
        }
        Text(marked, Modifier.weight(1f), style = mono, maxLines = 2, overflow = TextOverflow.Ellipsis)
        DropdownMenu(menu, { menu = false }) {
            DropdownMenuItem({ Text(tr("Copy Line")) }, onClick = { menu = false; copyLine() })
            DropdownMenuItem({ Text(tr("Copy Path")) }, onClick = { menu = false; copyPath() })
        }
    }
}
