import Foundation
import MelonKit

// The words, symbols and choices the conversation's rows make, without any view: the iPhone's rows and the Android
// app's bridge both use them.

/// Epoch milliseconds now (the Core's clock unit).
func nowMs() -> Double { Date().timeIntervalSince1970 * 1000 }

extension AgentPresentation.Icon {
    var symbol: String {
        switch self {
        case .file: "doc.text"
        case .edit: "pencil"
        case .terminal: "terminal"
        case .search: "magnifyingglass"
        case .globe: "globe"
        case .agent: "person.2"
        case .list: "checklist"
        case .tool: "wrench.and.screwdriver"
        }
    }
}

enum AgentStepFormat {
    static func tokens(_ n: Int) -> String { n >= 1000 ? String(format: n >= 10_000 ? "%.0fk" : "%.1fk", Double(n) / 1000) : "\(n)" }

    /// What a step's line starts with.
    static func title(_ item: AgentThreadItem, _ d: AgentPresentation.ItemDescription) -> String {
        if item.isActive && item.type != "reasoning" { return d.present }
        return item.type == "reasoning" ? (item.isActive ? L("Thinking") : L("Thought")) : d.verb
    }

    static func symbol(_ item: AgentThreadItem, _ d: AgentPresentation.ItemDescription) -> String {
        switch item.type {
        case "reasoning": "brain"
        case "hook": "link"
        case "background_task": "gearshape.2"
        case "image": "photo"
        default: item.status == "failed" ? "xmark.circle" : d.icon.symbol
        }
    }

    static func subtitle(_ item: AgentThreadItem) -> String? {
        let p = item.payload
        switch item.type {
        case "subagent", "background_task":
            let parts = [p.summary ?? p.lastTool.map { L("Last: {tool}", ["tool": $0]) }, p.toolUses.map { LN($0, "{count} tool", "{count} tools") },
                         p.tokens.map { "\(tokens($0)) tokens" }].compactMap { $0 }
            return parts.isEmpty ? nil : parts.joined(separator: " · ")
        case "command_execution":
            if item.isActive { return nil }
            var parts: [String] = []
            if let c = p.exitCode { parts.append(c == 0 ? L("Exit 0") : L("Exit {c}", ["c": c])) }
            if let ms = p.durationMs { parts.append(AgentPresentation.formatElapsed(ms)) }
            return parts.isEmpty ? nil : parts.joined(separator: " · ")
        default:
            return nil
        }
    }

    /// The pictures a group of steps looked at or made.
    static func images(_ items: [AgentThreadItem]) -> [AgentImageRef] {
        var out: [AgentImageRef] = []
        for it in items where it.status != "running" && it.status != "pending" {
            // A step's own images (a Read of a picture returns it) stand for the file it read: the path only when it has none.
            let own = it.payload.images
            for r in own where !out.contains(r) && (r.path.map(AgentImageRef.drawable) ?? true) { out.append(r) }
            if own.isEmpty, let r = AgentImageRef.ofStep(type: it.type, path: it.payload.path), !out.contains(r) { out.append(r) }
        }
        return Array(out.suffix(8))
    }
}

enum EntryHelpers {
    /// A message's text and the attachments it references (`[Attached image: …]` lines, as the desktop writes them).
    static func splitAttachments(_ raw: String) -> (String, [(path: String, image: Bool)]) {
        var files: [(path: String, image: Bool)] = []
        var lines: [Substring] = []
        for line in raw.split(separator: "\n", omittingEmptySubsequences: false) {
            let l = line.trimmingCharacters(in: .whitespaces)
            if l.hasPrefix("[Attached image: "), l.hasSuffix("]") { files.append((String(l.dropFirst(17).dropLast()), true)) }
            else if l.hasPrefix("[Attached file: "), l.hasSuffix("]") { files.append((String(l.dropFirst(16).dropLast()), false)) }
            else { lines.append(line) }
        }
        var text = lines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        if text == "(see attached image)" || text == "(see attached file)" { text = "" }
        return (text, files)
    }

    /// An attached file's name without the upload's time stamp.
    static func attachmentName(_ path: String) -> String {
        (path as NSString).lastPathComponent.replacingOccurrences(of: #"^\d+-"#, with: "", options: .regularExpression)
    }
}

enum AgentRowText {
    /// Where a prompt came from, when it wasn't typed in Melon.
    static func userBadge(_ turn: AgentTurn) -> (text: String, symbol: String)? {
        switch turn.origin {
        case "external": (L("From {externalLabel}", ["externalLabel": turn.externalLabel ?? L("another app")]), "rectangle.portrait.and.arrow.right")
        case "mcp": (L("From another agent"), "point.3.connected.trianglepath.dotted")
        case "continuation": (L("Continued after a restart"), "arrow.clockwise")
        default: nil
        }
    }

    static func steerLabel(_ status: String) -> String {
        status == "sent" ? L(L("Steering…")) : status == "unread" ? L("Sent as the next message") : L("Steered")
    }

    static func steerChipLabel(_ status: String) -> String {
        status == "delivered" ? L("Steered") : status == "unread" ? L("Delivered as the next message") : L(L("Sending…"))
    }

    static func dividerSymbol(_ kind: String?) -> String {
        switch kind {
        case "external": "rectangle.portrait.and.arrow.right"
        case "restart": "arrow.clockwise"
        case "release": "terminal"
        case "fork": "arrow.triangle.branch"
        case "import": "square.and.arrow.down"
        default: "arrow.triangle.2.circlepath"
        }
    }

    static func externalRow(label: String, count: Int) -> String {
        count > 0 ? LN(count, "{count} message added in {label}", "{count} messages added in {label}", ["label": label]) : L("Continued in {label}", ["label": label])
    }

    static func notice(_ item: AgentThreadItem) -> String {
        item.payload.failureMessage ?? item.payload.text ?? L("Something went wrong.")
    }

    static func plan(_ item: AgentThreadItem, _ request: AgentThreadRequest?) -> String {
        request?.plan ?? item.payload.text ?? item.payload["plan"]?.string ?? AgentPresentation.previewArgs(item.payload.input)
    }

    /// What an approval card shows.
    static func approval(_ item: AgentThreadItem, _ request: AgentThreadRequest?) -> (requestId: String, tool: String, summary: String, reason: String?) {
        let tool = request?.tool ?? item.payload.tool ?? L("A tool")
        let args = request?.args ?? item.payload.input
        let d = AgentPresentation.describeTool(tool, args)
        return (request?.requestId ?? item.payload.requestId ?? item.itemId, tool,
                d.target.isEmpty ? AgentPresentation.previewArgs(args) : d.target, request?.reason ?? item.payload.text)
    }

    /// What a question card shows.
    @MainActor static func questions(_ item: AgentThreadItem, _ request: AgentThreadRequest?)
        -> (requestId: String, questions: [AgentConversationModel.Question], pending: Bool, answers: [String: [String]]?, skipped: Bool) {
        let rid = request?.requestId ?? item.payload.requestId ?? item.itemId
        let prompts = (request?.questions.isEmpty == false ? request!.questions : item.payload.questions)
        let questions: [AgentConversationModel.Question] = prompts.isEmpty
            ? [.init(id: rid, header: nil, text: item.payload.text ?? L("The agent has a question."), options: [], multiSelect: false, allowOther: true)]
            : prompts.map { q in .init(id: q.id, header: q.header, text: q.question, options: q.options.map { .init(label: $0.label, description: $0.description) },
                                       multiSelect: q.multiSelect, allowOther: q.allowOther || q.options.isEmpty) }
        return (rid, questions, AgentConversationModel.pending(request) && (request != nil || item.status == "pending"),
                request?.answers ?? item.payload.answers, request?.skipped ?? ["declined", "failed"].contains(item.status))
    }

    static func bannerSymbol(_ tone: AgentBanner.Tone) -> String {
        switch tone {
        case .accent: "rectangle.portrait.and.arrow.right"
        case .warn: "exclamationmark.triangle.fill"
        case .danger: "xmark.octagon.fill"
        case .info: "info.circle"
        }
    }
}

/// A unified patch ("+…", "-…", " …", "@@ …") as display lines.
enum UnifiedPatch {
    static func lines(_ patch: String) -> [(kind: String, content: String)] {
        patch.split(separator: "\n", omittingEmptySubsequences: false).compactMap { raw in
            let s = String(raw)
            if s.hasPrefix("+++") || s.hasPrefix("---") || s.hasPrefix("diff --git") || s.hasPrefix("index ") { return ("meta", s) }
            if s.hasPrefix("+") { return ("add", String(s.dropFirst())) }
            if s.hasPrefix("-") { return ("del", String(s.dropFirst())) }
            if s.hasPrefix("@@") { return ("meta", s) }
            return ("context", s.hasPrefix(" ") ? String(s.dropFirst()) : s)
        }
    }

    /// The lines a changed-files row draws (the patch's headers left out but the file names kept).
    static func shown(_ patch: String) -> [(kind: String, content: String)] {
        lines(patch).filter { $0.kind != "meta" || $0.content.hasPrefix("+++") }
    }
}
