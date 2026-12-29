import SwiftUI
import MelonKit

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
            } else if model.padLayout {
                // The iPad's start page has no field of its own: the toolbar's address plate opens the command bar.
                ZStack {
                    background(theme)
                    StartContent(theme: theme, hero: hero, heroPaused: heroPaused) { focused = false }
                        .environment(\.colorScheme, onSpaceSurface ? theme.colorScheme : systemScheme)
                }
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
        .onAppear { begin() }
        .onChange(of: model.padCommandBar) { _, on in if on { begin() } else { focused = false } }
        .onChange(of: text) { _, new in
            if settingCompletion { settingCompletion = false; return }
            highlighted = 0; failure = nil
            // Selected, so the next keystroke replaces what was filled in and Delete removes it.
            let typing = SuggestionEngine.isTyping(new, after: typed)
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
        .confirmationDialog(L("Open a Terminal"), isPresented: Binding(get: { !openTerminals.isEmpty }, set: { if !$0 { openTerminals = [] } }),
                            titleVisibility: .visible, presenting: openTerminals) { terminals in
            ForEach(terminals) { t in
                Button(L("Open “{value}”", ["value": model.shownTitle(t)])) { openTerminals = []; model.open(synced: t) }
            }
            Button((ThisDevice.isPad ? L("New Terminal on this iPad") : L("New Terminal on this phone"))) { openTerminals = []; model.openNewTool(.terminal, in: model.selectedSpaceId) }
            Button(L("Cancel"), role: .cancel) { openTerminals = [] }
        } message: { _ in
            Text(StartPage.terminalChoiceMessage())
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
    private var inPanel: Bool { model.padLayout ? model.padCommandBar : model.route != nil }

    /// Arc's address panel: the field at its top, what it suggests under it, over the page (dimmed above it). A tap above
    /// it or a swipe down puts it away.
    private func panel(_ suggestions: [Suggestion], theme: SpaceTheme) -> some View {
        let rows = text.trimmingCharacters(in: .whitespaces).isEmpty && !agentMode ? SuggestionEngine.recent(model: model) : suggestions
        let pad = model.padLayout
        return ZStack(alignment: pad ? .top : .bottom) {
            Color.black.opacity(0.22).ignoresSafeArea()
                .contentShape(.rect)
                .onTapGesture { cancel() }
                // A swipe down over the page puts the panel away too.
                .gesture(DragGesture(minimumDistance: 12).onEnded { v in if v.translation.height > 40 { cancel() } })
                .accessibilityLabel(L("Close the address panel"))
                .accessibilityAddTraits(.isButton)
            VStack(spacing: 0) {
                if !pad {
                    Capsule().fill(.secondary.opacity(0.45)).frame(width: 38, height: 5)
                        .padding(.top, 8).padding(.bottom, 4)
                        .accessibilityHidden(true)
                }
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
            .padding(.top, pad ? 6 : 0)
            .frame(maxWidth: pad ? 680 : .infinity)
            .background {
                if pad {
                    // The iPad's command bar: a floating sheet of Liquid Glass near the top of the window.
                    Color.clear.glassEffect(.regular, in: .rect(cornerRadius: 28, style: .continuous))
                        .shadow(color: .black.opacity(0.22), radius: 28, y: 10)
                } else {
                    UnevenRoundedRectangle(topLeadingRadius: 32, topTrailingRadius: 32, style: .continuous)
                        .fill(.regularMaterial)
                        .shadow(color: .black.opacity(0.18), radius: 18, y: -4)
                        .ignoresSafeArea(edges: .bottom)
                }
            }
            .padding(.top, pad ? 56 : 0)
            .padding(.horizontal, pad ? 16 : 0)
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
                        Label(L("Agent"), systemImage: "sparkles")
                            .font(.subheadline.weight(.semibold))
                            .padding(.horizontal, 9)
                            .frame(height: 28)
                            .background(.primary.opacity(0.1), in: .capsule)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(L("Agent request"))
                    .accessibilityHint(L("Goes back to search"))
                } else {
                    Image(systemName: model.isPrivateSelected ? "eye.slash" : "magnifyingglass")
                        .foregroundStyle(.secondary)
                }
                TextField(placeholder, text: $text, selection: $selection)
                    .font(inPanel ? .title3 : .body)
                    .focused($focused)
                    .keyboardType(.webSearch)
                    .textContentType(.URL)
                    .environment(\.layoutDirection, .leftToRight)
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
                    .accessibilityLabel(L("Clear"))
                }
            }
            .padding(.horizontal, 16)
            .frame(minHeight: 52)
            .glassEffect(.regular.tint(theme.style == .liquid ? nil : theme.fieldTint).interactive(), in: .capsule)

            if inPanel {
                EmptyView()   // the panel goes away with a tap above it or a swipe down
            } else if model.currentPage != nil || model.route != nil {
                Button(L("Cancel")) { cancel() }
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
                .accessibilityLabel(L("Spaces and tabs"))
            }
        }
        .padding(.horizontal, 14)
        .padding(.bottom, 8)
        .padding(.top, 6)
    }

    private var placeholder: String { StartPage.placeholder(model, agentMode: agentMode) }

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
        } else if !StartPage.toolStrip(model).isEmpty, text.isEmpty, !agentMode {
            ScrollView(.horizontal) {
                GlassEffectContainer(spacing: 8) {
                    HStack(spacing: 8) {
                        ForEach(StartPage.toolStrip(model), id: \.self) { kind in
                            Button {
                                if kind == .agents { agentMode = true; focused = true } else { openTool(kind) }
                            } label: {
                                Label(StartPage.toolLabel(kind), systemImage: kind.symbol)
                                    .font(.subheadline.weight(.medium))
                                    .padding(.horizontal, 14)
                                    .frame(height: 38)
                            }
                            .buttonStyle(.plain)
                            .glassEffect(.regular.tint(theme.style == .liquid ? nil : theme.fieldTint).interactive(), in: .capsule)
                            .accessibilityLabel(SuggestionEngine.toolTitle(kind))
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
            let open = StartPage.openTerminals(model)
            if !open.isEmpty { openTerminals = open; return }
        }
        model.openNewTool(kind, in: spaceId)
    }

    private func submit(_ suggestions: [Suggestion]) {
        if suggestions.indices.contains(highlighted) { choose(suggestions[highlighted]); return }
        guard !agentMode else { return }
        model.submit(text)
    }

    private func choose(_ s: Suggestion) {
        if StartPage.open(s, typed: text, model: model) { return }
        switch s.kind {
        case .newTool(let kind): openTool(kind)
        case .agentMode:
            text = ""
            agentMode = true
        case .agent(let agent, let prompt):
            start(L("Starting {title}…", ["title": agent.title])) { try await model.startAgent(agent, prompt: prompt, in: model.selectedSpaceId) }
        case .runCommand(let command):
            start(L("Opening a terminal…")) { try await model.runInNewTerminal(command, in: model.selectedSpaceId) }
        default: break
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
        focused = false
        if model.padLayout { model.padCommandBar = false; return }
        guard model.route != nil else { return }
        model.isAddressEntryActive = false
    }

    /// The field comes up: an address being edited is prefilled and selected, a new tab starts empty, and the keyboard opens.
    private func begin() {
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
}

/// The empty state of the fresh search screen: the wordmark, favorites, and the agents and tabs to jump back into.
private struct StartContent: View {
    var theme: SpaceTheme
    let hero: MelonHeroField
    var heroPaused: Bool
    var dismissKeyboard: () -> Void
    @Environment(AppModel.self) private var model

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
                    Text(StartPage.title(model))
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
                // Agents first, then the pages you had open: five rows at most.
                let agents = StartPage.agents(model)
                let recent = StartPage.recentTabs(model, agentRows: agents.count)
                if !recent.isEmpty || !agents.isEmpty {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(L("JUMP BACK IN")).font(.caption2.weight(.semibold)).foregroundStyle(.secondary).padding(.horizontal, 14)
                        ForEach(agents) { a in
                            Button { model.openAgent(a) } label: {
                                HStack(spacing: 12) {
                                    Image(systemName: ToolKind.agents.symbol)
                                        .font(.system(size: 14, weight: .semibold))
                                        .frame(width: 18, height: 18)
                                        .overlay(alignment: .topTrailing) { AgentStatusDot(summary: a, size: 10).offset(x: 4, y: -4) }
                                    VStack(alignment: .leading, spacing: 1) {
                                        Text(a.title.isEmpty ? L("Agent session") : a.title).lineLimit(1)
                                        Text(StartPage.agentDetail(a, model: model)).font(.caption).foregroundStyle(a.status == .needsYou ? AgentStatusDot.needsYou : .secondary).lineLimit(1)
                                    }
                                    Spacer(minLength: 0)
                                }
                                .padding(.horizontal, 14)
                                .frame(minHeight: 48)
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("\(a.title), \(StartPage.agentDetail(a, model: model))")
                        }
                        ForEach(recent) { tab in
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
                // The iPad has no field under it: there the content is centered in the pane.
                if model.padLayout {
                    Spacer(minLength: 40)
                } else {
                    Spacer(minLength: 0)
                        .frame(maxHeight: geo.size.height * 0.18)
                }
            }
            .frame(maxWidth: .infinity, minHeight: geo.size.height)
        }
        .defaultScrollAnchor(.bottom)
        .scrollDismissesKeyboard(.interactively)
        .onTapGesture(perform: dismissKeyboard)
        }
    }
}
