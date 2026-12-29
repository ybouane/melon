import Foundation
import MelonKit
import Observation

/// The address field and the new-tab screen (`address`): iOS's AddressEntryView, without the drawing.
@Observable
final class AddressModel {
    /// What is in the field; it may hold an address filled in after what was typed.
    var text = ""
    var typed = ""
    var completion: URL?
    var agentMode = false
    var working: String?
    var failure: String?
    var remote: [String] = []
    /// Terminals already open in the Space, offered before starting a new one here.
    var openTerminals: [SyncedTab] = []
    @ObservationIgnored private var remoteTask: Task<Void, Never>?

    static var model: AppModel { AppHost.model! }

    func clear() {
        text = ""
        typed = ""
        completion = nil
        failure = nil
        agentMode = false
        remote = []
        remoteTask?.cancel()
    }

    /// The field comes up: an address being edited is prefilled (and selected by the screen), a new tab starts empty.
    func begin() -> String {
        clear()
        if !Self.model.addressOpensNewTab, let url = Self.model.currentPage?.url { text = url.absoluteString }
        return text
    }

    /// The field changed. Returns the text with an address filled in after what was typed, when one starts that way.
    func input(_ new: String) -> String? {
        guard new != text else { return nil }
        failure = nil
        let typing = SuggestionEngine.isTyping(new, after: typed)
        typed = new
        text = new
        completion = nil
        suggestRemotely()
        guard typing, !agentMode, let c = SuggestionEngine.inlineCompletion(for: new, model: Self.model) else { return nil }
        completion = c.url
        text = c.text
        return c.text
    }

    /// The engine's suggestions, a moment after typing pauses (none in private browsing).
    private func suggestRemotely() {
        remoteTask?.cancel()
        let q = typed.trimmingCharacters(in: .whitespaces)
        guard !q.isEmpty, !agentMode, !Self.model.isPrivateSelected, URLInput.directURL(q) == nil, !q.hasPrefix(">") else {
            remote = []
            return
        }
        remoteTask = Task {
            try? await Task.sleep(for: .milliseconds(140))
            guard !Task.isCancelled else { return }
            let found = await SearchSuggestions.fetch(q, engine: Self.model.phone.settings.searchEngine)
            if !Task.isCancelled { remote = found }
        }
    }

    var suggestions: [Suggestion] {
        SuggestionEngine.suggestions(for: completion != nil ? typed : text, model: Self.model, agentMode: agentMode,
                                     completion: completion, remote: remote)
    }

    /// The panel shows the tabs to jump back to while nothing is typed.
    var panelRows: [Suggestion] {
        text.trimmingCharacters(in: .whitespaces).isEmpty && !agentMode ? SuggestionEngine.recent(model: Self.model) : suggestions
    }

    func choose(_ s: Suggestion) {
        let model = Self.model
        if StartPage.open(s, typed: text, model: model) { return }
        switch s.kind {
        case .newTool(let kind): openTool(kind)
        case .agentMode:
            clear()
            agentMode = true
        case .agent(let agent, let prompt):
            start(L("Starting {title}…", ["title": agent.title])) { try await model.startAgent(agent, prompt: prompt, in: model.selectedSpaceId) }
        case .runCommand(let command):
            start(L("Opening a terminal…")) { try await model.runInNewTerminal(command, in: model.selectedSpaceId) }
        default: break
        }
    }

    func openTool(_ kind: ToolKind) {
        let model = Self.model
        let spaceId = model.selectedSpaceId
        // Notes are the phone's own (synced through Melon Cloud), not a tool tab on the Space's computer.
        if kind == .notes { model.openNotes(in: spaceId); return }
        if kind == .terminal {
            let open = StartPage.openTerminals(model)
            if !open.isEmpty { openTerminals = open; return }
        }
        model.openNewTool(kind, in: spaceId)
    }

    /// Starts something on the Space's computer; the field stays up with what went wrong if it fails.
    private func start(_ label: String, _ work: @escaping () async throws -> Void) {
        guard working == nil else { return }
        working = label
        failure = nil
        Task {
            do {
                try await work()
                clear()
            } catch {
                failure = error.localizedDescription
            }
            working = nil
        }
    }

    func submit(highlighted: Int) {
        let rows = Self.model.route != nil ? panelRows : suggestions
        if rows.indices.contains(highlighted) { choose(rows[highlighted]); return }
        guard !agentMode else { return }
        Self.model.submit(text)
    }

    func cancel() {
        let model = Self.model
        if model.padLayout { model.padCommandBar = false; return }
        guard model.route != nil else { return }
        model.isAddressEntryActive = false
    }
}

enum BrowserAddressFeature {
    private static let entry = AddressModel()

    private struct Row: Encodable {
        var id: String
        var title: String
        var subtitle: String?
        var symbol: String
        var url: String?
        var switches: Bool

        init(_ s: Suggestion) {
            id = s.id
            title = s.title
            subtitle = s.subtitle
            symbol = s.symbol
            url = s.symbol == "magnifyingglass" ? nil : s.url?.absoluteString
            switches = if case .switchTo = s.kind { true } else { false }
        }
    }

    private struct Tool: Encodable { var kind: String; var symbol: String; var label: String; var description: String }
    private struct Favorite: Encodable { var id: String; var title: String; var url: String }
    private struct Recent: Encodable { var id: String; var title: String; var url: String }
    private struct Agent: Encodable {
        var id: String
        var title: String
        var detail: String
        var label: String
        var needsYou: Bool
        /// The badge: "none", "done", "failed" or "needsYou".
        var attention: String
        var running: Bool
    }
    private struct Terminal: Encodable { var id: String; var title: String }

    private struct State: Encodable {
        var title: String
        var placeholder: String
        var isPrivate: Bool
        var isPhone: Bool
        var spaceId: String
        var agentMode: Bool
        var working: String?
        var failure: String?
        var suggestions: [Row]
        var rows: [Row]
        var tools: [Tool]
        var favorites: [Favorite]
        var agents: [Agent]
        var tabs: [Recent]
        var theme: ThemeState
        var mark: UInt32
        /// The field is over a page it edits the address of.
        var overPage: Bool
        /// Something is on screen, so the field comes up as a panel over it.
        var inPanel: Bool
        var hasRoute: Bool
        var padLayout: Bool
        var padCommandBar: Bool
        var terminals: [Terminal]
        var terminalMessage: String
        var newTerminalTitle: String
    }

    private static func state() -> State {
        let model = AppHost.model!
        let scheme: ColorScheme = AppHost.system.dark ? .dark : .light
        let theme = model.isPrivateSelected ? SpaceTheme.privateBrowsing : model.theme(for: model.selectedSpaceId, system: scheme)
        let overPage = model.currentPage != nil && !model.addressOpensNewTab
        let inPanel = model.padLayout ? model.padCommandBar : model.route != nil
        let suggestions = entry.suggestions
        let agents = StartPage.agents(model)
        let state = ThemeState(theme)
        return State(
            title: StartPage.title(model),
            placeholder: StartPage.placeholder(model, agentMode: entry.agentMode),
            isPrivate: model.isPrivateSelected,
            isPhone: model.isPhoneSelected,
            spaceId: model.selectedSpaceId,
            agentMode: entry.agentMode,
            working: entry.working,
            failure: entry.failure,
            suggestions: suggestions.map(Row.init),
            rows: inPanel ? entry.panelRows.map(Row.init) : [],
            tools: entry.text.isEmpty && !entry.agentMode ? StartPage.toolStrip(model).map {
                Tool(kind: $0.rawValue, symbol: $0.symbol, label: StartPage.toolLabel($0), description: SuggestionEngine.toolTitle($0))
            } : [],
            favorites: model.isPrivateSelected ? [] : model.phone.favorites.prefix(8).map { Favorite(id: $0.id, title: $0.title, url: $0.url) },
            agents: agents.map {
                Agent(id: $0.threadId, title: $0.title.isEmpty ? L("Agent session") : $0.title, detail: StartPage.agentDetail($0, model: model),
                      label: $0.title, needsYou: $0.status == .needsYou, attention: "\($0.badge.attention)", running: $0.badge.running)
            },
            tabs: StartPage.recentTabs(model, agentRows: agents.count).map { Recent(id: $0.id, title: $0.title.isEmpty ? $0.url : $0.title, url: $0.url) },
            theme: state, mark: state.mark, overPage: overPage, inPanel: inPanel, hasRoute: model.route != nil,
            padLayout: model.padLayout, padCommandBar: model.padCommandBar,
            terminals: entry.openTerminals.map { Terminal(id: $0.id, title: L("Open “{value}”", ["value": model.shownTitle($0)])) },
            terminalMessage: StartPage.terminalChoiceMessage(),
            newTerminalTitle: ThisDevice.isPad ? L("New Terminal on this tablet") : L("New Terminal on this phone"))
    }

    private struct Text: Encodable { var text: String? }
    private struct Input: Decodable { var text: String }
    private struct NoInput: Decodable {}
    private struct Submit: Decodable { var highlighted: Int }
    private struct Identified: Decodable { var id: String }
    private struct Flag: Decodable { var on: Bool }

    static func register() {
        let model = { AppHost.model! }
        Bridge.topic("address") { state() }
        // Answered at once: the field must have the filled-in address before the next key.
        Bridge.immediate("address.begin") { (_: NoInput) in Text(text: entry.begin()) }
        Bridge.immediate("address.input") { (p: Input) in Text(text: entry.input(p.text)) }
        Bridge.action("address.clear") { entry.clear() }
        Bridge.action("address.agentMode") { (p: Flag) in
            entry.clear()
            entry.agentMode = p.on
        }
        Bridge.action("address.choose") { (p: Identified) in
            if let s = (entry.suggestions + entry.panelRows).first(where: { $0.id == p.id }) { entry.choose(s) }
        }
        Bridge.action("address.submit") { (p: Submit) in entry.submit(highlighted: p.highlighted) }
        Bridge.action("address.cancel") { entry.cancel() }
        Bridge.action("address.openTool") { (p: Identified) in if let kind = ToolKind(rawValue: p.id) { entry.openTool(kind) } }
        Bridge.action("address.favorite") { (p: Identified) in
            if let f = model().phone.favorites.first(where: { $0.id == p.id }), let url = URL(string: f.url) { model().go(to: url) }
        }
        Bridge.action("address.tab") { (p: Identified) in model().open(.phone(p.id)) }
        Bridge.action("address.agent") { (p: Identified) in
            if let a = StartPage.agents(model()).first(where: { $0.threadId == p.id }) { model().openAgent(a) }
        }
        Bridge.action("address.terminal") { (p: Identified) in
            let chosen = entry.openTerminals.first { $0.id == p.id }
            entry.openTerminals = []
            if let chosen { model().open(synced: chosen) } else if p.id == "new" { model().openNewTool(.terminal, in: model().selectedSpaceId) }
        }
    }
}
