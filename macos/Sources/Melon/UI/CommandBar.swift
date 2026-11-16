import AppKit
import SwiftUI

/// A pickable candidate in the command bar (an open tab, a history entry, a project file, or a
/// URL/search/action).
struct CommandCandidate: Identifiable {
    let id = UUID()
    var icon: String
    var faviconURL: String?
    var title: String
    var subtitle: String
    /// For a "Switch to tab" result whose tab lives in ANOTHER Space — its name + icon, shown as a chip so
    /// it's clear selecting it will also switch Spaces.
    var spaceName: String?
    var spaceIcon: String?
    var run: () -> Void

    /// The identity of a page, ignoring differences that still land on the same page.
    static func pageKey(_ raw: String) -> String {
        guard var c = URLComponents(string: raw), let host = c.host else { return raw }
        c.fragment = nil
        c.scheme = nil
        c.host = host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
        if c.path == "/" { c.path = "" }
        if c.path.hasSuffix("/") { c.path.removeLast() }
        return c.string ?? raw
    }
}

/// Live, debounced project-file search for the omnibar (PLAN.md §5 multi-modal search). The host wires
/// `provider` to the Core's `search.files`; as the user types, matching files become candidates that
/// open in an editor tool tab.
@MainActor
final class OmniSearch: ObservableObject {
    @Published var fileResults: [CommandCandidate] = []
    /// Host-supplied file-name search (returns candidates whose `run` opens the file).
    var provider: ((String) async -> [CommandCandidate])?
    private var task: Task<Void, Never>?

    func query(_ q: String) {
        task?.cancel()
        let trimmed = q.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count >= 2, let provider else { fileResults = []; return }
        task = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 150_000_000)   // debounce keystrokes
            guard !Task.isCancelled else { return }
            let r = await provider(trimmed)
            guard !Task.isCancelled else { return }
            self?.fileResults = r
        }
    }
}

/// The command bar (PLAN.md §6B): ⌘T to go somewhere, ⌘L to edit the current URL. A floating panel
/// centered over the window. Arc-grade: matches your open tabs + history as you type, plus smart
/// URL/search routing.
@MainActor
final class CommandBarController: NSObject, NSWindowDelegate {
    private var panel: KeyPanel?
    private var dim: WindowScrim?
    /// When the omnibar opens, record the moment so a transient key-loss right after present (see
    /// windowDidResignKey) doesn't instantly dismiss it.
    private var presentedAt = Date.distantPast
    private var reasserted = false

    func present(mode: CommandBarMode, initialText: String, candidates: [CommandCandidate],
                 over parent: NSWindow, onRun: @escaping (URL) -> Void,
                 onPeek: ((URL) -> Void)? = nil, onAsk: ((String) -> Void)? = nil, search: OmniSearch? = nil) {
        dismiss()
        let root = CommandBarView(
            mode: mode, initialText: initialText, candidates: candidates, search: search,
            onRun: { [weak self] url in self?.dismiss(); onRun(url) },
            onPeek: { [weak self] url in self?.dismiss(); onPeek?(url) },
            onAsk: onAsk.map { ask in { [weak self] q in self?.dismiss(); ask(q) } },
            onPick: { [weak self] run in self?.dismiss(); run() },
            onCancel: { [weak self] in self?.dismiss() }
        )
        // Full-window panel: a dimming backdrop over the page (Arc) with the command box floating in
        // the upper third. The backdrop catches clicks-outside to dismiss.
        let pf = parent.frame
        let hosting = NSHostingView(rootView: root)
        hosting.frame = NSRect(origin: .zero, size: pf.size)

        let panel = KeyPanel(contentRect: hosting.frame,
                             styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.isFloatingPanel = true; panel.level = .modalPanel
        panel.backgroundColor = .clear; panel.isOpaque = false; panel.hasShadow = false
        panel.contentView = hosting; panel.delegate = self

        panel.setFrameOrigin(pf.origin)
        // The dim lives in the window itself so its corners stay round; the panel above it is clear.
        dim = WindowScrim.show(over: parent, alpha: 0.24, animated: false) { [weak self] in self?.dismiss() }
        parent.addChildWindow(panel, ordered: .above)
        panel.makeKeyAndOrderFront(nil)
        self.panel = panel
        presentedAt = Date(); reasserted = false
    }

    func dismiss() {
        dim?.remove(animated: false); dim = nil
        guard let panel else { return }
        panel.parent?.removeChildWindow(panel); panel.orderOut(nil); self.panel = nil
    }

    // Opening the omnibar by clicking the URL field of an UNFOCUSED split pane first switches the active
    // pane, which defers a web-view focus onto the main window for the next runloop — that would steal key
    // from the just-presented panel and instantly dismiss it (the user had to click twice). Within a short
    // settling window after present, re-assert the panel's key status ONCE instead of dismissing, so a
    // single click reliably opens and keeps the omnibar. Clicking the dim backdrop / Esc still dismiss
    // (those go through onCancel, not this key path).
    func windowDidResignKey(_ notification: Notification) {
        guard let panel else { return }
        if !reasserted, Date().timeIntervalSince(presentedAt) < 0.4 {
            reasserted = true
            DispatchQueue.main.async { [weak self] in self?.panel?.makeKeyAndOrderFront(nil) }
            return
        }
        dismiss()
    }
}

private final class KeyPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

private struct CommandBarView: View {
    let mode: CommandBarMode
    let initialText: String
    let candidates: [CommandCandidate]
    var search: OmniSearch?
    var onRun: (URL) -> Void
    var onPeek: (URL) -> Void
    var onAsk: ((String) -> Void)?
    var onPick: (@escaping () -> Void) -> Void
    var onCancel: () -> Void

    @State private var text = ""
    @State private var sel = 0
    @State private var keyMonitor: Any?
    @FocusState private var focused: Bool
    @ObservedObject private var searchObserver: OmniSearch

    init(mode: CommandBarMode, initialText: String, candidates: [CommandCandidate], search: OmniSearch?,
         onRun: @escaping (URL) -> Void, onPeek: @escaping (URL) -> Void, onAsk: ((String) -> Void)?,
         onPick: @escaping (@escaping () -> Void) -> Void, onCancel: @escaping () -> Void) {
        self.mode = mode; self.initialText = initialText; self.candidates = candidates; self.search = search
        self.onRun = onRun; self.onPeek = onPeek; self.onAsk = onAsk; self.onPick = onPick; self.onCancel = onCancel
        self.searchObserver = search ?? OmniSearch()
    }

    var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .top) {
                // Click outside the box to dismiss. The dim itself is drawn by the window underneath (WindowScrim).
                Color.clear.ignoresSafeArea()
                    .contentShape(Rectangle())
                    .onTapGesture(perform: onCancel)
                arrowKeys(commandBox)
                    .frame(width: min(640, geo.size.width - 48))
                    .padding(.top, max(80, geo.size.height * 0.16))
            }
        }
        .onAppear {
            text = initialText
            DispatchQueue.main.async { focused = true }
            let t = $text, s = $sel
            keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { e in
                // ⌥⏎ / ⌘⏎ / ⇧⏎ are caught HERE rather than via onKeyPress/onSubmit: the focused text field (and,
                // for ⌘, the menu key-equivalent path) swallow a modified Return before SwiftUI sees it —
                // which is why ⌘⏎ never fired and ⌥⏎ was flaky. Run the HIGHLIGHTED row (a URL, a file, OR a
                // "New Terminal"/native-app action) — its own `run` reads the live modifier flags to open in
                // a split (⌥), a background tab (⌘) or Little Melon (⇧), for tool tabs too, not just web pages.
                guard e.keyCode == 36, !e.modifierFlags.intersection([.option, .command, .shift]).isEmpty else { return e }
                let live = self.rows(for: t.wrappedValue)
                guard !live.isEmpty else { return e }
                self.onPick(live[min(max(s.wrappedValue, 0), live.count - 1)].run)
                return nil
            }
        }
        .onDisappear { if let m = keyMonitor { NSEvent.removeMonitor(m); keyMonitor = nil } }
        .onChange(of: text) { _ in sel = 0; search?.query(text) }
        // Combobox behaviour for VoiceOver: speak the suggestion that Up/Down highlights.
        .onChange(of: sel) { _ in
            let r = allRows
            if !r.isEmpty { let i = min(max(sel, 0), r.count - 1); A11y.announce("\(r[i].title), \(i + 1) of \(r.count)") }
        }
        .onExitCommand(perform: onCancel)
    }

    /// ↑/↓ to move the selection, ⏎ to activate it (macOS 14+); otherwise ⏎ runs the first row. ⌥⏎ / ⌘⏎
    /// also activate (plain ⏎ flows through the TextField's onSubmit) — the modifier is read in `onRun` to
    /// route the result into a split (⌥) or a background tab (⌘).
    @ViewBuilder private func arrowKeys<V: View>(_ v: V) -> some View {
        if #available(macOS 14, *) {
            v.onKeyPress(.downArrow) { sel = min(sel + 1, max(0, allRows.count - 1)); return .handled }
             .onKeyPress(.upArrow) { sel = max(sel - 1, 0); return .handled }
        } else { v }
    }

    private var commandBox: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: "magnifyingglass").font(.system(size: 14, weight: .medium)).foregroundStyle(Theme.textMuted)
                TextField("Search or enter address…", text: $text)   // only shown while empty, i.e. when typing a new address
                    .textFieldStyle(.plain).font(.system(size: 16)).foregroundStyle(Theme.text)
                    .focused($focused).onSubmit(runSelected)
                    .accessibilityLabel(mode == .newTab ? "Search or enter address" : "Edit address")
                    .accessibilityHint("Type, then use Up and Down to choose a suggestion and Return to open it. Escape closes.")
            }
            .padding(.horizontal, 16).padding(.vertical, 14)

            let rows = allRows
            if !rows.isEmpty {
                Divider().overlay(Theme.separator)
                ScrollView {
                    VStack(spacing: 0) {
                        ForEach(Array(rows.enumerated()), id: \.element.id) { idx, r in
                            Row(candidate: r, highlighted: idx == min(sel, rows.count - 1)) { activate(r) }
                        }
                    }.padding(6)
                }
                // ScrollView takes all offered height, so it needs the content's own, or short lists leave a blank band.
                .frame(height: min(344, CGFloat(rows.count) * Row.height + 12))
                keyHints
            }
        }
        // Glass with a veil of the raised color, so the bar stays legible over light web pages.
        .glassSurface(cornerRadius: 18, veil: 0.5)
    }

    private var keyHints: some View {
        HStack(spacing: 14) {
            hint("return", allRows.first?.subtitle == "Quick Ask" && sel == 0 ? "Ask" : "Open")
            hint("option", "Split"); hint("command", "New Tab"); hint("shift", "Little Melon")
            Spacer()
            Text("esc").font(.system(size: 10, weight: .medium)).padding(.horizontal, 4).padding(.vertical, 1)
                .background(Theme.elevated, in: RoundedRectangle(cornerRadius: 4))
            Text("Close")
        }
        .font(.system(size: 11)).foregroundStyle(Theme.textFaint)
        .padding(.horizontal, 14).frame(height: 30)
        .overlay(alignment: .top) { Rectangle().fill(Theme.separator).frame(height: 0.5) }
    }
    private func hint(_ symbol: String, _ title: String) -> some View {
        HStack(spacing: 5) { Image(systemName: symbol).font(.system(size: 9, weight: .semibold)); Text(title) }
    }

    /// Multi-modal results (PLAN.md §5): a literal URL first; then matching open-tabs · history · the
    /// quick ACTIONS (new terminal / agent / open files …); then live PROJECT FILES (from the Core);
    /// then a web-search fallback. Empty query surfaces just the quick actions so ⌘T is a launcher.
    private var allRows: [CommandCandidate] { rows(for: text) }
    /// Build the result rows for a query — taken as a parameter (not `self.text`) so the ⌥⏎/⌘⏎ key monitor
    /// can recompute them with the LIVE text without a stale `self`.
    private func rows(for query: String) -> [CommandCandidate] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let actions = candidates.filter { $0.subtitle == "Command" }
        guard !q.isEmpty else { return Array(actions.prefix(8)) }   // launcher view
        var rows: [CommandCandidate] = []
        if looksLikeURL(q) {
            let url = BrowserModel.resolve(q)
            rows.append(CommandCandidate(icon: "arrow.up.right", title: "Go to \(q)", subtitle: url.host ?? "",
                                         run: { onRun(url) }))
            rows.append(CommandCandidate(icon: "macwindow.on.rectangle", title: "Peek “\(q)”",
                                         subtitle: "Command", run: { onPeek(url) }))
        }
        let lc = q.lowercased()
        let matches = candidates.filter { $0.title.lowercased().contains(lc) || $0.subtitle.lowercased().contains(lc) }
        rows.append(contentsOf: matches.prefix(6))
        rows.append(contentsOf: searchObserver.fileResults.prefix(6))   // live project files
        let searchRow = CommandCandidate(icon: "magnifyingglass", title: "Search the web for “\(q)”", subtitle: "",
                                         run: { onRun(Prefs.shared.searchURL(q)) })
        // A question (4+ words, or ending in "?") goes to the AI chat first; a short query stays a search, with
        // asking one row below it.
        if let onAsk, !looksLikeURL(q), Prefs.shared.askURL(q) != nil {
            let ask = CommandCandidate(icon: "sparkles", title: "Ask \(Prefs.shared.askProvider) “\(q)”",
                                       subtitle: "Quick Ask", run: { onAsk(q) })
            if Prefs.isQuestion(q) { rows.insert(ask, at: 0); rows.append(searchRow) }
            else { rows.append(searchRow); rows.append(ask) }
            return rows
        }
        rows.append(searchRow)
        return rows
    }

    private func runSelected() {
        let rows = allRows
        guard !rows.isEmpty else { return }
        activate(rows[min(max(sel, 0), rows.count - 1)])
    }
    private func activate(_ r: CommandCandidate) { onPick(r.run) }

    private func looksLikeURL(_ q: String) -> Bool {
        // Recognize the same explicit schemes BrowserModel.resolve handles — notably chrome:// and
        // about:// (the built-in WebUI pages: chrome://settings, chrome://flags, chrome://password-manager
        // …) — so typing one navigates instead of becoming a web search.
        if let s = URL(string: q)?.scheme,
           ["http", "https", "melon", "chrome", "about", "view-source", "file", "data", "devtools"].contains(s) {
            return true
        }
        return !q.contains(" ") && q.contains(".")
    }
}

private struct Row: View {
    static let height: CGFloat = 36
    let candidate: CommandCandidate
    let highlighted: Bool
    var run: () -> Void
    @State private var hover = false

    private var isTabSwitch: Bool { candidate.subtitle.hasPrefix("Switch to tab") }
    private var isCommand: Bool { candidate.subtitle == "Command" }
    private var isAsk: Bool { candidate.subtitle == "Quick Ask" }
    private var titleColor: Color { highlighted ? .white : Theme.text }
    private var subColor: Color { highlighted ? Color.white.opacity(0.8) : Theme.textFaint }

    var body: some View {
        Button(action: run) {
            HStack(spacing: 11) {
                if let s = candidate.faviconURL, let url = URL(string: s) {
                    AsyncImage(url: url) { $0.resizable().scaledToFit() } placeholder: { icon }
                        .frame(width: 16, height: 16).clipShape(RoundedRectangle(cornerRadius: 3))
                } else if let n = candidate.subtitle.isEmpty ? nil : FaviconStore.shared.native(pageURL: candidate.subtitle) {
                    Image(nsImage: n.image).resizable().scaledToFit()
                        .frame(width: 16, height: 16).clipShape(RoundedRectangle(cornerRadius: 3))
                } else { icon.frame(width: 18) }
                Text(candidate.title).font(.system(size: 13)).foregroundStyle(titleColor).lineLimit(1)
                // Inline subtitle only for "— url" style rows (history / go-to), not action hints.
                if !candidate.subtitle.isEmpty && !isTabSwitch && !isCommand && !isAsk {
                    Text("— \(candidate.subtitle)").font(.system(size: 12)).foregroundStyle(subColor).lineLimit(1)
                }
                Spacer(minLength: 8)
                // Right-aligned action hint, Arc-style.
                if isTabSwitch {
                    HStack(spacing: 6) {
                        // Cross-Space tab: a chip with the target Space's icon + name, so it's clear the
                        // jump also switches Spaces.
                        if let sn = candidate.spaceName {
                            HStack(spacing: 3) {
                                SpaceIconView(icon: candidate.spaceIcon, size: 11)
                                Text(sn).font(.system(size: 10, weight: .medium)).lineLimit(1)
                            }
                            .padding(.horizontal, 6).padding(.vertical, 2)
                            .background(highlighted ? Color.white.opacity(0.18) : Theme.elevated, in: Capsule())
                        }
                        HStack(spacing: 4) { Text("Switch to Tab"); Image(systemName: "arrow.right") }
                            .font(.system(size: 11))
                    }.foregroundStyle(subColor)
                } else if isAsk {
                    HStack(spacing: 4) {
                        Text("Quick Ask")
                        if highlighted { Image(systemName: "return").font(.system(size: 10, weight: .semibold)) }
                    }
                    .font(.system(size: 11)).foregroundStyle(subColor)
                } else if isCommand && highlighted {
                    // Only on the row Return will run; on every row it read as a column of noise.
                    Image(systemName: "return").font(.system(size: 10, weight: .semibold)).foregroundStyle(subColor)
                }
            }
            .padding(.horizontal, 10).frame(height: Self.height)
            .background(highlightFill, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain).onHover { hover = $0 }
        .accessibilityLabel(candidate.title + (candidate.subtitle.isEmpty || isCommand ? "" : ", " + candidate.subtitle))
        .accessibilityAddTraits(highlighted ? .isSelected : [])
    }

    // Arc highlights the selected row with the Space accent (a translucent colored pill).
    private var highlightFill: Color {
        if highlighted { return Theme.selectionFill(Theme.look.accentHex) }
        if hover { return Theme.elevatedHover }
        return .clear
    }

    private var icon: some View {
        Image(systemName: candidate.icon).font(.system(size: 12))
            .foregroundStyle(highlighted ? Color.white : Theme.textMuted)
    }
}
