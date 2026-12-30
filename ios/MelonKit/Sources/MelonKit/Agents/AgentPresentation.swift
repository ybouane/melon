import Foundation

/// What the agent conversation shows, derived from `AgentThreadState` (docs/AGENT-SESSIONS.md §16). A port of the desktop
/// pane's `presentation.ts` so the phone reads the same: a turn is the prompt, then the agent's words and its work,
/// grouped. Consecutive work items form a work group with a one-line summary ("Ran 2 commands, edited 3 files"). While a
/// turn runs its latest group stays open and the tail shows what is happening now ("Running npm test", the latest
/// thought, "Working for 1m 05s"); once it settles its work folds into one row. Pure, so the wording is tested.
public enum AgentPresentation {
    /// Item types that are "work": folded into a work group.
    static let workTypes: Set<String> = [
        "reasoning", "command_execution", "file_change", "file_read", "file_search", "web_search", "web_fetch", "mcp_tool",
        "dynamic_tool", "subagent", "background_task", "hook", "image", "system_notice",
    ]
    /// Work that has its own place while it runs (the subagent bar), so it isn't "the current action".
    static let notActions: Set<String> = ["reasoning", "system_notice", "subagent", "background_task", "hook"]

    // MARK: Describing a tool

    public enum Icon: String, Sendable { case file, edit, terminal, search, globe, agent, list, tool }

    public struct ToolDescription: Hashable, Sendable {
        public var icon: Icon
        /// What an approval asks ("run", "edit", "read", …).
        public var ask: String
        /// Past tense ("Ran", "Edited").
        public var verb: String
        public var target: String
        public var add: Int?
        public var del: Int?
    }

    public static func field(_ args: JSON?, _ keys: String...) -> String? {
        for k in keys { if let v = args?[k]?.string, !v.isEmpty { return v } }
        return nil
    }

    public static func baseName(_ p: String) -> String {
        var s = p
        while s.hasSuffix("/") { s.removeLast() }
        return s.split(separator: "/").last.map(String.init) ?? p
    }

    /// Paths relative to the project: agents often pass absolute ones.
    public static func shortPath(_ p: String, cwd: String?) -> String {
        guard let cwd, cwd != ".", !cwd.isEmpty else { return p }
        var root = cwd
        while root.hasSuffix("/") { root.removeLast() }
        return p.hasPrefix(root + "/") ? String(p.dropFirst(root.count + 1)) : p
    }

    /// Lines in `after` that aren't in `before`, and the reverse: a cheap stand-in for a real diff.
    static func lineDelta(_ before: String, _ after: String) -> (add: Int, del: Int) {
        func count(_ s: String) -> [Substring: Int] {
            var m: [Substring: Int] = [:]
            if s.isEmpty { return m }
            for l in s.split(separator: "\n", omittingEmptySubsequences: false) { m[l, default: 0] += 1 }
            return m
        }
        let a = count(before), b = count(after)
        var add = 0, del = 0
        for (l, n) in b { add += max(0, n - (a[l] ?? 0)) }
        for (l, n) in a { del += max(0, n - (b[l] ?? 0)) }
        return (add, del)
    }

    public static func previewArgs(_ args: JSON?) -> String {
        guard let args else { return "" }
        if let s = args.string { return s }
        if case .null = args { return "" }
        if case .object(let o) = args, o.isEmpty { return "" }
        let t = args.text
        return t.count > 80 ? String(t.prefix(80)) + "…" : t
    }

    /// One tool call in words (the desktop's `describeTool`).
    public static func describeTool(_ tool: String, _ args: JSON?) -> ToolDescription {
        var name = tool
        if name.hasPrefix("mcp__"), let r = name.dropFirst(5).range(of: "__") { name = String(name[r.upperBound...]) }
        let lower = name.lowercased()
        let path = field(args, "file_path", "filePath", "path", "notebook_path", "file")
        switch lower {
        case "read", "read_file", "view", "cat", "notebookread":
            return .init(icon: .file, ask: "read", verb: L("Read"), target: path.map(baseName) ?? L("a file"))
        case "write", "write_file", "create_file", "create":
            let content = field(args, "content", "text") ?? ""
            return .init(icon: .edit, ask: "create", verb: L("Created"), target: baseName(path ?? L("a file")),
                         add: path == nil ? nil : (content.isEmpty ? 0 : content.split(separator: "\n", omittingEmptySubsequences: false).count),
                         del: path == nil ? nil : 0)
        case "edit", "multiedit", "str_replace", "str_replace_editor", "apply_patch", "patch", "notebookedit":
            var add = 0, del = 0
            let edits = args?["edits"]?.array ?? [args ?? [:]]
            for e in edits {
                let d = lineDelta(e["old_string"]?.string ?? e["oldText"]?.string ?? "", e["new_string"]?.string ?? e["newText"]?.string ?? "")
                add += d.add; del += d.del
            }
            return .init(icon: .edit, ask: "edit", verb: L("Edited"), target: baseName(path ?? L("a file")),
                         add: path == nil ? nil : add, del: path == nil ? nil : del)
        case "bash", "shell", "exec", "run", "terminal", "local_shell", "command":
            let cmd = field(args, "command", "cmd") ?? args?["command"]?.array.map { $0.compactMap(\.string).joined(separator: " ") }
            let first = (cmd ?? L("a command")).split(separator: "\n", omittingEmptySubsequences: false).first.map(String.init) ?? ""
            return .init(icon: .terminal, ask: "run", verb: L("Ran"), target: first)
        case "grep", "glob", "search", "find", "ls", "list", "codebase_search", "file_search":
            let q = field(args, "pattern", "query", "glob", "path")
            let listing = lower == "ls" || lower == "list"
            return .init(icon: .search, ask: listing ? "list" : "search", verb: listing ? L("Listed") : L("Searched"), target: q ?? L("the project"))
        case "webfetch", "websearch", "fetch", "web_search", "browse":
            let q = field(args, "url", "query")
            let search = lower.contains("search")
            return .init(icon: .globe, ask: search ? L("search the web for") : "fetch", verb: search ? L("Searched the web") : L("Fetched"), target: q ?? "")
        case "task", "agent", "subagent", "dispatch_agent":
            return .init(icon: .agent, ask: L("start a subagent for"), verb: L("Delegated"), target: field(args, "description", "prompt") ?? L("a subtask"))
        case "todowrite", "todo", "update_plan", "plan":
            return .init(icon: .list, ask: L("update the plan"), verb: L("Updated the plan"), target: "")
        default:
            return .init(icon: .tool, ask: L("use {name} on", ["name": name]), verb: name, target: path.map(baseName) ?? previewArgs(args))
        }
    }

    // MARK: Describing an item

    /// What kind of step an item is, for the work-group summary.
    public enum WorkAction: String, Sendable { case command, edit, read, codeSearch, search, fetch, delegate, mcp, other, hook, notice }

    public static func workAction(_ it: AgentThreadItem) -> WorkAction {
        switch it.type {
        case "command_execution", "background_task": .command
        case "file_change": .edit
        case "file_read", "image": .read
        case "file_search": .codeSearch
        case "web_search": .search
        case "web_fetch": .fetch
        case "subagent": .delegate
        case "mcp_tool": .mcp
        case "hook": .hook
        case "system_notice": .notice
        default: .other
        }
    }

    // (each count has its own catalog entry: languages differ in their plural forms)

    static func clause(_ a: WorkAction, _ n: Int) -> String {
        switch a {
        case .command: LN(n, "Ran {count} command", "Ran {count} commands")
        case .edit: LN(n, "Edited {count} file", "Edited {count} files")
        case .read: LN(n, "Read {count} file", "Read {count} files")
        case .codeSearch: LN(n, "Searched the code", "Searched the code {count} times")
        case .search: LN(n, "Searched the web", "Searched the web {count} times")
        case .fetch: LN(n, "Fetched {count} page", "Fetched {count} pages")
        case .delegate: LN(n, "Delegated to {count} subagent", "Delegated to {count} subagents")
        case .mcp, .other: LN(n, "Used {count} tool", "Used {count} tools")
        case .hook: LN(n, "Ran {count} hook", "Ran {count} hooks")
        case .notice: LN(n, "{count} update", "{count} updates")
        }
    }

    /// Changes first, as T3 ranks them: what the agent did to the project matters most.
    static func priority(_ a: WorkAction) -> Int {
        switch a {
        case .command, .edit, .delegate: 0
        case .read, .codeSearch, .search, .fetch, .mcp: 1
        case .hook, .other: 2
        case .notice: 3
        }
    }

    /// The one-line summary of a work group: at most three clauses, changes first, the rest counted ("Ran 2 commands,
    /// edited 3 files, and 4 other steps"). Reasoning alone reads "Thought". Claude's own `tool_use_summary` wins.
    public static func summarizeWork(_ items: [AgentThreadItem]) -> String {
        if let own = items.compactMap(\.payload.groupLabel).first(where: { !$0.isEmpty }) { return own }
        let tools = items.filter { $0.type != "reasoning" }
        if tools.isEmpty { return items.count > 1 ? "Thought \(items.count) times" : L("Thought") }
        var groups: [WorkAction: (first: Int, ids: Set<String>)] = [:]
        for (i, it) in tools.enumerated() {
            let a = workAction(it)
            var g = groups[a] ?? (i, [])
            if a == .edit {
                let paths = it.payload.changes.map(\.path)
                for p in paths.isEmpty ? [it.payload.path ?? it.itemId] : paths { g.ids.insert(p) }
            } else {
                g.ids.insert(it.itemId)
            }
            groups[a] = g
        }
        let ranked = groups.map { (action: $0.key, first: $0.value.first, count: $0.value.ids.count) }
            .sorted { (priority($0.action), $0.first) < (priority($1.action), $1.first) }
        let shown = ranked.prefix(3).sorted { $0.first < $1.first }
        let rest = ranked.dropFirst(3).reduce(0) { $0 + $1.count }
        var clauses = shown.map { clause($0.action, $0.count) }
        if rest > 0 { clauses.append(LN(rest, "{count} other step", "{count} other steps")) }
        return clauses.enumerated().map { i, c in i == 0 ? c : c.prefix(1).lowercased() + c.dropFirst() }.joined(separator: ", ")
    }

    /// An item's tool name and input, the item's own fields filling in what the input lacks.
    static func toolOf(_ it: AgentThreadItem) -> (tool: String, args: JSON) {
        let p = it.payload
        if let tool = p.tool {
            if let input = p.input, input.object == nil, input != .null { return (tool, input) }
            var o = p.input?.object ?? [:]
            if let c = p.command, o["command"] == nil { o["command"] = .string(c) }
            if let path = p.path, o["file_path"] == nil, o["path"] == nil { o["file_path"] = .string(path) }
            if let q = p.query, o["pattern"] == nil, o["query"] == nil { o["query"] = .string(q) }
            if let u = p.url, o["url"] == nil { o["url"] = .string(u) }
            if let d = p.description ?? p.summary, o["description"] == nil { o["description"] = .string(d) }
            return (tool, .object(o))
        }
        switch it.type {
        case "command_execution", "background_task": return ("Bash", ["command": .string(p.command ?? "")])
        case "file_change":
            return (p.changes.contains { $0.kind == "create" } ? "Write" : "Edit", ["file_path": (p.path ?? p.changes.first?.path).map(JSON.string) ?? .null])
        case "file_read": return ("Read", ["file_path": p.path.map(JSON.string) ?? .null])
        case "file_search": return ("Grep", ["pattern": p.query.map(JSON.string) ?? .null])
        case "web_search": return ("WebSearch", ["query": p.query.map(JSON.string) ?? .null])
        case "web_fetch": return ("WebFetch", ["url": p.url.map(JSON.string) ?? .null])
        case "subagent": return ("Task", ["description": (p.description ?? p.summary).map(JSON.string) ?? .null])
        default: return (p.title ?? it.type, p.input ?? [:])
        }
    }

    public struct ItemDescription: Hashable, Sendable {
        /// Past tense ("Ran", "Edited").
        public var verb: String
        /// Present tense, while it runs ("Running", "Editing").
        public var present: String
        public var target: String
        public var icon: Icon
        /// Show the target in a monospaced font (commands).
        public var mono: Bool
        public var add: Int?
        public var del: Int?
    }

    static var present: [String: String] { [
        L("Read"): L("Reading"), L("Created"): L("Writing"), L("Edited"): L("Editing"), L("Ran"): L("Running"), L("Listed"): L("Listing"),
        L("Searched"): L("Searching for"), L("Searched the web"): L("Searching the web for"), L("Fetched"): L("Fetching"),
        L("Delegated"): L("Delegating"), L("Updated the plan"): L("Updating the plan"),
    ] }

    public static func describeItem(_ it: AgentThreadItem, cwd: String? = nil) -> ItemDescription {
        let (tool, args) = toolOf(it)
        let d = describeTool(tool, args)
        let p = it.payload
        var target = d.target
        let argPath = field(args, "file_path", "filePath", "path", "notebook_path")
        if let path = p.path ?? p.changes.first?.path ?? argPath, d.icon == .file || d.icon == .edit { target = shortPath(path, cwd: cwd) }
        if it.type == "file_change", p.changes.count > 1 { target = "\(p.changes.count) files" }
        if it.type == "subagent" {
            let t = [p.subagentType, p.description ?? p.summary].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
            if !t.isEmpty { target = t }
        }
        if it.type == "hook" {
            let n = p.hookName ?? ""
            return .init(verb: L("Hook {n}", ["n": n]).trimmingCharacters(in: .whitespaces), present: L("Running hook {n}", ["n": n]).trimmingCharacters(in: .whitespaces),
                         target: [p.hookEvent, p.hookOutcome].compactMap { $0 }.joined(separator: " · "), icon: .tool, mono: false)
        }
        if it.type == "system_notice" { return .init(verb: L("Note"), present: L("Note"), target: oneLine(p.text ?? ""), icon: .list, mono: false) }
        if it.type == "mcp_tool" || it.type == "dynamic_tool" {
            var name = p.title ?? tool
            if name.hasPrefix("mcp__"), let r = name.dropFirst(5).range(of: "__") {
                name = "\(name.dropFirst(5)[..<r.lowerBound]) · \(name[r.upperBound...])"
            }
            // What it was asked, when the input says it plainly; else a short preview of the input.
            let plain = field(args, "query", "q", "description", "prompt", "url", "path", "file_path", "command", "name")
            return .init(verb: name, present: L("Using {name}", ["name": name]), target: plain ?? (d.target == name ? "" : target), icon: .tool, mono: false)
        }
        let counted = p.changes.contains { $0.add != nil || $0.del != nil }
        let add = counted ? p.changes.reduce(0) { $0 + ($1.add ?? 0) } : d.add
        let del = counted ? p.changes.reduce(0) { $0 + ($1.del ?? 0) } : d.del
        return .init(verb: d.verb, present: present[d.verb] ?? d.verb, target: target, icon: d.icon, mono: d.icon == .terminal,
                     add: d.icon == .edit ? add : nil, del: d.icon == .edit ? del : nil)
    }

    static func oneLine(_ s: String) -> String {
        s.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.first { !$0.isEmpty } ?? ""
    }

    /// "Running npm test", "Editing src/app.ts": what the agent is doing right now.
    public static func presentTense(_ it: AgentThreadItem, cwd: String? = nil) -> String {
        let d = describeItem(it, cwd: cwd)
        return d.target.isEmpty ? d.present : "\(d.present) \(d.target)"
    }

    private static func replacing(_ s: String, _ pattern: String, _ template: String) -> String {
        guard let re = try? NSRegularExpression(pattern: pattern) else { return s }
        return re.stringByReplacingMatches(in: s, range: NSRange(s.startIndex..., in: s), withTemplate: template)
    }

    /// The last `n` non-empty lines of the latest thought, markdown stripped.
    public static func thoughtTail(_ markdown: String, _ n: Int = 4) -> [String] {
        let lines = markdown.split(separator: "\n", omittingEmptySubsequences: false).map { raw -> String in
            var l = String(raw)
            l = replacing(l, #"!?\[([^\]]*)\]\([^)]*\)"#, "$1")
            l = replacing(l, #"^[ \t]*(?:#{1,6}|[-*+]|\d+\.)[ \t]+"#, "")
            l = replacing(l, #"`+|\*\*|~~"#, "")
            l = replacing(l, #"(^|[^\w*])[*_]([^*_\n]+)[*_](?![\w*])"#, "$1$2")
            return l.trimmingCharacters(in: .whitespaces)
        }.filter { !$0.isEmpty }
        return Array(lines.suffix(n))
    }

    // MARK: Time and phase

    /// "48s", "1m 05s", "2h 03m".
    public static func formatElapsed(_ ms: Double) -> String {
        let s = max(0, Int(ms / 1000))
        let m = s / 60
        if m == 0 { return L("{seconds}s", ["seconds": s]) }
        let h = m / 60
        if h == 0 { return L("{minutes}m {seconds}s", ["minutes": m, "seconds": String(format: "%02d", s % 60)]) }
        return L("{hours}h {minutes}m", ["hours": h, "minutes": String(format: "%02d", m % 60)])
    }

    static var phaseHints: [String: String] { [
        "starting": L("Starting"), "requesting": L("Waiting for the model"), "thinking": L("Thinking"), "compacting": L("Compacting context"),
        "waiting_on_you": L("Waiting for you"), "settling": L("Finishing"),
    ] }

    /// The phase hint after "Working for …": "Retrying 2/10 in 8s", "Thinking · ~1.2k tokens", "Compacting context".
    public static func phaseHint(_ live: AgentLive?) -> String? {
        guard let live else { return nil }
        if let h = live.hint, !h.isEmpty { return h }
        if live.phase == "retrying", let r = live.retry {
            let of = r.max.map { "\(r.attempt)/\($0)" } ?? "\(r.attempt)"
            let wait = r.delayMs.map { L(" in {value}s", ["value": max(1, Int(($0 / 1000).rounded()))]) } ?? ""
            return (r.why.map { "\($0) · " } ?? "") + L("Retrying {attempt}", ["attempt": of]) + wait
        }
        if live.phase == "thinking", let t = live.thinkingTokens, t > 0 {
            let k = t >= 1000 ? (t >= 10_000 ? "\(Int((Double(t) / 1000).rounded()))k" : String(format: "%.1fk", Double(t) / 1000)) : "\(t)"
            return L("Thinking · ~{k} tokens", ["k": k])
        }
        return phaseHints[live.phase]
    }

    // MARK: Todos and files

    public static func todoSummary(_ steps: [AgentTodoStep]) -> (done: Int, total: Int, current: String?) {
        let done = steps.filter { $0.status == "completed" }.count
        let current = steps.first { $0.status == "in_progress" }?.text ?? steps.first { $0.status == "pending" }?.text
        return (done, steps.count, done < steps.count ? current : nil)
    }

    /// Files of a unified diff, with line counts.
    public static func diffFiles(_ patch: String) -> [AgentFileChange] {
        var out: [AgentFileChange] = []
        var cur: AgentFileChange?
        for line in patch.split(separator: "\n", omittingEmptySubsequences: false) {
            if line.hasPrefix("diff --git ") {
                if let c = cur { out.append(c) }
                let path = line.range(of: " b/").map { String(line[$0.upperBound...]) } ?? String(line.dropFirst(11))
                cur = AgentFileChange(path: path, kind: "modify", add: 0, del: 0)
            } else if line.hasPrefix("+++ ") {
                let p = line.dropFirst(4)
                if p != "/dev/null" {
                    let path = p.hasPrefix("b/") ? String(p.dropFirst(2)) : String(p)
                    if cur == nil { cur = AgentFileChange(path: path, kind: "modify", add: 0, del: 0) } else { cur?.path = path }
                }
            } else if line.hasPrefix("--- ") {
                if line == "--- /dev/null" { cur?.kind = "create" }
            } else if line.hasPrefix("new file mode") {
                cur?.kind = "create"
            } else if line.hasPrefix("deleted file mode") {
                cur?.kind = "delete"
            } else if line.hasPrefix("+") {
                if var c = cur { c.add = (c.add ?? 0) + 1; cur = c }
            } else if line.hasPrefix("-") {
                if var c = cur { c.del = (c.del ?? 0) + 1; cur = c }
            }
        }
        if let c = cur { out.append(c) }
        return out
    }

    /// Files a turn changed: its checkpoint's diff (ground truth), else what its edit items say.
    public static func turnFiles(_ items: [AgentThreadItem]) -> (files: [AgentFileChange], diff: String?) {
        let cp = items.last { $0.type == "checkpoint" }
        if let cp {
            let fromDiff = cp.payload.diff.map(diffFiles) ?? []
            let files = fromDiff.isEmpty ? cp.payload.changes : fromDiff
            if !files.isEmpty { return (files, cp.payload.diff) }
        }
        var order: [String] = []
        var by: [String: AgentFileChange] = [:]
        for it in items where it.type == "file_change" && it.status == "completed" {
            for c in it.payload.changes {
                if let prev = by[c.path] {
                    by[c.path] = AgentFileChange(path: c.path, kind: prev.kind ?? c.kind, add: (prev.add ?? 0) + (c.add ?? 0), del: (prev.del ?? 0) + (c.del ?? 0))
                } else {
                    order.append(c.path)
                    by[c.path] = AgentFileChange(path: c.path, kind: c.kind, add: c.add ?? 0, del: c.del ?? 0)
                }
            }
        }
        return (order.compactMap { by[$0] }, cp?.payload.diff)
    }

    /// A divider's words: its own text, else what its kind says.
    public static func dividerText(_ it: AgentThreadItem) -> String {
        if let t = it.payload.text, !t.isEmpty { return t }
        switch it.payload.divider {
        case "external": return L("Messages added in another app")
        case "restart": return L("The agent restarted")
        case "release": return L("Handed off to the terminal")
        case "import": return L("Imported history")
        default: return ""
        }
    }

    /// "Importing history… 42%", or why it stopped.
    public static func importLabel(_ p: AgentImportProgress) -> String {
        if let e = p.error, !e.isEmpty { return L("Couldn't import all of the history: {e}", ["e": e]) }
        let what = switch p.phase {
        case "recent": L("Importing the latest messages")
        case "subagents": L("Importing subagents")
        case "reparse": L("Re-reading the session")
        default: L("Importing history")
        }
        return p.fraction.map { "\(what)… \(Int(($0 * 100).rounded()))%" } ?? "\(what)…"
    }

    public static func compactionLabel(_ it: AgentThreadItem) -> String {
        if it.status == "running" { return L("Compacting context") }
        if it.status == "failed" { return L("Context compaction failed") }
        func k(_ n: Int) -> String { n >= 1000 ? "\(Int((Double(n) / 1000).rounded()))k" : "\(n)" }
        if let pre = it.payload.preTokens, let post = it.payload.postTokens, pre > 0, post > 0 { return L("Compacted · {value} → {value2} tokens", ["value": k(pre), "value2": k(post)]) }
        return L("Compacted the conversation")
    }
}

// MARK: - The timeline

/// One row of the conversation.
public struct AgentTimelineRow: Identifiable, Hashable, Sendable {
    public struct LiveAction: Hashable, Sendable {
        public var item: AgentThreadItem
        public var label: String
        public var elapsedMs: Double?
    }
    public struct LiveThought: Hashable, Sendable {
        public var lines: [String]
        public var startedAt: Double?
        public var live: Bool
    }

    public enum Kind: Hashable, Sendable {
        case user(turn: AgentTurn, text: String, item: AgentThreadItem?)
        case assistant(item: AgentThreadItem, text: String, streaming: Bool)
        /// Consecutive work. `folded`: a settled turn's work in one row (`tookMs` = how long the turn worked).
        case work(turnId: String, items: [AgentThreadItem], summary: String, live: Bool, failed: Int, tookMs: Double?, folded: Bool)
        case todo(item: AgentThreadItem)
        case plan(item: AgentThreadItem, request: AgentThreadRequest?)
        case approval(item: AgentThreadItem, request: AgentThreadRequest?)
        case question(item: AgentThreadItem, request: AgentThreadRequest?)
        case divider(item: AgentThreadItem, text: String)
        case notice(item: AgentThreadItem)
        case files(turn: AgentTurn, files: [AgentFileChange], diff: String?)
        /// What is happening now: the running action and the latest thought.
        case live(action: LiveAction?, thought: LiveThought?)
        /// "Working for 1m 05s · <hint>" at the end of a running turn.
        case working(since: Double?, phase: String?, hint: String?)
        /// "Waiting on 2 background tasks · for 3m": no turn runs, but work the agent started in the background still
        /// does (it comes back when that finishes).
        case waiting(since: Double, tasks: [AgentBackground.Task])
        /// "3 messages added in Claude Code (Terminal)" before a turn written outside Melon.
        case external(turn: AgentTurn, label: String, count: Int)
        /// "Importing history… 42%" while the native session's history is still coming in.
        case importing(AgentImportProgress)
        /// A turn's earlier branch, collapsed ("Earlier attempt").
        case earlier(turnId: String, items: [AgentThreadItem])
        /// A message sent into the running turn (a steer), where it landed between the turn's work. `first`: the first of
        /// back-to-back steers (they share one label).
        case steer(item: AgentThreadItem, text: String, status: String, first: Bool)
    }

    public var id: String
    public var kind: Kind
}

extension AgentPresentation {
    /// The request an approval / question item stands for.
    static func request(for it: AgentThreadItem, in state: AgentThreadState) -> AgentThreadRequest? {
        if let id = it.payload.requestId, let r = state.requests[id] { return r }
        return state.requests.values.first { $0.itemId == it.itemId }
    }

    /// `lastTurns`: only the newest turns (a long thread renders the end first and grows upward as it's scrolled).
    public static func timeline(_ state: AgentThreadState, cwd: String? = nil, lastTurns: Int? = nil) -> [AgentTimelineRow] {
        var rows: [AgentTimelineRow] = []
        if let p = state.thread?.importProgress { rows.append(.init(id: "importing", kind: .importing(p))) }
        let all = state.timelineTurns
        let turns = lastTurns.map { Array(all.suffix(max(1, $0))) } ?? all
        let lastActive = turns.last(where: \.isActive)
        // Turns written outside Melon come in runs: one "N messages added in …" row at a run's first turn, counting the
        // whole run (none when the Core already marked it with a divider), as on the Mac.
        var extRuns: [String: (count: Int, divided: Bool)] = [:]
        for (k, t) in turns.enumerated() where t.origin == "external" && (k == 0 || turns[k - 1].origin != "external") {
            var count = 0, divided = false
            var j = k
            while j < turns.count, turns[j].origin == "external" {
                for i in state.turnItems(turns[j].turnId) {
                    if i.type == "divider" && i.payload.divider == "external" { divided = true }
                    if i.type == "user_message" || i.type == "assistant_message" { count += 1 }
                }
                j += 1
            }
            extRuns[t.turnId] = (count, divided)
        }
        for turn in turns {
            let live = turn.turnId == lastActive?.turnId
            let items = state.turnItems(turn.turnId)
            let userItem = items.first { $0.type == "user_message" && $0.payload.steer == nil }
            let prompt = userItem?.payload.text ?? turn.text
            // Every later user message is a steer: it shows where it was read, splitting the work around it (as on the Mac).
            let steerItems = items.filter { $0.type == "user_message" && $0.itemId != userItem?.itemId && !($0.payload.text ?? "").isEmpty }
            let inline = Set(steerItems.compactMap { $0.payload.steer?.uuid })
            // The Core's own divider ("3 messages added in Claude Code") says it already.
            if let run = extRuns[turn.turnId], !run.divided {
                rows.append(.init(id: "\(turn.turnId):ext", kind: .external(turn: turn, label: turn.externalLabel ?? L("another app"), count: run.count)))
            }
            if !prompt.isEmpty {
                // Steers with a row of their own leave the prompt's chips (the rest are still on their way).
                var shown = turn
                shown.steers.removeAll { inline.contains($0.uuid) }
                rows.append(.init(id: "\(turn.turnId):user", kind: .user(turn: shown, text: prompt, item: userItem)))
            }
            let earlier = state.supersededItems(turn.turnId)
            if !earlier.isEmpty { rows.append(.init(id: "\(turn.turnId):earlier", kind: .earlier(turnId: turn.turnId, items: earlier))) }

            // Work gathered between other rows; a settled turn folds all its work into one group.
            let settledFold = !live && items.contains { workTypes.contains($0.type) && $0.type != "reasoning" && $0.type != "system_notice" }
            var group: [AgentThreadItem] = []
            var foldAt = -1
            var allWork: [AgentThreadItem] = []
            func flush() {
                guard let first = group.first else { return }
                if settledFold {
                    allWork += group
                    if foldAt < 0 {
                        foldAt = rows.count
                        rows.append(.init(id: "\(turn.turnId):work", kind: .work(turnId: turn.turnId, items: [], summary: "", live: false, failed: 0, tookMs: nil, folded: true)))
                    }
                } else {
                    rows.append(.init(id: "\(turn.turnId):g:\(first.itemId)",
                                      kind: .work(turnId: turn.turnId, items: group, summary: summarizeWork(group), live: live && group.contains(where: \.isActive),
                                                  failed: group.filter { $0.status == "failed" }.count, tookMs: nil, folded: false)))
                }
                group = []
            }
            for it in items {
                if it.type == "checkpoint" { continue }
                if it.type == "user_message" {
                    guard steerItems.contains(where: { $0.itemId == it.itemId }) else { continue }
                    flush()
                    var first = true
                    if let last = rows.last, case .steer = last.kind { first = false }
                    rows.append(.init(id: "item:\(it.itemId)", kind: .steer(item: it, text: it.payload.text ?? "",
                                                                         status: it.payload.steer?.status ?? "delivered", first: first)))
                    continue
                }
                if workTypes.contains(it.type) { group.append(it); continue }
                flush()
                let key = "item:\(it.itemId)"
                switch it.type {
                case "assistant_message":
                    if !(it.payload.text ?? "").isEmpty || it.streaming {
                        rows.append(.init(id: key, kind: .assistant(item: it, text: it.payload.text ?? "", streaming: it.streaming && live)))
                    }
                case "todo_list":
                    rows.append(.init(id: key, kind: .todo(item: it)))
                case "proposed_plan":
                    rows.append(.init(id: key, kind: .plan(item: it, request: request(for: it, in: state))))
                case "approval_request":
                    let r = request(for: it, in: state)
                    let pending = r.map { $0.status == "pending" } ?? (it.status == "pending")
                    let isPlan = r?.kind == "plan_review" || (it.payload.tool ?? r?.tool) == "ExitPlanMode"
                    // A decided plan stays (its text); a decided tool approval has nothing left to show.
                    if pending || isPlan { rows.append(.init(id: key, kind: isPlan ? .plan(item: it, request: r) : .approval(item: it, request: r))) }
                case "user_input_request":
                    let r = request(for: it, in: state)
                    // Questions stay once answered, showing the answers (T3 does too).
                    rows.append(.init(id: key, kind: .question(item: it, request: r)))
                case "compaction":
                    rows.append(.init(id: key, kind: .divider(item: it, text: compactionLabel(it))))
                // "Forked from …" closes the copied conversation: after the turn's files (below).
                case "divider" where it.payload.divider != "fork":
                    rows.append(.init(id: key, kind: .divider(item: it, text: dividerText(it))))
                case "error":
                    rows.append(.init(id: key, kind: .notice(item: it)))
                default:
                    break
                }
            }
            flush()
            // A pending request no item stands for: its card still shows, at the turn's end.
            let shown = Set(items.compactMap(\.payload.requestId))
            for r in state.requests.values.sorted(by: { $0.createdAt < $1.createdAt })
            where r.turnId == turn.turnId && r.status == "pending" && !shown.contains(r.requestId) && (r.itemId.flatMap { state.items[$0] } == nil) {
                let question = r.kind == "question" || r.kind == "elicitation"
                var payload: [String: JSON] = ["requestId": .string(r.requestId)]
                if let t = r.tool { payload["tool"] = .string(t) }
                if let a = r.args { payload["input"] = a }
                if let q = r.payload["questions"] { payload["questions"] = q }
                if let reason = r.reason { payload["text"] = .string(reason) }
                if let plan = r.plan { payload["plan"] = .string(plan) }
                let it = AgentThreadItem(itemId: "req:\(r.requestId)", turnId: turn.turnId, ordinal: Int.max,
                                         type: question ? "user_input_request" : "approval_request", status: "pending", payload: AgentItemPayload(.object(payload)))
                let kind: AgentTimelineRow.Kind = question ? .question(item: it, request: r)
                    : (r.kind == "plan_review" || r.tool == "ExitPlanMode") ? .plan(item: it, request: r) : .approval(item: it, request: r)
                rows.append(.init(id: "req:\(r.requestId)", kind: kind))
            }
            if settledFold, foldAt >= 0 {
                var took: Double?
                if let s = turn.startedAt, let c = turn.completedAt, c > s { took = c - s }
                rows[foldAt] = .init(id: "\(turn.turnId):work", kind: .work(turnId: turn.turnId, items: allWork, summary: summarizeWork(allWork), live: false,
                                                                         failed: allWork.filter { $0.status == "failed" }.count, tookMs: took, folded: true))
            }
            if !live {
                let f = turnFiles(items)
                if !f.files.isEmpty { rows.append(.init(id: "\(turn.turnId):files", kind: .files(turn: turn, files: f.files, diff: f.diff))) }
            } else {
                // What is happening now: a thought that is still streaming, else the running action (subagents have their own
                // bar), with the latest thought under it when that thought is the newest work.
                let lastWork = items.last { workTypes.contains($0.type) && $0.type != "system_notice" }
                let thinking = lastWork?.type == "reasoning" ? lastWork : nil
                let running = (thinking?.isActive ?? false) ? nil
                    : items.last { workTypes.contains($0.type) && !notActions.contains($0.type) && $0.isActive }
                let thoughtText = thinking?.payload.text ?? ""
                if running != nil || !thoughtText.isEmpty {
                    let action = running.map { r in
                        AgentTimelineRow.LiveAction(item: r, label: presentTense(r, cwd: cwd), elapsedMs: state.progress[r.itemId] ?? r.payload.elapsedMs)
                    }
                    let thought = thoughtText.isEmpty ? nil
                        : AgentTimelineRow.LiveThought(lines: thoughtTail(thoughtText), startedAt: thinking?.startedAt, live: thinking?.isActive ?? false)
                    rows.append(.init(id: "\(turn.turnId):live", kind: .live(action: action, thought: thought)))
                }
            }
            if let forked = items.first(where: { $0.type == "divider" && $0.payload.divider == "fork" }) {
                rows.append(.init(id: "item:\(forked.itemId)", kind: .divider(item: forked, text: dividerText(forked))))
            }
        }
        if let lastActive {
            rows.append(.init(id: "working", kind: .working(since: lastActive.startedAt ?? lastActive.requestedAt ?? state.live?.since,
                                                            phase: state.live?.phase, hint: phaseHint(state.live))))
        } else if let b = state.thread?.background, !b.tasks.isEmpty {
            rows.append(.init(id: "waiting", kind: .waiting(since: b.since, tasks: b.tasks)))
        }
        return rows
    }

    /// "Waiting on 2 background tasks".
    public static func waitingTitle(_ count: Int) -> String { LN(count, "Waiting on {count} background task", "Waiting on {count} background tasks") }

    /// A background task by name: its label, else "command bg9" / "subagent a1".
    public static func backgroundTaskLabel(_ t: AgentBackground.Task) -> String {
        if let l = t.label { return l }
        let what = switch t.kind { case "agent": "subagent"; case "command": "command"; case "monitor": "monitor"; default: "task" }
        return "\(what) \(t.id)"
    }

    /// The tasks' chips: at most `max` names (each cut to `length` characters), then "+N more".
    public static func backgroundChips(_ tasks: [AgentBackground.Task], max: Int = 4, length: Int = 32) -> [String] {
        let names = tasks.prefix(max).map { t in
            let l = backgroundTaskLabel(t).replacingOccurrences(of: "\n", with: " ")
            return l.count > length ? String(l.prefix(length - 1)).trimmingCharacters(in: .whitespaces) + "…" : l
        }
        return tasks.count > max ? names + [L("+{value} more", ["value": tasks.count - max])] : names
    }

    /// Live subagents and background tasks, for the bar above the composer.
    public static func liveSubagents(_ state: AgentThreadState) -> [AgentThreadItem] {
        // Running means: in the turn that runs now, or background work while the thread still has some. A row whose end
        // never reached the phone doesn't stay in the bar for hours.
        let active = state.activeTurn?.turnId
        let bg = state.thread?.background?.tasks.isEmpty == false
        return state.items.values.filter {
            ($0.type == "subagent" || $0.type == "background_task") && $0.isActive
                && ($0.turnId == active || (($0.type == "background_task" || $0.payload.background) && bg))
        }
            .sorted { ($0.startedAt ?? 0, $0.itemId) < ($1.startedAt ?? 0, $1.itemId) }
    }

    /// Pending requests ("needs you"), oldest first.
    public static func pendingRequests(_ state: AgentThreadState) -> [AgentThreadRequest] {
        state.requests.values.filter { $0.status == "pending" }.sorted { $0.createdAt < $1.createdAt }
    }

    public enum NowTone: String, Sendable { case needs, busy, external }

    /// One line under the header: needs you, an external holder, background work.
    public static func nowLine(_ state: AgentThreadState, now: Double = Date().timeIntervalSince1970 * 1000) -> (tone: NowTone, text: String)? {
        let need = pendingRequests(state).first
        let pendingItem = need == nil
            ? state.items.values.first { ($0.type == "approval_request" || $0.type == "user_input_request") && $0.status == "pending" } : nil
        if need != nil || pendingItem != nil {
            let tool = need?.tool ?? pendingItem?.payload.tool
            let input = need?.args ?? pendingItem?.payload.input
            let kind = need?.kind ?? (pendingItem?.type == "user_input_request" ? "question" : "approval")
            if kind == "question" || kind == "elicitation" { return (.needs, L("Needs you: answer a question")) }
            if kind == "plan_review" || tool == "ExitPlanMode" { return (.needs, L("Needs you: review the plan")) }
            let d = describeTool(tool ?? "tool", input)
            let target = d.icon == .edit || d.icon == .file ? baseName(d.target) : d.target
            return (.needs, L("Needs you: {ask}", ["ask": target.isEmpty ? d.ask : "\(d.ask) \(target)"]))
        }
        let bg = liveSubagents(state).filter { $0.type == "background_task" || $0.payload.background }
        if !bg.isEmpty { return (.busy, LN(bg.count, "{count} background task running", "{count} background tasks running")) }
        return nil
    }
}

// MARK: - Banners and the queue

/// A banner above the composer (ownership, retries, a held queue), most important first.
public struct AgentBanner: Identifiable, Hashable, Sendable {
    public enum Tone: String, Sendable { case info, warn, danger, accent }
    public enum Action: Hashable, Sendable {
        case follow, stopFollowing, queueWhenFree, forkNow, takeOver, cancelTakeOver, takeBack, copyCommand(String), resumeQueue
    }
    public struct Button: Hashable, Sendable {
        public var label: String
        public var action: Action
        public var primary: Bool
    }
    public var id: String
    public var tone: Tone
    public var title: String
    public var detail: String?
    public var busy: Bool
    public var buttons: [Button]
}

extension AgentPresentation {
    /// The ownership banner: a session handed off to the terminal, or one that can't be carried on. Another app having
    /// the session open shows nothing: sending still works, as in T3 (Claude resumes from the file; Codex refuses with its
    /// own reason, shown on the turn). `handoff: false` (an older Core) leaves the buttons out.
    public static func ownershipBanner(_ av: AgentAvailability?, resumeCommand: AgentResumeCommand?, handoff: Bool = true) -> AgentBanner? {
        guard let av else { return nil }
        switch av.availability {
        case "released":
            var buttons: [AgentBanner.Button] = []
            if let c = resumeCommand?.command { buttons.append(.init(label: L("Copy Command"), action: .copyCommand(c), primary: true)) }
            if handoff { buttons.append(.init(label: L("Take Back"), action: .takeBack, primary: resumeCommand == nil)) }
            return .init(id: "ownership", tone: .info, title: L("Handed off to the terminal"),
                         detail: resumeCommand?.command ?? L("Melon closed its session so another app can carry it on."), busy: false, buttons: buttons)
        case "unavailable":
            return .init(id: "ownership", tone: .warn, title: L("This session can't be carried on here"), detail: av.reasonText ?? av.reason,
                         busy: false, buttons: handoff ? [.init(label: L("Fork into This Space"), action: .forkNow, primary: true)] : [])
        default:
            return nil
        }
    }

    public static func retryBanner(_ live: AgentLive?) -> AgentBanner? {
        guard let live, live.phase == "retrying", let r = live.retry else { return nil }
        let of = r.max.map { "\(r.attempt)/\($0)" } ?? "\(r.attempt)"
        let wait = r.delayMs.map { L(" in {value}s", ["value": max(1, Int(($0 / 1000).rounded()))]) } ?? ""
        return .init(id: "retry", tone: .warn, title: (r.why ?? L("The provider is busy")) + " · " + L("Retrying {attempt}", ["attempt": of]) + wait, detail: nil, busy: true, buttons: [])
    }

    /// A held queue (after a restart, a Stop, a usage limit): what holds it and how to let it go.
    public static func pausedBanner(_ thread: AgentThreadInfo?, queued: Int) -> AgentBanner? {
        guard let p = thread?.queuePaused, queued > 0 else { return nil }
        let why = switch p.reason {
        case "core_restart": L("Melon restarted, so the queue is on hold.")
        case "stopped": L("You stopped the agent, so the queue is on hold.")
        case "usage_limit": p.resumesAt.map { L("Usage limit reached. The queue resumes at {value}.", ["value": Date(timeIntervalSince1970: $0 / 1000).formatted(Date.FormatStyle(date: .omitted, time: .shortened).locale(L10n.locale))]) } ?? L("Usage limit reached. The queue waits until it resets.")
        default: L("The agent stopped, so the queue is on hold.")
        }
        return .init(id: "paused", tone: .info, title: LN(queued, "{count} message waiting", "{count} messages waiting"), detail: why, busy: false,
                     buttons: [.init(label: L("Resume Queue"), action: .resumeQueue, primary: true)])
    }

    /// "Next", "When Claude Code closes", "Parked".
    public static func gateLabel(_ t: AgentTurn, holder: String?) -> String {
        switch t.gate {
        case "external_free": L("When {holder} closes", ["holder": holder ?? L("the other app")])
        case "manual": L("Parked")
        default: L("Next")
        }
    }
}
