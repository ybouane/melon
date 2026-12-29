package surf.melon.mobile.tools.git

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.AccountTree
import androidx.compose.material.icons.outlined.AddCircleOutline
import androidx.compose.material.icons.outlined.ArrowDownward
import androidx.compose.material.icons.outlined.ArrowUpward
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.RemoveCircleOutline
import androidx.compose.material.icons.outlined.UnfoldMore
import androidx.compose.material.icons.outlined.Warning
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import surf.melon.mobile.core.AppState
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.tools.SpacesButton
import surf.melon.mobile.tools.ToolScaffold
import surf.melon.mobile.tools.ToolState
import surf.melon.mobile.tools.files.GroupRow
import surf.melon.mobile.tools.files.Message
import surf.melon.mobile.tools.files.NoticeDialog
import surf.melon.mobile.tools.files.SearchField
import surf.melon.mobile.tools.files.SheetBar
import surf.melon.mobile.tools.files.SwipeAction
import surf.melon.mobile.tools.files.SwipeRow
import surf.melon.mobile.tools.files.groupedBackground
import surf.melon.mobile.tools.files.swipeGreen
import surf.melon.mobile.tools.files.swipeOrange
import surf.melon.mobile.tools.files.swipeRed
import surf.melon.mobile.ui.BarText
import surf.melon.mobile.ui.DropdownMenu
import surf.melon.mobile.ui.ModalBottomSheet
import surf.melon.mobile.ui.OutlinedTextField
import surf.melon.mobile.core.tr
import surf.melon.mobile.ui.LeftToRight

// The Git tool (iOS's GitToolView): the branch, what is staged and what isn't, diffs, commit and switching branches.

@Serializable
data class GitFile(
    val path: String, val name: String, val folder: String, val state: String, val letter: String, val tone: String,
    val busy: Boolean, val untracked: Boolean,
)

@Serializable
data class GitBranch(val name: String, val current: Boolean, val upstream: String? = null)

@Serializable
data class GitState(
    val loading: Boolean,
    val hasStatus: Boolean,
    val error: String? = null,
    val alert: String? = null,
    val branch: String? = null,
    val upstream: String? = null,
    val ahead: Int,
    val behind: Int,
    val dirty: Boolean,
    val staged: List<GitFile>,
    val unstaged: List<GitFile>,
    val branches: List<GitBranch>,
    val commitTitle: String,
    val summary: String,
)

@Serializable
private data class DiffHunk(val header: String, val lines: List<List<String>>)

@Serializable
private data class Diff(val binary: Boolean, val hunks: List<DiffHunk>)

private data class Target(val path: String, val staged: Boolean, val untracked: Boolean)

private val targetSaver = listSaver<Target?, Any>(
    save = { t -> if (t == null) emptyList() else listOf(t.path, t.staged, t.untracked) },
    restore = { Target(it[0] as String, it[1] as Boolean, it[2] as Boolean) },
)

private val blue = Color(0xFF2F7DE1)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun GitTool(app: AppState, tabId: String, tool: ToolState) {
    DisposableEffect(tabId) {
        Melon.send("git.open", params("tabId" to tabId))
        onDispose { Melon.send("git.close", params("tabId" to tabId)) }
    }
    val state = Melon.topic<GitState?>("git", params("tabId" to tabId))
    var diff by rememberSaveable(tabId, stateSaver = targetSaver) { mutableStateOf<Target?>(null) }
    var committing by remember { mutableStateOf(false) }
    var branching by remember { mutableStateOf(false) }
    var refreshing by remember { mutableStateOf(false) }
    val list = rememberLazyListState()
    val scope = rememberCoroutineScope()

    diff?.let { target ->
        BackHandler { diff = null }
        DiffPage(app, tabId, tool, target) { diff = null }
        return
    }

    fun refresh(done: () -> Unit = {}) {
        scope.launch {
            runCatching { Melon.call<Boolean>("git.refresh", params("tabId" to tabId)) }
            done()
        }
    }

    ToolScaffold(
        app, tool,
        background = groupedBackground(),
        bottomBar = {
            Box(Modifier.fillMaxWidth().background(groupedBackground()).navigationBarsPadding().padding(vertical = 10.dp), contentAlignment = Alignment.Center) {
                Button({ committing = true }, enabled = state?.staged?.isNotEmpty() == true) {
                    Icon(Icons.Outlined.CheckCircle, null, Modifier.size(20.dp))
                    Text(state?.commitTitle ?: tr("Commit"), Modifier.padding(start = 8.dp))
                }
            }
        },
    ) {
        Box(Modifier.fillMaxSize().background(groupedBackground())) {
            val s = state
            PullToRefreshBox(
                refreshing, onRefresh = { refreshing = true; refresh { refreshing = false } }, Modifier.fillMaxSize(),
            ) {
                LazyColumn(Modifier.fillMaxSize(), list, contentPadding = PaddingValues(top = 12.dp, bottom = 24.dp)) {
                    if (s == null || !s.hasStatus) return@LazyColumn
                    item("branch") { BranchCard(s) { branching = true } }
                    if (s.staged.isNotEmpty()) {
                        item("staged") {
                            Header(tr("Staged · {size}", "size" to s.staged.size), tr("Unstage All")) {
                                Melon.send("git.unstage", params("tabId" to tabId, "paths" to s.staged.map { it.path }))
                            }
                        }
                        itemsIndexed(s.staged, key = { _, f -> "s:${f.path}" }) { i, f ->
                            GroupRow(i, s.staged.size, dividerInset = 50) {
                                FileRow(tabId, f, staged = true) { diff = Target(f.path, true, f.untracked) }
                            }
                        }
                    }
                    item("changes") {
                        Header(tr("Changes · {size}", "size" to s.unstaged.size), if (s.unstaged.isEmpty()) null else tr("Stage All")) {
                            Melon.send("git.stage", params("tabId" to tabId, "paths" to s.unstaged.map { it.path }))
                        }
                    }
                    if (s.unstaged.isEmpty()) item("clean") {
                        GroupRow(0, 1) {
                            Text(
                                if (s.dirty) tr("Everything is staged.") else tr("Working tree clean."),
                                Modifier.padding(16.dp), color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                    itemsIndexed(s.unstaged, key = { _, f -> "u:${f.path}" }) { i, f ->
                        GroupRow(i, s.unstaged.size, dividerInset = 50) {
                            FileRow(tabId, f, staged = false) { diff = Target(f.path, false, f.untracked) }
                        }
                    }
                }
            }
            if (s == null || s.loading) Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
            else if (!s.hasStatus) s.error?.let { Message(Icons.Outlined.AccountTree, tr("No Repository"), it, actionTitle = tr("Try Again")) { refresh() } }
        }
    }

    val s = state ?: return
    s.alert?.let { NoticeDialog(tr("Git"), it) { Melon.send("git.dismissError", params("tabId" to tabId)) } }
    if (committing) CommitSheet(tabId, s) { committing = false }
    if (branching) BranchSheet(tabId, s) { branching = false }
}

@Composable
private fun BranchCard(s: GitState, change: () -> Unit) {
    val scheme = MaterialTheme.colorScheme
    Column {
        GroupRow(0, 1) {
            Row(
                Modifier.fillMaxWidth().clickable(onClick = change).padding(horizontal = 16.dp, vertical = 14.dp)
                    .semantics(mergeDescendants = true) { contentDescription = tr("Branch {value}, {ahead} ahead, {behind} behind. Change branch", "value" to (s.branch ?: tr("detached")), "ahead" to s.ahead, "behind" to s.behind) },
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Icon(Icons.Outlined.AccountTree, null, tint = scheme.primary)
                Text(s.branch ?: tr("Detached HEAD"), Modifier.weight(1f), style = MaterialTheme.typography.titleMedium, maxLines = 2, overflow = TextOverflow.MiddleEllipsis)
                if (s.ahead > 0) Count(true, s.ahead)
                if (s.behind > 0) Count(false, s.behind)
                Icon(Icons.Outlined.UnfoldMore, null, Modifier.size(18.dp), tint = scheme.outline)
            }
        }
        s.upstream?.let {
            Text(tr("Tracking {it}", "it" to it), Modifier.padding(start = 32.dp, top = 6.dp), style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)
        }
    }
}

@Composable
private fun Count(ahead: Boolean, n: Int) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Icon(if (ahead) Icons.Outlined.ArrowUpward else Icons.Outlined.ArrowDownward, null, Modifier.size(14.dp))
        Text("$n", style = MaterialTheme.typography.labelMedium)
    }
}

@Composable
private fun Header(title: String, action: String?, run: () -> Unit) {
    Row(Modifier.fillMaxWidth().padding(start = 32.dp, end = 20.dp, top = 14.dp).heightIn(min = 40.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(title, Modifier.weight(1f), style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, color = MaterialTheme.colorScheme.onSurfaceVariant)
        action?.let { TextButton(run) { Text(it, style = MaterialTheme.typography.labelLarge) } }
    }
}

/** One-letter status mark with the editor's colors. */
@Composable
private fun Badge(file: GitFile) {
    val color = when (file.tone) {
        "modified" -> swipeOrange
        "added" -> swipeGreen
        "deleted" -> swipeRed
        "renamed" -> blue
        else -> MaterialTheme.colorScheme.onSurfaceVariant
    }
    Box(
        Modifier.size(22.dp).clip(RoundedCornerShape(6.dp)).background(color.copy(alpha = 0.14f)).semantics { contentDescription = file.state },
        contentAlignment = Alignment.Center,
    ) { Text(file.letter, color = color, fontFamily = FontFamily.Monospace, fontWeight = FontWeight.Bold, fontSize = 12.sp) }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun FileRow(tabId: String, file: GitFile, staged: Boolean, open: () -> Unit) {
    val context = LocalContext.current
    val scheme = MaterialTheme.colorScheme
    var menu by remember { mutableStateOf(false) }
    fun toggle() = Melon.send(if (staged) "git.unstage" else "git.stage", params("tabId" to tabId, "paths" to listOf(file.path)))
    val swipe = if (staged) SwipeAction(tr("Unstage"), Icons.Outlined.RemoveCircleOutline, swipeOrange, ::toggle)
    else SwipeAction(tr("Stage"), Icons.Outlined.AddCircleOutline, swipeGreen, ::toggle)
    SwipeRow(leading = if (staged) null else swipe, trailing = if (staged) swipe else null) {
        Box(Modifier.background(scheme.surface)) {
            Row(
                Modifier.fillMaxWidth().combinedClickable(onClick = open, onLongClick = { menu = true })
                    .heightIn(min = 52.dp).padding(horizontal = 16.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Badge(file)
                Column(Modifier.weight(1f)) {
                    Text(file.name, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
                    if (file.folder.isNotEmpty()) {
                        Text(file.folder, style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.StartEllipsis)
                    }
                }
                if (file.busy) CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
                Icon(Icons.Outlined.ChevronRight, null, Modifier.size(20.dp), tint = scheme.outline)
            }
            DropdownMenu(menu, { menu = false }) {
                DropdownMenuItem({ Text(swipe.label) }, leadingIcon = { Icon(swipe.icon, null) }, onClick = { menu = false; toggle() })
                DropdownMenuItem({ Text(tr("Copy Path")) }, leadingIcon = { Icon(Icons.Outlined.ContentCopy, null) }, onClick = {
                    menu = false
                    context.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText(tr("Path"), file.path))
                })
            }
        }
    }
}

@Composable
private fun DiffPage(app: AppState, tabId: String, tool: ToolState, target: Target, back: () -> Unit) {
    val loaded by produceState<Result<Diff>?>(null, target) {
        value = runCatching {
            Melon.call<Diff>("git.diff", params("tabId" to tabId, "path" to target.path, "staged" to target.staged, "untracked" to target.untracked))
        }
    }
    ToolScaffold(
        app, tool, title = target.path.substringAfterLast('/'),
        navigation = {
            Row {
                IconButton(back) { Icon(Icons.AutoMirrored.Outlined.ArrowBack, tr("Back")) }
                SpacesButton()
            }
        },
    ) {
        val result = loaded
        val diff = result?.getOrNull()
        when {
            result == null -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
            diff == null -> Message(Icons.Outlined.Warning, tr("Couldn't Load the Diff"), result.exceptionOrNull()?.message)
            diff.hunks.isEmpty() -> Message(Icons.Outlined.Description, if (diff.binary) tr("Binary File") else tr("No Changes"))
            else -> DiffLines(diff)
        }
    }
}

private class Line(val mark: String, val text: String, val kind: String)

/** Unified diff lines, monospaced, with +/- colors, scrolling both ways. */
@Composable
private fun DiffLines(diff: Diff) {
    LeftToRight {
        val lines = remember(diff) {
            diff.hunks.flatMap { hunk ->
                listOf(Line("", hunk.header, "header")) + hunk.lines.map { (kind, content) ->
                    val text = content.replace("\t", "    ")
                    when (kind) {
                        "add", "+" -> Line("+", text, "add")
                        "del", "-" -> Line("-", text, "del")
                        else -> Line(" ", text, "context")
                    }
                }
            }
        }
        val style = TextStyle(fontFamily = FontFamily.Monospace, fontSize = 12.sp, lineHeight = 17.sp)
        val measurer = rememberTextMeasurer()
        val density = LocalDensity.current
        val character = remember(density) { with(density) { measurer.measure("0".repeat(100), style).size.width.toDp() / 100 } }
        val longest = remember(lines) { lines.maxOf { it.text.length }.coerceAtMost(2000) }
        BoxWithConstraints(Modifier.fillMaxSize()) {
            val width = maxOf(maxWidth, character * longest + 48.dp)
            SelectionContainer {
                Box(Modifier.fillMaxSize().horizontalScroll(rememberScrollState())) {
                    LazyColumn(Modifier.width(width).fillMaxSize(), contentPadding = PaddingValues(bottom = 20.dp)) {
                        items(lines) { line ->
                            val (color, fill) = when (line.kind) {
                                "add" -> swipeGreen to swipeGreen.copy(alpha = 0.13f)
                                "del" -> swipeRed to swipeRed.copy(alpha = 0.13f)
                                "header" -> MaterialTheme.colorScheme.onSurfaceVariant to blue.copy(alpha = 0.08f)
                                else -> MaterialTheme.colorScheme.onSurface to Color.Transparent
                            }
                            val header = line.kind == "header"
                            Row(Modifier.fillMaxWidth().background(fill).padding(horizontal = if (header) 12.dp else 8.dp, vertical = if (header) 6.dp else 1.dp)) {
                                if (!header) Text(line.mark, Modifier.width(16.dp), style = style, color = color)
                                Text(line.text.ifEmpty { " " }, style = style, color = color, softWrap = false)
                            }
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun CommitSheet(tabId: String, state: GitState, dismiss: () -> Unit) {
    var message by rememberSaveable { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val focus = remember { FocusRequester() }
    val scope = rememberCoroutineScope()
    ModalBottomSheet(dismiss, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)) {
        SheetBar(tr("Commit"), dismiss) {
            if (busy) CircularProgressIndicator(Modifier.padding(end = 16.dp).size(20.dp), strokeWidth = 2.dp)
            else BarText(
                tr("Commit"), enabled = message.isNotBlank(),
                onClick = {
                    busy = true
                    error = null
                    scope.launch {
                        try {
                            Melon.call<Boolean>("git.commit", params("tabId" to tabId, "message" to message))
                            dismiss()
                        } catch (e: Exception) {
                            error = e.message
                        }
                        busy = false
                    }
                },
            )
        }
        LazyColumn(Modifier.fillMaxWidth(), contentPadding = PaddingValues(start = 20.dp, end = 20.dp, bottom = 32.dp)) {
            item {
                OutlinedTextField(
                    message, { message = it }, Modifier.fillMaxWidth().focusRequester(focus),
                    placeholder = { Text(tr("Commit message")) }, minLines = 3, maxLines = 8,
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                )
                LaunchedEffect(Unit) { focus.requestFocus() }
                Text(state.summary, Modifier.padding(top = 6.dp), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                error?.let { Text(it, Modifier.padding(top = 10.dp), color = MaterialTheme.colorScheme.error) }
                Text(tr("Staged"), Modifier.padding(top = 18.dp, bottom = 6.dp), style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            items(state.staged) {
                Text(it.path, Modifier.padding(vertical = 4.dp), fontFamily = FontFamily.Monospace, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.StartEllipsis)
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun BranchSheet(tabId: String, state: GitState, dismiss: () -> Unit) {
    var query by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    LaunchedEffect(Unit) { Melon.send("git.branches", params("tabId" to tabId)) }
    fun checkout(branch: String) {
        busy = branch
        error = null
        scope.launch {
            try {
                Melon.call<Boolean>("git.checkout", params("tabId" to tabId, "branch" to branch))
                dismiss()
            } catch (e: Exception) {
                error = e.message
            }
            busy = null
        }
    }
    // Half height first, then the whole of it below the status bar (iOS's medium and large heights).
    ModalBottomSheet(dismiss, Modifier.statusBarsPadding(), sheetState = rememberModalBottomSheetState()) {
        SheetBar(tr("Branches"), dismiss)
        SearchField(query, tr("Branches")) { query = it }
        error?.let { Text(it, Modifier.padding(horizontal = 24.dp, vertical = 8.dp), color = MaterialTheme.colorScheme.error) }
        val branches = state.branches.filter { query.isEmpty() || it.name.contains(query, ignoreCase = true) }
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = 32.dp)) {
            items(branches, key = { it.name }) { branch ->
                Row(
                    Modifier.fillMaxWidth().clickable(enabled = busy == null) { if (branch.current) dismiss() else checkout(branch.name) }
                        .padding(horizontal = 24.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    Icon(Icons.Outlined.AccountTree, null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
                    Column(Modifier.weight(1f)) {
                        Text(branch.name)
                        branch.upstream?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
                    }
                    if (busy == branch.name) CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                    else if (branch.current) Icon(Icons.Outlined.Check, tr("Current branch"), tint = MaterialTheme.colorScheme.primary)
                }
            }
        }
    }
}

/** What Swift asks of this feature. */
fun installGitHost(context: Context) {}
