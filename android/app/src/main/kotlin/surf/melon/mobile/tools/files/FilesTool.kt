package surf.melon.mobile.tools.files

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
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
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.InsertDriveFile
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.AddPhotoAlternate
import androidx.compose.material.icons.outlined.ArrowDropDown
import androidx.compose.material.icons.outlined.ArrowUpward
import androidx.compose.material.icons.outlined.AudioFile
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.Code
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.CreateNewFolder
import androidx.compose.material.icons.outlined.DataObject
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.FolderOff
import androidx.compose.material.icons.outlined.FolderOpen
import androidx.compose.material.icons.outlined.FolderZip
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material.icons.outlined.Movie
import androidx.compose.material.icons.outlined.PhotoLibrary
import androidx.compose.material.icons.outlined.PictureAsPdf
import androidx.compose.material.icons.outlined.SaveAlt
import androidx.compose.material.icons.outlined.SearchOff
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material.icons.outlined.SubdirectoryArrowRight
import androidx.compose.material.icons.outlined.Warning
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import surf.melon.mobile.core.AppState
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.tools.SpacesButton
import surf.melon.mobile.tools.ToolScaffold
import surf.melon.mobile.tools.ToolState
import surf.melon.mobile.ui.DropdownMenu
import surf.melon.mobile.core.tr

// The Files tool (iOS's FilesToolView): the Space's folders on its computer, search, upload, and each file's actions.

@Serializable
data class FileRowState(
    val path: String,
    val name: String,
    val isDirectory: Boolean,
    val symbol: String,
    val size: String? = null,
    val git: String? = null,
    val removing: Boolean,
    val inside: String? = null,
    val photos: Boolean,
    val deleteWarning: String,
)

@Serializable
data class FolderState(
    val dir: String,
    val title: String,
    val canUp: Boolean,
    val goingUp: Boolean,
    val loading: Boolean,
    val error: String? = null,
    val keepsListing: Boolean = false,
    val rows: List<FileRowState>,
    val empty: Boolean,
    val canAdd: Boolean,
    val query: String,
    val searching: Boolean,
    val results: List<FileRowState>,
    val summary: String? = null,
    val searchProgress: String? = null,
    val searchError: String? = null,
    val noMatch: Boolean,
    val computer: String,
    val actions: ActionsState,
    val inFiles: Boolean = false,
    val grep: GrepState? = null,
)

/** What a "go there" answered: a file to open over the folder. */
@Serializable
private data class Opened(val file: String? = null)

/** The icon for a file, from the SF Symbol name the iPhone uses. */
fun fileIcon(symbol: String): ImageVector = when (symbol.removeSuffix(".fill")) {
    "folder" -> Icons.Filled.Folder
    "photo" -> Icons.Outlined.Image
    "film" -> Icons.Outlined.Movie
    "waveform" -> Icons.Outlined.AudioFile
    "doc.richtext" -> Icons.Outlined.PictureAsPdf
    "doc.zipper" -> Icons.Outlined.FolderZip
    "doc.text", "doc.text.image" -> Icons.Outlined.Description
    "curlybraces" -> Icons.Outlined.DataObject
    "chevron.left.forwardslash.chevron.right" -> Icons.Outlined.Code
    else -> Icons.AutoMirrored.Outlined.InsertDriveFile
}

@Composable
fun FilesTool(app: AppState, tabId: String, tool: ToolState) {
    val path = tool.editorPath
    if (tool.kind == "editor" && path != null) {
        // A desktop editor tab: its file is the screen.
        val owner = "editor:$tabId:$path"
        remember(owner) { if (FileStacks[owner].isEmpty()) FileStacks.push(owner, path); owner }
        FileStack(app, tabId, tool, owner, canLeave = false)
        return
    }
    DisposableEffect(tabId) {
        Melon.send("files.open", params("tabId" to tabId))
        onDispose { Melon.send("files.close", params("tabId" to tabId)) }
    }
    val owner = "files:$tabId"
    val lists = remember(tabId) { HashMap<String, LazyListState>() }
    if (FileStacks[owner].isNotEmpty()) {
        FileStack(app, tabId, tool, owner, canLeave = true)
        return
    }
    FolderPage(app, tabId, tool, lists) { path, line -> FileStacks.push(owner, path, line = line) }
}

private enum class Ask { NEW_FOLDER, GO_TO }

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun FolderPage(app: AppState, tabId: String, tool: ToolState, lists: HashMap<String, LazyListState>, open: (String, Int?) -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val state = Melon.topic<FolderState?>("files", params("tabId" to tabId))
    var asking by remember { mutableStateOf<Ask?>(null) }
    var renaming by remember { mutableStateOf<FileRowState?>(null) }
    var deleting by remember { mutableStateOf<FileRowState?>(null) }
    var refreshing by remember { mutableStateOf(false) }
    var folders by remember { mutableStateOf(false) }

    fun go(name: String, args: kotlinx.serialization.json.JsonObject) {
        scope.launch { runCatching { Melon.call<Opened>(name, args) }.getOrNull()?.file?.let { open(it, null) } }
    }
    // Which way the next folder slides in: from the start side when going up.
    var goingUp by remember { mutableStateOf(false) }
    fun up() { goingUp = true; go("files.up", params("tabId" to tabId)) }
    fun show(dir: String) { goingUp = false; Melon.send("files.show", params("tabId" to tabId, "path" to dir, "up" to false)) }

    fun upload(uris: List<android.net.Uri>) = copyPicked(context, uris) { paths, error ->
        Melon.send("files.upload", params("tabId" to tabId, "paths" to paths, "error" to error))
    }
    val documents = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { upload(it) }
    val media = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia()) { upload(it) }

    // The system's back walks up the folders before it leaves the tool.
    BackHandler(enabled = state != null && state.canUp && state.dir.isNotEmpty() && !state.searching) { up() }

    ToolScaffold(
        app, tool, title = state?.title ?: tool.title,
        background = groupedBackground(),
        titleContent = state?.let { s ->
            {
                TitleMenu(s, goTo = { asking = Ask.GO_TO }) {
                    context.getSystemService(ClipboardManager::class.java)
                        .setPrimaryClip(ClipData.newPlainText(tr("Path"), s.dir.ifEmpty { "." }))
                }
            }
        },
        navigation = {
            Row {
                SpacesButton()
                if (state?.canUp == true) IconButton(::up) { Icon(Icons.Outlined.ArrowUpward, tr("Up one folder")) }
            }
        },
        actions = {
            var adding by remember { mutableStateOf(false) }
            Box {
                IconButton({ adding = true }, enabled = state?.canAdd == true) { Icon(Icons.Outlined.Add, tr("Add")) }
                DropdownMenu(adding, { adding = false }) {
                    Item(tr("Upload from Files"), Icons.Outlined.Folder) { adding = false; documents.launch(arrayOf("*/*")) }
                    Item(tr("Upload Photos or Videos"), Icons.Outlined.PhotoLibrary) {
                        adding = false
                        media.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo))
                    }
                    HorizontalDivider()
                    Item(tr("New Folder"), Icons.Outlined.CreateNewFolder) { adding = false; asking = Ask.NEW_FOLDER }
                }
            }
        },
    ) {
        val s = state ?: return@ToolScaffold
        // Above the keyboard: a search with no match says so in what is left of the screen.
        Column(Modifier.fillMaxSize().background(groupedBackground()).consumeWindowInsets(WindowInsets.navigationBars).imePadding()) {
            SearchField(s.query, tr("Search {title}", "title" to s.title)) { Melon.send("files.search", params("tabId" to tabId, "query" to it)) }
            if (s.searching || s.inFiles) SearchScopes(s.inFiles) { Melon.send("files.inFiles", params("tabId" to tabId, "on" to it)) }
            PullToRefreshBox(
                refreshing,
                onRefresh = {
                    refreshing = true
                    scope.launch {
                        runCatching { Melon.call<Boolean>("files.refresh", params("tabId" to tabId)) }
                        refreshing = false
                    }
                },
                Modifier.weight(1f).fillMaxWidth(),
            ) {
              AnimatedContent(
                  s, Modifier.fillMaxSize(),
                  transitionSpec = {
                      if (initialState.searching || targetState.searching) EnterTransition.None togetherWith ExitTransition.None
                      else {
                          val side = if (goingUp) -1 else 1
                          (slideInHorizontally(tween(280)) { it * side } + fadeIn(tween(280))) togetherWith
                              (slideOutHorizontally(tween(280)) { -it * side } + fadeOut(tween(280)))
                      }
                  },
                  contentKey = { if (!it.searching) it.dir else if (it.inFiles) "!" else "?" }, label = "folder",
              ) { s -> Box(Modifier.fillMaxSize()) {
                val rows = if (s.searching) s.results else s.rows
                val list = lists.getOrPut(if (!s.searching) s.dir else (if (s.inFiles) "!" else "?") + s.query) { LazyListState() }
                LazyColumn(Modifier.fillMaxSize(), list, contentPadding = PaddingValues(top = 8.dp, bottom = 24.dp)) {
                    s.summary?.takeIf { s.searching }?.let {
                        item { Text(it, Modifier.padding(start = 32.dp, bottom = 6.dp), style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant) }
                    }
                    if (!s.searching && s.keepsListing && s.error != null) item(key = "error") {
                        Column(Modifier.padding(bottom = 14.dp)) {
                            GroupRow(0, 1) {
                                Row(Modifier.padding(start = 16.dp, end = 6.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
                                    Icon(Icons.Outlined.Warning, null, Modifier.size(20.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                                    Text(s.error, Modifier.weight(1f).padding(vertical = 10.dp), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                    TextButton({ scope.launch { runCatching { Melon.call<Boolean>("files.refresh", params("tabId" to tabId)) } } }) { Text(tr("Try Again")) }
                                }
                            }
                        }
                    }
                    s.grep?.let { grep ->
                        contentSearch(tabId, grep, folders, { folders = !folders }, open) { label, text ->
                            context.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText(label, text))
                        }
                    }
                    itemsIndexed(rows, key = { _, r -> r.path }) { i, row ->
                        GroupRow(i, rows.size, dividerInset = 52) {
                            FileRow(
                                row,
                                onOpen = { if (row.isDirectory) show(row.path) else open(row.path, null) },
                                perform = { Melon.send("files.perform", params("owner" to "folder:$tabId", "action" to it, "path" to row.path)) },
                                copyPath = {
                                    context.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText(tr("Path"), row.path))
                                },
                                rename = { renaming = row },
                                delete = { deleting = row },
                            )
                        }
                    }
                }
                when {
                    s.grep != null -> {}
                    s.searching -> when {
                        s.searchProgress != null -> Message(null, s.searchProgress, progress = true)
                        s.searchError != null -> Message(Icons.Outlined.SearchOff, tr("Couldn't Search"), s.searchError)
                        s.noMatch -> Message(Icons.Outlined.SearchOff, tr("No Results for “{query}”", "query" to s.query), tr("Check the spelling or try a new search."))
                    }
                    s.error != null && !s.keepsListing -> Message(Icons.Outlined.FolderOff, tr("Can't Open Folder"), s.error, actionTitle = tr("Try Again")) {
                        scope.launch { runCatching { Melon.call<Boolean>("files.refresh", params("tabId" to tabId)) } }
                    }
                    s.loading -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
                    s.empty && s.error == null -> Message(Icons.Outlined.FolderOpen, tr("Empty Folder"))
                }
              } }
            }
        }
    }

    state?.let { ActionsLayer("folder:$tabId", it.actions) }
    when (asking) {
        Ask.NEW_FOLDER -> InputDialog(tr("New Folder"), "", tr("Name"), tr("Create"), valid = ::validName, onDismiss = { asking = null }) {
            Melon.send("files.mkdir", params("tabId" to tabId, "name" to it.trim()))
        }
        Ask.GO_TO -> InputDialog(
            tr("Go to Folder"), "", tr("../docs, src/lib or /full/path"), tr("Go"), message = tr("A full path, or one from this folder."),
            valid = { it.isNotBlank() }, onDismiss = { asking = null },
        ) { goingUp = false; go("files.go", params("tabId" to tabId, "typed" to it)) }
        null -> {}
    }
    renaming?.let { row ->
        InputDialog(tr("Rename “{name}”", "name" to row.name), row.name, tr("Name"), tr("Rename"), valid = ::validName, onDismiss = { renaming = null }) {
            Melon.send("files.rename", params("tabId" to tabId, "path" to row.path, "name" to it.trim()))
        }
    }
    deleting?.let { row ->
        ConfirmDialog(tr("Delete “{name}”?", "name" to row.name), row.deleteWarning, tr("Delete"), onDismiss = { deleting = null }) {
            Melon.send("files.delete", params("tabId" to tabId, "path" to row.path))
        }
    }
}

private fun validName(name: String): Boolean = name.trim().let { it.isNotEmpty() && it != "." && it != ".." && '/' !in it }

/** The folder's name in the bar, with "Go to Folder…" and "Copy Path" behind it. */
@Composable
private fun TitleMenu(state: FolderState, goTo: () -> Unit, copy: () -> Unit) {
    var open by remember { mutableStateOf(false) }
    Box {
        Row(Modifier.clickable { open = true }.padding(horizontal = 6.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(state.title, Modifier.weight(1f, fill = false), maxLines = 1, overflow = TextOverflow.MiddleEllipsis, style = MaterialTheme.typography.titleMedium)
            Icon(Icons.Outlined.ArrowDropDown, null, Modifier.size(20.dp))
        }
        DropdownMenu(open, { open = false }) {
            Item(tr("Go to Folder…"), Icons.Outlined.SubdirectoryArrowRight) { open = false; goTo() }
            Item(tr("Copy Path"), Icons.Outlined.ContentCopy) { open = false; copy() }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun FileRow(
    row: FileRowState, onOpen: () -> Unit, perform: (String) -> Unit, copyPath: () -> Unit, rename: () -> Unit, delete: () -> Unit,
) {
    val scheme = MaterialTheme.colorScheme
    var menu by remember { mutableStateOf(false) }
    SwipeRow(trailing = if (row.removing) null else SwipeAction(tr("Delete"), Icons.Outlined.Delete, swipeRed, delete), fullSwipe = false) {
        Box(Modifier.background(scheme.surface)) {
            Row(
                Modifier.fillMaxWidth().combinedClickable(enabled = !row.removing, onClick = onOpen, onLongClick = { menu = true })
                    .heightIn(min = 52.dp).padding(horizontal = 16.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Icon(fileIcon(row.symbol), null, Modifier.size(24.dp), tint = if (row.isDirectory) scheme.primary else scheme.onSurfaceVariant)
                Column(Modifier.weight(1f)) {
                    Text(row.name, maxLines = 1, overflow = TextOverflow.MiddleEllipsis, color = if (row.removing) scheme.onSurfaceVariant else scheme.onSurface)
                    val below = listOfNotNull(row.inside?.ifEmpty { null }, if (row.removing) tr("Deleting…") else row.size).joinToString(" · ")
                    if (below.isNotEmpty()) Text(below, style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.StartEllipsis)
                }
                row.git?.let { git ->
                    val color = when (git) { "added", "untracked" -> swipeGreen; "deleted" -> swipeRed; else -> swipeOrange }
                    Box(Modifier.size(8.dp).background(color, androidx.compose.foundation.shape.CircleShape).semantics { contentDescription = git })
                }
                if (row.removing) CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                else Icon(Icons.Outlined.ChevronRight, null, Modifier.size(20.dp), tint = scheme.outline)
            }
            DropdownMenu(menu, { menu = false }) {
                if (!row.isDirectory) {
                    Item(tr("Save to Files"), Icons.Outlined.SaveAlt) { menu = false; perform("save") }
                    if (row.photos) Item(tr("Save to Photos"), Icons.Outlined.AddPhotoAlternate) { menu = false; perform("photos") }
                    Item(tr("Share…"), Icons.Outlined.Share) { menu = false; perform("share") }
                    HorizontalDivider()
                }
                Item(tr("Copy Path"), Icons.Outlined.ContentCopy) { menu = false; copyPath() }
                Item(tr("Rename…"), Icons.Outlined.Edit) { menu = false; rename() }
                HorizontalDivider()
                Item(tr("Delete"), Icons.Outlined.Delete, scheme.error) { menu = false; delete() }
            }
        }
    }
}

@Composable
private fun Item(label: String, icon: ImageVector, color: Color = Color.Unspecified, action: () -> Unit) {
    DropdownMenuItem(
        { Text(label, color = color) }, onClick = action,
        leadingIcon = { Icon(icon, null, tint = if (color == Color.Unspecified) MaterialTheme.colorScheme.onSurfaceVariant else color) },
    )
}
