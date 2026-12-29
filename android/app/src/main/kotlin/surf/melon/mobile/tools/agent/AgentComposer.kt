@file:OptIn(ExperimentalFoundationApi::class, ExperimentalLayoutApi::class)

package surf.melon.mobile.tools.agent

import android.view.KeyEvent as AndroidKeyEvent
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.content.MediaType
import androidx.compose.foundation.content.consume
import androidx.compose.foundation.content.contentReceiver
import androidx.compose.foundation.content.hasMediaType
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.text.input.insert
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.outlined.ArrowDownward
import androidx.compose.material.icons.outlined.ArrowOutward
import androidx.compose.material.icons.outlined.ArrowUpward
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.MoreHoriz
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isCtrlPressed
import androidx.compose.ui.input.key.isMetaPressed
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import surf.melon.mobile.core.Host
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.ui.AlertButton
import surf.melon.mobile.ui.AlertDialog
import surf.melon.mobile.ui.DropdownMenu
import surf.melon.mobile.ui.OutlinedTextField
import surf.melon.mobile.ui.glassPlate
import surf.melon.mobile.core.tr
import surf.melon.mobile.core.trn

/** The model menu's items: providers as sections, models as choices. */
@Composable
fun ModelMenuItems(menu: Menu, onPick: (String) -> Unit) {
    menu.message?.let { DropdownMenuItem({ Text(it) }, {}, enabled = false) }
    menu.providers.forEachIndexed { i, p ->
        if (i > 0) HorizontalDivider()
        MenuHeader(p.title)
        p.extra?.let { CheckedItem(it, checked = true, enabled = false) {} }
        p.items.forEach { m -> CheckedItem(m.label, m.selected, m.enabled) { onPick(m.id) } }
    }
}

@Composable
fun MenuHeader(title: String) {
    Text(title, Modifier.padding(horizontal = 12.dp, vertical = 6.dp), style = MaterialTheme.typography.labelMedium, color = AgentColors.secondary)
}

@Composable
fun CheckedItem(label: String, checked: Boolean, enabled: Boolean = true, icon: ImageVector? = null, onClick: () -> Unit) {
    DropdownMenuItem(
        { Text(label) }, onClick, enabled = enabled,
        leadingIcon = icon?.let { { Icon(it, null) } } ?: { if (checked) Icon(Icons.Outlined.Check, tr("Selected")) },
        trailingIcon = if (icon != null && checked) { { Icon(Icons.Outlined.Check, tr("Selected")) } } else null,
    )
}

/**
 * The field's text, kept in step with the draft Swift holds: what's typed goes there, and what changes there (another
 * device's typing, a message that couldn't be sent) comes back. [screen] gives each screen its own copy.
 */
class Draft(val field: TextFieldState) {
    var known = ""
    fun clear() { known = ""; field.clearText() }
}

@Composable
fun rememberDraft(tabId: String, screen: String): Draft {
    val field = rememberTextFieldState()
    val draft = remember(field) { Draft(field) }
    val published = Melon.topic<DraftState?>("agent.draft", params("tabId" to tabId, "screen" to screen))
    LaunchedEffect(published?.revision) {
        val next = published ?: return@LaunchedEffect
        draft.known = next.text
        if (next.text != field.text.toString()) field.setTextAndPlaceCursorAtEnd(next.text)
    }
    LaunchedEffect(draft) {
        snapshotFlow { field.text.toString() }.collect { text ->
            if (text != draft.known) {
                draft.known = text
                Melon.send("agent.text", params("tabId" to tabId, "text" to text))
            }
        }
    }
    return draft
}

class ComposerAlternate(val label: String, val followUp: String, val run: () -> Unit, val setFollowUp: (String) -> Unit)

/**
 * The composer card shared by a new session and a conversation: attachments above, the field, then + · model … send
 * (Stop while the agent works and nothing is typed). While a turn runs, Send does the follow-up setting and holding it
 * offers the other.
 */
@Composable
fun ComposerBar(
    draft: Draft, attachments: Attachments, placeholder: String, busy: Boolean, sending: Boolean,
    send: () -> Unit, stop: (() -> Unit)?, alternate: ComposerAlternate? = null, focusToken: Int = 0,
    onFocus: (Boolean) -> Unit = {}, chip: (@Composable () -> Unit)? = null,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val focus = remember { FocusRequester() }
    val keyboard = LocalSoftwareKeyboardController.current
    var focused by remember { mutableStateOf(false) }
    LaunchedEffect(focusToken) {
        if (focusToken > 0) {
            runCatching { focus.requestFocus() }
            keyboard?.show()
        }
    }
    val field = draft.field
    val empty = field.text.isEmpty() && attachments.items.isEmpty()
    val canSend = !(field.text.isBlank() && attachments.items.isEmpty()) && !sending
    val send by rememberUpdatedState(send)
    val alternateNow by rememberUpdatedState(alternate)
    val stopNow by rememberUpdatedState(if (busy) stop else null)

    Box(Modifier.fillMaxWidth().padding(start = 12.dp, end = 12.dp, top = 4.dp, bottom = 8.dp).glassPlate(RoundedCornerShape(28.dp)).clip(RoundedCornerShape(28.dp))) {
        Column {
            AttachmentStrip(attachments, Modifier.padding(horizontal = 10.dp))
            BasicTextField(
                state = field,
                modifier = Modifier.fillMaxWidth()
                    .padding(start = 18.dp, end = 18.dp, top = if (attachments.items.isEmpty()) 16.dp else 10.dp, bottom = 10.dp)
                    .focusRequester(focus)
                    .onFocusChanged { if (it.isFocused != focused) { focused = it.isFocused; onFocus(it.isFocused) } }
                    .semantics { contentDescription = placeholder }
                    // Images pasted or dropped in (the edit menu's Paste, a keyboard's picture) become attachments.
                    .contentReceiver { content ->
                        if (!content.hasMediaType(MediaType.Image)) return@contentReceiver content
                        val clip = content.clipEntry.clipData
                        scope.launch { attachments.paste(context, clip) }
                        content.consume { it.uri != null }
                    }
                    .onPreviewKeyEvent { event ->
                        // A hardware keyboard: Return sends, Shift-Return makes a line, Ctrl-Return does the other
                        // follow-up, Ctrl-. stops. The on-screen keyboard's Return makes a line.
                        val soft = event.nativeKeyEvent.flags and AndroidKeyEvent.FLAG_SOFT_KEYBOARD != 0
                        val command = event.isCtrlPressed || event.isMetaPressed
                        when {
                            soft -> false
                            event.key == Key.Period && command && stopNow != null -> {
                                if (event.type == KeyEventType.KeyDown) stopNow?.invoke()
                                true
                            }
                            (event.key == Key.Enter || event.key == Key.NumPadEnter) && !event.isShiftPressed -> {
                                if (event.type == KeyEventType.KeyDown) {
                                    val other = alternateNow
                                    if (command && other != null) other.run() else send()
                                }
                                true
                            }
                            (event.key == Key.Enter || event.key == Key.NumPadEnter) -> {
                                if (event.type == KeyEventType.KeyDown) field.edit { replace(selection.min, selection.max, "\n") }
                                true
                            }
                            else -> false
                        }
                    },
                textStyle = bodyStyle.copy(color = MaterialTheme.colorScheme.onSurface),
                cursorBrush = SolidColor(AgentColors.accent),
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                lineLimits = TextFieldLineLimits.MultiLine(1, 6),
                decorator = { inner ->
                    Box {
                        if (field.text.isEmpty()) Text(placeholder, style = bodyStyle, color = AgentColors.secondary.copy(alpha = 0.7f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                        inner()
                    }
                },
            )
            Row(
                Modifier.fillMaxWidth().padding(start = 10.dp, end = 10.dp, bottom = 10.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                AttachButton(attachments)
                Box(Modifier.weight(1f)) { chip?.invoke() }
                when {
                    stop != null && busy && empty -> SendCircle(Icons.Filled.Stop, tr("Stop the agent"), AgentColors.red, onClick = stop)
                    alternate != null && canSend -> AlternateSend(alternate, send)
                    sending -> Box(Modifier.size(40.dp).clip(CircleShape).background(AgentColors.accent), contentAlignment = Alignment.Center) {
                        Spinner(18.dp, MaterialTheme.colorScheme.onPrimary)
                    }
                    else -> SendCircle(Icons.Outlined.ArrowUpward, tr("Send"), AgentColors.accent, enabled = canSend, onClick = send)
                }
            }
        }
    }
}

@Composable
private fun SendCircle(icon: ImageVector, label: String, color: Color, enabled: Boolean = true, onClick: () -> Unit) {
    val scheme = MaterialTheme.colorScheme
    Box(
        // Nothing to send: grey, not a faded accent.
        Modifier.size(40.dp).clip(CircleShape).background(if (enabled) color else scheme.onSurface.copy(alpha = 0.1f))
            .clickable(enabled = enabled, onClick = onClick).semantics { contentDescription = label },
        contentAlignment = Alignment.Center,
    ) { Icon(icon, null, Modifier.size(22.dp), tint = if (enabled) scheme.onPrimary else scheme.onSurface.copy(alpha = 0.3f)) }
}

/** A tap sends the follow-up setting; a press and hold has the other choices. */
@Composable
private fun AlternateSend(alternate: ComposerAlternate, send: () -> Unit) {
    var menu by remember { mutableStateOf(false) }
    val steers = alternate.followUp == "steer"
    Box {
        Box(
            Modifier.size(40.dp).clip(CircleShape).background(AgentColors.accent)
                .combinedClickable(onLongClickLabel = alternate.label, onLongClick = { menu = true }, onClick = send)
                .semantics { contentDescription = if (steers) tr("Steer") else tr("Queue") },
            contentAlignment = Alignment.Center,
        ) { Icon(if (steers) Icons.Outlined.ArrowOutward else Icons.Outlined.ArrowUpward, null, Modifier.size(22.dp), tint = MaterialTheme.colorScheme.onPrimary) }
        DropdownMenu(menu, { menu = false }) {
            DropdownMenuItem(
                { Text(alternate.label) }, { menu = false; alternate.run() },
                leadingIcon = { Icon(agentIcon(if (alternate.label == tr("Steer Now")) "arrow.up.forward.circle" else "text.append"), null) },
            )
            HorizontalDivider()
            MenuHeader(tr("Send While the Agent Works"))
            CheckedItem(tr("Queues It"), !steers, icon = agentIcon("text.append")) { menu = false; alternate.setFollowUp("queue") }
            CheckedItem(tr("Steers the Turn"), steers, icon = agentIcon("arrow.up.forward.circle")) { menu = false; alternate.setFollowUp("steer") }
        }
    }
}

/** Sends what's in the composer. A refused message's attachments come back (its text comes back from Swift). */
fun sendMessage(tabId: String, draft: Draft, attachments: Attachments, alternate: Boolean, starting: Boolean) {
    val text = draft.field.text.toString()
    val files = attachments.items.toList()
    if (text.isBlank() && files.isEmpty()) return
    attachments.error = null
    val request = params("tabId" to tabId, "text" to text, "alternate" to alternate, "files" to attachments.json(files))
    // A conversation's field empties at once; a new session's keeps what was typed until the session has started.
    if (!starting) {
        draft.clear()
        attachments.items.clear()
    }
    Host.scope.launch {
        val ok = runCatching { Melon.call<Done>("agent.send", request).ok }.getOrDefault(false)
        if (starting && ok) attachments.items.clear()
        else if (!starting && !ok && draft.field.text.isEmpty()) attachments.items.addAll(files)
    }
}

/** Banners, subagents, the queue, the status line, and the composer with the model chip. */
@Composable
fun ConversationComposer(tabId: String, runId: String, status: StatusState, attachments: Attachments) {
    val draft = rememberDraft(tabId, runId)
    var focusToken by remember { mutableStateOf(0) }
    val act = { name: String, extra: Array<Pair<String, Any?>> -> Melon.send(name, params("tabId" to tabId, *extra)) }
    Column(Modifier.fillMaxWidth().padding(top = 4.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        status.banners.forEach { b ->
            BannerCard(b, Modifier.padding(horizontal = 12.dp)) { index ->
                if (b.focusesComposer.getOrNull(index) == true) focusToken++
                act("agent.banner", arrayOf("id" to b.id, "index" to index))
            }
        }
        TaskBar(status.tasks, if (status.canStopTasks) { id -> act("agent.stopTask", arrayOf("id" to id)) } else null)
        QueueStrip(status.queue) { op, turn, text -> act("agent.queue", arrayOf("op" to op, "turnId" to turn, "text" to text)) }
        StatusLineView(status.line) { act("agent.continue", emptyArray()) }
        (attachments.error ?: status.note)?.let { NoteLine(it) }
        ComposerBar(
            draft, attachments, status.placeholder, busy = status.busy, sending = status.sending,
            send = { sendMessage(tabId, draft, attachments, alternate = false, starting = false) },
            stop = { act("agent.stop", emptyArray()) },
            alternate = status.alternate?.let { label ->
                ComposerAlternate(label, status.followUp, { sendMessage(tabId, draft, attachments, alternate = true, starting = false) }) {
                    act("agent.followUp", arrayOf("id" to it))
                }
            },
            focusToken = focusToken,
            onFocus = { act("agent.focus", arrayOf("on" to it)) },
            chip = status.chip?.let { chip -> { ModelChip(tabId, chip) } },
        )
    }
}

@Composable
fun NoteLine(text: String) {
    Row(Modifier.fillMaxWidth().padding(horizontal = 20.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        Icon(agentIcon("exclamationmark.triangle"), null, Modifier.size(14.dp), tint = AgentColors.red)
        Text(text, style = MaterialTheme.typography.bodySmall, color = AgentColors.red)
    }
}

/** The session's model and reasoning effort; a change applies from the next turn on. */
@Composable
private fun ModelChip(tabId: String, chip: StatusState.Chip) {
    var open by remember { mutableStateOf(false) }
    Box {
        Row(
            Modifier.height(40.dp).clip(CircleShape).background(MaterialTheme.colorScheme.onSurface.copy(alpha = 0.08f))
                .clickable(onClickLabel = tr("Change the model from the next turn")) { open = true }
                .padding(horizontal = 14.dp).semantics(mergeDescendants = true) { contentDescription = tr("Model, {model}", "model" to chip.model) },
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(chip.model, Modifier.weight(1f, fill = false), style = MaterialTheme.typography.labelLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(chip.effort, style = MaterialTheme.typography.labelLarge, color = AgentColors.secondary, maxLines = 1)
        }
        DropdownMenu(open, { open = false }) {
            ModelMenuItems(chip.menu) { open = false; Melon.send("agent.setModel", params("tabId" to tabId, "id" to it)) }
            if (chip.efforts.isNotEmpty()) {
                HorizontalDivider()
                MenuHeader(tr("Reasoning Effort"))
                chip.efforts.forEach { e ->
                    CheckedItem(e.title, e.id == chip.effortId) { open = false; Melon.send("agent.setEffort", params("tabId" to tabId, "id" to e.id)) }
                }
            }
        }
    }
}

/** One banner: title, detail, and its actions (ownership handoff, retries, a held queue). */
@Composable
private fun BannerCard(banner: StatusState.Banner, modifier: Modifier, perform: (Int) -> Unit) {
    val tint = when (banner.tone) {
        "accent" -> AgentColors.accent
        "warn" -> AgentColors.orange
        "danger" -> AgentColors.red
        else -> AgentColors.secondary
    }
    AgentCard(modifier, tint = tint.copy(alpha = 0.12f), radius = 16.dp, padding = 12.dp, spacing = 8.dp) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            if (banner.busy) Spinner() else Icon(agentIcon(banner.symbol), null, Modifier.size(18.dp), tint = tint)
            Text(banner.title, style = MaterialTheme.typography.titleSmall, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        banner.detail?.let {
            androidx.compose.foundation.text.selection.SelectionContainer {
                Text(it, style = if (banner.mono) monoStyle else MaterialTheme.typography.bodySmall, color = AgentColors.secondary)
            }
        }
        if (banner.buttons.isNotEmpty()) {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                banner.buttons.forEachIndexed { i, b ->
                    if (b.primary) Button({ perform(i) }) { Text(b.label) } else FilledTonalButton({ perform(i) }) { Text(b.label) }
                }
            }
        }
    }
}

/** Live subagents and background tasks above the composer, each with its clock and Stop. */
@Composable
private fun TaskBar(tasks: List<StatusState.BackgroundTask>, stop: ((String) -> Unit)?) {
    if (tasks.isEmpty()) return
    Row(
        Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp).semantics { contentDescription = tr("Subagents") },
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        tasks.forEach { t ->
            Row(
                Modifier.glassPlate(CircleShape).clip(CircleShape).padding(start = 10.dp, end = if (stop == null) 10.dp else 4.dp).height(32.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Spinner(12.dp)
                Text(t.kind, style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold))
                t.what?.let { Text(it, Modifier.widthIn(max = 160.dp), style = MaterialTheme.typography.labelMedium, color = AgentColors.secondary, maxLines = 1, overflow = TextOverflow.Ellipsis) }
                t.tools?.let { Text(trn(it, "{count} tool", "{count} tools"), style = MaterialTheme.typography.labelSmall, color = AgentColors.tertiary) }
                t.since?.let { ElapsedText(it, style = MaterialTheme.typography.labelSmall, color = AgentColors.tertiary) }
                if (stop != null) {
                    Box(Modifier.size(24.dp).clip(CircleShape).clickable { stop(t.id) }.semantics { contentDescription = tr("Stop {kind}", "kind" to t.kind) }, contentAlignment = Alignment.Center) {
                        Icon(Icons.Filled.Stop, null, Modifier.size(16.dp), tint = AgentColors.red)
                    }
                }
            }
        }
    }
}

/** Queued messages: what gates each, and Edit, Steer now / Send now, Move, Remove. */
@Composable
private fun QueueStrip(queue: List<StatusState.Queued>, act: (op: String, turnId: String, text: String?) -> Unit) {
    var editing by remember { mutableStateOf<String?>(null) }
    var editText by remember { mutableStateOf("") }
    if (queue.isEmpty()) return
    Column(Modifier.padding(horizontal = 12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        queue.forEach { q ->
            Row(
                Modifier.fillMaxWidth().glassPlate(RoundedCornerShape(14.dp)).clip(RoundedCornerShape(14.dp))
                    .padding(start = 10.dp, end = 2.dp, top = 2.dp, bottom = 2.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Box(Modifier.clip(CircleShape).background(AgentColors.fill(1.2f)).padding(horizontal = 7.dp, vertical = 3.dp)) {
                    Text(q.gate, style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold), color = if (q.external) AgentColors.accent else AgentColors.secondary, maxLines = 1)
                }
                Text(q.text, Modifier.weight(1f), style = MaterialTheme.typography.bodySmall, maxLines = 2, overflow = TextOverflow.Ellipsis)
                var menu by remember { mutableStateOf(false) }
                Box {
                    Box(Modifier.size(36.dp).clip(CircleShape).clickable { menu = true }.semantics { contentDescription = tr("Queued message actions") }, contentAlignment = Alignment.Center) {
                        Icon(Icons.Outlined.MoreHoriz, null, Modifier.size(18.dp))
                    }
                    DropdownMenu(menu, { menu = false }) {
                        val item = @Composable { label: String, icon: ImageVector, enabled: Boolean, run: () -> Unit ->
                            DropdownMenuItem({ Text(label) }, { menu = false; run() }, enabled = enabled, leadingIcon = { Icon(icon, null) })
                        }
                        if (q.canEdit) item(tr("Edit…"), Icons.Outlined.Edit, true) { editText = q.text; editing = q.turnId }
                        if (q.canSteer) item(tr("Steer Now"), agentIcon("arrow.up.forward.circle"), true) { act("steer", q.turnId, null) }
                        else if (q.canSend) item(tr("Send Now"), agentIcon("paperplane"), true) { act("send", q.turnId, null) }
                        if (q.canMove) {
                            item(tr("Move Up"), Icons.Outlined.ArrowUpward, !q.first) { act("up", q.turnId, null) }
                            item(tr("Move Down"), Icons.Outlined.ArrowDownward, !q.last) { act("down", q.turnId, null) }
                        }
                        DropdownMenuItem(
                            { Text(tr("Remove"), color = AgentColors.red) }, { menu = false; act("cancel", q.turnId, null) },
                            leadingIcon = { Icon(Icons.Outlined.Close, null, tint = AgentColors.red) },
                        )
                    }
                }
            }
        }
    }
    editing?.let { id ->
        AlertDialog(
            { editing = null },
            title = { Text(tr("Edit Queued Message")) },
            text = { OutlinedTextField(editText, { editText = it }, Modifier.fillMaxWidth(), label = { Text(tr("Message")) }, maxLines = 8) },
            confirmButton = { AlertButton({ if (editText.isNotBlank()) act("edit", id, editText); editing = null }) { Text(tr("Save")) } },
            dismissButton = { AlertButton({ editing = null }) { Text(tr("Cancel")) } },
        )
    }
}

/** The line over the composer: needs you, working with its clock, held elsewhere, or cut short (with Continue). */
@Composable
private fun StatusLineView(line: StatusState.Line, onContinue: () -> Unit) {
    if (line.kind == "none") return
    val style = MaterialTheme.typography.labelMedium
    Box(Modifier.fillMaxWidth().padding(horizontal = 24.dp)) {
        if (line.kind == "background") {
            WaitingLine(line.text.orEmpty(), line.since, line.chips, style)
            return@Box
        }
        Row(Modifier.semantics(mergeDescendants = true) {}, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            @Composable
            fun icon(name: String, tint: Color) = Icon(agentIcon(name), null, Modifier.size(14.dp), tint = tint)

            @Composable
            fun text(value: String) = Text(value, Modifier.weight(1f, fill = false), style = style, color = AgentColors.secondary, maxLines = 1, overflow = TextOverflow.Ellipsis)
            when (line.kind) {
                "needs" -> { icon("hand.raised.fill", AgentColors.orange); text(line.text.orEmpty()) }
                "working" -> {
                    WorkingDot()
                    val suffix = line.hint?.let { " · $it" }.orEmpty()
                    val since = line.since
                    if (since != null) ElapsedText(since, prefix = tr("Working for "), suffix = suffix, style = style) else text(tr("Working{suffix}", "suffix" to suffix))
                }
                "now" -> {
                    icon(if (line.external) "rectangle.portrait.and.arrow.right" else "gearshape.2", AgentColors.accent)
                    text(line.text.orEmpty())
                }
                "ended" -> {
                    icon(if (line.failed) "exclamationmark.triangle.fill" else "stop.circle", if (line.failed) AgentColors.red else AgentColors.secondary)
                    text(line.text.orEmpty())
                    if (line.canContinue) {
                        Text(tr("Continue"), Modifier.clip(CircleShape).clickable(onClick = onContinue).padding(horizontal = 8.dp, vertical = 4.dp), style = style.copy(fontWeight = FontWeight.SemiBold), color = AgentColors.accent)
                    }
                }
            }
        }
    }
}
