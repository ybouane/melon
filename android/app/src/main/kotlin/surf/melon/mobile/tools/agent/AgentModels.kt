package surf.melon.mobile.tools.agent

import androidx.compose.runtime.Immutable
import kotlinx.serialization.Serializable

/* What Swift publishes (Features/AgentScreens.swift, Features/AgentRows.swift). */

@Serializable data class Option(val id: String, val title: String)

@Serializable
data class Menu(val providers: List<Provider> = emptyList(), val message: String? = null) {
    @Serializable data class Item(val id: String, val label: String, val enabled: Boolean, val selected: Boolean)
    @Serializable data class Provider(val title: String, val extra: String? = null, val items: List<Item> = emptyList())
}

@Serializable data class ScreenState(val ready: Boolean, val conversation: Boolean, val runId: String? = null, val demoScroll: List<Int>? = null)

@Serializable
data class StartState(
    val computer: String, val subtitle: String, val finding: Boolean, val modelTitle: String, val menu: Menu, val folder: String,
    val folderTitle: String, val folderDescription: String, val efforts: List<Option>, val effort: String, val thinkingOffered: Boolean,
    val thinking: Boolean, val warning: String? = null, val error: String? = null, val starting: Boolean, val focus: Int,
)

@Serializable
data class ResumeState(
    val runs: List<Run>, val earlier: List<Earlier>, val earlierShown: Boolean, val computer: String, val loading: Boolean,
    val hasMore: Boolean, val query: String, val error: String? = null, val busy: Boolean,
) {
    @Serializable data class Run(val id: String, val provider: String, val providerName: String, val title: String, val detail: String, val working: Boolean, val at: Double? = null)
    @Serializable data class Earlier(
        val id: String, val provider: String, val providerName: String, val title: String, val folder: String? = null, val status: String,
        val blocked: Boolean, val external: Boolean, val picking: Boolean, val updatedAt: Double, val confirm: String? = null, val error: String? = null,
    )
}

@Serializable
data class StatusState(
    val loaded: Boolean = false, val refreshing: Boolean = false, val error: String? = null, val empty: Boolean = true,
    val hasEarlier: Boolean = false, val loadingEarlier: Boolean = false, val page: Int = 0, val banners: List<Banner> = emptyList(),
    val tasks: List<BackgroundTask> = emptyList(), val canStopTasks: Boolean = false, val queue: List<Queued> = emptyList(),
    val line: Line = Line("none"), val note: String? = null, val placeholder: String = "", val busy: Boolean = false,
    val sending: Boolean = false, val followUp: String = "steer", val alternate: String? = null, val chip: Chip? = null,
    val meter: Meter? = null, val continueShown: Boolean = false, val continueEnabled: Boolean = false, val canFork: Boolean = false,
    val openOutput: String? = null,
) {
    @Serializable data class Button(val label: String, val primary: Boolean)
    @Serializable data class Banner(
        val id: String, val tone: String, val symbol: String, val title: String, val detail: String? = null, val mono: Boolean, val busy: Boolean,
        val buttons: List<Button>, val focusesComposer: List<Boolean>,
    )
    @Serializable data class BackgroundTask(val id: String, val kind: String, val what: String? = null, val tools: Int? = null, val since: Double? = null)
    @Serializable data class Queued(
        val turnId: String, val gate: String, val external: Boolean, val text: String, val canEdit: Boolean, val canSteer: Boolean,
        val canSend: Boolean, val canMove: Boolean, val first: Boolean, val last: Boolean,
    )
    @Serializable data class Line(
        val kind: String, val text: String? = null, val since: Double? = null, val hint: String? = null, val external: Boolean = false,
        val failed: Boolean = false, val canContinue: Boolean = false, val chips: List<String> = emptyList(),
    )
    @Serializable data class Chip(val model: String, val effort: String, val menu: Menu, val efforts: List<Option>, val effortId: String? = null)
    @Serializable data class PlanRow(val title: String, val detail: String, val used: Double, val foot: String? = null)
    @Serializable data class Part(val name: String, val tokens: String)
    @Serializable data class Meter(
        val used: Double, val percent: Int, val label: String, val contextTitle: String? = null, val contextDetail: String? = null,
        val contextUsed: Double? = null, val categories: List<Part> = emptyList(), val session: List<List<String>> = emptyList(),
        val planTitle: String? = null, val limits: List<PlanRow> = emptyList(), val updated: String? = null, val compact: Boolean,
    )
}

@Serializable data class Ansi(val t: String, val c: Int? = null, val rgb: Int? = null, val b: Boolean? = null, val d: Boolean? = null, val i: Boolean? = null, val u: Boolean? = null)

@Serializable
data class OutputState(
    val command: String, val running: Boolean, val since: Double? = null, val exitCode: Int? = null, val failed: Boolean, val stopped: Boolean,
    val took: String? = null, val cwd: String? = null, val spans: List<Ansi> = emptyList(), val empty: String, val cut: String? = null, val canStop: Boolean,
)

@Immutable @Serializable data class Run(val t: String, val b: Boolean? = null, val i: Boolean? = null, val c: Boolean? = null, val s: Boolean? = null, val l: String? = null)

@Immutable @Serializable
data class Block(
    val k: String, val r: List<Run>? = null, val level: Int? = null, val depth: Int? = null, val marker: String? = null, val done: Boolean? = null,
    val blocks: List<Block>? = null, val lang: String? = null, val text: String? = null, val tokens: List<Int>? = null,
    val head: List<List<Run>>? = null, val align: List<String>? = null, val rows: List<List<List<Run>>>? = null,
)

@Immutable @Serializable data class Picture(val key: String, val label: String)
@Immutable @Serializable data class AttachedFile(val name: String, val image: Boolean)
@Immutable @Serializable data class SteerChip(val text: String, val label: String, val unread: Boolean)
@Immutable @Serializable data class Badge(val text: String, val symbol: String)
@Immutable @Serializable data class Todo(val text: String, val status: String)
@Immutable @Serializable data class Change(val path: String, val name: String, val kind: String? = null, val add: Int, val del: Int)
@Immutable @Serializable data class DiffLine(val k: String, val t: String)
@Immutable @Serializable data class LiveAction(val label: String, val itemId: String, val since: Double? = null, val elapsed: String? = null, val command: Boolean)
@Immutable @Serializable data class Thought(val lines: List<String>, val live: Boolean, val since: Double? = null)

@Immutable @Serializable
data class Question(
    val id: String, val header: String? = null, val text: String, val options: List<Choice> = emptyList(), val multi: Boolean, val other: Boolean,
    val answer: String? = null, val answered: Boolean,
) {
    @Immutable @Serializable data class Choice(val label: String, val description: String? = null)
}

@Immutable @Serializable
data class Step(
    val id: String, val symbol: String = "", val failed: Boolean = false, val title: String = "", val target: String? = null, val mono: Boolean = false,
    val sub: String? = null, val add: Int? = null, val del: Int? = null, val active: Boolean = false, val since: Double? = null,
    val output: Boolean = false, val open: Boolean = false, val message: String? = null, val thought: String? = null, val about: String? = null,
    val children: List<Step>? = null, val out: List<Ansi>? = null, val note: String? = null, val canStop: Boolean? = null,
    val images: List<Picture> = emptyList(),
)

@Immutable @Serializable
data class AgentRow(
    val id: String, val kind: String, val itemId: String? = null, val runs: List<Run>? = null, val badge: Badge? = null,
    val external: Boolean? = null, val label: String? = null, val images: List<Picture>? = null, val files: List<AttachedFile>? = null,
    val steers: List<SteerChip>? = null, val a11y: String? = null, val blocks: List<Block>? = null, val streaming: Boolean? = null,
    val summary: String? = null, val live: Boolean? = null, val failed: Int? = null, val took: String? = null, val folded: Boolean? = null,
    val open: Boolean? = null, val steps: List<Step>? = null, val done: Int? = null, val total: Int? = null, val current: String? = null,
    val explanation: String? = null, val todos: List<Todo>? = null, val pending: Boolean? = null, val requestId: String? = null,
    val tool: String? = null, val text: String? = null, val reason: String? = null, val symbol: String? = null,
    val questions: List<Question>? = null, val changes: List<Change>? = null, val diff: List<DiffLine>? = null, val more: Int? = null,
    val add: Int? = null, val del: Int? = null, val action: LiveAction? = null, val thought: Thought? = null, val since: Double? = null,
    val hint: String? = null, val chips: List<String>? = null, val failure: Boolean? = null, val fraction: Double? = null, val count: Int? = null,
)

@Serializable data class BlockPatch(val i: Int, val block: Block)
@Serializable data class RowPatch(val id: String, val count: Int, val blocks: List<BlockPatch>, val streaming: Boolean)
@Serializable data class RowsUpdate(val reset: Boolean, val order: List<String>? = null, val rows: List<AgentRow> = emptyList(), val patches: List<RowPatch> = emptyList(), val jump: Int)

@Serializable data class DraftState(val revision: Int, val text: String)
@Serializable data class Done(val ok: Boolean)
@Serializable data class LinkTarget(val path: String? = null, val fallbacks: List<String> = emptyList(), val web: String? = null)
@Serializable data class PictureData(val data: String? = null)
@Serializable data class Dir(val name: String, val path: String)
@Serializable data class Dirs(val dirs: List<Dir> = emptyList(), val error: String? = null, val hasUp: Boolean)
@Serializable data class Up(val dir: String? = null)
@Serializable data class FileView(val path: String, val text: String? = null, val tokens: List<Int>? = null, val image: String? = null, val error: String? = null)
