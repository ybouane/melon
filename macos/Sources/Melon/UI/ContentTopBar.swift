import SwiftUI

/// A single pane's INTEGRATED header (PLAN.md §4, §8, §11): nav cluster + an address pill bound to THIS
/// pane's tab, tinted with the active Space's frame color so it reads as window chrome (not a separate
/// floating widget). Every pane has its own — so a 2-pane split shows two address bars. The focused
/// pane also shows the action cluster (CWS add / downloads / extensions / split menu); a split pane also
/// shows a close-pane control. Back/forward expose the full session history on right-click (§5).
struct PaneHeader: View {
    @ObservedObject var browser: BrowserModel
    @ObservedObject var downloads = DownloadsManager.shared
    let tabId: UUID
    var openCommandBar: () -> Void
    /// Set by the hosting PaneView: true when this pane is one of 2+ in a split (shows the close-pane
    /// control + keeps the focus affordance meaningful).
    var split = false

    @State private var showDownloads = false
    @State private var capsuleHover = false

    private var info: TabInfo? { browser.info(tabId) }
    private var focused: Bool { browser.activeTabId == tabId }
    private var accent: String? { browser.accentHex }

    var body: some View {
        HStack(spacing: 1) {
            // Back/forward/reload are the FULL controls — shown only on the focused pane. An inactive
            // split pane collapses to just its address field (+ the per-pane split menu).
            if focused {
                backForward(forward: false)
                backForward(forward: true)
                navButton(reloadIcon, info != nil) {
                    browser.focusPane(tabId)
                    if info?.isLoading == true { browser.stop(tabId) } else { browser.reload(tabId) }
                }
            }
            capsule
            if #available(macOS 13.0, *) { RecordingStopPill() }
            if focused {
                downloadsButton
                // ONE split control: the create/axis menu when SOLO; the per-pane menu (below) when in a
                // split — showing both at once was the duplicate split icon.
                if !split { splitMenu }
                // ONE Arc-style controls button (sliders): extensions (incl. unpinned), screenshot,
                // share, dev tools, page settings, secure indicator — replaces the old two puzzle icons.
                if #available(macOS 15.4, *) {
                    PinnedExtensionsStrip(browser: browser, tabId: tabId)
                    BrowserControlsButton(browser: browser, tabId: tabId, accentHex: accent, refreshKey: extKey)
                }
            }
            if split { splitPaneMenu }
        }
        .padding(.horizontal, 8)
        .frame(maxWidth: .infinity)
        .frame(height: 44)
        .overlay(alignment: .bottom) {
            if let t = info, t.isLoading, t.progress > 0.01, t.progress < 1 {
                GeometryReader { g in
                    Rectangle().fill(Theme.accent(accent))
                        .frame(width: g.size.width * CGFloat(t.progress), height: 2)
                }.frame(height: 2)
            }
        }
    }

    private var reloadIcon: String { info?.isLoading == true ? "xmark" : "arrow.clockwise" }
    private var extKey: Int { (info?.url.hashValue ?? 0) ^ browser.tabs.count }

    // MARK: - Back / forward with a session-history menu (right-click) — §5

    @ViewBuilder private func backForward(forward: Bool) -> some View {
        let enabled = forward ? (info?.canGoForward ?? false) : (info?.canGoBack ?? false)
        navButton(forward ? "chevron.forward" : "chevron.backward", enabled) {
            browser.focusPane(tabId)
            forward ? browser.forward(tabId) : browser.back(tabId)
        }
        .contextMenu { historyMenu(forward: forward) }
    }

    @ViewBuilder private func historyMenu(forward: Bool) -> some View {
        // Entries on the chosen side of the current page, nearest first.
        let entries = browser.historyEntries(tabId)
            .filter { forward ? $0.offset > 0 : $0.offset < 0 }
            .sorted { abs($0.offset) < abs($1.offset) }
        if entries.isEmpty {
            Text(forward ? "No forward history" : "No back history")
        } else {
            ForEach(entries, id: \.offset) { e in
                Button {
                    browser.focusPane(tabId)
                    browser.goToHistoryOffset(tabId, e.offset)
                } label: {
                    // Each history entry shows the site's favicon (cached; globe until first fetched).
                    Label {
                        Text(e.title.isEmpty ? e.url : e.title)
                    } icon: {
                        if let img = FaviconCache.shared.image(for: e.url) { Image(nsImage: img) }
                        else { Image(systemName: "globe") }
                    }
                }
            }
            // Pre-warm favicons so they're present the next time the menu opens.
            .onAppear { for e in entries { FaviconCache.shared.warm(for: e.url) } }
        }
    }

    // MARK: - Address pill

    private var capsule: some View {
        HStack(spacing: 7) {
            // Leading slot (FIXED width) — security/search glyph. Fixed so the centered URL never shifts
            // when the glyph or the trailing copy icon appears/disappears.
            ZStack {
                if !hasURL {
                    Image(systemName: "magnifyingglass").font(.system(size: 10)).foregroundStyle(Theme.frameTextMuted(accent))
                } else if insecure {
                    Image(systemName: "lock.open.fill").font(.system(size: 10)).foregroundStyle(.red)
                }
            }.frame(width: 18)
            Text(addressText)
                .font(.system(size: 13))
                .foregroundStyle(hasURL ? Theme.frameText(accent) : Theme.frameTextFaint(accent))
                .lineLimit(1).truncationMode(.middle)
                .frame(maxWidth: .infinity)
            // Trailing slot (FIXED width) — copy-link on hover. Reserving the slot keeps the URL centered
            // and stops it from jumping when the icon reveals on hover.
            ZStack {
                if hasURL && capsuleHover {
                    Button { copyURL() } label: {
                        Image(systemName: "link").font(.system(size: 11))
                            .foregroundStyle(Theme.frameTextMuted(accent)).contentShape(Rectangle())
                    }.buttonStyle(.plain).help("Copy link")
                }
            }.frame(width: 18)
        }
        .padding(.horizontal, 12).padding(.vertical, 6)
        .background(Theme.framePill(accent, active: focused), in: Capsule())
        .overlay(Capsule().stroke(Theme.framePill(accent, active: false), lineWidth: 1))
        .contentShape(Capsule())
        .onHover { capsuleHover = $0 }
        // CLICK the address pill → URL prompt; DRAG it → detach this tab and move it (to another pane
        // position in the split grid, or out to the sidebar). A cancelled drag leaves the tab exactly where
        // it was — the layout only changes on a committed drop. SwiftUI distinguishes tap vs drag for us.
        .onTapGesture { browser.focusPane(tabId); openCommandBar() }
        .onDrag {
            browser.focusPane(tabId)
            return TabDragState.begin(tabId)
        } preview: {
            TabDragChip(title: dragTitle, iconURL: info?.url, systemIcon: nil)
        }
    }

    /// Short label for the drag chip — the host (or tool name), never the full URL.
    private var dragTitle: String {
        if let t = info?.title, !t.isEmpty, t != "Melon" { return t }
        return addressText
    }

    private func copyURL() {
        guard let u = info?.url, !u.isEmpty else { return }
        NSPasteboard.general.clearContents(); NSPasteboard.general.setString(u, forType: .string)
    }

    private var hasURL: Bool { !(info?.url.isEmpty ?? true) }
    private var secure: Bool { info?.url.hasPrefix("https://") ?? false }
    /// An explicitly insecure page (http://) worth flagging — melon:// and https:// are not "insecure".
    private var insecure: Bool {
        guard let u = info?.url, !u.isEmpty else { return false }
        return u.hasPrefix("http://")
    }
    private var addressText: String {
        guard let raw = info?.url, !raw.isEmpty else { return "Search or enter address" }
        if raw.hasPrefix("melon://") { return raw }
        // A workspace tool tab (terminal/agent/editor/… served by the Core) reads as its tool name, not
        // the loopback host. Prefer the page title (e.g. an editor's file name) when one is set.
        if let name = Self.toolName(for: raw) {
            if let t = info?.title, !t.isEmpty, t != "Melon" { return t }
            return name
        }
        return URL(string: raw)?.host ?? raw
    }

    /// The display name for a Core-served tool URL (a per-tool origin `melon://terminal/…`, or the legacy
    /// `melon://app/?tool=…` / dev `http://127.0.0.1/?tool=…` forms), or nil.
    static func toolName(for raw: String) -> String? {
        guard let tool = BrowserModel.toolKind(for: raw) else { return nil }
        let names = ["terminal": "Terminal", "agents": "Agent", "editor": "Editor", "files": "Files",
                     "git": "Git", "notes": "Notes", "tasks": "Tasks", "search": "Search",
                     "activity": "Activity", "screenshot": "Screenshot"]
        return names[tool] ?? tool.capitalized
    }

    // MARK: - Action cluster (focused pane)

    @ViewBuilder private var downloadsButton: some View {
        if !downloads.items.isEmpty {
            Button { showDownloads.toggle() } label: {
                Image(systemName: downloads.hasActive ? "arrow.down.circle.fill" : "arrow.down.circle")
                    .font(.system(size: 13, weight: .medium)).frame(width: 30, height: 30)
                    .foregroundStyle(downloads.hasActive ? Theme.frameText(accent) : Theme.frameTextMuted(accent))
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .popover(isPresented: $showDownloads, arrowEdge: .bottom) { DownloadsPopover(model: downloads) }
        }
    }

    private var splitMenu: some View {
        Menu {
            Button("Split Right / Add Pane") { browser.addPane() }
            Divider()
            Button { browser.setSplitAxis(.horizontal) } label: {
                Label("Side by Side", systemImage: browser.splitAxis == .horizontal ? "checkmark" : "rectangle.split.2x1")
            }.disabled(!browser.isSplit)
            Button { browser.setSplitAxis(.vertical) } label: {
                Label("Stacked (Top / Bottom)", systemImage: browser.splitAxis == .vertical ? "checkmark" : "rectangle.split.1x2")
            }.disabled(!browser.isSplit)
            Divider()
            Button(browser.isSplit ? "Close Split" : "New Split View") { browser.toggleSplit() }
        } label: {
            Image(systemName: "rectangle.split.2x1").font(.system(size: 13))
                .frame(width: 30, height: 30).foregroundStyle(Theme.frameText(accent).opacity(0.8))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain).menuStyle(.borderlessButton).menuIndicator(.hidden)
        .frame(width: 30)
        .help("Split View")
    }

    private func navButton(_ icon: String, _ enabled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.system(size: 13, weight: .medium))
                .frame(width: 30, height: 30)
                .foregroundStyle(enabled ? Theme.frameText(accent).opacity(0.82) : Theme.frameTextFaint(accent))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain).disabled(!enabled)
    }

    // MARK: - Per-pane split menu (replaces the old close-pane "X")

    @ViewBuilder var splitPaneMenu: some View {
        Menu {
            Button { browser.movePaneSide(tabId, by: -1) } label: { Label("Move Left", systemImage: "arrow.left") }
                .disabled(!browser.canMovePane(tabId, by: -1))
            Button { browser.movePaneSide(tabId, by: 1) } label: { Label("Move Right", systemImage: "arrow.right") }
                .disabled(!browser.canMovePane(tabId, by: 1))
            Divider()
            Button { browser.addPaneBeside(tabId, before: false) } label: { Label("Add Right Split", systemImage: "rectangle.righthalf.inset.filled") }
            Button { browser.addPaneBeside(tabId, before: true) } label: { Label("Add Left Split", systemImage: "rectangle.lefthalf.inset.filled") }
            Divider()
            Button { browser.setSplitAxis(.horizontal) } label: { Label("Side by Side", systemImage: browser.splitAxis == .horizontal ? "checkmark" : "rectangle.split.2x1") }
            Button { browser.setSplitAxis(.vertical) } label: { Label("Stacked (Top / Bottom)", systemImage: browser.splitAxis == .vertical ? "checkmark" : "rectangle.split.1x2") }
            Divider()
            Button { browser.separateFromSplit(tabId) } label: { Label("Separate Tab from Split", systemImage: "rectangle.badge.minus") }
            Button(role: .destructive) { browser.closeTab(tabId) } label: { Label("Close", systemImage: "xmark") }
        } label: {
            Image(systemName: "rectangle.split.2x1").font(.system(size: 13, weight: .medium))
                .frame(width: 30, height: 30).foregroundStyle(Theme.frameText(accent).opacity(0.82))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain).menuStyle(.borderlessButton).menuIndicator(.hidden).frame(width: 30)
        .help("Split options")
    }
}

/// The header for an INTERNAL tool tab (terminal / screenshot / editor / …): a slim title bar with the
/// tool's icon + name (NOT an address bar), a zoom control, and a close-pane control when split. Tinted
/// with the Space frame color like the rest of the chrome.
struct ToolHeader: View {
    @ObservedObject var browser: BrowserModel
    let tabId: UUID
    var split = false

    private var info: TabInfo? { browser.info(tabId) }
    private var accent: String? { browser.accentHex }
    private var toolKind: String {
        info?.toolKind ?? BrowserModel.toolKind(for: info?.url ?? "") ?? ""
    }
    private var title: String {
        if let c = info?.customTitle, !c.isEmpty { return c }
        let t = info?.title ?? ""
        return (t.isEmpty || t == "Melon") ? toolKind.capitalized : t
    }

    private var focused: Bool { browser.activeTabId == tabId }
    @State private var showControls = false

    var body: some View {
        HStack(spacing: 8) {
            // Title cluster — dimmed when this pane isn't focused (mirrors the web pane's collapsed bar).
            // It doubles as the DRAG HANDLE for a native web-app tab (terminal/editor/…): drag the title to
            // detach this pane and drop it elsewhere in the grid or out to the sidebar. A cancelled drag is a
            // no-op (the pane returns to where it was).
            HStack(spacing: 8) {
                Image(systemName: ToolHeader.icon(toolKind))
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(Theme.frameText(accent).opacity(focused ? 0.85 : 0.45))
                Text(title).font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(focused ? Theme.frameText(accent) : Theme.frameTextFaint(accent))
                    .lineLimit(1)
            }
            .contentShape(Rectangle())
            .onTapGesture { browser.focusPane(tabId) }
            .onDrag {
                browser.focusPane(tabId)
                return TabDragState.begin(tabId)
            } preview: {
                TabDragChip(title: title, iconURL: nil, systemIcon: ToolHeader.icon(toolKind))
            }
            Spacer(minLength: 8)
            // A recording in progress is always stoppable, even on an inactive pane.
            if #available(macOS 13.0, *) { RecordingStopPill() }
            if focused {
                // The editor's Save lives in this native title bar (the web pane has none) — calls the
                // page's window.__melonSave hook; highlighted while the document is dirty (title shows "•").
                if toolKind == "editor" {
                    let dirty = (info?.title ?? "").hasPrefix("•")
                    Button { browser.focusPane(tabId); browser.host(for: tabId)?.evaluateJS("window.__melonSave&&window.__melonSave();true", { _ in }) } label: {
                        Image(systemName: dirty ? "square.and.arrow.down.fill" : "square.and.arrow.down")
                            .font(.system(size: 13, weight: .medium)).frame(width: 30, height: 30)
                            .foregroundStyle(dirty ? Theme.frameText(accent) : Theme.frameText(accent).opacity(0.82)).contentShape(Rectangle())
                    }.buttonStyle(.plain).help("Save (⌘S)")
                    Divider().frame(height: 16).padding(.horizontal, 2)
                }
                // Zoom + screenshot + record collapse into a control-center popover (matching the web-tab
                // controls button), instead of crowding the title bar.
                Button { showControls.toggle() } label: {
                    Image(systemName: "slider.horizontal.3").font(.system(size: 13, weight: .medium)).frame(width: 30, height: 30)
                        .foregroundStyle(Theme.frameText(accent).opacity(0.82)).contentShape(Rectangle())
                }.buttonStyle(.plain).help("View controls")
                .popover(isPresented: $showControls, arrowEdge: .bottom) {
                    ToolControlsPopover(browser: browser, tabId: tabId, screenshot: screenshot)
                }
            }
            if split { toolSplitMenu }
        }
        .padding(.horizontal, 8).frame(height: 44).frame(maxWidth: .infinity)
    }

    private var toolSplitMenu: some View {
        Menu {
            Button { browser.movePaneSide(tabId, by: -1) } label: { Label("Move Left", systemImage: "arrow.left") }
                .disabled(!browser.canMovePane(tabId, by: -1))
            Button { browser.movePaneSide(tabId, by: 1) } label: { Label("Move Right", systemImage: "arrow.right") }
                .disabled(!browser.canMovePane(tabId, by: 1))
            Divider()
            Button { browser.addPaneBeside(tabId, before: false) } label: { Label("Add Right Split", systemImage: "rectangle.righthalf.inset.filled") }
            Button { browser.addPaneBeside(tabId, before: true) } label: { Label("Add Left Split", systemImage: "rectangle.lefthalf.inset.filled") }
            Divider()
            Button { browser.setSplitAxis(.horizontal) } label: { Label("Side by Side", systemImage: browser.splitAxis == .horizontal ? "checkmark" : "rectangle.split.2x1") }
            Button { browser.setSplitAxis(.vertical) } label: { Label("Stacked (Top / Bottom)", systemImage: browser.splitAxis == .vertical ? "checkmark" : "rectangle.split.1x2") }
            Divider()
            Button { browser.separateFromSplit(tabId) } label: { Label("Separate Tab from Split", systemImage: "rectangle.badge.minus") }
            Button(role: .destructive) { browser.closeTab(tabId) } label: { Label("Close", systemImage: "xmark") }
        } label: {
            Image(systemName: "rectangle.split.2x1").font(.system(size: 13, weight: .medium)).frame(width: 30, height: 30)
                .foregroundStyle(Theme.frameText(accent).opacity(0.82)).contentShape(Rectangle())
        }
        .buttonStyle(.plain).menuStyle(.borderlessButton).menuIndicator(.hidden).frame(width: 30)
        .help("Split options")
    }

    private func screenshot() {
        guard let window = browser.hostView?.window ?? NSApp.keyWindow else { return }
        ScreenshotCapture.shared.begin(browser: browser, over: window)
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
        case "screenshot": return "camera"
        case "videostudio": return "video"
        default: return "wrench.and.screwdriver"
        }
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
                action("camera", "Screenshot") { browser.focusPane(tabId); screenshot() }
                if #available(macOS 13.0, *) { ToolRecordAction(browser: browser, tabId: tabId) }
            }
            .padding(.horizontal, 12).padding(.top, 12).padding(.bottom, 10)

            Divider().overlay(Theme.separator)
            sectionLabel("Page").padding(.top, 4)
            settingRow("textformat.size", "Zoom") {
                HStack(spacing: 8) {
                    miniBtn("minus") { browser.focusPane(tabId); browser.zoomOut() }
                    Text("\(browser.activeZoomPercent)%").font(.system(size: 11, weight: .medium))
                        .foregroundStyle(Theme.textMuted).frame(width: 40)
                        .contentShape(Rectangle()).onTapGesture { browser.focusPane(tabId); browser.zoomReset() }
                    miniBtn("plus") { browser.focusPane(tabId); browser.zoomIn() }
                }
            }
            .padding(.bottom, 6)
        }
        .frame(width: 320)
        .background(Theme.sidebarTop)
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
        }.buttonStyle(.plain).help(help)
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
        }.buttonStyle(.plain).help(recorder.isRecording ? "Stop Recording" : "Record View")
    }
}

/// A red "Stop recording" pill shown in the address bar while a screen recording is in progress, so you
/// can always stop it without hunting for the floating HUD. Renders nothing when not recording.
@available(macOS 13.0, *)
private struct RecordingStopPill: View {
    @ObservedObject private var recorder = ScreenRecorder.shared
    var body: some View {
        if recorder.isRecording {
            Button { Task { await RecordingController.shared.stopAndSave() } } label: {
                HStack(spacing: 5) {
                    RoundedRectangle(cornerRadius: 2).fill(.white).frame(width: 8, height: 8)
                    Text(recorder.formattedElapsed).font(.system(size: 11, weight: .semibold, design: .monospaced))
                        .foregroundStyle(.white)
                }
                .padding(.horizontal, 9).frame(height: 24)
                .background(Color.red, in: Capsule())
                .contentShape(Capsule())
            }
            .buttonStyle(.plain).help("Stop recording").padding(.leading, 2)
        }
    }
}

/// The floating chip shown under the cursor while dragging a pane by its address bar / tool title — a
/// compact favicon + title pill, so moving a tab between split slots (or to the sidebar) feels tactile and
/// premium, matching the sidebar tab-drag affordance.
struct TabDragChip: View {
    let title: String
    var iconURL: String? = nil
    var systemIcon: String? = nil

    var body: some View {
        HStack(spacing: 7) {
            if let systemIcon {
                Image(systemName: systemIcon).font(.system(size: 12, weight: .medium))
            } else if let iconURL, let img = FaviconCache.shared.image(for: iconURL) {
                Image(nsImage: img).resizable().scaledToFit().frame(width: 15, height: 15)
            } else {
                Image(systemName: "globe").font(.system(size: 12))
            }
            Text(title.isEmpty ? "New Tab" : title)
                .font(.system(size: 12.5, weight: .medium)).lineLimit(1).truncationMode(.tail)
        }
        .foregroundStyle(.white)
        .padding(.horizontal, 11).padding(.vertical, 7)
        .frame(maxWidth: 240)
        .background(Color(white: 0.16), in: Capsule())
        .overlay(Capsule().strokeBorder(Color.white.opacity(0.18), lineWidth: 1))
        .shadow(color: .black.opacity(0.35), radius: 8, y: 3)
    }
}
