package surf.melon.mobile.browser

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.icu.text.RelativeDateTimeFormatter
import android.icu.util.ULocale
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Undo
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.ArrowCircleDown
import androidx.compose.material.icons.outlined.Cancel
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.History
import androidx.compose.material.icons.outlined.SaveAlt
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material.icons.outlined.StarBorder
import androidx.compose.material.icons.outlined.Warning
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.SwipeToDismissBox
import androidx.compose.material3.SwipeToDismissBoxValue
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.material3.rememberSwipeToDismissBoxState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import surf.melon.mobile.app.closeSheet
import surf.melon.mobile.core.AppState
import surf.melon.mobile.core.Host
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.ui.IndeterminateBar

@Serializable private data class LibraryEntry(val id: String, val title: String, val url: String, val display: String, val at: Double = 0.0)
@Serializable private data class HistoryDay(val day: String, val entries: List<LibraryEntry>)
@Serializable private data class ClearRange(val id: String, val title: String)
@Serializable private data class HistoryState(val days: List<HistoryDay>, val hasHistory: Boolean, val ranges: List<ClearRange>)
@Serializable private data class FavoriteFolder(val name: String, val entries: List<LibraryEntry>)
@Serializable private data class FavoritesState(val folders: List<FavoriteFolder>)
@Serializable private data class ArchiveState(val entries: List<LibraryEntry>, val note: String, val emptyText: String)
@Serializable private data class DownloadsState(val items: List<DownloadState>, val canClear: Boolean)

/** A sheet's title bar, with Done (as iOS's sheets have). */
@Composable
internal fun SheetTitle(title: String, leading: @Composable () -> Unit = {}) {
    Box(Modifier.fillMaxWidth().padding(horizontal = 8.dp)) {
        Box(Modifier.align(Alignment.CenterStart)) { leading() }
        Text(
            title, Modifier.align(Alignment.Center).padding(horizontal = 72.dp), maxLines = 1, overflow = TextOverflow.Ellipsis,
            style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold,
        )
        TextButton(onClick = ::closeSheet, Modifier.align(Alignment.CenterEnd)) { Text("Done") }
    }
}

@Composable
private fun EmptyList(icon: ImageVector, title: String, message: String) {
    Column(
        Modifier.fillMaxSize().padding(32.dp), verticalArrangement = Arrangement.spacedBy(10.dp, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Icon(icon, null, Modifier.size(48.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        Text(title, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center)
        Text(message, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
    }
}

/** A section's name, as above iOS's list sections. */
@Composable
private fun ListHeader(text: String) {
    Text(
        text, Modifier.padding(start = 20.dp, end = 20.dp, top = 14.dp, bottom = 4.dp), style = MaterialTheme.typography.labelLarge,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
}

/** BookmarksFile.maxBytes (MelonKit): it refuses a larger file, so no more than one byte past it is copied. */
private const val BOOKMARKS_MAX_BYTES = 32 * 1024 * 1024

/** Copies the picked file where Swift can read it, has it imported, and returns what to say about it. */
private suspend fun importBookmarks(context: Context, uri: Uri): String {
    val copy = File(context.cacheDir, "bookmarks-import-${System.nanoTime()}")
    try {
        withContext(Dispatchers.IO) {
            // A file that can't be opened or read stays missing or short, and the reader says it isn't a bookmarks file.
            runCatching {
                context.contentResolver.openInputStream(uri)?.use { input ->
                    copy.outputStream().use { output ->
                        val buffer = ByteArray(64 * 1024)
                        var left = BOOKMARKS_MAX_BYTES + 1
                        while (left > 0) {
                            val n = input.read(buffer, 0, minOf(left, buffer.size))
                            if (n < 0) break
                            output.write(buffer, 0, n)
                            left -= n
                        }
                    }
                }
            }.onFailure { copy.delete() }
        }
        return Melon.call<String>("library.favorites.import", params("path" to copy.path))
    } finally {
        copy.delete()
    }
}

/** A row that swipes away to the left (delete), and to the right for `onStart` when there is one. */
@Composable
private fun SwipeRow(
    onDelete: () -> Unit,
    onStart: (() -> Unit)? = null,
    startIcon: ImageVector = Icons.AutoMirrored.Outlined.Undo,
    content: @Composable () -> Unit,
) {
    val state = rememberSwipeToDismissBoxState()
    LaunchedEffect(state.currentValue) {
        when (state.currentValue) {
            SwipeToDismissBoxValue.EndToStart -> onDelete()
            SwipeToDismissBoxValue.StartToEnd -> onStart?.invoke()
            SwipeToDismissBoxValue.Settled -> {}
        }
    }
    SwipeToDismissBox(
        state, enableDismissFromStartToEnd = onStart != null,
        backgroundContent = {
            val start = state.dismissDirection == SwipeToDismissBoxValue.StartToEnd
            Box(
                Modifier.fillMaxSize().background(
                    if (start) MaterialTheme.colorScheme.primary else if (state.dismissDirection == SwipeToDismissBoxValue.EndToStart) MaterialTheme.colorScheme.error else Color.Transparent,
                ).padding(horizontal = 24.dp),
                contentAlignment = if (start) Alignment.CenterStart else Alignment.CenterEnd,
            ) {
                Icon(
                    if (start) startIcon else Icons.Outlined.Delete, if (start) "Restore" else "Delete",
                    tint = if (start) MaterialTheme.colorScheme.onPrimary else MaterialTheme.colorScheme.onError,
                )
            }
        },
    ) {
        Box(Modifier.background(MaterialTheme.colorScheme.surfaceContainer)) { content() }
    }
}

/** A row with a long-press menu. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun LibraryRow(
    title: String,
    subtitle: String?,
    url: String,
    onClick: () -> Unit,
    menu: (@Composable ColumnScope.(dismiss: () -> Unit) -> Unit)? = null,
) {
    var open by remember { mutableStateOf(false) }
    Box {
        Row(
            Modifier.fillMaxWidth().combinedClickable(onLongClick = if (menu != null) ({ open = true }) else null, onClick = onClick)
                .padding(horizontal = 20.dp, vertical = 10.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically,
        ) {
            Favicon(url, 20.dp)
            Column(Modifier.weight(1f)) {
                Text(title, maxLines = 1, overflow = TextOverflow.Ellipsis)
                subtitle?.let {
                    Text(it, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
        }
        if (menu != null) DropdownMenu(open, { open = false }) { menu { open = false } }
    }
}

@Composable
private fun LinkMenu(url: String, dismiss: () -> Unit, copy: Boolean = true) {
    val context = LocalContext.current
    DropdownMenuItem(text = { Text("Share…") }, leadingIcon = { Icon(Icons.Outlined.Share, null) }, onClick = {
        dismiss()
        val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, url)
        context.startActivity(Intent.createChooser(send, null))
    })
    if (copy) {
        DropdownMenuItem(text = { Text("Copy Link") }, leadingIcon = { Icon(Icons.Outlined.ContentCopy, null) }, onClick = {
            dismiss()
            context.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("Link", url))
        })
    }
}

private fun open(url: String) = Melon.send("library.open", params("url" to url))

@Composable
fun HistorySheet(app: AppState) {
    var query by remember { mutableStateOf("") }
    var confirmClear by remember { mutableStateOf(false) }
    val latest = Melon.topic<HistoryState>("library.history", params("query" to query))
    var state by remember { mutableStateOf<HistoryState?>(null) }
    // Each query is its own topic: the last answer stays while the next comes.
    if (latest != null) state = latest
    Column(Modifier.fillMaxSize().navigationBarsPadding().imePadding()) {
        SheetTitle("History")
        TextField(
            query, { query = it }, Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
            placeholder = { Text("Search") }, leadingIcon = { Icon(Icons.Outlined.Search, null) }, singleLine = true, shape = CircleShape,
            trailingIcon = if (query.isEmpty()) null else ({ IconButton(onClick = { query = "" }) { Icon(Icons.Outlined.Cancel, "Clear") } }),
            colors = TextFieldDefaults.colors(focusedIndicatorColor = Color.Transparent, unfocusedIndicatorColor = Color.Transparent),
        )
        Box(Modifier.weight(1f)) {
            val days = state?.days.orEmpty()
            if (state != null && days.isEmpty()) {
                EmptyList(
                    Icons.Outlined.History, if (query.isEmpty()) "No History" else "No Results",
                    if (query.isEmpty()) "Pages you visit appear here. Private tabs are never kept." else "Nothing matches “$query”.",
                )
            }
            LazyColumn(Modifier.fillMaxSize()) {
                days.forEach { day ->
                    item(key = "day:${day.day}") { ListHeader(day.day) }
                    items(day.entries, key = { it.id }) { entry ->
                        SwipeRow(onDelete = { Melon.send("library.history.delete", params("id" to entry.id)) }) {
                            LibraryRow(entry.title, entry.display, entry.url, { open(entry.url) }) { dismiss -> LinkMenu(entry.url, dismiss) }
                        }
                    }
                }
            }
        }
        TextButton(onClick = { confirmClear = true }, Modifier.align(Alignment.CenterHorizontally), enabled = state?.hasHistory == true) {
            Text("Clear…", color = if (state?.hasHistory == true) MaterialTheme.colorScheme.error else Color.Unspecified)
        }
    }
    if (confirmClear) {
        AlertDialog(
            onDismissRequest = { confirmClear = false },
            title = { Text("Clear history") },
            text = {
                Column {
                    state?.ranges.orEmpty().forEach { range ->
                        TextButton(onClick = {
                            confirmClear = false
                            Melon.send("library.history.clear", params("id" to range.id))
                        }) { Text(range.title, color = MaterialTheme.colorScheme.error) }
                    }
                }
            },
            confirmButton = { TextButton(onClick = { confirmClear = false }) { Text("Cancel") } },
        )
    }
}

@Composable
fun FavoritesSheet(app: AppState) {
    val state = Melon.topic<FavoritesState>("library.favorites")
    var renaming by remember { mutableStateOf<LibraryEntry?>(null) }
    var name by remember { mutableStateOf(TextFieldValue()) }
    val context = LocalContext.current
    var imported by rememberSaveable { mutableStateOf<String?>(null) }
    // Any file: Chrome's own "Bookmarks" file has no extension. The reading goes on if the sheet is closed, as iOS's does.
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) Host.scope.launch { imported = importBookmarks(context.applicationContext, uri) }
    }
    Column(Modifier.fillMaxSize().navigationBarsPadding()) {
        SheetTitle("Favorites") {
            IconButton(onClick = { picker.launch(arrayOf("*/*")) }) { Icon(Icons.Outlined.SaveAlt, "Import", tint = MaterialTheme.colorScheme.primary) }
        }
        val folders = state?.folders.orEmpty()
        if (state != null && folders.isEmpty()) {
            EmptyList(Icons.Outlined.StarBorder, "No Favorites", "Add a page from its ••• menu, or import a bookmarks file.")
        }
        LazyColumn(Modifier.fillMaxSize()) {
            folders.forEach { folder ->
                if (folder.name.isNotEmpty()) item(key = "folder:${folder.name}") { ListHeader(folder.name) }
                items(folder.entries, key = { it.id }) { entry ->
                    SwipeRow(onDelete = { Melon.send("library.favorites.delete", params("id" to entry.id)) }) {
                        LibraryRow(entry.title, entry.display, entry.url, { open(entry.url) }) { dismiss ->
                            DropdownMenuItem(text = { Text("Rename") }, leadingIcon = { Icon(Icons.Outlined.Edit, null) }, onClick = {
                                dismiss()
                                name = TextFieldValue(entry.title, TextRange(entry.title.length))
                                renaming = entry
                            })
                            LinkMenu(entry.url, dismiss, copy = false)
                        }
                    }
                }
            }
        }
    }
    imported?.let { message ->
        AlertDialog(
            onDismissRequest = { imported = null },
            title = { Text("Bookmarks") },
            text = { Text(message) },
            confirmButton = { TextButton(onClick = { imported = null }) { Text("OK") } },
        )
    }
    renaming?.let { favorite ->
        AlertDialog(
            onDismissRequest = { renaming = null },
            title = { Text("Rename Favorite") },
            text = {
                // The field has the keyboard as it opens, as an iOS alert's does.
                val focus = remember { FocusRequester() }
                LaunchedEffect(Unit) { focus.requestFocus() }
                OutlinedTextField(name, { name = it }, Modifier.focusRequester(focus), singleLine = true, label = { Text("Name") })
            },
            confirmButton = {
                TextButton(onClick = {
                    Melon.send("library.favorites.rename", params("id" to favorite.id, "title" to name.text))
                    renaming = null
                }) { Text("Save") }
            },
            dismissButton = { TextButton(onClick = { renaming = null }) { Text("Cancel") } },
        )
    }
}

/** "2 wk. ago". */
private fun relative(at: Double): String {
    val seconds = (System.currentTimeMillis() - at) / 1000
    val formatter = RelativeDateTimeFormatter.getInstance(ULocale.getDefault(), null, RelativeDateTimeFormatter.Style.SHORT, android.icu.text.DisplayContext.CAPITALIZATION_NONE)
    val (value, unit) = when {
        seconds < 60 -> seconds to RelativeDateTimeFormatter.RelativeDateTimeUnit.SECOND
        seconds < 3600 -> seconds / 60 to RelativeDateTimeFormatter.RelativeDateTimeUnit.MINUTE
        seconds < 86_400 -> seconds / 3600 to RelativeDateTimeFormatter.RelativeDateTimeUnit.HOUR
        seconds < 7 * 86_400 -> seconds / 86_400 to RelativeDateTimeFormatter.RelativeDateTimeUnit.DAY
        seconds < 30 * 86_400 -> seconds / (7 * 86_400) to RelativeDateTimeFormatter.RelativeDateTimeUnit.WEEK
        seconds < 365 * 86_400 -> seconds / (30 * 86_400) to RelativeDateTimeFormatter.RelativeDateTimeUnit.MONTH
        else -> seconds / (365 * 86_400) to RelativeDateTimeFormatter.RelativeDateTimeUnit.YEAR
    }
    return formatter.format(-kotlin.math.floor(value), unit)
}

@Composable
fun ArchiveSheet(app: AppState) {
    val state = Melon.topic<ArchiveState>("library.archive")
    Column(Modifier.fillMaxSize().navigationBarsPadding()) {
        SheetTitle("Archive")
        val entries = state?.entries.orEmpty()
        Box(Modifier.weight(1f)) {
            if (state != null && entries.isEmpty()) EmptyList(Icons.Outlined.Archive, "Archive Is Empty", state.emptyText)
            LazyColumn(Modifier.fillMaxSize()) {
                items(entries, key = { it.id }) { entry ->
                    SwipeRow(
                        onDelete = { Melon.send("library.archive.delete", params("id" to entry.id)) },
                        onStart = { Melon.send("library.archive.restore", params("id" to entry.id, "open" to false)) },
                    ) {
                        LibraryRow(entry.title, "Archived ${relative(entry.at)}", entry.url, {
                            Melon.send("library.archive.restore", params("id" to entry.id, "open" to true))
                        })
                    }
                }
                if (entries.isNotEmpty()) {
                    item {
                        Text(
                            state?.note.orEmpty(), Modifier.padding(horizontal = 20.dp, vertical = 8.dp), style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }
        }
        TextButton(onClick = { Melon.send("library.archive.clear") }, Modifier.align(Alignment.CenterHorizontally), enabled = entries.isNotEmpty()) {
            Text("Clear Archive", color = if (entries.isNotEmpty()) MaterialTheme.colorScheme.error else Color.Unspecified)
        }
    }
}

@Composable
fun DownloadsSheet(app: AppState) {
    val state = Melon.topic<DownloadsState>("downloads")
    LaunchedEffect(Unit) { Melon.send("downloads.seen") }
    Column(Modifier.fillMaxSize().navigationBarsPadding()) {
        SheetTitle("Downloads")
        val items = state?.items.orEmpty()
        Box(Modifier.weight(1f)) {
            if (state != null && items.isEmpty()) {
                EmptyList(Icons.Outlined.ArrowCircleDown, "No Downloads", "Files you download are saved to the Downloads folder on this phone.")
            }
            LazyColumn(Modifier.fillMaxSize()) {
                items(items, key = { it.id }) { item ->
                    SwipeRow(onDelete = { Melon.send("downloads.remove", params("id" to item.id)) }) { DownloadRow(item) }
                }
            }
        }
        TextButton(onClick = { Melon.send("downloads.clear") }, Modifier.align(Alignment.CenterHorizontally), enabled = state?.canClear == true) { Text("Clear") }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun DownloadRow(item: DownloadState) {
    var menu by remember { mutableStateOf(false) }
    val path = item.path?.takeIf { item.state == "finished" }
    Box {
        Row(
            Modifier.fillMaxWidth().combinedClickable(onLongClick = { menu = true }) { path?.let { Downloads.open(it, item.filename) } }
                .padding(horizontal = 20.dp, vertical = 10.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(
                when (item.state) {
                    "running" -> Icons.Outlined.ArrowCircleDown
                    "finished" -> surf.melon.mobile.ui.symbolIcon("doc")!!
                    "failed" -> Icons.Outlined.Warning
                    else -> Icons.Outlined.Cancel
                },
                null, Modifier.size(28.dp),
                tint = if (item.state == "failed") MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(item.filename, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (item.state == "running") {
                    if (item.indeterminate) IndeterminateBar() else LinearProgressIndicator(progress = { item.fraction.toFloat() }, Modifier.fillMaxWidth())
                }
                Text(
                    item.text, style = MaterialTheme.typography.bodySmall,
                    color = if (item.state == "failed") MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            if (item.state == "running") {
                IconButton(onClick = { Melon.send("downloads.cancel", params("id" to item.id)) }) {
                    Icon(Icons.Outlined.Cancel, "Cancel download", tint = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
        }
        DropdownMenu(menu, { menu = false }) {
            if (path != null) {
                DropdownMenuItem(text = { Text("Share") }, leadingIcon = { Icon(Icons.Outlined.Share, null) }, onClick = {
                    menu = false
                    Downloads.share(path, item.filename)
                })
            }
            DropdownMenuItem(text = { Text("Delete") }, leadingIcon = { Icon(Icons.Outlined.Delete, null) }, onClick = {
                menu = false
                Melon.send("downloads.remove", params("id" to item.id))
            })
        }
    }
}
