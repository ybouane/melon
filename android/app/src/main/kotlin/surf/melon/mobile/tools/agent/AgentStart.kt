@file:OptIn(ExperimentalMaterial3Api::class)

package surf.melon.mobile.tools.agent

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.collectIsDraggedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ArrowUpward
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.NorthWest
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.UnfoldMore
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.ui.BarText
import surf.melon.mobile.ui.DropdownMenu
import surf.melon.mobile.ui.ModalBottomSheet
import surf.melon.mobile.ui.SheetBar
import surf.melon.mobile.core.tr

/** Starts a session on the Space's computer, or carries an earlier one on; with the composer under it. */
@Composable
fun NewAgentScreen(tabId: String, attachments: Attachments) {
    val start = Melon.topic<StartState?>("agent.new", params("tabId" to tabId))
    val resume = Melon.topic<ResumeState?>("agent.resume", params("tabId" to tabId))
    val draft = rememberDraft(tabId, "new")
    var choosingFolder by remember { mutableStateOf(false) }
    val act = { name: String, extra: Array<Pair<String, Any?>> -> Melon.send(name, params("tabId" to tabId, *extra)) }
    // Dragging the page puts the keyboard away, as on the iPhone.
    val scroll = rememberScrollState()
    val dragged by scroll.interactionSource.collectIsDraggedAsState()
    val focus = androidx.compose.ui.platform.LocalFocusManager.current
    androidx.compose.runtime.LaunchedEffect(dragged) { if (dragged) focus.clearFocus() }
    Column(Modifier.fillMaxSize()) {
        Column(Modifier.weight(1f).verticalScroll(scroll).padding(16.dp), verticalArrangement = Arrangement.spacedBy(18.dp)) {
            val s = start ?: return@Column
            Column(Modifier.widthIn(max = 720.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Row(Modifier.semantics(mergeDescendants = true) { heading() }, horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Icon(agentIcon("sparkles"), null)
                    Text(tr("New Agent"), style = MaterialTheme.typography.headlineSmall.copy(fontWeight = FontWeight.SemiBold))
                }
                Text(s.subtitle, style = MaterialTheme.typography.bodyMedium, color = AgentColors.secondary)
            }
            SettingsCard {
                SettingRow(tr("Model")) {
                    var open by remember { mutableStateOf(false) }
                    Box {
                        TextButton({ open = true }, Modifier.semantics { contentDescription = tr("Model, {modelTitle}", "modelTitle" to s.modelTitle) }) {
                            if (s.finding) Spinner(14.dp, modifier = Modifier.padding(end = 6.dp))
                            Text(s.modelTitle, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Icon(Icons.Outlined.UnfoldMore, null, Modifier.padding(start = 4.dp).size(16.dp))
                        }
                        DropdownMenu(open, { open = false }) {
                            ModelMenuItems(s.menu) { open = false; act("agent.pickModel", arrayOf("id" to it)) }
                        }
                    }
                }
                RowDivider(14)
                SettingRow(tr("Folder")) {
                    TextButton({ choosingFolder = true }, Modifier.semantics { contentDescription = s.folderDescription }) {
                        Text(s.folderTitle, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Icon(Icons.Outlined.ChevronRight, null, Modifier.padding(start = 2.dp).size(16.dp))
                    }
                }
                RowDivider(14)
                Column(Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(tr("Reasoning Effort"), style = MaterialTheme.typography.bodyMedium)
                    SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth()) {
                        s.efforts.forEachIndexed { i, e ->
                            SegmentedButton(
                                e.id == s.effort, { act("agent.pickEffort", arrayOf("id" to e.id)) },
                                SegmentedButtonDefaults.itemShape(i, s.efforts.size), icon = {},
                            ) { Text(e.title, maxLines = 1, style = MaterialTheme.typography.labelMedium) }
                        }
                    }
                }
                if (s.thinkingOffered) {
                    RowDivider(14)
                    Row(Modifier.fillMaxWidth().padding(14.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text(tr("Extended Thinking"), Modifier.weight(1f))
                        Switch(s.thinking, { act("agent.thinking", arrayOf("on" to it)) })
                    }
                }
            }
            s.warning?.let { Problem(it, AgentColors.secondary) }
            s.error?.let { Problem(it, AgentColors.red) }
            resume?.let { ResumeSections(tabId, it) }
        }
        Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
            Column(Modifier.widthIn(max = 760.dp)) {
                attachments.error?.let { NoteLine(it) }
                ComposerBar(
                    draft, attachments, tr("Ask the agent to…"), busy = false, sending = start?.starting == true,
                    send = { if (start?.starting != true) sendMessage(tabId, draft, attachments, alternate = false, starting = true) },
                    stop = null, focusToken = start?.focus ?: 0,
                )
            }
        }
    }
    if (choosingFolder) FolderPicker(tabId, start?.folder.orEmpty()) { choosingFolder = false }
}

@Composable
private fun SettingsCard(content: @Composable () -> Unit) {
    Column(Modifier.widthIn(max = 720.dp).fillMaxWidth().clip(RoundedCornerShape(18.dp)).background(MaterialTheme.colorScheme.surfaceContainer)) { content() }
}

@Composable
private fun SettingRow(title: String, content: @Composable () -> Unit) {
    Row(Modifier.fillMaxWidth().padding(start = 14.dp, end = 4.dp, top = 4.dp, bottom = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(title, style = MaterialTheme.typography.bodyMedium)
        Box(Modifier.weight(1f).padding(start = 12.dp), contentAlignment = Alignment.CenterEnd) { content() }
    }
}

@Composable
private fun RowDivider(indent: Int) {
    HorizontalDivider(Modifier.padding(start = indent.dp), thickness = 0.5.dp, color = AgentColors.separator)
}

@Composable
private fun Problem(text: String, color: Color) {
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Icon(agentIcon("exclamationmark.triangle"), null, Modifier.size(16.dp), tint = color)
        Text(text, style = MaterialTheme.typography.bodySmall, color = color)
    }
}

// MARK: - Sessions to carry on

@Composable
private fun ResumeSections(tabId: String, state: ResumeState) {
    val act = { name: String, extra: Array<Pair<String, Any?>> -> Melon.send(name, params("tabId" to tabId, *extra)) }
    Column(Modifier.widthIn(max = 720.dp).padding(top = 6.dp), verticalArrangement = Arrangement.spacedBy(18.dp)) {
        if (state.runs.isNotEmpty()) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                SectionTitle(tr("Recent"))
                SettingsCard {
                    state.runs.forEachIndexed { i, r ->
                        if (i > 0) RowDivider(46)
                        Row(
                            Modifier.fillMaxWidth().clickable { act("agent.openRun", arrayOf("id" to r.id)) }.padding(horizontal = 14.dp, vertical = 11.dp),
                            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            ProviderGlyph(r.provider, r.providerName)
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(r.title, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                Text(r.detail, style = MaterialTheme.typography.bodySmall, color = AgentColors.secondary, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                            if (r.working) Spinner(16.dp)
                            r.at?.let { Text(relativeTime(it), style = MaterialTheme.typography.bodySmall, color = AgentColors.secondary) }
                        }
                    }
                }
            }
        }
        if (state.earlierShown) EarlierSessions(tabId, state)
    }
}

@Composable
private fun SectionTitle(text: String) {
    Text(text, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold))
}

@Composable
private fun EarlierSessions(tabId: String, state: ResumeState) {
    val act = { name: String, extra: Array<Pair<String, Any?>> -> Melon.send(name, params("tabId" to tabId, *extra)) }
    var query by remember { mutableStateOf(state.query) }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            SectionTitle(tr("Earlier Sessions"))
            Text(
                tr("Claude Code and Codex sessions from this folder on {computer}. Pick one to carry it on here.", "computer" to state.computer),
                style = MaterialTheme.typography.bodySmall, color = AgentColors.secondary,
            )
        }
        Row(
            Modifier.fillMaxWidth().clip(CircleShape).background(MaterialTheme.colorScheme.surfaceContainer).heightIn(min = 44.dp).padding(start = 14.dp, end = 4.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(Icons.Outlined.Search, null, Modifier.size(18.dp), tint = AgentColors.secondary)
            val change = { text: String ->
                query = text
                act("agent.search", arrayOf("text" to text))
            }
            BasicTextField(
                query, change, Modifier.weight(1f), singleLine = true,
                textStyle = MaterialTheme.typography.bodyLarge.copy(color = MaterialTheme.colorScheme.onSurface),
                cursorBrush = SolidColor(AgentColors.accent),
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, imeAction = ImeAction.Search),
                keyboardActions = KeyboardActions.Default,
                decorationBox = { inner ->
                    Box {
                        if (query.isEmpty()) Text(tr("Search sessions"), color = AgentColors.secondary.copy(alpha = 0.7f))
                        inner()
                    }
                },
            )
            if (query.isNotEmpty()) {
                Box(Modifier.size(36.dp).clip(CircleShape).clickable { change("") }.semantics { contentDescription = tr("Clear search") }, contentAlignment = Alignment.Center) {
                    Icon(Icons.Outlined.Close, null, Modifier.size(18.dp), tint = AgentColors.secondary)
                }
            }
        }
        SettingsCard {
            state.earlier.forEachIndexed { i, s ->
                if (i > 0) RowDivider(46)
                EarlierRow(s, state.busy, act)
            }
            if (state.loading && state.earlier.isEmpty()) {
                Row(Modifier.padding(14.dp), horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                    Spinner(16.dp)
                    Text(tr("Looking for sessions…"), style = MaterialTheme.typography.bodyMedium, color = AgentColors.secondary)
                }
            } else if (state.earlier.isEmpty() && state.error == null) {
                Text(
                    if (state.query.isEmpty()) tr("No earlier sessions in this folder.") else tr("No session matches “{query}”.", "query" to state.query),
                    Modifier.padding(14.dp), style = MaterialTheme.typography.bodyMedium, color = AgentColors.secondary,
                )
            }
            if (state.hasMore) {
                RowDivider(0)
                TextButton({ act("agent.showMore", emptyArray()) }, Modifier.fillMaxWidth().padding(4.dp), enabled = !state.loading) {
                    if (state.loading) Spinner(14.dp, modifier = Modifier.padding(end = 8.dp))
                    Text(tr("Show More"))
                }
            }
        }
        state.error?.let { Problem(it, AgentColors.red) }
    }
}

@Composable
private fun EarlierRow(s: ResumeState.Earlier, busy: Boolean, act: (String, Array<Pair<String, Any?>>) -> Unit) {
    Column {
        Row(
            Modifier.fillMaxWidth()
                .clickable(enabled = !busy, onClickLabel = if (s.blocked) null else tr("Carry this session on here")) { act("agent.tapEarlier", arrayOf("id" to s.id)) }
                .padding(horizontal = 14.dp, vertical = 11.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            ProviderGlyph(s.provider, s.providerName)
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(s.title, maxLines = 2, overflow = TextOverflow.Ellipsis, color = if (s.blocked) AgentColors.secondary else Color.Unspecified)
                s.folder?.let { f ->
                    Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
                        Icon(Icons.Outlined.Folder, null, Modifier.size(12.dp), tint = AgentColors.secondary)
                        Text(f, style = MaterialTheme.typography.labelSmall, color = AgentColors.secondary, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
                    }
                }
                Text(
                    s.status, style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis,
                    color = if (s.blocked) AgentColors.orange else if (s.external) AgentColors.green else AgentColors.secondary,
                )
            }
            if (s.picking) Spinner(16.dp)
            else Text(relativeTime(s.updatedAt), style = MaterialTheme.typography.bodySmall, color = AgentColors.secondary)
        }
        s.confirm?.let { question ->
            Column(Modifier.padding(start = 14.dp, end = 14.dp, bottom = 11.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(question, style = MaterialTheme.typography.bodySmall, color = AgentColors.secondary)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button({ act("agent.tapEarlier", arrayOf("id" to s.id, "inSpaceFolder" to true)) }) { Text(tr("Carry On Here")) }
                    OutlinedButton({ act("agent.cancelMove", emptyArray()) }) { Text(tr("Cancel")) }
                }
            }
        }
        s.error?.let { Text(it, Modifier.padding(start = 14.dp, end = 14.dp, bottom = 11.dp), style = MaterialTheme.typography.bodySmall, color = AgentColors.red) }
    }
}

// MARK: - Folder

/** Browse the Space's computer one folder at a time, then use the one you're in. "" is the Space's own folder. */
@Composable
private fun FolderPicker(tabId: String, folder: String, onDone: () -> Unit) {
    var dir by remember { mutableStateOf(folder) }
    var listing by remember { mutableStateOf<Dirs?>(null) }
    var goingUp by remember { mutableStateOf(false) }
    var tries by remember { mutableIntStateOf(0) }
    LaunchedEffect(dir, tries) {
        listing = null
        listing = runCatching { Melon.call<Dirs>("agent.folders", params("tabId" to tabId, "dir" to dir)) }
            .getOrElse { Dirs(error = it.message, hasUp = false) }
    }
    LaunchedEffect(goingUp) {
        if (!goingUp) return@LaunchedEffect
        runCatching { Melon.call<Up>("agent.folderUp", params("tabId" to tabId, "dir" to dir)).dir }.getOrNull()?.let { dir = it }
        goingUp = false
    }
    // The whole height below the status bar, as the iPhone's sheet.
    ModalBottomSheet(onDone, Modifier.statusBarsPadding(), sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true), contentColor = MaterialTheme.colorScheme.onSurface) {
        SheetBar(
            tr("Folder"), leading = { BarText(tr("Cancel"), onClick = onDone) },
            trailing = { BarText(tr("Use Folder")) { Melon.send("agent.folder", params("tabId" to tabId, "dir" to dir)); onDone() } },
        )
        LazyColumn(Modifier.fillMaxSize()) {
            item {
                FolderRow(tr("Up"), Icons.Outlined.NorthWest, enabled = listing?.hasUp == true) { goingUp = true }
                HorizontalDivider(color = AgentColors.separator)
                Text(
                    dir.ifEmpty { tr("This Space's folder") }, Modifier.padding(horizontal = 24.dp, vertical = 10.dp),
                    style = MaterialTheme.typography.labelLarge, color = AgentColors.secondary,
                )
            }
            items(listing?.dirs.orEmpty(), key = { it.path }) { e -> FolderRow(e.name, Icons.Outlined.Folder) { dir = e.path } }
            item {
                val l = listing
                Box(Modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 14.dp)) {
                    when {
                        l == null -> Spinner(20.dp)
                        l.error != null -> Column {
                            Problem(l.error, AgentColors.red)
                            TextButton({ tries++ }) { Text(tr("Try Again")) }
                        }
                        l.dirs.isEmpty() -> Text(tr("No folders in here"), color = AgentColors.secondary)
                    }
                }
            }
        }
    }
}

@Composable
private fun FolderRow(name: String, icon: androidx.compose.ui.graphics.vector.ImageVector, enabled: Boolean = true, onClick: () -> Unit) {
    val color = if (enabled) AgentColors.accent else AgentColors.tertiary
    Row(
        Modifier.fillMaxWidth().clickable(enabled = enabled, onClick = onClick).heightIn(min = 48.dp).padding(horizontal = 24.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Icon(icon, null, Modifier.size(22.dp), tint = if (enabled) AgentColors.accent else AgentColors.tertiary)
        Text(name, color = color, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
    }
}
