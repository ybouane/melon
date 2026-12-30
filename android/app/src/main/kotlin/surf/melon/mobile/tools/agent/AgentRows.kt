package surf.melon.mobile.tools.agent

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.CallSplit
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.onLongClick
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.ui.DropdownMenu
import surf.melon.mobile.ui.OutlinedTextField
import surf.melon.mobile.core.tr
import surf.melon.mobile.core.trn
import surf.melon.mobile.ui.LeftToRight

/** What a row can do; the same object for every row of one conversation, so passing it never redraws them. */
class RowActions(
    val tabId: String,
    val store: RowStore,
    val canFork: () -> Boolean,
    val openOutput: (String) -> Unit,
) {
    fun send(name: String, vararg extra: Pair<String, Any?>) = Melon.send(name, params("tabId" to tabId, *extra))
    fun expand(key: String, open: Boolean) = send("agent.expand", "key" to key, "open" to open)
}

/** One list item: a row, or one Markdown block of a reply ([part]). */
@Composable
fun AgentRowItem(state: RowState, part: Int, actions: RowActions) {
    val row = state.row
    when (row.kind) {
        "user" -> UserBubble(row)
        "steer" -> SteerBubble(row)
        "assistant" -> AssistantPart(row, part, actions)
        "work" -> WorkGroup(row, actions)
        "todo" -> TodoCard(row)
        "plan" -> PlanCard(row, actions)
        "approval" -> ApprovalCard(row, actions)
        "question" -> QuestionCard(row, actions)
        "divider" -> DividerRow(row.text.orEmpty(), row.symbol.orEmpty())
        "notice" -> Notice(row.text.orEmpty())
        "files" -> FilesRow(row, actions)
        "live" -> LiveRow(row, actions)
        "working" -> WorkingRow(row)
        "waiting" -> WaitingLine(row.text.orEmpty(), row.since, row.chips.orEmpty(), MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium))
        "importing" -> Importing(row)
        "earlier" -> EarlierAttempt(row, actions)
    }
}

/** The space above a list item: a paragraph's between the blocks of one reply, the list's 12 between rows. */
fun gapAbove(state: RowState, part: Int): Int {
    if (part == 0) return 12
    val blocks = state.row.blocks ?: return 12
    val a = blocks.getOrNull(part - 1) ?: return 0
    val b = blocks.getOrNull(part) ?: return 0
    return blockGap(a, b)
}

/** The soft fill of a row's card. */
@Composable
private fun Modifier.rowCard(strength: Float = 0.75f, radius: Int = 14, horizontal: Int = 12, vertical: Int = 9): Modifier =
    fillMaxWidth().clip(RoundedCornerShape(radius.dp)).background(AgentColors.fill(strength)).padding(horizontal = horizontal.dp, vertical = vertical.dp)

@Composable
private fun Chevron(open: Boolean) {
    val angle by animateFloatAsState(if (open) 90f else 0f, label = "chevron")
    Icon(Icons.Outlined.ChevronRight, null, Modifier.size(16.dp).rotate(angle), tint = AgentColors.tertiary)
}

@Composable
private fun Capsule(modifier: Modifier = Modifier, strength: Float = 1f, content: @Composable () -> Unit) {
    Row(
        modifier.clip(CircleShape).background(AgentColors.fill(strength)).padding(horizontal = 10.dp, vertical = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically,
    ) { content() }
}

// MARK: - Bubbles

@Composable
private fun AttachedFiles(files: List<AttachedFile>, capsule: Boolean) {
    files.forEach { f ->
        val content: @Composable () -> Unit = {
            Icon(agentIcon(if (f.image) "photo" else "doc"), null, Modifier.size(14.dp), tint = AgentColors.secondary)
            Text(f.name, style = MaterialTheme.typography.labelMedium, color = AgentColors.secondary, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
        }
        if (capsule) Capsule(content = content)
        else Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) { content() }
    }
}

@Composable
private fun UserBubble(row: AgentRow) {
    Box(Modifier.fillMaxWidth().padding(start = 48.dp).semantics(mergeDescendants = true) { contentDescription = row.a11y.orEmpty() }, contentAlignment = Alignment.TopEnd) {
        Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(6.dp)) {
            row.badge?.let { badge ->
                Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
                    Icon(agentIcon(badge.symbol), null, Modifier.size(13.dp), tint = AgentColors.secondary)
                    Text(badge.text, style = MaterialTheme.typography.labelSmall, color = AgentColors.secondary)
                }
            }
            row.runs?.let { runs ->
                Box(
                    Modifier.clip(RoundedCornerShape(18.dp)).background(AgentColors.accent.copy(alpha = if (row.external == true) 0.1f else 0.22f))
                        .padding(horizontal = 14.dp, vertical = 10.dp),
                ) { InContentDirection(Block("p", r = runs)) { SelectionContainer { InlineText(runs) } } }
            }
            row.images?.takeIf { it.isNotEmpty() }?.let { PictureStrip(it, 150.dp, trailing = true) }
            row.files?.let { AttachedFiles(it, capsule = true) }
            row.steers?.forEach { s ->
                Capsule(strength = 0.8f) {
                    Icon(agentIcon(if (s.unread) "arrow.turn.down.right" else "arrow.up.forward.circle"), null, Modifier.size(14.dp), tint = AgentColors.secondary)
                    Text(s.text, Modifier.weight(1f, fill = false), style = MaterialTheme.typography.labelMedium, color = AgentColors.secondary, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    Text(s.label, style = MaterialTheme.typography.labelMedium, color = AgentColors.tertiary)
                }
            }
        }
    }
}

@Composable
private fun SteerBubble(row: AgentRow) {
    Box(Modifier.fillMaxWidth().padding(start = 64.dp).semantics(mergeDescendants = true) { contentDescription = row.a11y.orEmpty() }, contentAlignment = Alignment.TopEnd) {
        Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(4.dp)) {
            row.label?.let { label ->
                Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
                    Icon(agentIcon("arrow.up.forward.circle"), null, Modifier.size(13.dp), tint = AgentColors.secondary)
                    Text(label, style = MaterialTheme.typography.labelSmall, color = AgentColors.secondary)
                }
            }
            row.runs?.let { runs ->
                Box(Modifier.clip(RoundedCornerShape(16.dp)).background(AgentColors.accent.copy(alpha = 0.14f)).padding(horizontal = 12.dp, vertical = 8.dp)) {
                    InContentDirection(Block("p", r = runs)) { SelectionContainer { InlineText(runs, style = bodyStyle.copy(fontSize = 15.sp, lineHeight = 20.sp)) } }
                }
            }
            row.images?.takeIf { it.isNotEmpty() }?.let { PictureStrip(it, 90.dp, trailing = true) }
            row.files?.let { AttachedFiles(it, capsule = false) }
        }
    }
}

// MARK: - The reply

@Composable
private fun AssistantPart(row: AgentRow, part: Int, actions: RowActions) {
    val blocks = row.blocks.orEmpty()
    val streaming = row.streaming == true
    val last = part >= blocks.size - 1
    var menu by remember { mutableStateOf(false) }
    val menuModifier = if (streaming) Modifier else Modifier
        .pointerInput(Unit) { detectTapGestures(onLongPress = { menu = true }) }
        .semantics { onLongClick(tr("Message actions")) { menu = true; true } }
    Box(Modifier.fillMaxWidth().then(menuModifier)) {
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            blocks.getOrNull(part)?.let { MarkdownBlockView(it, Modifier.fillMaxWidth()) }
            if (last && streaming) TypingDots()
            else if (last) row.images?.takeIf { it.isNotEmpty() }?.let { PictureStrip(it, 140.dp, Modifier.padding(top = 4.dp), hideMissing = true) }
        }
        if (menu) {
            DropdownMenu(true, { menu = false }) {
                DropdownMenuItem({ Text(tr("Copy")) }, { menu = false; actions.send("agent.copyRow", "id" to row.id) }, leadingIcon = { Icon(Icons.Outlined.ContentCopy, null) })
                if (actions.canFork()) {
                    DropdownMenuItem({ Text(tr("Fork from Here")) }, { menu = false; actions.send("agent.fork", "itemId" to row.itemId) }, leadingIcon = { Icon(Icons.AutoMirrored.Outlined.CallSplit, null) })
                }
            }
        }
    }
}

// MARK: - Work

@Composable
private fun WorkGroup(row: AgentRow, actions: RowActions) {
    val open = row.open == true
    val live = row.live == true
    val failed = (row.failed ?: 0) > 0
    Column(Modifier.rowCard(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(
            Modifier.fillMaxWidth().clickable { actions.expand(row.id, !open) }.semantics {
                stateDescription = if (open) tr("Expanded") else tr("Collapsed")
            },
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(
                agentIcon(if (failed) "exclamationmark.triangle" else if (row.folded == true) "checkmark.circle" else "square.stack.3d.up"), null,
                Modifier.size(18.dp), tint = if (failed) AgentColors.orange else AgentColors.secondary,
            )
            val brush = shimmer(live, MaterialTheme.colorScheme.onSurface)
            val style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium, fontSize = 15.sp)
            Text(row.summary.orEmpty(), Modifier.weight(1f), style = if (brush != null) style.copy(brush = brush) else style, maxLines = 2, overflow = TextOverflow.Ellipsis)
            row.took?.let { Text(it, style = MaterialTheme.typography.labelMedium.copy(fontFeatureSettings = "tnum"), color = AgentColors.secondary) }
            if (live) Spinner()
            Chevron(open)
        }
        if (open) {
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                row.steps.orEmpty().forEach { StepRow(it, actions) }
            }
        } else if (!live) {
            // Folded, it still shows the images its steps looked at or made.
            row.images?.takeIf { it.isNotEmpty() }?.let { PictureStrip(it, 96.dp, Modifier.padding(start = 26.dp)) }
        }
    }
}

/** One step of a work group: what it did, its status, and its detail on tap. */
@Composable
private fun StepRow(step: Step, actions: RowActions) {
    Column(Modifier.padding(vertical = 4.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(
            Modifier.fillMaxWidth().clickable { if (step.output) actions.openOutput(step.id) else actions.expand(step.id, !step.open) },
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(agentIcon(step.symbol), null, Modifier.padding(top = 1.dp).size(18.dp), tint = if (step.failed) AgentColors.red else AgentColors.secondary)
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(step.title, Modifier.alignByBaseline(), style = MaterialTheme.typography.bodyMedium, maxLines = if (step.target == null) 3 else 1)
                    step.target?.let {
                        Text(
                            it, Modifier.weight(1f, fill = false).alignByBaseline(),
                            style = if (step.mono) monoStyle else MaterialTheme.typography.bodyMedium, color = AgentColors.secondary,
                            maxLines = 1, overflow = TextOverflow.MiddleEllipsis,
                        )
                    }
                }
                step.sub?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = AgentColors.tertiary, maxLines = 2, overflow = TextOverflow.Ellipsis) }
            }
            val small = MaterialTheme.typography.labelMedium.copy(fontFeatureSettings = "tnum")
            if (step.add != null && step.del != null) {
                Text("+${step.add}", color = AgentColors.green, style = small)
                Text("−${step.del}", color = AgentColors.red, style = small)
            }
            if (step.active) {
                step.since?.let { ElapsedText(it) }
                Spinner()
            } else if (step.failed) {
                Icon(agentIcon("xmark"), tr("Failed"), Modifier.size(14.dp), tint = AgentColors.red)
            }
            if (step.output) Icon(Icons.Outlined.ChevronRight, tr("Shows the command's output"), Modifier.size(16.dp), tint = AgentColors.tertiary)
        }
        if (step.images.isNotEmpty()) PictureStrip(step.images, 120.dp, Modifier.padding(start = 26.dp))
        if (step.open) Column(Modifier.padding(start = 26.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) { StepDetail(step, actions) }
    }
}

@Composable
private fun StepDetail(step: Step, actions: RowActions) {
    step.thought?.let {
        SelectionContainer { Text(it, style = MaterialTheme.typography.bodyMedium.copy(fontStyle = FontStyle.Italic), color = AgentColors.secondary) }
    }
    step.about?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = AgentColors.secondary) }
    step.children?.forEach { StepRow(it, actions) }
    step.out?.let { OutputPreview(it) }
    step.note?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = AgentColors.secondary) }
    if (step.canStop == true) {
        TextButton({ actions.send("agent.stopTask", "id" to step.id) }) { Text(tr("Stop Subagent"), color = AgentColors.red) }
    }
}

@Composable
private fun OutputPreview(spans: List<Ansi>) {
    Box(Modifier.heightIn(max = 220.dp).verticalScroll(rememberScrollState()).horizontalScroll(rememberScrollState())) {
        SelectionContainer { Text(ansiString(spans), style = monoStyle, softWrap = false) }
    }
}

// MARK: - Tasks, plan, approval, question

@Composable
private fun TodoCard(row: AgentRow) {
    var open by rememberSaveable(row.id) { mutableStateOf(false) }
    val done = row.done ?: 0
    val total = row.total ?: 0
    Column(Modifier.rowCard(0.85f, vertical = 12), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Column(
            Modifier.clickable { open = !open }.semantics(mergeDescendants = true) {
                contentDescription = tr("Tasks, {done} of {total} done", "done" to done, "total" to total) + (row.current?.let { tr(", now: {step}", "step" to it) } ?: "")
            },
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Icon(agentIcon("checklist"), null, Modifier.size(18.dp), tint = AgentColors.secondary)
                Text(tr("Tasks {done}/{total}", "done" to done, "total" to total), style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium, fontFeatureSettings = "tnum"))
                Text(row.current.orEmpty(), Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium, color = AgentColors.secondary, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Chevron(open)
            }
            LinearProgressIndicator({ done.toFloat() / total.coerceAtLeast(1) }, Modifier.fillMaxWidth(), drawStopIndicator = {})
        }
        if (open) {
            row.explanation?.takeIf { it.isNotEmpty() }?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = AgentColors.secondary) }
            row.todos.orEmpty().forEach { step ->
                val complete = step.status == "completed"
                val now = step.status == "in_progress"
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Icon(
                        agentIcon(if (complete) "checkmark.circle.fill" else if (now) "circle.dotted.circle" else "circle"),
                        if (complete) tr("Done") else if (now) tr("In progress") else tr("To do"), Modifier.padding(top = 1.dp).size(18.dp),
                        tint = if (complete) AgentColors.green else if (now) AgentColors.accent else AgentColors.secondary,
                    )
                    Text(
                        step.text, style = MaterialTheme.typography.bodyMedium.copy(textDecoration = if (complete) TextDecoration.LineThrough else null),
                        color = if (complete) AgentColors.secondary else Color.Unspecified,
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun PlanCard(row: AgentRow, actions: RowActions) {
    val store = actions.store
    val pending = row.pending == true
    val revising = store.revising[row.id] == true
    AgentCard(tint = if (pending) AgentColors.accent.copy(alpha = 0.12f) else null) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(agentIcon("list.bullet.clipboard"), null, Modifier.size(18.dp), tint = AgentColors.accent)
            Text(tr("Plan"), style = MaterialTheme.typography.titleSmall, color = AgentColors.accent)
        }
        MarkdownBlocks(row.blocks.orEmpty(), Modifier.fillMaxWidth())
        if (pending) {
            val decide = { build: Boolean, askFirst: Boolean, feedback: String? ->
                actions.send("agent.plan", "id" to row.requestId, "build" to build, "askFirst" to askFirst, "feedback" to feedback)
            }
            if (revising) {
                OutlinedTextField(store.feedback[row.id].orEmpty(), { store.feedback[row.id] = it }, Modifier.fillMaxWidth(), placeholder = { Text(tr("What should change?")) }, maxLines = 6)
            }
            // Narrower padding than Material's, so the three fit on one row of a phone as they do on the iPhone.
            val padding = PaddingValues(horizontal = 14.dp)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                FilledTonalButton({
                    if (revising) decide(false, false, store.feedback[row.id].orEmpty().takeIf { it.isNotBlank() })
                    else store.revising[row.id] = true
                }, contentPadding = padding) { Text(if (revising) tr("Send Feedback") else tr("Keep Planning")) }
                FilledTonalButton({ decide(true, true, null) }, contentPadding = padding) { Text(tr("Build, Ask First")) }
                Button({ decide(true, false, null) }, contentPadding = padding) { Text(tr("Build")) }
            }
        }
    }
}

@Composable
private fun ApprovalCard(row: AgentRow, actions: RowActions) {
    val pending = row.pending == true
    AgentCard(tint = if (pending) AgentColors.orange.copy(alpha = 0.14f) else null) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(agentIcon("hand.raised.fill"), null, Modifier.size(18.dp), tint = AgentColors.orange)
            Text(tr("{value} needs your permission", "value" to row.tool.orEmpty()), style = MaterialTheme.typography.titleSmall, color = AgentColors.orange)
        }
        row.text?.takeIf { it.isNotEmpty() }?.let {
            SelectionContainer { Text(it, style = monoStyle.copy(fontSize = 14.sp, lineHeight = 19.sp), maxLines = 6, overflow = TextOverflow.Ellipsis) }
        }
        row.reason?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = AgentColors.secondary) }
        if (pending) {
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedButton(
                    { actions.send("agent.decide", "id" to row.requestId, "allow" to false) }, Modifier.weight(1f).height(48.dp),
                    colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.onSurface),
                ) { Text(tr("Deny")) }
                Button({ actions.send("agent.decide", "id" to row.requestId, "allow" to true) }, Modifier.weight(1f).height(48.dp)) { Text(tr("Allow")) }
            }
        } else {
            Text(tr("Answered"), style = MaterialTheme.typography.bodySmall, color = AgentColors.secondary)
        }
    }
}

@Composable
private fun QuestionCard(row: AgentRow, actions: RowActions) {
    val store = actions.store
    val questions = row.questions.orEmpty()
    val pending = row.pending == true
    fun key(q: Question) = "${row.id}/${q.id}"
    fun send() {
        val out = questions.associate { q ->
            val picked = store.picks[key(q)].orEmpty().toMutableList()
            store.other[key(q)]?.trim()?.takeIf { it.isNotEmpty() }?.let { picked.add(it) }
            q.id to picked
        }
        actions.send("agent.answer", "id" to row.requestId, "answers" to out)
    }
    AgentCard(tint = if (pending) AgentColors.accent.copy(alpha = 0.12f) else null, spacing = 14.dp) {
        questions.forEach { q ->
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                q.header?.let { Text(it.uppercase(), style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold), color = AgentColors.secondary) }
                Text(q.text, style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium, fontSize = 15.sp))
                if (!pending) {
                    // Once answered: what was answered, in place of the choices.
                    Box(Modifier.clip(RoundedCornerShape(10.dp)).background(AgentColors.fill()).padding(horizontal = 10.dp, vertical = 6.dp)) {
                        Text(q.answer.orEmpty(), style = MaterialTheme.typography.bodyMedium, color = if (q.answered) Color.Unspecified else AgentColors.secondary)
                    }
                } else {
                    q.options.forEach { o ->
                        val on = store.picks[key(q)]?.contains(o.label) == true
                        Row(
                            Modifier.fillMaxWidth().clickable {
                                val set = store.picks[key(q)].orEmpty()
                                store.picks[key(q)] = if (!q.multi) setOf(o.label) else if (on) set - o.label else set + o.label
                                if (!q.multi && questions.size == 1) send()
                            }.padding(vertical = 4.dp).semantics { stateDescription = if (on) tr("Selected") else tr("Not selected") },
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Icon(
                                agentIcon(if (on) "checkmark.circle.fill" else "circle"), null, Modifier.size(20.dp),
                                tint = if (on) AgentColors.accent else AgentColors.secondary,
                            )
                            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(o.label, style = MaterialTheme.typography.bodyLarge)
                                o.description?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = AgentColors.secondary) }
                            }
                        }
                    }
                    if (q.other) {
                        OutlinedTextField(store.other[key(q)].orEmpty(), { store.other[key(q)] = it }, Modifier.fillMaxWidth(), placeholder = { Text(tr("Other…")) }, singleLine = true)
                    }
                }
            }
        }
        if (pending && (questions.size > 1 || questions.any { it.multi } || questions.any { !store.other[key(it)].isNullOrEmpty() })) {
            Button(::send, Modifier.align(Alignment.CenterHorizontally)) { Text(tr("Send Answers")) }
        }
    }
}

// MARK: - Lines

@Composable
private fun DividerRow(text: String, symbol: String) {
    Row(
        Modifier.fillMaxWidth().padding(vertical = 4.dp).semantics(mergeDescendants = true) {},
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        HorizontalDivider(Modifier.weight(1f).widthIn(min = 12.dp), color = AgentColors.separator)
        Row(Modifier.widthIn(max = 280.dp), horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(agentIcon(symbol), null, Modifier.size(14.dp), tint = AgentColors.secondary)
            Text(text, style = MaterialTheme.typography.labelMedium, color = AgentColors.secondary, maxLines = 3, textAlign = TextAlign.Center)
        }
        HorizontalDivider(Modifier.weight(1f).widthIn(min = 12.dp), color = AgentColors.separator)
    }
}

@Composable
private fun Notice(text: String) {
    Row(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(14.dp)).background(AgentColors.red.copy(alpha = 0.08f)).padding(12.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Icon(agentIcon("exclamationmark.triangle.fill"), null, Modifier.size(18.dp), tint = AgentColors.red)
        SelectionContainer { Text(text, style = MaterialTheme.typography.bodyMedium, color = AgentColors.red) }
    }
}

@Composable
private fun FilesRow(row: AgentRow, actions: RowActions) {
    val open = row.open == true
    val count = row.count ?: 0
    val links = LocalLinks.current
    Column(Modifier.rowCard(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(Modifier.fillMaxWidth().clickable { actions.expand(row.id, !open) }, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("±", Modifier.width(18.dp), color = AgentColors.secondary, textAlign = TextAlign.Center)
            Text(trn(count, "{count} file changed", "{count} files changed"), style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium))
            val small = MaterialTheme.typography.labelMedium.copy(fontFeatureSettings = "tnum")
            Text("+${row.add ?: 0}", color = AgentColors.green, style = small)
            Text("−${row.del ?: 0}", color = AgentColors.red, style = small)
            Box(Modifier.weight(1f))
            Chevron(open)
        }
        if (open) {
            row.changes.orEmpty().forEach { f ->
                val deleted = f.kind == "delete"
                // A changed file opens in Melon's file view, as on the desktop (a deleted one is gone).
                Row(
                    Modifier.fillMaxWidth().clickable(enabled = !deleted) { links("melon-file:" + android.net.Uri.encode(f.path, "/@+!$&'()*,;=")) }.padding(vertical = 3.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Icon(agentIcon(if (f.kind == "create") "doc.badge.plus" else if (deleted) "trash" else "doc"), null, Modifier.size(14.dp), tint = AgentColors.secondary)
                    Text(f.name, Modifier.weight(1f), style = monoStyle, color = if (deleted) AgentColors.secondary else AgentColors.accent, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
                    val small = MaterialTheme.typography.labelMedium.copy(fontFeatureSettings = "tnum")
                    Text("+${f.add}", color = AgentColors.green, style = small)
                    Text("−${f.del}", color = AgentColors.red, style = small)
                }
            }
            row.diff?.let { DiffBox(it, row.more) }
        }
    }
}

/** A diff in its own box: as tall as it is up to 360, scrolling both ways inside. */
@Composable
private fun DiffBox(lines: List<DiffLine>, more: Int?) {
    LeftToRight {
        val longest = remember(lines) { lines.maxOfOrNull { it.t.length } ?: 0 }
        Box(
            Modifier.fillMaxWidth().heightIn(max = 360.dp).clip(RoundedCornerShape(8.dp)).background(MaterialTheme.colorScheme.background.copy(alpha = 0.4f))
                .verticalScroll(rememberScrollState()).horizontalScroll(rememberScrollState()),
        ) {
            SelectionContainer {
                Column(Modifier.width(IntrinsicSize.Max).widthIn(min = 320.dp).padding(vertical = 2.dp)) {
                    lines.forEach { line ->
                        val mark = when (line.k) { "add" -> "+"; "del" -> "-"; else -> " " }
                        val color = when (line.k) {
                            "add" -> AgentColors.green
                            "del" -> AgentColors.red
                            "hunk" -> AgentColors.secondary
                            else -> Color.Unspecified
                        }
                        Row(
                            Modifier.fillMaxWidth().background(
                                when (line.k) {
                                    "add" -> AgentColors.green.copy(alpha = 0.16f)
                                    "del" -> AgentColors.red.copy(alpha = 0.16f)
                                    "hunk" -> AgentColors.fill()
                                    else -> Color.Transparent
                                },
                            ).padding(horizontal = 8.dp, vertical = 1.dp),
                        ) {
                            Text(mark, Modifier.width(16.dp), style = monoStyle, color = color)
                            Text(line.t.ifEmpty { " " }, style = monoStyle, softWrap = false, color = color)
                        }
                    }
                    if (more != null) Text(trn(more, "{count} more line", "{count} more lines"), Modifier.padding(8.dp), style = MaterialTheme.typography.bodySmall, color = AgentColors.secondary)
                }
            }
        }
    }
}

/** What the agent is doing right now: the running action with its clock, and the latest thought's last lines. */
@Composable
private fun LiveRow(row: AgentRow, actions: RowActions) {
    val accent = AgentColors.accent
    Column(
        Modifier.fillMaxWidth().drawBehind {
            drawRoundRect(accent.copy(alpha = 0.6f), Offset(0f, 6.dp.toPx()), Size(3.dp.toPx(), size.height - 12.dp.toPx()), CornerRadius(2.dp.toPx()))
        }.padding(horizontal = 12.dp, vertical = 9.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        row.action?.let { action ->
            Row(
                Modifier.fillMaxWidth().clickable(enabled = action.command) { actions.openOutput(action.itemId) },
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Spinner()
                val brush = shimmer(true, MaterialTheme.colorScheme.onSurface)
                val style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium, fontSize = 15.sp)
                Text(action.label, Modifier.weight(1f), style = if (brush != null) style.copy(brush = brush) else style, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
                if (action.elapsed != null) Text(action.elapsed, style = MaterialTheme.typography.labelMedium.copy(fontFeatureSettings = "tnum"), color = AgentColors.secondary)
                else action.since?.let { ElapsedText(it) }
                if (action.command) Icon(agentIcon("text.alignleft"), tr("Shows the command's output"), Modifier.size(16.dp), tint = AgentColors.secondary)
            }
        }
        row.thought?.let { thought ->
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                    Icon(agentIcon("brain"), null, Modifier.size(14.dp), tint = AgentColors.secondary)
                    val since = thought.since
                    if (thought.live && since != null) ElapsedText(since, prefix = tr("Thinking · "))
                    else Text(if (thought.live) tr("Thinking") else tr("Thought"), style = MaterialTheme.typography.labelMedium, color = AgentColors.secondary)
                }
                thought.lines.forEachIndexed { i, line ->
                    Text(
                        line, Modifier.alpha(0.55f + 0.45f * (i + 1) / thought.lines.size),
                        style = MaterialTheme.typography.bodySmall.copy(fontStyle = FontStyle.Italic), color = AgentColors.secondary, maxLines = 2, overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}

@Composable
private fun WorkingRow(row: AgentRow) {
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 4.dp).semantics(mergeDescendants = true) {},
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        WorkingDot()
        val style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium, fontSize = 15.sp)
        val brush = shimmer(true, AgentColors.secondary)
        val suffix = row.hint?.let { " · $it" }.orEmpty()
        val since = row.since
        if (since != null) ElapsedText(since, prefix = tr("Working for "), suffix = suffix, style = style, brush = brush)
        else Text(tr("Working{suffix}", "suffix" to suffix), style = if (brush != null) style.copy(brush = brush) else style, color = if (brush != null) Color.Unspecified else AgentColors.secondary)
    }
}

/** "Waiting on 2 background tasks · for 3m 05s" with the tasks by name under it. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun WaitingLine(title: String, since: Double?, chips: List<String>, style: androidx.compose.ui.text.TextStyle) {
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(5.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
            Spinner()
            if (since != null) ElapsedText(since, prefix = tr("{title} · for ", "title" to title), style = style)
            else Text(title, style = style, color = AgentColors.secondary, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        FlowRow(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            chips.forEach { name ->
                Box(Modifier.clip(CircleShape).background(AgentColors.fill()).padding(horizontal = 8.dp, vertical = 3.dp)) {
                    Text(name, style = MaterialTheme.typography.labelSmall, color = AgentColors.secondary, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
    }
}

@Composable
private fun Importing(row: AgentRow) {
    val failed = row.failure == true
    val color = if (failed) AgentColors.orange else AgentColors.secondary
    Column(Modifier.rowCard(vertical = 12), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(agentIcon(if (failed) "exclamationmark.triangle" else "square.and.arrow.down"), null, Modifier.size(16.dp), tint = color)
            Text(row.text.orEmpty(), style = MaterialTheme.typography.bodySmall.copy(fontWeight = FontWeight.Medium), color = color)
        }
        if (!failed) {
            val fraction = row.fraction
            if (fraction != null) LinearProgressIndicator({ fraction.toFloat() }, Modifier.fillMaxWidth(), drawStopIndicator = {})
            else LinearProgressIndicator(Modifier.fillMaxWidth())
        }
    }
}

/** An earlier branch of a turn (rewound or rewritten outside Melon), folded behind "Earlier attempt". */
@Composable
private fun EarlierAttempt(row: AgentRow, actions: RowActions) {
    val open = row.open == true
    val count = row.count ?: 0
    val outline = AgentColors.separator
    Column(
        Modifier.fillMaxWidth().drawBehind {
            drawRoundRect(
                outline, cornerRadius = CornerRadius(14.dp.toPx()),
                style = Stroke(1.dp.toPx(), pathEffect = PathEffect.dashPathEffect(floatArrayOf(4.dp.toPx(), 3.dp.toPx()))),
            )
        }.padding(horizontal = 12.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            Modifier.fillMaxWidth().clickable { actions.expand(row.id, !open) }.semantics { stateDescription = if (open) tr("Expanded") else tr("Collapsed") },
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(agentIcon("clock.arrow.circlepath"), null, Modifier.size(18.dp), tint = AgentColors.tertiary)
            Text(tr("Earlier attempt"), style = MaterialTheme.typography.bodyMedium, color = AgentColors.secondary)
            Text(trn(count, "{count} step", "{count} steps"), Modifier.weight(1f), style = MaterialTheme.typography.labelMedium, color = AgentColors.tertiary)
            Chevron(open)
        }
        if (open) {
            Column(Modifier.alpha(0.75f), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                row.steps.orEmpty().forEach { step ->
                    val message = step.message
                    if (message != null) Text(message, style = MaterialTheme.typography.bodyMedium, color = AgentColors.secondary, maxLines = 6, overflow = TextOverflow.Ellipsis)
                    else StepRow(step, actions)
                }
            }
        }
    }
}
