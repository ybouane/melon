import SwiftUI

/// A single pane's INTEGRATED header: nav cluster + an address pill bound to THIS
/// pane's tab, tinted with the active Space's frame color so it reads as window chrome (not a separate
/// floating widget). Every pane has its own — so a 2-pane split shows two address bars. The focused
/// pane also shows the action cluster (CWS add / extensions / split menu); a split pane also
/// shows a close-pane control. Back/forward expose the full session history on right-click (§5).
/// What the window's sidebar leaves for the pane headers to work around, one per window. While the sidebar is hidden the
/// traffic lights and the "Show Sidebar" button can sit over the content's top-left, and a header there starts after them.
@MainActor
final class ChromeInset {
    /// The sidebar isn't docked (only the Spaces column, or nothing), so the headers carry the controls.
    var sidebarHidden = false
    /// Where the overlaid toggle ends, in window points from the left; 0 while the sidebar is docked.
    var toggleEnd: CGFloat = 0
}

struct PaneHeader: View {
    @ObservedObject var browser: BrowserModel
    @ObservedObject private var a11yState = A11yState.shared   // re-render on Increase Contrast / Reduce Motion toggles
    let tabId: UUID
    var openCommandBar: () -> Void
    /// The right-click menu: the tab's, as in the sidebar.
    var menu: () -> AnyView
    /// Set by the hosting PaneView: true when this pane is one of 2+ in a split (shows the close-pane
    /// control + keeps the focus affordance meaningful).
    var split = false
    /// Set by the hosting PaneView: the sidebar isn't docked, and the room to leave before the first control.
    var sidebarHidden = false
    var leadingInset: CGFloat = 0

    @State private var capsuleHover = false

    private var info: TabInfo? { browser.info(tabId) }
    private var focused: Bool { browser.activeTabId == tabId }
    private var accent: String? { browser.accentHex }
    /// The sidebar carries back/forward/reload, unless it's hidden (the header then has to).
    private var navInSidebar: Bool { Theme.look.address == .sidebar && !sidebarHidden }
    /// With the address in the sidebar, a split pane's header is only a label saying what's in the pane. The sidebar
    /// field follows the focused pane, so clicking an unfocused label focuses it first, and then the field speaks for it.
    private var labelOnly: Bool { navInSidebar }

    var body: some View {
        // The header is JUST the address row — the window-drag strip is a separate band ABOVE this header
        // (owned by PaneView), so dragging the header only ever drags the TAB.
        Group {
            GeometryReader { geo in
                // When the pane gets narrow the secondary icons would overflow the address bar — so collapse
                // them into the control-center button (back/forward/reload move into its popover). The pill +
                // controls button always stay.
                let compact = geo.size.width < 322
                HStack(spacing: ChromeMetrics.spacing) {
                    if focused && !compact && !navInSidebar {
                        backForward(forward: false)
                        backForward(forward: true)
                        navButton(reloadIcon, info != nil) {
                            browser.focusPane(tabId)
                            if info?.isLoading == true { browser.stop(tabId) }
                            else if NavClick.wantsNewTab, info?.kind != .tool { browser.openHistoryInNewTab(tabId, offset: 0) }
                            else { browser.reload(tabId) }
                        }
                        .onMiddleClick { if info?.isLoading != true, info?.kind != .tool { browser.openHistoryInNewTab(tabId, offset: 0) } }
                    }
                    capsule
                    if focused && !labelOnly {
                        if !compact {
                            // ONE split control: the create/axis menu when SOLO; the per-pane menu (below)
                            // when in a split — showing both at once was the duplicate split icon.
                            if !split { SplitMenuButton(browser: browser, tabId: tabId, accentHex: accent) }
                            if #available(macOS 15.4, *) { PinnedExtensionsStrip(browser: browser, tabId: tabId) }
                        }
                        // ONE Arc-style controls button (sliders): extensions, screenshot, share, dev tools,
                        // page settings, secure indicator — and, when compact, the nav cluster too.
                        if #available(macOS 15.4, *) {
                            BrowserControlsButton(browser: browser, tabId: tabId, accentHex: accent,
                                                  refreshKey: extKey, compact: compact)
                        } else {
                            // macOS < 15.4: no Web Extensions / control center; keep the essentials reachable.
                            LegacyControlsMenu(browser: browser, tabId: tabId, accentHex: accent, compact: compact)
                        }
                    }
                    if split { splitPaneMenu }
                }
                .padding(.leading, ChromeMetrics.edge + leadingInset)
                .padding(.trailing, ChromeMetrics.edge)
                // The header's own height, not the buttons': in the 26pt label row the 30pt split button would otherwise
                // stretch the row and drop it below the traffic lights' line.
                .frame(maxWidth: .infinity)
                .frame(height: geo.size.height)
            }
        }
        .frame(maxHeight: .infinity)
        .contentShape(Rectangle())
        .contextMenu { menu() }
        // Ignore the title-bar safe-area inset (as the sidebar does) so the address bar keeps its height on
        // the top pane instead of being pushed down onto the card.
        .ignoresSafeArea(.container, edges: .top)
    }

    private var reloadIcon: String { info?.isLoading == true ? "xmark" : "arrow.clockwise" }
    private var extKey: Int { (info?.url.hashValue ?? 0) ^ browser.tabs.count }

    // MARK: - Back / forward with a session-history menu (right-click) — §5

    @ViewBuilder private func backForward(forward: Bool) -> some View {
        let enabled = forward ? (info?.canGoForward ?? false) : (info?.canGoBack ?? false)
        navButton(forward ? "chevron.forward" : "chevron.backward", enabled) {
            browser.focusPane(tabId)
            // ⌘-click: that page in a new tab behind this one (Chrome).
            if NavClick.wantsNewTab { browser.openHistoryInNewTab(tabId, offset: forward ? 1 : -1) }
            else { forward ? browser.forward(tabId) : browser.back(tabId) }
        }
        .onMiddleClick { if enabled { browser.openHistoryInNewTab(tabId, offset: forward ? 1 : -1) } }
        .nativeContextMenu { historyMenu(forward: forward) }
    }

    /// Entries on the chosen side of the current page, nearest first: click goes there, middle-click or ⌘-click opens it
    /// in a new tab behind this one.
    private func historyMenu(forward: Bool) -> NSMenu {
        let entries = browser.historyEntries(tabId)
            .filter { forward ? $0.offset > 0 : $0.offset < 0 }
            .sorted { abs($0.offset) < abs($1.offset) }
        let browser = browser, tabId = tabId
        return HistoryMenu.make(entries: entries, emptyText: forward ? L10n.t("No forward history") : L10n.t("No back history"),
                                go: { off in browser.focusPane(tabId); browser.goToHistoryOffset(tabId, off) },
                                openInNewTab: { off in browser.openHistoryInNewTab(tabId, offset: off) })
    }

    // MARK: - Address pill

    private var capsule: some View {
        HStack(spacing: 7) {
            // Leading slot (FIXED width) — security/search glyph. Fixed so the centered URL never shifts
            // when the glyph appears/disappears.
            ZStack {
                if !hasURL {
                    Image(systemName: "magnifyingglass").font(.system(size: 10)).foregroundStyle(Theme.frameTextMuted(accent))
                } else if info?.incognito == true {
                    Image(systemName: "eyeglasses").font(.system(size: 11, weight: .medium))
                        .foregroundStyle(Theme.frameText(accent)).help(L10n.t("Private tab"))
                } else if insecure {
                    Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 10))
                        .foregroundStyle(Color(hex: Theme.frameIsLight(accent) ? 0xB4690E : 0xFFC069)).help(L10n.t("Not secure"))
                        .accessibilityLabel(L10n.t("Not secure"))
                }
            }.frame(width: 18)
            // The address, with Copy Link right before it (revealed on hover, and while it confirms a copy). An empty
            // slot of the same width after the address keeps the address itself centered.
            HStack(spacing: 3) {
                if showsCopy {
                    CopyLinkButton(tabId: tabId, url: info?.url, accentHex: accent, visible: capsuleHover)
                }
                Group {
                    if hasURL {
                        let ink = labelOnly && !focused ? Theme.frameTextMuted(accent) : Theme.frameText(accent)
                        Self.addressLabel(for: info, ink: ink, dim: Theme.frameTextFaint(accent))
                    } else {
                        Text(addressText).foregroundStyle(Theme.frameTextFaint(accent))
                    }
                }
                    .font(.system(size: labelOnly ? 12 : 13, weight: labelOnly && focused ? .medium : .regular))
                    .lineLimit(1).truncationMode(.tail)
                if showsCopy { Color.clear.frame(width: 20, height: 1).accessibilityHidden(true) }
            }
                .frame(maxWidth: .infinity)
            // Trailing slot (FIXED width), mirroring the leading one so the address stays centered in the pill.
            Color.clear.frame(width: 18, height: 1).accessibilityHidden(true)
        }
        .padding(.horizontal, 10).frame(height: labelOnly ? 22 : 28)
        .background {
            let shape = RoundedRectangle(cornerRadius: labelOnly ? 7 : 9, style: .continuous)
            ZStack {
                shape.fill(labelOnly && !capsuleHover ? Color.clear : Theme.frameField(accent, hover: capsuleHover))
                // Loading sweeps across the address itself, as on the iPhone.
                if info?.kind != .tool { AddressLoadFill(progress: info?.progress ?? 0, loading: info?.isLoading ?? false, accentHex: accent).clipShape(shape) }
            }
        }
        .opacity(focused ? 1 : 0.8)
        .contentShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
        .onHover { capsuleHover = $0 }
        .animation(Motion.anim(.easeOut(duration: 0.12)), value: capsuleHover)
        // CLICK the address pill → URL prompt. DRAGGING the header to move the tab is handled in AppKit by
        // the hosting `DragHostingView` (so it can't fall through to a window move) — see TabHostView.swift.
        .onTapGesture {
            if labelOnly && !focused { browser.focusPane(tabId) } else { browser.focusPane(tabId); openCommandBar() }
        }
        .a11yButton(L10n.t("Address bar"), value: !hasURL ? L10n.t("Empty") : info?.kind == .tool ? (info?.displayTitle ?? "") : (info?.url ?? ""),
                    hint: L10n.t("Opens the address bar to search or enter a web address"),
                    activate: { browser.focusPane(tabId); openCommandBar() },
                    actions: hasURL && info?.kind != .tool ? [A11yAction(L10n.t("Copy Link")) { copyURL() }] : [])
        .a11yKeyboard(cornerRadius: 16, activate: { browser.focusPane(tabId); openCommandBar() })
    }

    private func copyURL() {
        guard let u = info?.url, !u.isEmpty else { return }
        CopyLinkFeedback.shared.copy(u, tab: tabId)
    }

    /// Copy Link sits before the address of a page (not a tool, not an empty tab, not a split pane's bare label).
    private var showsCopy: Bool { hasURL && !labelOnly && info?.kind != .tool }

    private var hasURL: Bool { !(info?.url.isEmpty ?? true) }
    private var secure: Bool { info?.url.hasPrefix("https://") ?? false }
    /// An explicitly insecure page (http://) worth flagging — melon:// and https:// are not "insecure".
    private var insecure: Bool { Self.isInsecure(info?.url) }
    /// Loopback is a secure context to the browser too, so a local dev server shouldn't be flagged.
    static func isInsecure(_ raw: String?) -> Bool {
        guard let raw, raw.hasPrefix("http://"), let host = URL(string: raw)?.host else { return false }
        return !(host == "localhost" || host.hasSuffix(".localhost") || host == "127.0.0.1" || host == "[::1]" || host == "::1")
    }
    private var addressText: String { Self.addressText(for: info) }
    static func addressText(for info: TabInfo?) -> String {
        guard let raw = info?.url, !raw.isEmpty else { return L10n.t("Search or enter address") }
        if raw.hasPrefix("melon://") { return raw }
        // A workspace tool tab (terminal/agent/editor/… served by the Core) reads as its tool name, not
        // the loopback host. Prefer the page title (e.g. an editor's file name) when one is set.
        if let name = toolName(for: raw) {
            if let t = info?.title, !t.isEmpty, t != "Melon" { return t }
            return name
        }
        return URLComponents(string: raw).flatMap(SiteName.host) ?? raw
    }

    /// A web page's address as Arc shows it: the site (no scheme, no "www.") and then its path and query, which
    /// the bar draws dimmed. Anything that isn't an http(s) page keeps its single label with no path.
    static func addressParts(for info: TabInfo?) -> (site: String, path: String) {
        guard let raw = info?.url, raw.hasPrefix("http://") || raw.hasPrefix("https://"), toolName(for: raw) == nil,
              let c = URLComponents(string: raw), var host = SiteName.host(c), !host.isEmpty else {
            return (addressText(for: info), "")
        }
        if host.hasPrefix("www.") { host.removeFirst(4) }
        if let port = c.port { host += ":\(port)" }
        var path = SiteName.readable(c.percentEncodedPath)
        if path == "/" { path = "" }
        if let q = c.percentEncodedQuery, !q.isEmpty { path += "?" + SiteName.readable(q) }
        return (host, path)
    }

    /// The site in `ink`, its path dimmed after it. Short of room, the path goes first, and then a web host is cut
    /// from its start, so the end of the domain (who the page is) stays.
    static func addressLabel(for info: TabInfo?, ink: Color, dim: Color) -> some View {
        let p = addressParts(for: info)
        let raw = info?.url ?? ""
        let web = (raw.hasPrefix("https://") || raw.hasPrefix("http://")) && toolName(for: raw) == nil
        return HStack(spacing: 0) {
            Text(p.site).foregroundStyle(ink).truncationMode(web ? .head : .tail).layoutPriority(1)
            if !p.path.isEmpty { Text(p.path).foregroundStyle(dim).truncationMode(.tail) }
        }
        .lineLimit(1)
    }

    /// The display name for a Core-served tool URL (a per-tool origin `melon://terminal/…`, or the legacy
    /// `melon://app/?tool=…` / dev `http://127.0.0.1/?tool=…` forms), or nil.
    static func toolName(for raw: String) -> String? {
        guard let tool = BrowserModel.toolKind(for: raw) else { return nil }
        let names = ["terminal": L10n.t("Terminal"), "agents": L10n.t("Agent"), "editor": L10n.t("Editor"), "files": L10n.t("Files"),
                     "git": "Git", "notes": L10n.t("Notes"), "tasks": L10n.t("Tasks"), "search": L10n.t("Search"),
                     "activity": L10n.t("Activity"), "screenshot": L10n.t("Screenshot")]
        return names[tool] ?? tool.capitalized
    }

    // MARK: - Action cluster (focused pane)

    private func navButton(_ icon: String, _ enabled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.system(size: 13, weight: .medium))
                .frame(width: 30, height: 30)
                .foregroundStyle(enabled ? Theme.frameText(accent).opacity(0.82) : Theme.frameTextFaint(accent))
                .contentShape(Rectangle())
        }
        .buttonStyle(ChromeButtonStyle(accentHex: accent)).disabled(!enabled)
        .accessibilityLabel(Self.navLabel(icon))
    }

    private static func navLabel(_ icon: String) -> String {
        switch icon {
        case "chevron.backward": return L10n.t("Back")
        case "chevron.forward": return L10n.t("Forward")
        case "arrow.clockwise": return L10n.t("Reload")
        case "xmark": return L10n.t("Stop Loading")
        default: return icon
        }
    }

    // MARK: - Per-pane split menu (replaces the old close-pane "X")

    @ViewBuilder var splitPaneMenu: some View {
        Menu {
            // Add a pane on any side of THIS pane (builds the 2-D grid; disabled when the row/column is full
            // or the layout is already 3 levels deep). Drag the address bar to MOVE a pane instead.
            directionalSplits(for: tabId, browser: browser)
            Divider()
            Button { browser.separateFromSplit(tabId) } label: { Label(L10n.t("Separate Tab"), systemImage: "rectangle.badge.minus") }
            Button(role: .destructive) { browser.closePaneTab(tabId) } label: { Label(L10n.t("Close Pane"), systemImage: "xmark") }
        } label: {
            ChromeMenuLabel(icon: "square.split.2x2", size: ChromeMetrics.splitIcon, accentHex: accent)
        }
        .chromeMenu(accentHex: accent)
        .help(L10n.t("Split options"))
        .accessibilityLabel(L10n.t("Split options"))
    }
}

/// A header menu's button face: the same box, glyph and hover plate as the plain buttons beside it.
struct ChromeMenuLabel: View {
    let icon: String
    var size: CGFloat = ChromeMetrics.icon
    var accentHex: String?
    var body: some View {
        Image(systemName: icon).font(.system(size: size, weight: .medium))
            .frame(width: ChromeMetrics.button, height: ChromeMetrics.button)
            .foregroundStyle(Theme.frameText(accentHex).opacity(0.82))
            .contentShape(Rectangle()).modifier(ChromeHover(accentHex: accentHex))
    }
}

extension View {
    /// A header `Menu` laid out as a plain button. The borderless menu style is a popup button, which sets its label off
    /// centre, so its gaps never matched the buttons next to it.
    func chromeMenu(accentHex: String?) -> some View {
        menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden)
            .colorScheme(Theme.frameIsLight(accentHex) ? .light : .dark)
            .fixedSize()
    }
}

/// Starts a grid from a lone pane by splitting this tab on a side (same path as drag-to-split).
struct SplitMenuButton: View {
    @ObservedObject var browser: BrowserModel
    let tabId: UUID
    var accentHex: String?
    var body: some View {
        Menu {
            directionalSplits(for: tabId, browser: browser)
        } label: {
            ChromeMenuLabel(icon: "rectangle.split.2x1", size: ChromeMetrics.splitIcon, accentHex: accentHex)
        }
        .chromeMenu(accentHex: accentHex)
        .help(L10n.t("Split View"))
        .accessibilityLabel(L10n.t("Split View"))
    }
}

/// The shared "Split Left / Right / Up / Down" block used by every split menu (regular tabs AND tool tabs).
/// Each adds a blank pane on that side of `id` via the edge-split path, and disables itself when that side
/// would push the grid past 4 panes on an axis or 3 levels deep — so the menu always reflects what's legal.
@MainActor @ViewBuilder func directionalSplits(for id: UUID, browser: BrowserModel) -> some View {
    Button { browser.addPaneOnEdge(id, edge: .left) } label: { Label(L10n.t("Split Left"), systemImage: "rectangle.lefthalf.inset.filled") }
        .disabled(!browser.canSplitPane(id, on: .left))
    Button { browser.addPaneOnEdge(id, edge: .right) } label: { Label(L10n.t("Split Right"), systemImage: "rectangle.righthalf.inset.filled") }
        .disabled(!browser.canSplitPane(id, on: .right))
    Button { browser.addPaneOnEdge(id, edge: .top) } label: { Label(L10n.t("Split Up"), systemImage: "rectangle.tophalf.inset.filled") }
        .disabled(!browser.canSplitPane(id, on: .top))
    Button { browser.addPaneOnEdge(id, edge: .bottom) } label: { Label(L10n.t("Split Down"), systemImage: "rectangle.bottomhalf.inset.filled") }
        .disabled(!browser.canSplitPane(id, on: .bottom))
}

/// The header for an INTERNAL tool tab (terminal / screenshot / editor / …): a slim title bar with the
/// tool's icon + name (NOT an address bar), a zoom control, and a close-pane control when split. Tinted
/// with the Space frame color like the rest of the chrome.
struct ToolHeader: View {
    @ObservedObject var browser: BrowserModel
    @ObservedObject private var a11yState = A11yState.shared   // re-render on Increase Contrast / Reduce Motion toggles
    let tabId: UUID
    var menu: () -> AnyView
    var split = false
    var sidebarHidden = false
    var leadingInset: CGFloat = 0

    private var info: TabInfo? { browser.info(tabId) }
    private var accent: String? { browser.accentHex }
    private var toolKind: String { Self.kind(of: info) }
    private var title: String { Self.title(of: info) }
    static func kind(of info: TabInfo?) -> String { info?.toolKind ?? BrowserModel.toolKind(for: info?.url ?? "") ?? "" }
    static func title(of info: TabInfo?) -> String {
        if let c = info?.customTitle, !c.isEmpty { return c }
        let t = info?.title ?? ""
        let kind = kind(of: info)
        return (t.isEmpty || t == "Melon") ? (PaneHeader.toolName(for: info?.url ?? "") ?? kind.capitalized) : t
    }
    /// The sidebar field carries this pane's controls when it's focused, so the header stays a plain label.
    private var labelOnly: Bool { Theme.look.address == .sidebar && !sidebarHidden }

    private var focused: Bool { browser.activeTabId == tabId }

    var body: some View {
        // Just the tool title row — the window-drag strip is a separate band above it (owned by PaneView).
        GeometryReader { geo in
            toolRow.padding(.leading, leadingInset).frame(height: geo.size.height)
        }
            .frame(maxHeight: .infinity)
            .contentShape(Rectangle())
            .contextMenu { menu() }
            .ignoresSafeArea(.container, edges: .top)
    }

    private var toolRow: some View {
        HStack(spacing: 8) {
            // Title cluster — dimmed when this pane isn't focused (mirrors the web pane's collapsed bar).
            // Dragging this header to move the tab is handled in AppKit by the hosting `DragHostingView`.
            Image(systemName: ToolHeader.icon(toolKind))
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(Theme.frameText(accent).opacity(focused ? 0.85 : 0.45))
            Text(title).font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(focused ? Theme.frameText(accent) : Theme.frameTextFaint(accent))
                .lineLimit(1)
            Spacer(minLength: 0)
            // The buttons sit as close as a web pane header's.
            HStack(spacing: ChromeMetrics.spacing) {
                if focused && !labelOnly {
                    // The editor's Save lives in this native title bar (the web pane has none) — calls the
                    // page's window.__melonSave hook; highlighted while the document is dirty (title shows "•").
                    if toolKind == "editor" { EditorSaveButton(browser: browser, tabId: tabId, accentHex: accent) }
                    // Zoom + screenshot + record collapse into a control-center panel (matching the web-tab
                    // controls button), instead of crowding the title bar.
                    ToolControlsButton(browser: browser, tabId: tabId, accentHex: accent)
                }
                if split { toolSplitMenu }
            }
        }
        .padding(.horizontal, ChromeMetrics.edge).frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var toolSplitMenu: some View {
        Menu {
            directionalSplits(for: tabId, browser: browser)
            Divider()
            Button { browser.separateFromSplit(tabId) } label: { Label(L10n.t("Separate Tab"), systemImage: "rectangle.badge.minus") }
            Button(role: .destructive) { browser.closePaneTab(tabId) } label: { Label(L10n.t("Close Pane"), systemImage: "xmark") }
        } label: {
            ChromeMenuLabel(icon: "square.split.2x2", size: ChromeMetrics.splitIcon, accentHex: accent)
        }
        .chromeMenu(accentHex: accent)
        .help(L10n.t("Split options"))
        .accessibilityLabel(L10n.t("Split options"))
    }

    /// SF Symbol per tool kind (mirrors the sidebar favicon mapping).
    static func icon(_ tool: String) -> String {
        switch tool {
        case "terminal": return "terminal"
        case "agents": return "sparkles"
        case "editor": return "doc.text"
        case "files": return "folder"
        case "git": return "arrow.triangle.branch"
        case "notes": return "note.text"
        case "tasks": return "checklist"
        case "search": return "magnifyingglass"
        case "activity": return "waveform.path.ecg"
        case "screenshot": return "camera"
        case "videostudio": return "video"
        default: return "wrench.and.screwdriver"
        }
    }
}

/// The editor's Save, used by its header and by the sidebar field. Calls the page's window.__melonSave hook; filled while
/// the document is dirty (the title starts with "•").
struct EditorSaveButton: View {
    @ObservedObject var browser: BrowserModel
    let tabId: UUID
    var accentHex: String?
    var body: some View {
        let dirty = (browser.info(tabId)?.title ?? "").hasPrefix("•")
        Button { browser.focusPane(tabId); browser.host(for: tabId)?.evaluateJSWithGesture("window.__melonSave&&window.__melonSave();true", { _ in }) } label: {
            Image(systemName: dirty ? "square.and.arrow.down.fill" : "square.and.arrow.down")
                .font(.system(size: 13, weight: .medium)).frame(width: 30, height: 30)
                .foregroundStyle(dirty ? Theme.frameText(accentHex) : Theme.frameText(accentHex).opacity(0.82)).contentShape(Rectangle())
        }
        .buttonStyle(ChromeButtonStyle(accentHex: accentHex)).help(L10n.t("Save (⌘S)")).accessibilityLabel(dirty ? L10n.t("Save, unsaved changes") : L10n.t("Save"))
    }
}

/// Opens a tool tab's control center.
struct ToolControlsButton: View {
    @ObservedObject var browser: BrowserModel
    let tabId: UUID
    var accentHex: String?
    @State private var anchor = PanelAnchor()
    var body: some View {
        Button {
            if InWindowPanel.isShowing(tabId) { InWindowPanel.dismiss(); return }
            guard let view = anchor.view else { return }
            let b = browser, id = tabId
            InWindowPanel.show(owner: id, from: view) {
                ToolControlsPopover(browser: b, tabId: id) {
                    InWindowPanel.dismiss()
                    guard let window = b.hostView?.window ?? NSApp.keyWindow else { return }
                    ScreenshotCapture.shared.begin(browser: b, over: window)
                }
            }
        } label: {
            Image(systemName: "slider.horizontal.3").font(.system(size: 13, weight: .medium)).frame(width: 30, height: 30)
                .foregroundStyle(Theme.frameText(accentHex).opacity(0.82)).contentShape(Rectangle())
        }
        .buttonStyle(ChromeButtonStyle(accentHex: accentHex))
        .background(PanelAnchorReader(anchor: anchor))
        .help(L10n.t("View controls")).accessibilityLabel(L10n.t("View controls"))
    }
}

/// A tool tab's "control center" popover — uses the SAME width, background, section labels and button
/// styling as a regular tab's controls menu (BrowserControlsPopover) so native web-app tabs read as the
/// exact same browser chrome: a quick-action icon row (Screenshot · Record · Developer Tools) over a
/// labelled "Page" section with the zoom stepper.
private struct ToolControlsPopover: View {
    @ObservedObject var browser: BrowserModel
    let tabId: UUID
    var screenshot: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // Native web-app tools (terminal/editor/files/…) deliberately omit Developer Tools — they're
            // Melon's own UI, not arbitrary web pages, so DevTools is reserved for regular web tabs.
            HStack(spacing: 8) {
                action("camera", L10n.t("Screenshot")) { browser.focusPane(tabId); screenshot() }
                if #available(macOS 13.0, *) { ToolRecordAction(browser: browser, tabId: tabId) }
            }
            .padding(.horizontal, 12).padding(.top, 12).padding(.bottom, 10)

            Divider().overlay(Theme.separator)
            sectionLabel(L10n.t("Page")).padding(.top, 4)
            settingRow("textformat.size", L10n.t("Zoom")) {
                HStack(spacing: 8) {
                    miniBtn("minus") { browser.focusPane(tabId); browser.zoomOut() }
                    Text("\(browser.activeZoomPercent)%").font(.system(size: 11, weight: .medium))
                        .foregroundStyle(Theme.textMuted).frame(width: 40)
                        .contentShape(Rectangle()).onTapGesture { browser.focusPane(tabId); browser.zoomReset() }
                        .a11yButton(L10n.t("Zoom"), value: "\(browser.activeZoomPercent) percent", hint: L10n.t("Resets zoom to 100 percent"),
                                    activate: { browser.focusPane(tabId); browser.zoomReset() })
                    miniBtn("plus") { browser.focusPane(tabId); browser.zoomIn() }
                }
            }
            .padding(.bottom, 6)
        }
        .frame(width: 320)
    }

    // These mirror BrowserControlsPopover's private helpers verbatim so the two control centers match.
    private func sectionLabel(_ s: String) -> some View {
        Text(s.uppercased()).font(.system(size: 10, weight: .semibold)).foregroundStyle(Theme.textFaint)
            .padding(.horizontal, 14).padding(.top, 2).padding(.bottom, 6)
    }
    private func action(_ icon: String, _ help: String, _ run: @escaping () -> Void) -> some View {
        Button(action: run) {
            Image(systemName: icon).font(.system(size: 14)).foregroundStyle(Theme.text)
                .frame(maxWidth: .infinity).frame(height: 38)
                .background(Theme.elevated, in: RoundedRectangle(cornerRadius: 9))
                .contentShape(Rectangle())
        }.buttonStyle(.plain).help(help).accessibilityLabel(help)
    }
    private func settingRow<T: View>(_ icon: String, _ title: String, @ViewBuilder trailing: () -> T) -> some View {
        HStack(spacing: 10) {
            Image(systemName: icon).font(.system(size: 13)).foregroundStyle(Theme.textMuted).frame(width: 22)
            Text(title).font(.system(size: 12)).foregroundStyle(Theme.text)
            Spacer()
            trailing()
        }.padding(.horizontal, 14).padding(.vertical, 7)
    }
    private func miniBtn(_ icon: String, _ run: @escaping () -> Void) -> some View {
        Button(action: run) {
            Image(systemName: icon).font(.system(size: 11, weight: .medium)).frame(width: 24, height: 24)
                .foregroundStyle(Theme.text).background(Theme.elevated, in: RoundedRectangle(cornerRadius: 6))
                .contentShape(Rectangle())
        }.buttonStyle(.plain)
        .accessibilityLabel(icon == "minus" ? L10n.t("Zoom out") : icon == "plus" ? L10n.t("Zoom in") : icon)
    }
}

/// Record/Stop as an action button matching the popover's quick-action row (mirrors BrowserControls' record).
@available(macOS 13.0, *)
private struct ToolRecordAction: View {
    @ObservedObject var browser: BrowserModel
    let tabId: UUID
    @ObservedObject private var recorder = ScreenRecorder.shared
    var body: some View {
        Button {
            browser.focusPane(tabId)
            if recorder.isRecording {
                Task { await RecordingController.shared.stopAndSave() }
            } else if let window = browser.hostView?.window ?? NSApp.keyWindow {
                RecordingController.shared.begin(tabId: tabId, browser: browser, over: window)
            }
        } label: {
            Image(systemName: recorder.isRecording ? "stop.circle.fill" : "record.circle")
                .font(.system(size: 14)).foregroundStyle(recorder.isRecording ? Color.red : Theme.text)
                .frame(maxWidth: .infinity).frame(height: 38)
                .background(Theme.elevated, in: RoundedRectangle(cornerRadius: 9))
                .contentShape(Rectangle())
        }.buttonStyle(.plain).help(recorder.isRecording ? L10n.t("Stop Recording") : L10n.t("Record View"))
        .accessibilityLabel(recorder.isRecording ? L10n.t("Stop Recording") : L10n.t("Record View"))
    }
}

/// A page loading, drawn as a fill sweeping across the address field (the iPhone's address bar does the same): it
/// grows with the load, brightens toward its leading edge with a solid line along its bottom, and fades out when the
/// page is done. In the chrome's own ink (dark on a light frame, light on a dark one), so it reads on any Space colour.
struct AddressLoadFill: View {
    var progress: Double
    var loading: Bool
    var accentHex: String?
    @State private var shown = false

    var body: some View {
        let ink = Theme.frameText(accentHex)
        GeometryReader { g in
            ZStack(alignment: .bottom) {
                LinearGradient(colors: [ink.opacity(0.08), ink.opacity(0.2)], startPoint: .leading, endPoint: .trailing)
                ink.opacity(0.55).frame(height: 2)
            }
            .frame(width: g.size.width * (shown ? max(0.06, min(1, progress)) : 0))
            .frame(maxHeight: .infinity)
            .opacity(loading ? 1 : 0)
            .animation(Motion.anim(.easeOut(duration: 0.3)), value: progress)
            .animation(Motion.anim(.easeOut(duration: loading ? 0.15 : 0.45)), value: loading)
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
        .onChange(of: loading) { on in
            if on { shown = true } else { DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { if !loading { shown = false } } }
        }
        .onAppear { if loading { shown = true } }
    }
}

/// An address as it is safe to show: Foundation turns xn-- names back into unicode even when they imitate another site.
@MainActor
enum SiteName {
    static func host(_ c: URLComponents) -> String? {
        guard let encoded = c.encodedHost else { return nil }
        return EngineBridge.shared.engine?.displayHost?(forHost: encoded) ?? encoded
    }

    /// Percent-decoded, except for control and direction-changing characters, which could rearrange what is read.
    static func readable(_ part: String) -> String {
        guard let decoded = part.removingPercentEncoding else { return part }
        let unsafe = decoded.unicodeScalars.contains { $0.properties.generalCategory == .control || $0.properties.generalCategory == .format }
        return unsafe ? part : decoded
    }
}
