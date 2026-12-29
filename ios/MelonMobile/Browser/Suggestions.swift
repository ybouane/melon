import Foundation
import MelonKit

/// One address-field suggestion.
struct Suggestion: Identifiable, Hashable {
    enum Kind: Hashable {
        case open(URL), search(String), switchTo(TabRef), syncedTab(String), history(URL), favorite(URL)
        /// A new tool tab in the selected Space (on its computer).
        case newTool(ToolKind)
        /// Asks for the agent's request next ("New Agent…").
        case agentMode
        /// Starts an agent run with the typed request.
        case agent(OmniAgent, String)
        /// `> command`: a new terminal running it.
        case runCommand(String)
    }
    var id: String
    var kind: Kind
    var title: String
    var subtitle: String?
    var symbol: String
    var url: URL?
}

extension Suggestion {
    /// Opens or starts something in the Space's computer rather than a web page.
    var isTool: Bool {
        switch kind {
        case .newTool, .agentMode, .agent, .runCommand: true
        default: false
        }
    }
}

/// Ranks suggestions from what's typed. In a computer's Space the field is an omnibar for its tools too: `> command`
/// runs in a new terminal, tool names open that tool, and a sentence can go straight to an agent. Then the direct URL /
/// search, open tabs, favorites and history.
@MainActor
enum SuggestionEngine {
    /// The tools the address field can open, with the words that find each.
    static let tools: [(kind: ToolKind, words: [String])] = [
        (.terminal, ["terminal", "shell", "zsh", "bash", "console", "command"]),
        (.agents, ["agent", "claude", "codex", "ai", "assistant", "chat"]),
        (.files, ["files", "finder", "explorer", "folder", "browse"]),
        (.git, ["git", "commit", "branch", "diff", "changes"]),
        (.notes, ["notes", "note"]),
    ]

    static func toolTitle(_ kind: ToolKind) -> String {
        switch kind {
        case .terminal: L("New Terminal")
        case .agents: L("New Agent")
        default: kind.title
        }
    }

    /// The address to fill in after what's typed (Chrome's inline autocomplete): the most visited site in history, a
    /// favorite or an open tab whose address starts with it. Up to the host while the host is being typed, the whole
    /// address once a path is. nil when nothing starts with it, or it's a search (spaces) or a `> command`.
    static func inlineCompletion(for typed: String, model: AppModel) -> (text: String, url: URL)? {
        let q = typed.lowercased()
        guard !q.isEmpty, !q.contains(" "), !q.hasPrefix(">") else { return nil }
        let typedHost = !q.contains("/")
        var best: (text: String, url: URL, score: Double)?
        func consider(_ raw: String, _ weight: Double) {
            guard let url = URL(string: raw), url.scheme == "https" || url.scheme == "http" else { return }
            let s = stripScheme(raw)
            guard s.hasPrefix(q) else { return }
            var full = typedHost ? String(s.prefix(while: { $0 != "/" })) : s
            if full.hasSuffix("/") { full.removeLast() }
            guard full.count > q.count else { return }
            // Shorter completions first (the site before one of its pages), then how much it's used.
            let score = weight - Double(full.count) * 0.01
            if best == nil || score > best!.score {
                // The site itself: its scheme, host and port (a dev server's page is not at port 80).
                var site = URLComponents(url: url, resolvingAgainstBaseURL: true)
                site?.path = ""
                site?.query = nil
                site?.fragment = nil
                site?.user = nil
                site?.password = nil
                let target = typedHost ? site?.url ?? url : url
                best = (typed + full.dropFirst(q.count), target, score)
            }
        }
        for h in model.phone.history(in: model.historyProfile).prefix(2000) { consider(h.url, Double(min(h.visits, 40)) + 2) }
        for f in model.phone.favorites { consider(f.url, 30) }
        for t in model.phone.sortedTabs { consider(t.url, 10) }
        return best.map { ($0.text, $0.url) }
    }

    static func suggestions(for raw: String, model: AppModel, agentMode: Bool = false,
                            completion: URL? = nil, remote: [String] = []) -> [Suggestion] {
        let text = raw.trimmingCharacters(in: .whitespaces)
        let hasTools = model.selectedSpaceHasTools
        // Notes need no computer: any synced Space offers them.
        let hasNotes = model.spaceHasNotes(model.selectedSpaceId)
        let spaceName = model.name(for: model.selectedSpaceId)
        if agentMode {
            guard hasTools, !text.isEmpty else { return [] }
            return OmniAgent.allCases.map {
                Suggestion(id: "agent-\($0.rawValue)", kind: .agent($0, text), title: text, subtitle: L("Ask {value} in {spaceName}", ["value": $0.title, "spaceName": spaceName]), symbol: "sparkles")
            }
        }
        guard !text.isEmpty else { return [] }
        let q = text.lowercased()
        var out: [Suggestion] = []
        var seen = Set<String>()
        func add(_ s: Suggestion) {
            let key = s.url.map(normalize) ?? s.id
            guard seen.insert(key).inserted else { return }
            out.append(s)
        }

        if hasTools, text.hasPrefix(">") {
            let command = text.dropFirst().trimmingCharacters(in: .whitespaces)
            if !command.isEmpty {
                add(Suggestion(id: "run", kind: .runCommand(command), title: command, subtitle: L("Run in a new terminal · {spaceName}", ["spaceName": spaceName]),
                               symbol: "apple.terminal"))
            }
        }
        // The address filled in after what's typed: what Go opens.
        if let completion {
            add(Suggestion(id: "complete", kind: .open(completion), title: URLInput.display(completion), subtitle: L("Open address"),
                           symbol: "arrow.up.right", url: completion))
        }
        let direct = URLInput.directURL(text)
        if let url = direct {
            add(Suggestion(id: "open", kind: .open(url), title: URLInput.display(url), subtitle: L("Open address"), symbol: "arrow.up.right", url: url))
        }
        if hasTools || hasNotes, !text.hasPrefix(">"), q.count >= 2 {
            for tool in tools where (hasTools || tool.kind == .notes) && tool.words.contains(where: { $0.hasPrefix(q) }) {
                add(Suggestion(id: "tool-\(tool.kind.rawValue)", kind: tool.kind == .agents ? .agentMode : .newTool(tool.kind),
                               title: toolTitle(tool.kind) + (tool.kind == .agents ? "…" : ""),
                               subtitle: tool.kind == .agents ? L("Claude or Codex in {spaceName}", ["spaceName": spaceName]) : L("Open in {spaceName}", ["spaceName": spaceName]), symbol: tool.kind.symbol))
            }
        }
        let engine = model.phone.settings.searchEngine
        add(Suggestion(id: "search", kind: .search(text), title: text, subtitle: L("Search {title}", ["title": engine.title]), symbol: "magnifyingglass"))
        // The search engine's own suggestions for it.
        for r in remote.prefix(4) {
            add(Suggestion(id: "rs-\(r)", kind: .search(r), title: r, subtitle: nil, symbol: "magnifyingglass"))
        }
        // A request in words (not an address) can go straight to an agent on the Space's computer.
        if hasTools, direct == nil, !text.hasPrefix(">"), text.split(separator: " ").count >= 2 {
            add(Suggestion(id: "agent-claude", kind: .agent(.claude, text), title: text, subtitle: L("Ask Claude in {spaceName}", ["spaceName": spaceName]), symbol: "sparkles"))
        }

        func matches(_ title: String, _ url: String) -> Bool {
            title.lowercased().contains(q) || stripScheme(url).hasPrefix(q) || url.lowercased().contains(q)
        }

        // Open tabs: This Phone, then the selected Space.
        for tab in model.phone.sortedTabs where matches(tab.title, tab.url) {
            add(Suggestion(id: "tab-\(tab.id)", kind: .switchTo(.phone(tab.id)), title: tab.title.isEmpty ? tab.url : tab.title,
                           subtitle: (ThisDevice.isPad ? (ThisDevice.isApple ? L("Switch to tab · This iPad") : L("Switch to tab · This Tablet")) : L("Switch to tab · This Phone")), symbol: "square.on.square", url: URL(string: tab.url)))
        }
        for space in model.directory.spaces {
            for tab in model.directory.tabs(in: space.id) {
                if let url = tab.webURL {
                    guard matches(model.shownTitle(tab), url.absoluteString) else { continue }
                    add(Suggestion(id: "stab-\(tab.id)", kind: .syncedTab(tab.id), title: model.shownTitle(tab),
                                   subtitle: L("Switch to tab · {name}", ["name": space.name]), symbol: "square.on.square", url: url))
                } else if let kind = tab.toolKind, kind.hasMobileView, space.id == model.selectedSpaceId,
                          model.shownTitle(tab).lowercased().contains(q) || kind.title.lowercased().hasPrefix(q) {
                    // The Space's open tools: its terminals, agents and files.
                    add(Suggestion(id: "stab-\(tab.id)", kind: .syncedTab(tab.id), title: model.shownTitle(tab),
                                   subtitle: L("Switch to {title} · {value}", ["title": kind.title, "value": tab.isPhoneOnly ? (ThisDevice.isPad ? (ThisDevice.isApple ? L("Opened on this iPad") : L("Opened on this tablet")) : L("Opened on this phone")) : space.name]), symbol: kind.symbol))
                }
            }
        }
        for fav in model.phone.favorites where matches(fav.title, fav.url) {
            guard let url = URL(string: fav.url) else { continue }
            add(Suggestion(id: "fav-\(fav.id)", kind: .favorite(url), title: fav.title, subtitle: URLInput.display(url), symbol: "star", url: url))
        }
        let history = model.phone.history(in: model.historyProfile)
            .filter { matches($0.title, $0.url) }
            .sorted { score($0, q) > score($1, q) }
            .prefix(8)
        for h in history {
            guard let url = URL(string: h.url) else { continue }
            add(Suggestion(id: "h-\(h.id)", kind: .history(url), title: h.title.isEmpty ? URLInput.display(url) : h.title,
                           subtitle: URLInput.display(url), symbol: "clock", url: url))
        }
        return Array(out.prefix(14))
    }

    /// Nothing typed yet (the address panel): the tabs to jump back to, most recent first, not the one on screen.
    static func recent(model: AppModel) -> [Suggestion] {
        var out: [Suggestion] = []
        for tab in model.phone.sortedTabs where model.currentRef != .phone(tab.id) {
            out.append(Suggestion(id: "tab-\(tab.id)", kind: .switchTo(.phone(tab.id)), title: tab.title.isEmpty ? tab.url : tab.title,
                                  subtitle: nil, symbol: "square.on.square", url: URL(string: tab.url)))
            if out.count == 5 { break }
        }
        return out
    }

    /// Typed a character or two at the end (not a deletion, a paste or an address put in the field): fill in the rest of
    /// an address it starts.
    static func isTyping(_ new: String, after typed: String) -> Bool {
        new.count > typed.count && new.count - typed.count <= 2 && new.hasPrefix(typed)
    }

    private static func stripScheme(_ s: String) -> String {
        var t = s.lowercased()
        for p in ["https://", "http://"] where t.hasPrefix(p) { t.removeFirst(p.count) }
        if t.hasPrefix("www.") { t.removeFirst(4) }
        return t
    }

    private static func normalize(_ url: URL) -> String {
        var s = stripScheme(url.absoluteString)
        if s.hasSuffix("/") { s.removeLast() }
        return s
    }

    private static func score(_ h: HistoryEntry, _ q: String) -> Double {
        let hostMatch = stripScheme(h.url).hasPrefix(q) ? 50.0 : 0
        let recency = max(0, 30 - Date.now.timeIntervalSince(h.visitedAt) / 86400)
        return hostMatch + Double(min(h.visits, 40)) + recency
    }
}
