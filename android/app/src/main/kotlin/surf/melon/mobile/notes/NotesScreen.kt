package surf.melon.mobile.notes

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.SizeTransform
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.CreateNewFolder
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.EditNote
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.FolderOpen
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.Mood
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material.icons.outlined.SearchOff
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material.icons.outlined.Warning
import androidx.compose.material.icons.outlined.WifiOff
import androidx.compose.material3.Button
import androidx.compose.material3.CenterAlignedTopAppBar
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import surf.melon.mobile.core.AppState
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.tools.SpacesButton
import surf.melon.mobile.tools.files.ConfirmDialog
import surf.melon.mobile.tools.files.GroupRow
import surf.melon.mobile.tools.files.InputDialog
import surf.melon.mobile.tools.files.Message
import surf.melon.mobile.tools.files.SearchField
import surf.melon.mobile.tools.files.SwipeAction
import surf.melon.mobile.tools.files.SwipeRow
import surf.melon.mobile.tools.files.groupedBackground
import surf.melon.mobile.tools.files.swipeRed
import surf.melon.mobile.ui.DropdownMenu
import surf.melon.mobile.ui.GlassTopBar
import surf.melon.mobile.ui.argb
import surf.melon.mobile.ui.glassPlate
import surf.melon.mobile.core.tr

// A synced Space's notes (iOS's NotesScreen and NoteScreen): the tree of folders and notes, and a note as a page.

@Serializable
private data class NoteRow(
    val id: String, val title: String, val rawTitle: String, val icon: String? = null, val isFolder: Boolean,
    val parentId: String? = null, val depth: Int, val subtitle: String? = null, val deleteWarning: String,
)

@Serializable
private data class NotesState(
    val available: Boolean, val rows: List<NoteRow>, val results: List<NoteRow>, val footnote: String? = null, val footnoteSymbol: String,
)

@Serializable
private data class NoteState(val exists: Boolean, val title: String, val icon: String? = null, val parentId: String? = null, val accentHex: String? = null)

@Serializable
private data class Created(val id: String, val title: String)

@Serializable
private data class Initial(val id: String? = null)

/** A row of the tree as shown: a node, or "Empty folder" under an open folder with nothing in it. */
private class Shown(val node: NoteRow?, val depth: Int, val key: String)

/** A node's emoji, or the default folder or page glyph in the Space's accent. */
@Composable
fun NoteGlyph(icon: String?, isFolder: Boolean, expanded: Boolean, tint: Color) {
    Box(Modifier.size(28.dp), contentAlignment = Alignment.Center) {
        if (icon != null) Text(icon, fontSize = 20.sp)
        else Icon(if (!isFolder) Icons.Outlined.Description else if (expanded) Icons.Outlined.FolderOpen else Icons.Outlined.Folder, null, Modifier.size(22.dp), tint = tint)
    }
}

@Composable
private fun accent(app: AppState, spaceId: String): Color = argb((app.space(spaceId)?.theme ?: app.theme).accent)

/** [tabId] is the desktop's Notes tab being shown, whose note opens over the list. */
@Composable
fun NotesScreen(app: AppState, spaceId: String, tabId: String? = null) {
    val state = Melon.topic<NotesState>("notes", params("spaceId" to spaceId, "query" to ""))
    var openNote by rememberSaveable(spaceId) { mutableStateOf<String?>(null) }
    var openedInitial by rememberSaveable(spaceId, tabId) { mutableStateOf(false) }

    DisposableEffect(spaceId) {
        Melon.send("notes.visible", params("on" to true))
        onDispose { Melon.send("notes.visible", params("on" to false)) }
    }
    // The note the tab shows on the desktop, as soon as the notes have arrived (they may still be syncing).
    LaunchedEffect(tabId, state?.rows?.size) {
        if (tabId == null || openedInitial) return@LaunchedEffect
        val id = Melon.call<Initial>("notes.initial", params("tabId" to tabId)).id ?: return@LaunchedEffect
        if (state?.rows?.any { it.id == id } == true) {
            openedInitial = true
            openNote = id
        }
    }

    if (state?.available == false) {
        Frame("", navigation = { SpacesButton() }) {
            Message(Icons.Outlined.Description, tr("Notes Unavailable"), tr("This Space isn't synced to this phone anymore."), actionTitle = tr("Open Spaces")) {
                Melon.send("app.drawer", params("on" to true))
            }
        }
        return
    }
    val open = openNote
    if (open != null) {
        BackHandler { openNote = null }
        androidx.compose.runtime.key(open) { NoteScreen(app, spaceId, open) { openNote = null } }
        return
    }
    NotesHome(app, spaceId) { openNote = it }
}

@Composable
private fun Frame(
    title: String, navigation: @Composable () -> Unit, actions: @Composable () -> Unit = {}, background: Color = groupedBackground(),
    content: @Composable () -> Unit,
) {
    Scaffold(
        containerColor = background,
        topBar = {
            GlassTopBar(background, navigation, { actions() }) { Text(title, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.titleMedium) }
        },
    ) { padding ->
        Box(Modifier.padding(padding).consumeWindowInsets(padding).fillMaxSize().imePadding()) { content() }
    }
}

@Composable
private fun NotesHome(app: AppState, spaceId: String, open: (String) -> Unit) {
    val tint = accent(app, spaceId)
    val scope = rememberCoroutineScope()
    var query by rememberSaveable(spaceId) { mutableStateOf("") }
    var expanded by rememberSaveable(spaceId) { mutableStateOf(listOf<String>()) }
    var adding by remember { mutableStateOf(false) }
    var renaming by remember { mutableStateOf<Pair<NoteRow?, Created?>?>(null) }
    var iconFor by remember { mutableStateOf<NoteRow?>(null) }
    var moving by remember { mutableStateOf<String?>(null) }
    var deleting by remember { mutableStateOf<NoteRow?>(null) }
    // The tree and what the search found, in one topic.
    val state = Melon.topic<NotesState>("notes", params("spaceId" to spaceId, "query" to query))
    var last by remember { mutableStateOf<NotesState?>(null) }
    if (state != null) last = state
    val s = state ?: last
    val list = rememberLazyListState()

    fun expand(folder: String?) { if (folder != null && folder !in expanded) expanded = expanded + folder }
    fun newNote(folder: String?) {
        scope.launch {
            val note = Melon.call<Created>("notes.create", params("spaceId" to spaceId, "parentId" to folder))
            expand(folder)
            query = ""
            open(note.id)
        }
    }
    fun newFolder(parent: String?) {
        scope.launch {
            val folder = Melon.call<Created>("notes.createFolder", params("spaceId" to spaceId, "parentId" to parent))
            expand(parent)
            renaming = null to folder
        }
    }

    Frame(
        tr("Notes"), navigation = { SpacesButton() },
        actions = {
            Box {
                IconButton({ adding = true }) { Icon(Icons.Outlined.Add, tr("Add")) }
                DropdownMenu(adding, { adding = false }) {
                    DropdownMenuItem({ Text(tr("New Note")) }, leadingIcon = { Icon(Icons.Outlined.EditNote, null) }, onClick = { adding = false; newNote(null) })
                    DropdownMenuItem({ Text(tr("New Folder")) }, leadingIcon = { Icon(Icons.Outlined.CreateNewFolder, null) }, onClick = { adding = false; newFolder(null) })
                }
            }
        },
    ) {
        if (s == null) return@Frame
        val shown = if (query.isEmpty()) visible(s.rows, expanded.toSet()) else s.results.map { Shown(it, 0, it.id) }
        Column(Modifier.fillMaxSize()) {
            SearchField(query, tr("Search notes")) { query = it }
            Box(Modifier.weight(1f).fillMaxWidth()) {
                LazyColumn(Modifier.fillMaxSize(), list, contentPadding = PaddingValues(top = 8.dp, bottom = 24.dp)) {
                    itemsIndexed(shown, key = { _, r -> r.key }) { i, row ->
                        GroupRow(i, shown.size, dividerInset = 56) {
                            val node = row.node
                            if (node == null) Text(
                                tr("Empty folder"), Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surface)
                                    .padding(start = (56 + row.depth * 20).dp, top = 14.dp, bottom = 14.dp, end = 16.dp),
                                style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            else TreeRow(
                                node, row.depth, expanded = node.id in expanded, tint = tint,
                                open = {
                                    if (!node.isFolder) open(node.id)
                                    else expanded = if (node.id in expanded) expanded - node.id else expanded + node.id
                                },
                                newNote = { newNote(node.id) }, newFolder = { newFolder(node.id) },
                                rename = { renaming = node to null }, changeIcon = { iconFor = node }, move = { moving = node.id },
                                delete = { deleting = node },
                            )
                        }
                    }
                }
                if (s.rows.isEmpty()) {
                    Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
                        Box(Modifier.weight(1f, fill = false)) { Message(Icons.Outlined.Description, tr("No Notes"), tr("Notes sync to your Macs and phones, end-to-end encrypted.")) }
                        Button({ newNote(null) }) { Text(tr("New Note")) }
                        Box(Modifier.weight(1f))
                    }
                } else if (query.isNotEmpty() && s.results.isEmpty()) {
                    Message(Icons.Outlined.SearchOff, tr("No Results for “{query}”", "query" to query), tr("Check the spelling or try a new search."))
                }
            }
            s.footnote?.let { Footnote(it, s.footnoteSymbol) }
        }
    }

    renaming?.let { (row, created) ->
        val folder = row?.isFolder ?: true
        val id = row?.id ?: created!!.id
        InputDialog(
            if (folder) tr("Rename Folder") else tr("Rename Note"), row?.rawTitle ?: created!!.title, tr("Title"), tr("Rename"), capitalize = true,
            onDismiss = { renaming = null },
        ) { Melon.send("notes.rename", params("id" to id, "title" to it)) }
    }
    deleting?.let { row ->
        ConfirmDialog(tr("Delete “{title}”?", "title" to row.title), row.deleteWarning, if (row.isFolder) tr("Delete Folder") else tr("Delete Note"), onDismiss = { deleting = null }) {
            Melon.send("notes.delete", params("id" to row.id))
        }
    }
    iconFor?.let { row -> NoteIconPicker(row.icon, pick = { Melon.send("notes.setIcon", params("id" to row.id, "icon" to it)) }) { iconFor = null } }
    moving?.let { id -> NoteMoveSheet(id, tint) { moving = null } }
}

/** The rows of the open folders: [rows] is the whole tree, a folder's rows following it. */
private fun visible(rows: List<NoteRow>, expanded: Set<String>): List<Shown> {
    val out = ArrayList<Shown>()
    var closed = Int.MAX_VALUE
    rows.forEachIndexed { i, row ->
        if (row.depth > closed) return@forEachIndexed
        closed = Int.MAX_VALUE
        out.add(Shown(row, row.depth, row.id))
        if (!row.isFolder) return@forEachIndexed
        if (row.id !in expanded) closed = row.depth
        else if ((rows.getOrNull(i + 1)?.depth ?: 0) <= row.depth) out.add(Shown(null, row.depth + 1, "empty ${row.id}"))
    }
    return out
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun TreeRow(
    node: NoteRow, depth: Int, expanded: Boolean, tint: Color, open: () -> Unit, newNote: () -> Unit, newFolder: () -> Unit,
    rename: () -> Unit, changeIcon: () -> Unit, move: () -> Unit, delete: () -> Unit,
) {
    val scheme = MaterialTheme.colorScheme
    var menu by remember { mutableStateOf(false) }
    SwipeRow(trailing = SwipeAction(tr("Delete"), Icons.Outlined.Delete, swipeRed, delete), fullSwipe = false) {
        Box(Modifier.background(scheme.surface)) {
            Row(
                Modifier.fillMaxWidth()
                    .combinedClickable(
                        onClickLabel = if (!node.isFolder) tr("Open the note") else if (expanded) tr("Collapse the folder") else tr("Expand the folder"),
                        onClick = open, onLongClick = { menu = true },
                    )
                    .heightIn(min = 52.dp).padding(start = (16 + depth * 20).dp, end = 16.dp, top = 8.dp, bottom = 8.dp)
                    .semantics(mergeDescendants = true) { contentDescription = "${node.title}, ${if (node.isFolder) "folder" else "note"}" },
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                NoteGlyph(node.icon, node.isFolder, expanded, tint)
                Column(Modifier.weight(1f)) {
                    Text(node.title, color = if (node.rawTitle.isEmpty()) scheme.onSurfaceVariant else scheme.onSurface, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    node.subtitle?.takeIf { it.isNotEmpty() }?.let {
                        Text(it, style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
                if (node.isFolder) Icon(if (expanded) Icons.Outlined.ExpandMore else Icons.Outlined.ChevronRight, null, Modifier.size(20.dp), tint = scheme.onSurface)
            }
            DropdownMenu(menu, { menu = false }) {
                @Composable
                fun item(label: String, icon: ImageVector, color: Color = Color.Unspecified, run: () -> Unit) =
                    DropdownMenuItem(
                        { Text(label, color = color) }, onClick = { menu = false; run() },
                        leadingIcon = { Icon(icon, null, tint = if (color == Color.Unspecified) scheme.onSurfaceVariant else color) },
                    )
                if (node.isFolder) {
                    item(tr("New Note Here"), Icons.Outlined.EditNote, run = newNote)
                    item(tr("New Folder Here"), Icons.Outlined.CreateNewFolder, run = newFolder)
                    HorizontalDivider()
                }
                item(tr("Rename"), Icons.Outlined.Edit, run = rename)
                item(tr("Change Icon"), Icons.Outlined.Mood, run = changeIcon)
                item(tr("Move…"), Icons.Outlined.Folder, run = move)
                HorizontalDivider()
                item(tr("Delete"), Icons.Outlined.Delete, scheme.error, delete)
            }
        }
    }
}

/** Only when it matters: notes waiting for the key, offline, or failing. */
@Composable
private fun Footnote(text: String, symbol: String) {
    val icon: ImageVector = when (symbol) { "lock" -> Icons.Outlined.Lock; "wifi.slash" -> Icons.Outlined.WifiOff; else -> Icons.Outlined.Warning }
    Box(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), contentAlignment = Alignment.Center) {
        Box(Modifier.glassPlate(CircleShape)) {
            Row(Modifier.padding(horizontal = 14.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Icon(icon, null, Modifier.size(16.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                Text(text, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

/** One note as a page: a large icon and the editable title above the editor. */
@Composable
private fun NoteScreen(app: AppState, spaceId: String, noteId: String, back: () -> Unit) {
    val context = LocalContext.current
    val focus = LocalFocusManager.current
    val scope = rememberCoroutineScope()
    val note = Melon.topic<NoteState>("notes.note", params("spaceId" to spaceId, "id" to noteId))
    val tint = accent(app, spaceId)
    var title by remember { mutableStateOf("") }
    var loaded by remember { mutableStateOf(false) }
    var focused by remember { mutableStateOf(false) }
    var edited by remember { mutableStateOf(false) }
    var menu by remember { mutableStateOf(false) }
    var picking by remember { mutableStateOf(false) }
    var moving by remember { mutableStateOf(false) }
    var confirming by remember { mutableStateOf(false) }
    val titleFocus = remember { FocusRequester() }
    // Scrolled into the note: the header is one line, until its title is tapped.
    var scrolled by remember { mutableStateOf(false) }
    var expanding by remember { mutableStateOf(false) }

    fun commit() {
        if (!edited) return
        edited = false
        Melon.send("notes.rename", params("id" to noteId, "title" to title))
    }
    LaunchedEffect(note?.title, note?.exists) {
        val n = note ?: return@LaunchedEffect
        if (!n.exists) return@LaunchedEffect
        if (!focused && !edited) title = n.title
        if (!loaded) {
            loaded = true
            // A new note starts with its title.
            if (n.title.isEmpty()) { delay(150); runCatching { titleFocus.requestFocus() } }
        }
    }
    LaunchedEffect(title, edited) {
        if (!edited) return@LaunchedEffect
        delay(600)
        commit()
    }
    DisposableEffect(noteId) { onDispose { commit() } }

    fun export(done: (String) -> Unit) {
        scope.launch { done(Melon.call<String>("notes.markdown", params("id" to noteId, "title" to title))) }
    }

    Frame(
        "", background = MaterialTheme.colorScheme.background,
        navigation = {
            Row {
                IconButton({ commit(); back() }) { Icon(Icons.AutoMirrored.Outlined.ArrowBack, tr("Back")) }
                SpacesButton()
            }
        },
        actions = {
            if (note?.exists == true) Box {
                IconButton({ menu = true }) { Icon(Icons.Outlined.MoreVert, tr("More")) }
                DropdownMenu(menu, { menu = false }) {
                    DropdownMenuItem({ Text(tr("Change Icon")) }, leadingIcon = { Icon(Icons.Outlined.Mood, null) }, onClick = { menu = false; picking = true })
                    DropdownMenuItem({ Text(tr("Move…")) }, leadingIcon = { Icon(Icons.Outlined.Folder, null) }, onClick = { menu = false; commit(); moving = true })
                    HorizontalDivider()
                    DropdownMenuItem({ Text(tr("Copy as Markdown")) }, leadingIcon = { Icon(Icons.Outlined.ContentCopy, null) }, onClick = {
                        menu = false
                        export { context.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText(tr("Note"), it)) }
                    })
                    DropdownMenuItem({ Text(tr("Share…")) }, leadingIcon = { Icon(Icons.Outlined.Share, null) }, onClick = {
                        menu = false
                        export {
                            val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, it)
                                .putExtra(Intent.EXTRA_SUBJECT, title.ifBlank { tr("Untitled") })
                            context.startActivity(Intent.createChooser(send, null))
                        }
                    })
                    HorizontalDivider()
                    DropdownMenuItem(
                        { Text(tr("Delete"), color = MaterialTheme.colorScheme.error) }, onClick = { menu = false; confirming = true },
                        leadingIcon = { Icon(Icons.Outlined.Delete, null, tint = MaterialTheme.colorScheme.error) },
                    )
                }
            }
        },
    ) {
        val n = note ?: return@Frame
        if (!n.exists) {
            Message(Icons.Outlined.Description, tr("Note Deleted"), tr("This note was deleted on another device."))
            return@Frame
        }
        Column(Modifier.fillMaxSize()) {
            AnimatedContent(
                scrolled && !focused && !expanding,
                transitionSpec = {
                    (fadeIn(tween(160)) togetherWith fadeOut(tween(110))) using SizeTransform { _, _ -> spring(dampingRatio = 1f, stiffness = 800f) }
                },
                label = "header",
            ) { compact -> if (compact) {
            Row(
                Modifier.fillMaxWidth().clickable(onClickLabel = tr("Edit the title")) { expanding = true }.padding(start = 20.dp, end = 20.dp, bottom = 6.dp).heightIn(min = 30.dp),
                Arrangement.spacedBy(8.dp), Alignment.CenterVertically,
            ) {
                if (n.icon != null) Text(n.icon, fontSize = 20.sp)
                else Icon(Icons.Outlined.Description, null, Modifier.size(20.dp), tint = tint)
                Text(title.ifEmpty { tr("Untitled") }, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            } else {
            LaunchedEffect(expanding) {
                if (!expanding) return@LaunchedEffect
                runCatching { titleFocus.requestFocus() }
                delay(300)
                expanding = false
            }
            Column(Modifier.fillMaxWidth().padding(start = 20.dp, end = 20.dp, top = 8.dp, bottom = 4.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Box(
                    Modifier.defaultMinSize(52.dp, 52.dp).clickable(onClickLabel = tr("Change the note's icon")) { picking = true }
                        .semantics { contentDescription = n.icon?.let { tr("Icon {it}", "it" to it) } ?: tr("Default icon") },
                    contentAlignment = Alignment.CenterStart,
                ) {
                    if (n.icon != null) Text(n.icon, fontSize = 40.sp)
                    else Icon(Icons.Outlined.Description, null, Modifier.size(38.dp), tint = tint)
                }
                val style = TextStyle(fontSize = 30.sp, lineHeight = 36.sp, fontWeight = FontWeight.Bold, color = MaterialTheme.colorScheme.onSurface)
                Box {
                    if (title.isEmpty()) Text(tr("Untitled"), style = style, color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.5f))
                    BasicTextField(
                        title,
                        { next ->
                            // The title is one line: the keyboard's return ends editing.
                            val clean = next.replace("\n", "")
                            if (clean != title) { title = clean; edited = true }
                            if (next.contains('\n')) { commit(); focus.clearFocus() }
                        },
                        Modifier.fillMaxWidth().focusRequester(titleFocus).onFocusChanged { focused = it.isFocused }.semantics { contentDescription = tr("Title") },
                        textStyle = style, maxLines = 4, cursorBrush = SolidColor(MaterialTheme.colorScheme.primary),
                        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences, imeAction = ImeAction.Done),
                        keyboardActions = KeyboardActions(onDone = { commit(); focus.clearFocus() }),
                    )
                }
            }
            } }
            NoteEditorWeb(noteId, spaceId, Modifier.weight(1f).fillMaxWidth()) { scrolled = it }
        }
    }

    if (picking) NoteIconPicker(note?.icon, pick = { Melon.send("notes.setIcon", params("id" to noteId, "icon" to it)) }) { picking = false }
    if (moving) NoteMoveSheet(noteId, tint) { moving = false }
    if (confirming) ConfirmDialog(
        tr("Delete “{value}”?", "value" to title.ifBlank { tr("Untitled") }), tr("It's deleted on every device."), tr("Delete Note"), onDismiss = { confirming = false },
    ) {
        edited = false
        Melon.send("notes.delete", params("id" to noteId))
        back()
    }
}
