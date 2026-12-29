package surf.melon.mobile.tools.files

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.Article
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.automirrored.outlined.Undo
import androidx.compose.material.icons.automirrored.outlined.WrapText
import androidx.compose.material.icons.outlined.AddPhotoAlternate
import androidx.compose.material.icons.outlined.ArrowCircleDown
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.FormatListNumbered
import androidx.compose.material.icons.outlined.HelpOutline
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.outlined.KeyboardArrowUp
import androidx.compose.material.icons.outlined.Language
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material.icons.outlined.Print
import androidx.compose.material.icons.outlined.SaveAlt
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import java.util.UUID
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import surf.melon.mobile.core.AppState
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.tools.SpacesButton
import surf.melon.mobile.tools.ToolScaffold
import surf.melon.mobile.tools.ToolState
import surf.melon.mobile.ui.AlertButton
import surf.melon.mobile.ui.AlertDialog
import surf.melon.mobile.ui.DropdownMenu
import surf.melon.mobile.ui.IndeterminateBar
import surf.melon.mobile.core.tr

// One file of a Space (iOS's FileEditorView): code and text in a highlighted editor, rendered Markdown and HTML,
// previews of pictures, PDF, video and audio, and a way to save or share anything.

@Serializable
data class FileState(
    val path: String,
    val name: String,
    val computer: String,
    val phase: String,
    val why: String? = null,
    val symbol: String,
    val size: String,
    val bytes: Double,
    val received: Double,
    val progress: String,
    val local: String? = null,
    val kind: String,
    val isMarkdown: Boolean,
    val isHTML: Boolean,
    val lossy: Boolean,
    val saving: Boolean,
    val conflict: Boolean,
    val contentID: Int,
    val suggestions: List<Suggestion>? = null,
    val canSave: Boolean,
    val canShowAsText: Boolean,
    val savesToPhotos: Boolean,
    val isVideo: Boolean,
    val wraps: Boolean,
    val lineNumbers: Boolean,
    val actions: ActionsState,
) {
    @Serializable
    data class Suggestion(val path: String, val name: String, val folder: String, val symbol: String)
}

/** [line]: the line to show first (a search result). */
data class FileEntry(val key: String, val path: String, val fallbacks: List<String> = emptyList(), val line: Int? = null)

/**
 * The files open over a tool, by owner (a tab). Kept here rather than in the screen so switching tabs and back finds the
 * same file, with its unsaved edits.
 */
object FileStacks {
    private val stacks = mutableStateMapOf<String, List<FileEntry>>()

    operator fun get(owner: String): List<FileEntry> = stacks[owner].orEmpty()

    fun push(owner: String, path: String, fallbacks: List<String> = emptyList(), line: Int? = null) {
        stacks[owner] = get(owner) + FileEntry(UUID.randomUUID().toString(), path, fallbacks, line)
    }

    fun pop(owner: String) {
        val top = get(owner).lastOrNull() ?: return
        stacks[owner] = get(owner).dropLast(1)
        EditorStates.drop(top.key)
    }

    /** Every file of [owner] closed, unsaved edits and all (a sheet being dismissed). */
    fun close(owner: String) {
        for (entry in get(owner)) {
            Melon.send("files.file.close", params("key" to entry.key))
            EditorStates.drop(entry.key)
        }
        stacks.remove(owner)
    }
}

/**
 * The top one of [owner]'s open files. [canLeave]: popping the last goes back to the screen under it. [done]: the files
 * are in a sheet over another screen, which has a Done button instead of the Spaces one.
 */
@Composable
fun FileStack(app: AppState, tabId: String, tool: ToolState, owner: String, canLeave: Boolean, done: (() -> Unit)? = null) {
    val stack = FileStacks[owner]
    val top = stack.lastOrNull() ?: return
    androidx.compose.runtime.key(top.key) {
        FileViewer(
            app, tabId, tool, top,
            onBack = if (canLeave || stack.size > 1) ({ FileStacks.pop(owner) }) else null,
            onOpen = { FileStacks.push(owner, it) }, done = done,
        )
    }
}

/** One open file. [onBack] is null for the root of an editor tab or a sheet; [onOpen] pushes another file over this one. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun FileViewer(
    app: AppState, tabId: String, tool: ToolState, entry: FileEntry, onBack: (() -> Unit)?, onOpen: (String) -> Unit,
    done: (() -> Unit)? = null,
) {
    val editor = remember(entry.key) {
        EditorStates.peek(entry.key) ?: EditorStates[entry.key].also {
            it.pendingLine = entry.line
            // A Markdown result is a line of the source, not of the rendered document.
            it.markdownSource = entry.line != null
        }
    }
    val owner = "file:${entry.key}"
    val scope = rememberCoroutineScope()
    /** Where to go once unsaved changes have been discarded. */
    var discarding by remember { mutableStateOf<(() -> Unit)?>(null) }

    DisposableEffect(entry.key) {
        Melon.send("files.file.open", params("key" to entry.key, "tabId" to tabId, "path" to entry.path, "fallbacks" to entry.fallbacks))
        onDispose {
            // Unsaved edits keep the file open: coming back to the tab finds them.
            if (EditorStates.peek(entry.key)?.dirty != true) {
                Melon.send("files.file.close", params("key" to entry.key))
                EditorStates.drop(entry.key)
            }
        }
    }
    val state = Melon.topic<FileState?>("files.file", params("key" to entry.key))

    LaunchedEffect(state?.phase, state?.contentID) {
        val s = state ?: return@LaunchedEffect
        if (s.phase == "loading") editor.editing = false
        if (s.phase == "text" && editor.loaded != s.contentID) {
            editor.load(Melon.call<String>("files.file.text", params("key" to entry.key)), s.contentID)
        }
    }

    fun leave(to: (() -> Unit)?) {
        if (editor.dirty) discarding = to else to?.invoke()
    }
    if (onBack != null || done != null) BackHandler { leave(onBack ?: done) }

    fun save(force: Boolean) {
        scope.launch {
            val saved = Melon.call<Boolean>("files.file.save", params("key" to entry.key, "text" to editor.text, "force" to force))
            if (saved) {
                editor.dirty = false
                editor.editing = false
                editor.view?.hideKeyboard()
            }
        }
    }

    val markdownPreview = state?.isMarkdown == true && (if (editor.editing) editor.markdownEditPreview else !editor.markdownSource)
    val htmlPreview = state?.isHTML == true && editor.htmlPreview && !editor.editing

    val background = when {
        state?.phase == "missing" -> groupedBackground()
        state?.phase == "preview" && state.kind in listOf("image", "svg", "pdf") -> MaterialTheme.colorScheme.surfaceContainer
        else -> MaterialTheme.colorScheme.background
    }
    ToolScaffold(
        app, tool, title = state?.name ?: entry.path.substringAfterLast('/'), background = background,
        navigation = {
            Row {
                if (onBack != null) IconButton({ leave(onBack) }) { Icon(Icons.AutoMirrored.Outlined.ArrowBack, tr("Back")) }
                if (done == null) SpacesButton()
            }
        },
        actions = {
            if (done != null) TextButton({ leave(done) }) { Text(tr("Done"), fontWeight = FontWeight.SemiBold) }
            val s = state ?: return@ToolScaffold
            if (s.phase == "text") {
                if (s.isMarkdown) IconButton({
                    if (editor.editing) {
                        if (!editor.markdownEditPreview) editor.view?.hideKeyboard()
                        editor.markdownEditPreview = !editor.markdownEditPreview
                    } else editor.markdownSource = !editor.markdownSource
                }) { Icon(if (markdownPreview) Icons.Outlined.Description else Icons.AutoMirrored.Outlined.Article, if (markdownPreview) tr("Show Source") else tr("Show Preview")) }
                if (s.isHTML && !editor.editing) IconButton({ editor.htmlPreview = !editor.htmlPreview }) {
                    Icon(if (htmlPreview) Icons.Outlined.Description else Icons.Outlined.Language, if (htmlPreview) tr("Show Source") else tr("Show Preview"))
                }
                when {
                    s.saving -> CircularProgressIndicator(Modifier.padding(horizontal = 12.dp).size(20.dp), strokeWidth = 2.dp)
                    s.lossy -> Text(
                        tr("Read-only"), Modifier.padding(horizontal = 6.dp).semantics { contentDescription = tr("Read-only: this file isn't UTF-8 text") },
                        style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    editor.editing -> TextButton({ save(false) }, enabled = editor.dirty) { Text(tr("Save"), fontWeight = FontWeight.SemiBold) }
                    else -> TextButton({
                        editor.markdownEditPreview = false
                        editor.editing = true
                        scope.launch {
                            // From a Markdown preview the editor appears first: focus it once it's there.
                            kotlinx.coroutines.delay(120)
                            editor.view?.beginEditing()
                        }
                    }) { Text(tr("Edit")) }
                }
                TextMenu(entry, editor, s, markdownPreview)
            } else if (s.canSave) {
                SaveMenu(entry, s)
            }
        },
    ) {
        val s = state
        Box(Modifier.fillMaxSize().consumeWindowInsets(WindowInsets.navigationBars).imePadding()) {
            when (s?.phase) {
                null, "loading" -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
                "failed" -> Message(Icons.Outlined.HelpOutline, tr("Can't Open File"), s.why, actionTitle = tr("Try Again")) {
                    Melon.send("files.file.reload", params("key" to entry.key))
                }
                "text" -> Column(Modifier.fillMaxSize()) {
                    if (editor.findOpen && !markdownPreview && !htmlPreview) FindBar(editor)
                    Box(Modifier.weight(1f).fillMaxWidth()) {
                        when {
                            markdownPreview -> MarkdownPreview(entry.key, s.path, s.contentID, if (editor.editing) editor.text else null)
                            htmlPreview -> HtmlPreview(entry.key, s.contentID, onOpen)
                            editor.loaded == s.contentID -> CodeEditor(editor, editor.editing && !s.lossy, s.wraps, s.lineNumbers, Modifier.fillMaxSize())
                        }
                    }
                    if (editor.editing && !markdownPreview && WindowInsets.isImeVisible) KeyboardBar(editor)
                }
                "confirm" -> Message(
                    fileIcon(s.symbol), s.name, tr("{size}. Melon copies it from {computer} to show it on this phone.", "size" to s.size, "computer" to s.computer), actionTitle = tr("Preview"),
                ) { Melon.send("files.file.download", params("key" to entry.key)) }
                "downloading" -> Downloading(s) { Melon.send("files.file.cancelDownload", params("key" to entry.key)) }
                "preview" -> s.local?.let { local ->
                    when (s.kind) {
                        "image" -> ImagePreview(local)
                        "svg" -> SvgPreview(local)
                        "pdf" -> PdfPreview(local)
                        "video", "audio" -> MediaPreview(entry.key, s.name, local, s.bytes.toLong(), s.kind == "audio")
                        else -> TextPreview(local)
                    }
                }
                "streaming" -> MediaPreview(entry.key, s.name, null, s.bytes.toLong(), s.kind == "audio")
                "missing" -> Missing(s, onOpen)
                "noPreview" -> Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
                    val context = androidx.compose.ui.platform.LocalContext.current
                    Box(Modifier.weight(1f, fill = false)) {
                        Message(
                            fileIcon(s.symbol), tr("No Preview"), tr("The phone can't show this kind of file. Save it to Files or share it to open it in another app."),
                            actionTitle = tr("Save to Files"),
                        ) { perform(owner, "save", s.path, s.local) }
                    }
                    s.local?.let { local -> OutlinedButton({ openWith(context, local) }, Modifier.padding(bottom = 32.dp)) { Text(tr("Open With…")) } }
                }
            }
        }
    }

    state?.let { ActionsLayer(owner, it.actions) }
    if (state?.conflict == true) {
        fun choose(choice: String) = Melon.send("files.file.conflict", params("key" to entry.key, "choice" to choice))
        AlertDialog(
            onDismissRequest = { choose("cancel") },
            title = { Text(tr("This file changed on {computer} since you opened it.", "computer" to state.computer), style = MaterialTheme.typography.titleMedium) },
            confirmButton = {
                AlertButton({ editor.editing = false; editor.dirty = false; choose("reload"); editor.view?.hideKeyboard() }) {
                    Text(tr("Reload Their Version"), color = MaterialTheme.colorScheme.error)
                }
                AlertButton({ choose("overwrite"); save(true) }) { Text(tr("Overwrite With Mine")) }
            },
            dismissButton = { AlertButton({ choose("cancel") }) { Text(tr("Cancel")) } },
        )
    }
    discarding?.let { to ->
        ConfirmDialog(
            tr("Discard Changes?"), tr("Your changes to {value} haven't been saved.", "value" to (state?.name ?: tr("this file"))), tr("Discard"),
            onDismiss = { discarding = null },
        ) {
            editor.dirty = false
            to()
        }
    }
}

private fun perform(owner: String, action: String, path: String, local: String?) =
    Melon.send("files.perform", params("owner" to owner, "action" to action, "path" to path, "local" to local))

/** The More menu of a text file. */
@Composable
private fun TextMenu(entry: FileEntry, editor: EditorState, s: FileState, markdownPreview: Boolean) {
    var open by remember { mutableStateOf(false) }
    val context = androidx.compose.ui.platform.LocalContext.current
    val scope = rememberCoroutineScope()
    Box {
        IconButton({ open = true }) { Icon(Icons.Outlined.MoreVert, tr("More")) }
        DropdownMenu(open, { open = false }) {
            if (!markdownPreview) {
                DropdownMenuItem({ Text(tr("Find")) }, leadingIcon = { Icon(Icons.Outlined.Search, null) }, onClick = { open = false; editor.htmlPreview = false; editor.findOpen = true })
                Toggle(tr("Wrap Lines"), Icons.AutoMirrored.Outlined.WrapText, s.wraps) { open = false; Melon.send("files.option", params("name" to "wraps", "on" to !s.wraps)) }
                Toggle(tr("Line Numbers"), Icons.Outlined.FormatListNumbered, s.lineNumbers) { open = false; Melon.send("files.option", params("name" to "lineNumbers", "on" to !s.lineNumbers)) }
                HorizontalDivider()
            }
            // Edits included; reading a rendered Markdown file there is no editor to ask.
            fun export(share: Boolean) {
                open = false
                Melon.send("files.file.export", params("key" to entry.key, "text" to if (editor.editing) editor.text else null, "share" to share))
            }
            if (s.isMarkdown || s.isHTML) DropdownMenuItem({ Text(tr("Print…")) }, leadingIcon = { Icon(Icons.Outlined.Print, null) }, onClick = {
                open = false
                // The file as its preview shows it, edits included.
                scope.launch {
                    runCatching {
                        Melon.call<Paper>("files.file.printable", params("key" to entry.key, "text" to if (editor.editing) editor.text else null, "web" to false))
                    }.getOrNull()?.let { printPage(context, it) }
                }
            })
            DropdownMenuItem({ Text(tr("Save to Files")) }, leadingIcon = { Icon(Icons.Outlined.SaveAlt, null) }, onClick = { export(false) })
            DropdownMenuItem({ Text(tr("Share")) }, leadingIcon = { Icon(Icons.Outlined.Share, null) }, onClick = { export(true) })
            if (editor.editing && editor.dirty) {
                HorizontalDivider()
                val revert = MaterialTheme.colorScheme.error
                DropdownMenuItem({ Text(tr("Revert Changes"), color = revert) }, leadingIcon = { Icon(Icons.AutoMirrored.Outlined.Undo, null, tint = revert) }, onClick = {
                    open = false
                    editor.editing = false
                    editor.dirty = false
                    Melon.send("files.file.revert", params("key" to entry.key))
                })
            }
        }
    }
}

@Composable
private fun Toggle(label: String, icon: ImageVector, on: Boolean, action: () -> Unit) {
    DropdownMenuItem(
        { Text(label) }, onClick = action, leadingIcon = { Icon(icon, null) },
        trailingIcon = if (on) ({ Icon(Icons.Outlined.Check, tr("On")) }) else null,
    )
}

/** Save to Files, Save to Photos, Share: from the phone's copy, or downloaded first with progress. */
@Composable
private fun SaveMenu(entry: FileEntry, s: FileState) {
    var open by remember { mutableStateOf(false) }
    val owner = "file:${entry.key}"
    val context = androidx.compose.ui.platform.LocalContext.current
    Box {
        IconButton({ open = true }, enabled = s.actions.transfer == null) { Icon(Icons.Outlined.MoreVert, tr("Save or Share")) }
        DropdownMenu(open, { open = false }) {
            fun run(action: String) { open = false; perform(owner, action, s.path, s.local) }
            DropdownMenuItem({ Text(tr("Save to Files")) }, leadingIcon = { Icon(Icons.Outlined.SaveAlt, null) }, onClick = { run("save") })
            if (s.savesToPhotos) DropdownMenuItem(
                { Text(if (s.isVideo) tr("Save to Photos") else tr("Save Image to Photos")) },
                leadingIcon = { Icon(Icons.Outlined.AddPhotoAlternate, null) }, onClick = { run("photos") },
            )
            DropdownMenuItem({ Text(tr("Share…")) }, leadingIcon = { Icon(Icons.Outlined.Share, null) }, onClick = { run("share") })
            s.local?.let { local ->
                DropdownMenuItem({ Text(tr("Open With…")) }, leadingIcon = { Icon(Icons.AutoMirrored.Outlined.OpenInNew, null) }, onClick = { open = false; openWith(context, local) })
            }
            if (s.canShowAsText) {
                HorizontalDivider()
                DropdownMenuItem({ Text(tr("Show as Text")) }, leadingIcon = { Icon(Icons.Outlined.Description, null) }, onClick = { open = false; Melon.send("files.file.showAsText", params("key" to entry.key)) })
            }
        }
    }
}

@Composable
private fun Downloading(s: FileState, cancel: () -> Unit) {
    Column(
        Modifier.fillMaxSize().padding(24.dp), verticalArrangement = Arrangement.spacedBy(14.dp, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Icon(Icons.Outlined.ArrowCircleDown, null, Modifier.size(48.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        Text(tr("Downloading {name}", "name" to s.name), style = MaterialTheme.typography.titleMedium, textAlign = TextAlign.Center, maxLines = 2)
        if (s.bytes > 0) LinearProgressIndicator({ (s.received / s.bytes).toFloat() }, Modifier.width(260.dp))
        else IndeterminateBar(Modifier.width(260.dp))
        Text(s.progress, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        OutlinedButton(cancel) { Text(tr("Cancel")) }
    }
}

/** A file that isn't there, and the files of its name elsewhere in the Space to open instead. */
@Composable
private fun Missing(s: FileState, open: (String) -> Unit) {
    val scheme = MaterialTheme.colorScheme
    LazyColumn(Modifier.fillMaxSize().background(groupedBackground())) {
        item {
            Column(Modifier.fillMaxWidth().padding(24.dp), verticalArrangement = Arrangement.spacedBy(10.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                Icon(Icons.Outlined.HelpOutline, null, Modifier.size(44.dp), tint = scheme.onSurfaceVariant)
                Text(tr("File Not Found"), style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold)
                androidx.compose.foundation.text.selection.SelectionContainer {
                    Text(
                        tr("{path} isn't on {computer}. It may have moved or been deleted.", "path" to s.path, "computer" to s.computer),
                        style = MaterialTheme.typography.bodyMedium, color = scheme.onSurfaceVariant, textAlign = TextAlign.Center,
                    )
                }
            }
        }
        val suggestions = s.suggestions
        if (suggestions == null) item {
            Row(Modifier.padding(24.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                Text(tr("Looking for files with this name…"), color = scheme.onSurfaceVariant)
            }
        } else if (suggestions.isNotEmpty()) {
            item { Text(tr("Did You Mean"), Modifier.padding(start = 32.dp, bottom = 6.dp), style = MaterialTheme.typography.titleSmall, color = scheme.onSurfaceVariant) }
            itemsIndexed(suggestions) { i, p ->
                GroupRow(i, suggestions.size, dividerInset = 50) {
                    Row(
                        Modifier.fillMaxWidth().clickable { open(p.path) }.padding(horizontal = 16.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(fileIcon(p.symbol), null, Modifier.size(22.dp), tint = scheme.onSurfaceVariant)
                        Column(Modifier.weight(1f).padding(horizontal = 12.dp)) {
                            Text(p.name, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text(p.folder, style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.StartEllipsis)
                        }
                        Icon(Icons.Outlined.ChevronRight, null, tint = scheme.outline)
                    }
                }
            }
        }
    }
}

/** Find in the editor: the matches highlighted, previous and next. */
@Composable
private fun FindBar(editor: EditorState) {
    var query by remember { mutableStateOf("") }
    var current by remember { mutableIntStateOf(0) }
    var found by remember { mutableStateOf<List<Int>>(emptyList()) }
    val focus = remember { FocusRequester() }
    LaunchedEffect(query, editor.draft, editor.loaded) {
        found = editor.view?.matches(query).orEmpty()
        if (current >= found.size) current = 0
    }
    LaunchedEffect(found, current) { editor.view?.showMatches(found, query.length, current) }
    LaunchedEffect(Unit) { focus.requestFocus() }
    DisposableEffect(Unit) { onDispose { editor.view?.showMatches(emptyList(), 0, 0) } }
    fun step(by: Int) { if (found.isNotEmpty()) current = (current + by + found.size) % found.size }
    Surface(color = MaterialTheme.colorScheme.surfaceContainer) {
        Row(Modifier.padding(start = 16.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.weight(1f).padding(vertical = 10.dp)) {
                if (query.isEmpty()) Text(tr("Find"), color = MaterialTheme.colorScheme.onSurfaceVariant)
                BasicTextField(
                    query, { query = it; current = 0 }, Modifier.fillMaxWidth().focusRequester(focus).semantics { contentDescription = tr("Find in file") },
                    singleLine = true, textStyle = MaterialTheme.typography.bodyLarge.copy(color = MaterialTheme.colorScheme.onSurface),
                    cursorBrush = SolidColor(MaterialTheme.colorScheme.primary),
                    keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, imeAction = ImeAction.Search),
                    keyboardActions = KeyboardActions(onSearch = { step(1) }),
                )
            }
            if (query.isNotEmpty()) Text(
                if (found.isEmpty()) tr("No matches") else "${current + 1} of ${found.size}",
                style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            IconButton({ step(-1) }, enabled = found.isNotEmpty()) { Icon(Icons.Outlined.KeyboardArrowUp, tr("Previous match")) }
            IconButton({ step(1) }, enabled = found.isNotEmpty()) { Icon(Icons.Outlined.KeyboardArrowDown, tr("Next match")) }
            IconButton({ editor.findOpen = false }) { Icon(Icons.Outlined.Close, tr("Close find")) }
        }
    }
}

/** Over the keyboard while editing, as on the iPhone: Tab and Done. */
@Composable
private fun KeyboardBar(editor: EditorState) {
    val scope = rememberCoroutineScope()
    Surface(color = MaterialTheme.colorScheme.surfaceContainer) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp)) {
            TextButton({ scope.launch { editor.view?.insertIndent() } }, Modifier.semantics { contentDescription = tr("Insert indent") }) { Text(tr("Tab")) }
            Box(Modifier.weight(1f))
            TextButton({ editor.view?.hideKeyboard() }) { Text(tr("Done"), fontWeight = FontWeight.SemiBold) }
        }
    }
}
