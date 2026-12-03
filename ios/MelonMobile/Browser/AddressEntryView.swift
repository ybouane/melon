import SwiftUI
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
        case .terminal: "New Terminal"
        case .agents: "New Agent"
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
                let target = typedHost ? URL(string: "\(url.scheme ?? "https")://\(url.host(percentEncoded: false) ?? full)") ?? url : url
                best = (typed + full.dropFirst(q.count), target, score)
            }
        }
        for h in model.phone.history.prefix(2000) { consider(h.url, Double(min(h.visits, 40)) + 2) }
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
                Suggestion(id: "agent-\($0.rawValue)", kind: .agent($0, text), title: text, subtitle: "Ask \($0.title) in \(spaceName)", symbol: "sparkles")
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
                add(Suggestion(id: "run", kind: .runCommand(command), title: command, subtitle: "Run in a new terminal · \(spaceName)",
                               symbol: "apple.terminal"))
            }
        }
        // The address filled in after what's typed: what Go opens.
        if let completion {
            add(Suggestion(id: "complete", kind: .open(completion), title: URLInput.display(completion), subtitle: "Open address",
                           symbol: "arrow.up.right", url: completion))
        }
        let direct = URLInput.directURL(text)
        if let url = direct {
            add(Suggestion(id: "open", kind: .open(url), title: URLInput.display(url), subtitle: "Open address", symbol: "arrow.up.right", url: url))
        }
        if hasTools || hasNotes, !text.hasPrefix(">"), q.count >= 2 {
            for tool in tools where (hasTools || tool.kind == .notes) && tool.words.contains(where: { $0.hasPrefix(q) }) {
                add(Suggestion(id: "tool-\(tool.kind.rawValue)", kind: tool.kind == .agents ? .agentMode : .newTool(tool.kind),
                               title: toolTitle(tool.kind) + (tool.kind == .agents ? "…" : ""),
                               subtitle: tool.kind == .agents ? "Claude or Codex in \(spaceName)" : "Open in \(spaceName)", symbol: tool.kind.symbol))
            }
        }
        let engine = model.phone.settings.searchEngine
        add(Suggestion(id: "search", kind: .search(text), title: text, subtitle: "Search \(engine.title)", symbol: "magnifyingglass"))
        // The search engine's own suggestions for it.
        for r in remote.prefix(4) {
            add(Suggestion(id: "rs-\(r)", kind: .search(r), title: r, subtitle: nil, symbol: "magnifyingglass"))
        }
        // A request in words (not an address) can go straight to an agent on the Space's computer.
        if hasTools, direct == nil, !text.hasPrefix(">"), text.split(separator: " ").count >= 2 {
            add(Suggestion(id: "agent-claude", kind: .agent(.claude, text), title: text, subtitle: "Ask Claude in \(spaceName)", symbol: "sparkles"))
        }

        func matches(_ title: String, _ url: String) -> Bool {
            title.lowercased().contains(q) || stripScheme(url).hasPrefix(q) || url.lowercased().contains(q)
        }

        // Open tabs: This Phone, then the selected Space.
        for tab in model.phone.sortedTabs where matches(tab.title, tab.url) {
            add(Suggestion(id: "tab-\(tab.id)", kind: .switchTo(.phone(tab.id)), title: tab.title.isEmpty ? tab.url : tab.title,
                           subtitle: "Switch to tab · This Phone", symbol: "square.on.square", url: URL(string: tab.url)))
        }
        for space in model.directory.spaces {
            for tab in model.directory.tabs(in: space.id) {
                if let url = tab.webURL {
                    guard matches(model.shownTitle(tab), url.absoluteString) else { continue }
                    add(Suggestion(id: "stab-\(tab.id)", kind: .syncedTab(tab.id), title: model.shownTitle(tab),
                                   subtitle: "Switch to tab · \(space.name)", symbol: "square.on.square", url: url))
                } else if let kind = tab.toolKind, kind.hasMobileView, space.id == model.selectedSpaceId,
                          model.shownTitle(tab).lowercased().contains(q) || kind.title.lowercased().hasPrefix(q) {
                    // The Space's open tools: its terminals, agents and files.
                    add(Suggestion(id: "stab-\(tab.id)", kind: .syncedTab(tab.id), title: model.shownTitle(tab),
                                   subtitle: "Switch to \(kind.title) · \(tab.isPhoneOnly ? "Opened on this phone" : space.name)", symbol: kind.symbol))
                }
            }
        }
        for fav in model.phone.favorites where matches(fav.title, fav.url) {
            guard let url = URL(string: fav.url) else { continue }
            add(Suggestion(id: "fav-\(fav.id)", kind: .favorite(url), title: fav.title, subtitle: URLInput.display(url), symbol: "star", url: url))
        }
        let history = model.phone.history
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

/// The keyboard-first address field. On launch (and after a long time away) it is the whole screen, like Arc Search;
/// from a page it slides over it, prefilled with the page's address.
struct AddressEntryView: View {
    @Environment(AppModel.self) private var model
    @FocusState private var focused: Bool
    @State private var text = ""
    /// The field's selection: an address being edited comes up all selected, so typing replaces it (Arc's).
    @State private var selection: TextSelection?
    /// How far the address panel is dragged down (past a threshold it goes away).
    @State private var panelDrag: CGFloat = 0
    @State private var highlighted = 0
    @State private var hero = MelonHeroField()
    /// The field is asking what an agent should do (New Agent).
    @State private var agentMode = false
    /// A tool being started on the computer ("Starting Claude…"), or why it didn't start.
    @State private var working: String?
    @State private var failure: String?
    /// Terminals already open in the Space (synced from its computer), offered before starting a new one here.
    @State private var openTerminals: [SyncedTab] = []
    /// What was actually typed; `text` may also hold an address filled in after it (selected, so typing replaces it).
    @State private var typed = ""
    @State private var completion: URL?
    @State private var settingCompletion = false
    /// The search engine's suggestions for `typed`.
    @State private var remote: [String] = []
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.colorScheme) private var systemScheme
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    /// The home screen's animation rests while something covers it or the app is in the background.
    private var heroPaused: Bool { model.isDrawerPresented || model.sheet != nil || scenePhase != .active }

    var body: some View {
        let suggestions = SuggestionEngine.suggestions(for: completion != nil ? typed : text, model: model, agentMode: agentMode,
                                                       completion: completion, remote: remote)
        let theme = (model.isPrivateSelected ? SpaceTheme.privateBrowsing : model.theme(for: model.selectedSpaceId))
            .effective(reduceTransparency: reduceTransparency)
        Group {
            if inPanel {
                panel(suggestions, theme: theme)
            } else {
                ZStack {
                    background(theme)
                    VStack(spacing: 0) {
                        if suggestions.isEmpty {
                            StartContent(theme: theme, hero: hero, heroPaused: heroPaused) { focused = false }
                        } else {
                            suggestionList(suggestions)
                        }
                        toolStrip(theme)
                        field(suggestions, theme: theme)
                    }
                    // On a Space's surface, text takes the Mac's ink for it (dark on a pale frame, light on a deep one),
                    // whatever the system appearance.
                    .environment(\.colorScheme, onSpaceSurface ? theme.colorScheme : systemScheme)
                }
            }
        }
        // Another Space, or New Tab again while this screen is up: its tools are offered again from an empty field.
        .onChange(of: model.selectedSpaceId) { _, _ in failure = nil; agentMode = false }
        .onChange(of: model.isAddressEntryActive) { _, on in
            if on, model.addressOpensNewTab { text = ""; failure = nil; agentMode = false }
        }
        .onChange(of: model.addressFocusToken) { _, _ in
            if model.addressOpensNewTab { text = ""; failure = nil; agentMode = false }
        }
        .onAppear {
            if !model.addressOpensNewTab, let url = model.currentPage?.url {
                text = url.absoluteString
                // After the field takes focus (focusing puts the caret at the end): all of it selected.
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                    if !model.addressOpensNewTab, text == url.absoluteString { selection = TextSelection(range: text.startIndex..<text.endIndex) }
                }
            } else { text = "" }
            panelDrag = 0
            highlighted = 0
            agentMode = false
            failure = nil
            focused = !model.isDrawerPresented
        }
        .onChange(of: text) { _, new in
            if settingCompletion { settingCompletion = false; return }
            highlighted = 0; failure = nil
            // Typed a character or two at the end (not a deletion, a paste or an address put in the field): fill in the
            // rest of an address it starts, selected so the next keystroke replaces it and Delete removes it.
            let typing = new.count > typed.count && new.count - typed.count <= 2 && new.hasPrefix(typed)
            typed = new
            completion = nil
            guard typing, !agentMode, let c = SuggestionEngine.inlineCompletion(for: new, model: model) else { return }
            settingCompletion = true
            completion = c.url
            text = c.text
            if let start = text.index(text.startIndex, offsetBy: new.count, limitedBy: text.endIndex) {
                selection = TextSelection(range: start..<text.endIndex)
            }
        }
        // The engine's suggestions, a moment after typing pauses (none in private browsing).
        .task(id: typed) {
            let q = typed.trimmingCharacters(in: .whitespaces)
            guard !q.isEmpty, !agentMode, !model.isPrivateSelected, URLInput.directURL(q) == nil, !q.hasPrefix(">") else {
                remote = []
                return
            }
            try? await Task.sleep(for: .milliseconds(140))
            guard !Task.isCancelled else { return }
            let found = await SearchSuggestions.fetch(q, engine: model.phone.settings.searchEngine)
            if !Task.isCancelled { remote = found }
        }
        .confirmationDialog("Open a Terminal", isPresented: Binding(get: { !openTerminals.isEmpty }, set: { if !$0 { openTerminals = [] } }),
                            titleVisibility: .visible, presenting: openTerminals) { terminals in
            ForEach(terminals) { t in
                Button("Open “\(model.shownTitle(t))”") { openTerminals = []; model.open(synced: t) }
            }
            Button("New Terminal on This Phone") { openTerminals = []; model.openNewTool(.terminal, in: model.selectedSpaceId) }
            Button("Cancel", role: .cancel) { openTerminals = [] }
        } message: { _ in
            Text("This Space already has a terminal open. Pick it up, or start a new one that only this phone lists.")
        }
        .onChange(of: model.selectedSpaceId) { agentMode = false }
        .onChange(of: model.addressFocusToken) {
            if model.addressOpensNewTab { text = "" }
            focused = true
        }
        .onChange(of: model.isDrawerPresented) { _, open in
            // Let go of the keyboard while the drawer is up (otherwise UIKit hands focus back to this field under the
            // drawer when one of its menus opens); back on the fresh search screen, ready to type again.
            if open { focused = false } else if model.route == nil { focused = true }
        }
    }

    /// Something is on screen (a page, an agent, a tool): the field comes up as a panel over it rather than a screen of
    /// its own, so what was open stays where it was under it (Arc's).
    private var inPanel: Bool { model.route != nil }

    /// Arc's address panel: the field at its top, what it suggests under it, over the page (dimmed above it). A tap above
    /// it or a swipe down puts it away.
    private func panel(_ suggestions: [Suggestion], theme: SpaceTheme) -> some View {
        let rows = text.trimmingCharacters(in: .whitespaces).isEmpty && !agentMode ? SuggestionEngine.recent(model: model) : suggestions
        return ZStack(alignment: .bottom) {
            Color.black.opacity(0.22).ignoresSafeArea()
                .contentShape(.rect)
                .onTapGesture { cancel() }
                // A swipe down over the page puts the panel away too.
                .gesture(DragGesture(minimumDistance: 12).onEnded { v in if v.translation.height > 40 { cancel() } })
                .accessibilityLabel("Close the address panel")
                .accessibilityAddTraits(.isButton)
            VStack(spacing: 0) {
                Capsule().fill(.secondary.opacity(0.45)).frame(width: 38, height: 5)
                    .padding(.top, 8).padding(.bottom, 4)
                    .accessibilityHidden(true)
                field(suggestions, theme: theme)
                    .padding(.top, -2)
                toolStrip(theme)
                if !rows.isEmpty {
                    ScrollView {
                        LazyVStack(spacing: 0) {
                            ForEach(Array(rows.enumerated()), id: \.element.id) { i, s in panelRow(s, highlighted: i == highlighted && !text.isEmpty) }
                        }
                        .padding(.horizontal, 8)
                    }
                    .frame(maxHeight: min(CGFloat(rows.count) * 56 + 8, 340))
                    .scrollDismissesKeyboard(.never)
                }
            }
            .padding(.bottom, 6)
            .frame(maxWidth: .infinity)
            .background {
                UnevenRoundedRectangle(topLeadingRadius: 32, topTrailingRadius: 32, style: .continuous)
                    .fill(.regularMaterial)
                    .shadow(color: .black.opacity(0.18), radius: 18, y: -4)
                    .ignoresSafeArea(edges: .bottom)
            }
            .offset(y: max(0, panelDrag))
            .gesture(
                DragGesture(minimumDistance: 8)
                    .onChanged { panelDrag = $0.translation.height }
                    .onEnded { v in
                        if v.translation.height > 90 || v.predictedEndTranslation.height > 220 { cancel() }
                        withAnimation(.spring(response: 0.3, dampingFraction: 0.85)) { panelDrag = 0 }
                    }
            )
        }
    }

    private func panelRow(_ s: Suggestion, highlighted: Bool) -> some View {
        Button { choose(s) } label: {
            HStack(spacing: 14) {
                Group {
                    if let url = s.url, s.symbol != "magnifyingglass" { Favicon(url: url, size: 22, allowsNetwork: !model.isPrivateSelected) }
                    else { Image(systemName: s.symbol).font(.title3.weight(.medium)).frame(width: 22) }
                }
                .foregroundStyle(.primary)
                VStack(alignment: .leading, spacing: 1) {
                    Text(s.title).font(.body.weight(.medium)).lineLimit(1)
                    if let sub = s.subtitle { Text(sub).font(.caption).foregroundStyle(.secondary).lineLimit(1) }
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 54)
            .contentShape(.rect)
            .background {
                if highlighted { RoundedRectangle(cornerRadius: 14, style: .continuous).fill(.primary.opacity(0.08)) }
            }
        }
        .buttonStyle(.plain)
    }

    /// The screen shows the selected Space's own surface (not the page under a material, not This Phone's hero).
    private var onSpaceSurface: Bool {
        !(model.currentPage != nil && !model.addressOpensNewTab) && (model.isPrivateSelected || !model.isPhoneSelected)
    }

    @ViewBuilder private func background(_ theme: SpaceTheme) -> some View {
        if model.currentPage != nil, !model.addressOpensNewTab {
            Rectangle().fill(.regularMaterial).ignoresSafeArea()
                .onTapGesture { cancel() }
        } else if model.isPrivateSelected || !model.isPhoneSelected {
            SpaceBackgroundView(theme: theme)
        } else {
            MelonHeroBackdrop(field: hero, paused: heroPaused)
        }
    }

    private func suggestionList(_ suggestions: [Suggestion]) -> some View {
        ScrollView {
            LazyVStack(spacing: 2) {
                ForEach(Array(suggestions.enumerated()), id: \.element.id) { i, s in
                    Button { choose(s) } label: {
                        HStack(spacing: 14) {
                            Group {
                                if let url = s.url, s.symbol != "magnifyingglass" { Favicon(url: url, size: 20, allowsNetwork: !model.isPrivateSelected) }
                                else { Image(systemName: s.symbol).font(.body.weight(.medium)).frame(width: 20) }
                            }
                            .foregroundStyle(.primary)
                            VStack(alignment: .leading, spacing: 1) {
                                Text(s.title).lineLimit(1)
                                if let sub = s.subtitle { Text(sub).font(.caption).foregroundStyle(.secondary).lineLimit(1) }
                            }
                            Spacer(minLength: 0)
                            if case .switchTo = s.kind { Image(systemName: "arrow.right.circle").foregroundStyle(.tertiary) }
                        }
                        .padding(.horizontal, 14)
                        .frame(minHeight: 50)
                        .contentShape(.rect)
                        .background {
                            if i == highlighted {
                                RoundedRectangle(cornerRadius: 14, style: .continuous).fill(.primary.opacity(0.08))
                            }
                        }
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 10)
            .padding(.top, 12)
        }
        .defaultScrollAnchor(.bottom)
        .scrollDismissesKeyboard(.interactively)
    }

    private func field(_ suggestions: [Suggestion], theme: SpaceTheme) -> some View {
        HStack(spacing: 10) {
            HStack(spacing: 8) {
                if agentMode {
                    Button { agentMode = false } label: {
                        Label("Agent", systemImage: "sparkles")
                            .font(.subheadline.weight(.semibold))
                            .padding(.horizontal, 9)
                            .frame(height: 28)
                            .background(.primary.opacity(0.1), in: .capsule)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Agent request")
                    .accessibilityHint("Goes back to search")
                } else {
                    Image(systemName: model.isPrivateSelected ? "eye.slash" : "magnifyingglass")
                        .foregroundStyle(.secondary)
                }
                TextField(placeholder, text: $text, selection: $selection)
                    .font(inPanel ? .title3 : .body)
                    .focused($focused)
                    .keyboardType(.webSearch)
                    .textContentType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.go)
                    .onSubmit { submit(suggestions) }
                    .onKeyPress(.downArrow) { highlighted = min(highlighted + 1, max(0, suggestions.count - 1)); return .handled }
                    .onKeyPress(.upArrow) { highlighted = max(0, highlighted - 1); return .handled }
                    .onKeyPress(.escape) { if agentMode { agentMode = false } else { cancel() }; return .handled }
                    .onKeyPress(.delete) {
                        // Backspace on an empty agent request goes back to search.
                        guard agentMode, text.isEmpty else { return .ignored }
                        agentMode = false
                        return .handled
                    }
                if !text.isEmpty {
                    Button { text = "" } label: {
                        Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Clear")
                }
            }
            .padding(.horizontal, 16)
            .frame(minHeight: 52)
            .glassEffect(.regular.tint(theme.style == .liquid ? nil : theme.fieldTint).interactive(), in: .capsule)

            if inPanel {
                EmptyView()   // the panel goes away with a tap above it or a swipe down
            } else if model.currentPage != nil || model.route != nil {
                Button("Cancel") { cancel() }
                    .font(.body.weight(.medium))
                    .buttonStyle(.plain)
                    .padding(.trailing, 4)
            } else if !model.isDrawerPresented {
                Button {
                    model.isDrawerPresented = true
                } label: {
                    Image(systemName: "square.on.square")
                        .font(.body.weight(.semibold))
                        .frame(width: 52, height: 52)
                }
                .buttonStyle(.plain)
                .glassEffect(.regular.interactive(), in: .circle)
                .accessibilityLabel("Spaces and tabs")
            }
        }
        .padding(.horizontal, 14)
        .padding(.bottom, 8)
        .padding(.top, 6)
    }

    private var placeholder: String {
        if agentMode { return "Ask the agent…" }
        if model.isPrivateSelected { return "Search privately" }
        return model.selectedSpaceHasTools ? "Search, address, or > command" : "Search or enter address"
    }

    /// In a computer's Space, with nothing typed: its tools, one tap away.
    @ViewBuilder private func toolStrip(_ theme: SpaceTheme) -> some View {
        if let working {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text(working).font(.footnote.weight(.medium))
            }
            .padding(.horizontal, 14)
            .frame(height: 34)
            .glassEffect(.regular, in: .capsule)
            .padding(.top, 6)
        } else if let failure {
            Label(failure, systemImage: "exclamationmark.triangle.fill")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .lineLimit(2)
                .padding(.horizontal, 20)
                .padding(.top, 6)
        } else if model.selectedSpaceHasTools || model.spaceHasNotes(model.selectedSpaceId), text.isEmpty, !agentMode {
            ScrollView(.horizontal) {
                GlassEffectContainer(spacing: 8) {
                    HStack(spacing: 8) {
                        // A Space without a computer to open still has its notes.
                        ForEach(SuggestionEngine.tools.filter { model.selectedSpaceHasTools || $0.kind == .notes }, id: \.kind) { tool in
                            Button {
                                if tool.kind == .agents { agentMode = true; focused = true } else { openTool(tool.kind) }
                            } label: {
                                Label(tool.kind == .agents ? "Agent" : (tool.kind == .terminal ? "Terminal" : tool.kind.title),
                                      systemImage: tool.kind.symbol)
                                    .font(.subheadline.weight(.medium))
                                    .padding(.horizontal, 14)
                                    .frame(height: 38)
                            }
                            .buttonStyle(.plain)
                            .glassEffect(.regular.tint(theme.style == .liquid ? nil : theme.fieldTint).interactive(), in: .capsule)
                            .accessibilityLabel(SuggestionEngine.toolTitle(tool.kind))
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 4)
                }
            }
            .scrollIndicators(.hidden)
            .padding(.top, 4)
        }
    }

    /// A new tool in the selected Space. A Terminal first offers the Space's terminals already open on its computer, so
    /// the phone picks up that shell instead of listing a second "Terminal" next to it.
    private func openTool(_ kind: ToolKind) {
        let spaceId = model.selectedSpaceId
        // Notes are the phone's own (synced through Melon Cloud), not a tool tab on the Space's computer.
        if kind == .notes { model.openNotes(in: spaceId); return }
        if kind == .terminal {
            let open = model.directory.tabs(in: spaceId).filter { $0.toolKind == .terminal && !$0.isPhoneOnly && $0.content.terminalSid != nil }
            if !open.isEmpty { openTerminals = Array(open.prefix(4)); return }
        }
        model.openNewTool(kind, in: spaceId)
    }

    private func submit(_ suggestions: [Suggestion]) {
        if suggestions.indices.contains(highlighted) { choose(suggestions[highlighted]); return }
        guard !agentMode else { return }
        model.submit(text)
    }

    private func choose(_ s: Suggestion) {
        switch s.kind {
        case .open(let url), .history(let url), .favorite(let url): model.go(to: url)
        case .search(let q): model.go(to: model.phone.settings.searchEngine.url(for: q))
        case .switchTo(let ref): model.open(ref)
        case .syncedTab(let id): if let t = model.directory.tab(id: id) { model.open(synced: t) }
        case .newTool(let kind): openTool(kind)
        case .agentMode:
            text = ""
            agentMode = true
        case .agent(let agent, let prompt):
            start("Starting \(agent.title)…") { try await model.startAgent(agent, prompt: prompt, in: model.selectedSpaceId) }
        case .runCommand(let command):
            start("Opening a terminal…") { try await model.runInNewTerminal(command, in: model.selectedSpaceId) }
        }
    }

    /// Starts something on the Space's computer; the field stays up with what went wrong if it fails.
    private func start(_ label: String, _ work: @escaping () async throws -> Void) {
        guard working == nil else { return }
        working = label
        failure = nil
        Task {
            do {
                try await work()
                agentMode = false
                text = ""
            } catch {
                failure = error.localizedDescription
            }
            working = nil
        }
    }

    private func cancel() {
        guard model.route != nil else { focused = false; return }
        focused = false
        model.isAddressEntryActive = false
    }
}

/// The empty state of the fresh search screen: the wordmark, favorites, and the agents and tabs to jump back into.
private struct StartContent: View {
    /// `MELON_DEMO_QUIET=1` (demo, debug builds): the start page without the demo's agents (an App Store screenshot of the
    /// bare page).
    static var demoQuiet: Bool {
        #if DEBUG
        ProcessInfo.processInfo.environment["MELON_DEMO_QUIET"] == "1"
        #else
        false
        #endif
    }

    var theme: SpaceTheme
    let hero: MelonHeroField
    var heroPaused: Bool
    var dismissKeyboard: () -> Void
    @Environment(AppModel.self) private var model

    /// "Claude Code · Needs you · Website".
    private func agentDetail(_ a: AgentThreadSummary) -> String {
        let who = a.provider == "codex" ? "Codex" : "Claude Code"
        let state = AgentStatusDot.label(a.status) ?? (a.lastTurnStatus == "failed" ? "Failed" : "Idle")
        return [who, state, model.name(for: a.spaceId)].joined(separator: " · ")
    }

    var body: some View {
        GeometryReader { geo in
        ScrollView {
            VStack(spacing: 26) {
                Spacer(minLength: 40)
                VStack(spacing: 6) {
                    if model.isPhoneSelected && !model.isPrivateSelected {
                        MelonHeroLogo(field: hero, size: 116, paused: heroPaused)
                            .padding(.bottom, -10)
                    } else {
                        Image(systemName: model.isPrivateSelected ? "eye.slash.circle.fill" : "circle.hexagongrid.circle.fill")
                            .font(.system(size: 44))
                            .foregroundStyle(model.isPrivateSelected ? SpaceTheme.privateBrowsing.mark : theme.mark)
                            .symbolRenderingMode(.hierarchical)
                    }
                    Text(model.isPrivateSelected ? "Private" : (model.isPhoneSelected ? "Melon" : model.name(for: model.selectedSpaceId)))
                        .font(.system(.title, design: .rounded, weight: .bold))
                }
                if !model.isPrivateSelected, !model.phone.favorites.isEmpty {
                    LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 12), count: 4), spacing: 16) {
                        ForEach(model.phone.favorites.prefix(8)) { fav in
                            Button {
                                if let url = URL(string: fav.url) { model.go(to: url) }
                            } label: {
                                VStack(spacing: 6) {
                                    Favicon(url: URL(string: fav.url), size: 26)
                                        .frame(width: 58, height: 58)
                                        .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 18, style: .continuous))
                                    Text(fav.title).font(.caption2).lineLimit(1)
                                }
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 20)
                }
                // Agents first (one that needs you, is working or finished something you haven't seen, then the ones you
                // used last), then the pages you had open: five rows at most.
                let agents = model.isPrivateSelected || Self.demoQuiet ? [] : model.agentActivity.recent(limit: 3)
                let recent = model.phone.sortedTabs.sorted { $0.lastOpened > $1.lastOpened }.prefix(max(2, 5 - agents.count))
                if !model.isPrivateSelected, !recent.isEmpty || !agents.isEmpty {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("JUMP BACK IN").font(.caption2.weight(.semibold)).foregroundStyle(.secondary).padding(.horizontal, 14)
                        ForEach(agents) { a in
                            Button { model.openAgent(a) } label: {
                                HStack(spacing: 12) {
                                    Image(systemName: ToolKind.agents.symbol)
                                        .font(.system(size: 14, weight: .semibold))
                                        .frame(width: 18, height: 18)
                                        .overlay(alignment: .topTrailing) { AgentStatusDot(summary: a, size: 10).offset(x: 4, y: -4) }
                                    VStack(alignment: .leading, spacing: 1) {
                                        Text(a.title.isEmpty ? "Agent session" : a.title).lineLimit(1)
                                        Text(agentDetail(a)).font(.caption).foregroundStyle(a.status == .needsYou ? AgentStatusDot.needsYou : .secondary).lineLimit(1)
                                    }
                                    Spacer(minLength: 0)
                                }
                                .padding(.horizontal, 14)
                                .frame(minHeight: 48)
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("\(a.title), \(agentDetail(a))")
                        }
                        ForEach(Array(recent)) { tab in
                            Button { model.open(.phone(tab.id)) } label: {
                                HStack(spacing: 12) {
                                    Favicon(url: URL(string: tab.url), size: 18)
                                    Text(tab.title.isEmpty ? tab.url : tab.title).lineLimit(1)
                                    Spacer(minLength: 0)
                                }
                                .padding(.horizontal, 14)
                                .frame(minHeight: 44)
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 10)
                }
                // With room to spare (keyboard down) the wordmark sits mid-screen rather than on the lists.
                Spacer(minLength: 0)
                    .frame(maxHeight: geo.size.height * 0.18)
            }
            .frame(maxWidth: .infinity, minHeight: geo.size.height)
        }
        .defaultScrollAnchor(.bottom)
        .scrollDismissesKeyboard(.interactively)
        .onTapGesture(perform: dismissKeyboard)
        }
    }
}
