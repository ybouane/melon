import AppKit
import SwiftUI
import Quartz
import QuickLookThumbnailing
import UniformTypeIdentifiers

/// Downloads tray popover (top-bar / sidebar tray icon), on Liquid Glass tinted by the Space color. Each row shows the
/// file's own icon or thumbnail, its size, progress, speed and time left, and its actions. A row opens on click, has a
/// context menu (Open With, Share, Copy, Quick Look, Trash…), drags out as the real file, and the keyboard works too:
/// ↑/↓ select, Space is Quick Look, Return opens, ⌘C copies the file, ⌘⌫ moves it to the Trash.
struct DownloadsPopover: View {
    @ObservedObject var model: DownloadsManager
    weak var browser: BrowserModel?
    var accentHex: String?
    @ObservedObject private var thumbs = DownloadThumbnails.shared
    @ObservedObject private var look = A11yState.shared   // re-render when Settings changes the look
    @State private var selection: UUID?
    @State private var hover: UUID?

    private static let panelOwner = "downloads"
    /// The tray button most recently shown, for opening the popover without a click (dev hooks).
    static var currentAnchor: PanelAnchor?

    static func toggle(from anchor: PanelAnchor, model: DownloadsManager, browser: BrowserModel?, accentHex: String?) {
        if InWindowPanel.isShowing(panelOwner) { InWindowPanel.dismiss(); return }
        guard let view = anchor.view else { return }
        present(from: view, model: model, browser: browser, accentHex: accentHex)
    }

    static var isListShowing: Bool { InWindowPanel.isShowing(panelOwner) }

    static func present(from view: NSView, model: DownloadsManager, browser: BrowserModel?, accentHex: String?) {
        DownloadArrival.shared.dismissToast()
        InWindowPanel.show(owner: panelOwner, from: view, width: 384, veil: 0.58,
                           glassTint: Theme.accent(accentHex).opacity(Theme.isLight ? 0.10 : 0.16),
                           onClose: { DownloadsQuickLook.shared.close() }) {
            DownloadsPopover(model: model, browser: browser, accentHex: accentHex)
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            if model.recent.isEmpty {
                emptyState
            } else {
                VStack(spacing: 2) {
                    ForEach(model.recent) { d in
                        DownloadRow(item: d, model: model, thumbs: thumbs, accentHex: accentHex,
                                    selected: selection == d.id, hovered: hover == d.id,
                                    onHover: { inside in hover = inside ? d.id : (hover == d.id ? nil : hover) },
                                    onSelect: { selection = d.id },
                                    menu: { Self.menu(for: d, model: model, browser: browser) })
                    }
                }
                .padding(.horizontal, 6).padding(.bottom, model.items.count > model.recent.count ? 2 : 6)
                // Older downloads aren't listed: they're in the Downloads folder.
                if model.items.count > model.recent.count {
                    Button(L10n.t("Show All in Finder")) {
                        if let dir = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first {
                            NSWorkspace.shared.open(dir)
                        }
                    }
                    .buttonStyle(.link).font(.system(size: 12)).padding(.horizontal, 14).padding(.bottom, 10)
                }
            }
        }
        .background(DownloadsKeyCatcher(handle: handleKey))
        .accessibilityElement(children: .contain)
        .accessibilityLabel(L10n.t("Downloads"))
    }

    // MARK: Header

    private var header: some View {
        HStack(alignment: .center, spacing: 8) {
            VStack(alignment: .leading, spacing: 1) {
                Text(L10n.t("Downloads")).font(.system(size: 13.5, weight: .semibold)).foregroundStyle(Theme.text)
                if let s = summary {
                    Text(s).font(.system(size: 11)).monospacedDigit().foregroundStyle(Theme.textMuted).lineLimit(1)
                }
            }
            Spacer(minLength: 4)
            GlassGroup {
                HStack(spacing: 6) {
                    if model.items.contains(where: { !$0.isInProgress }) {
                        Button(L10n.t("Clear")) { Motion.with(.easeOut(duration: 0.18)) { model.clearFinished() } }
                            .buttonStyle(GlassPillStyle())
                            .help(L10n.t("Remove finished downloads from the list"))
                    }
                    Button { model.revealDownloadsFolder() } label: {
                        Image(systemName: "folder").font(.system(size: 11.5, weight: .medium))
                    }
                    .buttonStyle(GlassPillStyle(round: true))
                    .help(L10n.t("Show the Downloads folder in Finder"))
                    .accessibilityLabel(L10n.t("Show the Downloads folder in Finder"))
                }
            }
        }
        .padding(.horizontal, 14).padding(.top, 12).padding(.bottom, 9)
    }

    private var summary: String? {
        let active = model.items.filter { $0.state == .active }
        if !active.isEmpty {
            let speed = active.reduce(Int64(0)) { $0 + $1.speed }
            let n = L10n.tn(active.count, "{count} download", "{count} downloads")
            return speed > 0 ? "\(n) · \(DownloadFormat.bytes(speed))/s" : L10n.t("{n} in progress", ["n": n])
        }
        let n = model.recent.count
        return n == 0 ? nil : L10n.tn(n, "{count} item", "{count} items")
    }

    private var emptyState: some View {
        VStack(spacing: 6) {
            Image(systemName: "arrow.down.circle").font(.system(size: 26, weight: .light)).foregroundStyle(Theme.textFaint)
            Text(L10n.t("No downloads yet")).font(.system(size: 12.5, weight: .medium)).foregroundStyle(Theme.textMuted)
            Text(L10n.t("Files you download appear here.")).font(.system(size: 11)).foregroundStyle(Theme.textFaint)
        }
        .frame(maxWidth: .infinity).padding(.top, 14).padding(.bottom, 26)
    }

    // MARK: Keyboard

    private func handleKey(_ e: NSEvent) -> Bool {
        let items = model.recent
        guard !items.isEmpty else { return false }
        let i = selection.flatMap { id in items.firstIndex { $0.id == id } }
        let cmd = e.modifierFlags.contains(.command)
        switch e.keyCode {
        case 125, 126:   // ↓ ↑
            let next = i.map { e.keyCode == 125 ? min($0 + 1, items.count - 1) : max($0 - 1, 0) } ?? (e.keyCode == 125 ? 0 : items.count - 1)
            selection = items[next].id
            if DownloadsQuickLook.shared.isVisible { DownloadsQuickLook.shared.show(items[next], in: items) }
            return true
        case 49:   // Space
            guard let i else { return false }
            DownloadsQuickLook.shared.toggle(items[i], in: items)
            return true
        case 36, 76:   // Return
            guard let i else { return false }
            let d = items[i]
            if d.fileExists { model.open(d); InWindowPanel.dismiss() } else { model.reveal(d) }
            return true
        case 51, 117:   // ⌫ ⌦
            guard let i else { return false }
            let d = items[i]
            if cmd, d.fileExists { model.trash(d) } else if !d.isInProgress { model.control(d, "remove") } else { return false }
            return true
        case 8 where cmd:   // ⌘C
            guard let i, items[i].fileExists else { return false }
            model.copyFile(items[i])
            return true
        default:
            return false
        }
    }

    // MARK: Context menu

    /// The row's right-click menu: what applies to the download in its current state.
    static func menu(for d: DownloadItem, model: DownloadsManager, browser: BrowserModel?) -> NSMenu {
        let m = NSMenu(title: d.filename)
        m.autoenablesItems = false
        func add(_ title: String, _ symbol: String? = nil, key: String = "", mods: NSEvent.ModifierFlags = [],
                 enabled: Bool = true, _ run: @escaping () -> Void) {
            let it = ClosureMenuItem(title, run)
            if let symbol { it.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil) }
            it.keyEquivalent = key
            it.keyEquivalentModifierMask = mods
            it.isEnabled = enabled
            m.addItem(it)
        }
        let file = d.fileExists ? d.localURL : nil

        if let file {
            add(L10n.t("Open"), "arrow.up.forward.app") { model.open(d); InWindowPanel.dismiss() }
            m.addItem(openWithItem(file, d, model))
            add(L10n.t("Show in Finder"), "folder") { model.reveal(d) }
            add(L10n.t("Quick Look"), "eye", key: " ") { DownloadsQuickLook.shared.show(d, in: model.recent) }
            m.addItem(.separator())
            m.addItem(shareItem(file, d))
            m.addItem(.separator())
            add(L10n.t("Copy"), "doc.on.doc", key: "c", mods: .command) { model.copyFile(d) }
        } else if d.isInProgress, d.dangerous {
            add(L10n.t("Keep"), "checkmark") { model.control(d, "keep") }
            add(L10n.t("Discard"), "trash") { model.control(d, "remove") }
            m.addItem(.separator())
        } else if d.isInProgress {
            if d.state == .paused { add(L10n.t("Resume"), "play.fill") { model.control(d, "resume") } }
            else { add(L10n.t("Pause"), "pause.fill") { model.control(d, "pause") } }
            add(L10n.t("Cancel"), "xmark.circle") { model.control(d, "cancel") }
            m.addItem(.separator())
        } else if d.state == .failed {
            add(L10n.t("Retry"), "arrow.clockwise", enabled: d.guid != nil && (d.url != nil || d.canResume)) { model.retry(d) }
            m.addItem(.separator())
        } else if d.state == .done, let dir = d.localURL?.deletingLastPathComponent() {
            // The file was moved or deleted: its folder is the best we can show.
            add(L10n.t("Show Folder in Finder"), "folder") { NSWorkspace.shared.open(dir) }
            m.addItem(.separator())
        }
        add(L10n.t("Copy Download Link"), "link", enabled: d.url != nil) { model.copyLink(d) }
        if file != nil { add(L10n.t("Copy Path"), "text.cursor") { model.copyPath(d) } }
        let source = d.sourceURL.flatMap { ["http", "https"].contains($0.scheme ?? "") ? $0 : nil }
        add(L10n.t("Open Source Page"), "safari", enabled: source != nil && browser != nil) {
            if let source { _ = browser?.newTab(url: source); InWindowPanel.dismiss() }
        }
        m.addItem(.separator())
        if file != nil { add(L10n.t("Move to Trash"), "trash", key: "\u{8}", mods: .command) { model.trash(d) } }
        if !d.isInProgress { add(L10n.t("Remove from List"), "minus.circle", key: "\u{8}") { model.control(d, "remove") } }
        return m
    }

    /// Share ▸ AirDrop, Mail, Messages… (the services that take this file), then More… for the system share sheet.
    private static func shareItem(_ file: URL, _ d: DownloadItem) -> NSMenuItem {
        let item = NSMenuItem(title: L10n.t("Share"), action: nil, keyEquivalent: "")
        item.image = NSImage(systemSymbolName: "square.and.arrow.up", accessibilityDescription: nil)
        let sub = NSMenu(title: L10n.t("Share"))
        for service in sharingServices(for: file) {
            let it = ClosureMenuItem(service.menuItemTitle) { service.perform(withItems: [file]) }
            it.image = service.image
            sub.addItem(it)
        }
        if !sub.items.isEmpty { sub.addItem(.separator()) }
        sub.addItem(ClosureMenuItem(L10n.t("More…")) {
            guard let row = DownloadRowHitView.registry.object(forKey: d.id as NSUUID) else { return }
            NSSharingServicePicker(items: [file]).show(relativeTo: row.bounds, of: row, preferredEdge: .minX)
        })
        item.submenu = sub
        return item
    }

    /// The share services for a file. AppKit deprecated listing them in favour of its own share menu item, but that is a
    /// single "Share…" button now, not a submenu with AirDrop in it.
    @available(macOS, deprecated: 13)
    private static func sharingServices(for file: URL) -> [NSSharingService] {
        NSSharingService.sharingServices(forItems: [file])
    }

    /// Open With ▸ the apps that can open the file, its default app first, then Other… to pick one.
    private static func openWithItem(_ file: URL, _ d: DownloadItem, _ model: DownloadsManager) -> NSMenuItem {
        let item = NSMenuItem(title: L10n.t("Open With"), action: nil, keyEquivalent: "")
        item.image = NSImage(systemSymbolName: "square.grid.2x2", accessibilityDescription: nil)
        let sub = NSMenu(title: L10n.t("Open With"))
        let ws = NSWorkspace.shared
        let def = ws.urlForApplication(toOpen: file)
        func appItem(_ app: URL, isDefault: Bool) -> NSMenuItem {
            let name = FileManager.default.displayName(atPath: app.path).replacingOccurrences(of: ".app", with: "")
            let it = ClosureMenuItem(isDefault ? "\(name) (default)" : name) { model.open(d, with: app); InWindowPanel.dismiss() }
            let icon = ws.icon(forFile: app.path)
            icon.size = NSSize(width: 16, height: 16)
            it.image = icon
            return it
        }
        if let def { sub.addItem(appItem(def, isDefault: true)) }
        var seen = Set([def.flatMap { Bundle(url: $0)?.bundleIdentifier } ?? def?.path ?? ""])
        let others = ws.urlsForApplications(toOpen: file)
            .filter { seen.insert(Bundle(url: $0)?.bundleIdentifier ?? $0.path).inserted }
            .sorted { FileManager.default.displayName(atPath: $0.path).localizedStandardCompare(FileManager.default.displayName(atPath: $1.path)) == .orderedAscending }
        if !others.isEmpty {
            if def != nil { sub.addItem(.separator()) }
            for app in others.prefix(30) { sub.addItem(appItem(app, isDefault: false)) }
        }
        sub.addItem(.separator())
        sub.addItem(ClosureMenuItem(L10n.t("Other…")) {
            let panel = NSOpenPanel()
            panel.directoryURL = URL(fileURLWithPath: "/Applications")
            panel.allowedContentTypes = [.application]
            panel.prompt = L10n.t("Open")
            panel.message = L10n.t("Choose an app to open “{filename}”", ["filename": d.filename])
            if panel.runModal() == .OK, let app = panel.url { model.open(d, with: app); InWindowPanel.dismiss() }
        })
        item.submenu = sub
        return item
    }

    // MARK: Dev hooks

    /// Dev: open the popover (from the tray button when there is one) and, with `menuRow`, that row's context menu,
    /// writing its items to `dump`; with `quickLookRow`, Quick Look on that row.
    static func testShow(browser: BrowserModel, menuRow: Int?, quickLookRow: Int?, dump: String?) {
        guard let win = browser.hostView?.window ?? NSApp.mainWindow ?? NSApp.windows.first(where: { $0.isVisible }),
              let root = win.contentView else { return }
        let anchor: NSView
        if let v = currentAnchor?.view, v.window === win { anchor = v } else {
            let v = NSView(frame: NSRect(x: root.bounds.width - 60, y: root.bounds.height - 44, width: 30, height: 30))
            v.autoresizingMask = [.minXMargin, .minYMargin]
            root.addSubview(v)
            anchor = v
        }
        if !InWindowPanel.isShowing(panelOwner) {
            present(from: anchor, model: .shared, browser: browser, accentHex: browser.accentHex)
        }
        let items = DownloadsManager.shared.items
        if let r = quickLookRow, items.indices.contains(r) {
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { DownloadsQuickLook.shared.show(items[r], in: items) }
        }
        if let r = menuRow, items.indices.contains(r) {
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) {
                let d = items[r]
                let m = menu(for: d, model: .shared, browser: browser)
                if let dump {
                    func lines(_ m: NSMenu, _ depth: Int) -> [String] {
                        m.items.flatMap { it -> [String] in
                            let pad = String(repeating: "  ", count: depth)
                            let me = it.isSeparatorItem ? "\(pad)---" : "\(pad)\(it.title)\(it.isEnabled ? "" : " (disabled)")"
                            return [me] + (it.submenu.map { lines($0, depth + 1) } ?? [])
                        }
                    }
                    try? lines(m, 0).joined(separator: "\n").write(toFile: dump, atomically: true, encoding: .utf8)
                }
                guard let row = DownloadRowHitView.registry.object(forKey: d.id as NSUUID) else { return }
                // Close it after a while so the run can go on (the menu's tracking loop runs in its own run-loop mode).
                let t = Timer(timeInterval: 6, repeats: false) { _ in m.cancelTracking() }
                RunLoop.main.add(t, forMode: .common)
                m.popUp(positioning: nil, at: NSPoint(x: 60, y: row.bounds.midY), in: row)
            }
        }
    }
}

// MARK: - Row

private struct DownloadRow: View {
    let item: DownloadItem
    let model: DownloadsManager
    @ObservedObject var thumbs: DownloadThumbnails
    var accentHex: String?
    var selected: Bool
    var hovered: Bool
    var onHover: (Bool) -> Void
    var onSelect: () -> Void
    var menu: () -> NSMenu

    /// The trailing buttons' column: clicks there go to the buttons, not the row.
    private static let actionsWidth: CGFloat = 64

    var body: some View {
        let exists = item.fileExists
        HStack(spacing: 10) {
            DownloadThumb(item: item, thumbs: thumbs, accentHex: accentHex, dimmed: item.state == .done && !exists)
            VStack(alignment: .leading, spacing: 4) {
                Text(item.filename)
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(item.state == .done && !exists ? Theme.textMuted : Theme.text)
                    .lineLimit(1).truncationMode(.middle)
                if item.isInProgress { progressBar }
                Text(DownloadFormat.status(item, exists: exists))
                    .font(.system(size: 11)).monospacedDigit()
                    .foregroundStyle((item.isInProgress && item.dangerous) || (item.state == .failed && item.error != "Cancelled") ? Theme.needsYou : Theme.textMuted)
                    .lineLimit(1).truncationMode(.tail)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            actions.frame(width: Self.actionsWidth, alignment: .trailing)
        }
        .padding(.leading, 8).padding(.trailing, 6).padding(.vertical, 7)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(selected ? Theme.activePill : (hovered ? Theme.elevatedHover : Color.clear))
        )
        .overlay(
            DownloadRowInteraction(item: item, passthroughWidth: Self.actionsWidth + 6, thumbs: thumbs,
                                   onClick: { onSelect(); click() }, onRightClick: onSelect, onHover: onHover, menu: menu)
        )
        .contentShape(Rectangle())
        .animation(Motion.anim(.easeOut(duration: 0.12)), value: hovered)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(item.filename)
        .accessibilityValue(DownloadFormat.status(item, exists: exists))
        .accessibilityHint(exists ? L10n.t("Opens the file") : "")
        .accessibilityAction(named: exists ? L10n.t("Open") : L10n.t("Show in Finder")) { click() }
    }

    private func click() {
        if item.fileExists { model.open(item); InWindowPanel.dismiss() }
        else if item.localURL != nil, item.state != .failed { model.reveal(item) }
    }

    private var progressBar: some View {
        DownloadBar(fraction: item.fraction, moving: item.isMoving,
                    color: item.state == .paused ? Theme.textFaint : Theme.accent(accentHex))
    }

    @ViewBuilder private var actions: some View {
        GlassGroup {
            HStack(spacing: 5) {
                if item.isInProgress, item.guid != nil, item.dangerous {
                    action("checkmark", L10n.t("Keep")) { model.control(item, "keep") }
                    action("trash", L10n.t("Discard")) { model.control(item, "remove") }
                } else if item.isInProgress, item.guid != nil {
                    action(item.state == .paused ? "play.fill" : "pause.fill",
                           item.state == .paused ? L10n.t("Resume") : L10n.t("Pause")) { model.control(item, item.state == .paused ? "resume" : "pause") }
                    action("xmark", L10n.t("Cancel")) { model.control(item, "cancel") }
                } else if item.state == .failed {
                    if item.guid != nil, item.url != nil || item.canResume {
                        action("arrow.clockwise", L10n.t("Retry")) { model.retry(item) }
                    }
                    action("xmark", L10n.t("Remove from List")) { model.control(item, "remove") }
                } else if hovered || selected {
                    if item.fileExists { action("magnifyingglass", L10n.t("Show in Finder")) { model.reveal(item) } }
                    action("xmark", L10n.t("Remove from List")) { model.control(item, "remove") }
                }
            }
        }
    }

    private func action(_ symbol: String, _ label: String, _ run: @escaping () -> Void) -> some View {
        Button(action: run) {
            Image(systemName: symbol).font(.system(size: 9.5, weight: .bold))
        }
        .buttonStyle(GlassPillStyle(round: true, size: 24))
        .help(label)
        .accessibilityLabel("\(label) \(item.filename)")
    }
}

/// The file's icon or Quick Look thumbnail, with the download's state as a badge.
private struct DownloadThumb: View {
    let item: DownloadItem
    @ObservedObject var thumbs: DownloadThumbnails
    var accentHex: String?
    var dimmed: Bool

    var body: some View {
        ZStack(alignment: .bottomTrailing) {
            Image(nsImage: thumbs.image(for: item))
                .resizable().interpolation(.high).aspectRatio(contentMode: .fit)
                .frame(width: 34, height: 34)
                .opacity(dimmed ? 0.45 : (item.isInProgress ? 0.75 : 1))
                .shadow(color: .black.opacity(thumbs.isThumbnail(item) ? 0.25 : 0), radius: 1.5, y: 0.5)
            badge.offset(x: 3, y: 3)
        }
        .frame(width: 36, height: 36)
        .accessibilityHidden(true)
    }

    @ViewBuilder private var badge: some View {
        switch item.state {
        case .active, .paused:
            ZStack {
                Circle().fill(Theme.raised)
                Circle().stroke(Theme.activePill, lineWidth: 2).padding(2)
                if let fraction = item.fraction {
                    Circle().trim(from: 0, to: max(0.03, fraction))
                        .stroke(item.state == .paused ? Theme.textFaint : Theme.accent(accentHex),
                                style: StrokeStyle(lineWidth: 2, lineCap: .round))
                        .rotationEffect(.degrees(-90)).padding(2)
                } else {
                    DownloadSpinArc(color: item.state == .paused ? Theme.textFaint : Theme.accent(accentHex),
                                    line: 2, moving: item.isMoving)
                        .padding(2)
                }
                if item.state == .paused {
                    Image(systemName: "pause.fill").font(.system(size: 5.5, weight: .black)).foregroundStyle(Theme.textMuted)
                }
            }
            .frame(width: 16, height: 16)
        case .failed:
            Image(systemName: item.error == "Cancelled" ? "xmark.circle.fill" : "exclamationmark.circle.fill")
                .font(.system(size: 13, weight: .semibold))
                .symbolRenderingMode(.palette)
                .foregroundStyle(.white, item.error == "Cancelled" ? Theme.textFaint : Theme.needsYou)
                .background(Circle().fill(Theme.raised).padding(1))
        case .done:
            EmptyView()
        }
    }
}

// MARK: - Progress of unknown size

/// The bar under a download, filled to `fraction`. With no size known, a piece goes from end to end and back while the
/// download is `moving` (under Reduce Motion the whole bar pulses gently instead), and stands still otherwise.
struct DownloadBar: View {
    var fraction: Double?
    var moving: Bool
    var color: Color
    @ObservedObject private var look = A11yState.shared

    var body: some View {
        GeometryReader { g in
            ZStack(alignment: .leading) {
                Capsule().fill(Theme.activePill)
                if let fraction {
                    Capsule().fill(color).frame(width: max(4, g.size.width * fraction))
                } else {
                    TimelineView(.animation(paused: !moving)) { t in
                        // 0 → 1 → 0, eased, every 1.8 s.
                        let phase = moving ? (1 - cos(t.date.timeIntervalSinceReferenceDate * .pi / 0.9)) / 2 : 0.5
                        let pulse = moving && A11y.reduceMotion
                        let width = g.size.width * (pulse ? 1 : 0.32)
                        Capsule().fill(color).frame(width: width)
                            .offset(x: pulse ? 0 : (g.size.width - width) * phase)
                            .opacity(pulse ? 0.3 + 0.5 * phase : 1)
                    }
                }
            }
        }
        .frame(height: 4)
        .animation(Motion.anim(.easeOut(duration: 0.25)), value: fraction)
    }
}

/// The ring's form of the same: a short arc going round (pulsing in place under Reduce Motion; still when not moving).
struct DownloadSpinArc: View {
    var color: Color
    var line: CGFloat
    var moving: Bool
    @ObservedObject private var look = A11yState.shared

    var body: some View {
        TimelineView(.animation(paused: !moving)) { t in
            let now = t.date.timeIntervalSinceReferenceDate
            let turn = moving && !A11y.reduceMotion ? now.truncatingRemainder(dividingBy: 1) : 0
            Circle().inset(by: line / 2).trim(from: 0, to: 0.25)
                .stroke(color, style: StrokeStyle(lineWidth: line, lineCap: .round))
                .rotationEffect(.degrees(turn * 360 - 90))
                .opacity(moving && A11y.reduceMotion ? 0.65 + 0.35 * cos(now * .pi / 0.9) : 1)
        }
    }
}

// MARK: - Formatting

enum DownloadFormat {
    private static let byteFormatter: ByteCountFormatter = {
        let f = ByteCountFormatter(); f.countStyle = .file; f.allowsNonnumericFormatting = false
        return f
    }()
    private static let timeFormatter: DateComponentsFormatter = {
        let f = DateComponentsFormatter(); f.unitsStyle = .abbreviated; f.maximumUnitCount = 1
        f.allowedUnits = [.hour, .minute, .second]
        return f
    }()

    static func bytes(_ n: Int64) -> String { byteFormatter.string(fromByteCount: n) }

    /// "192 MB of 457 MB · 8.7 MB/s · 32 sec left", "Paused · 1.1 GB of 5.9 GB", "4.2 MB · example.com", "Failed · Network error".
    static func status(_ d: DownloadItem, exists: Bool) -> String {
        if d.isInProgress, d.dangerous { return L10n.t("This file may harm your computer") }
        let sizes: String? = {
            if d.receivedBytes >= 0, d.totalBytes > 0 { return L10n.t("{done} of {total}", ["done": bytes(d.receivedBytes), "total": bytes(d.totalBytes)]) }
            if d.receivedBytes > 0 { return bytes(d.receivedBytes) }
            return d.progress > 0 ? "\(Int(d.progress * 100))%" : nil
        }()
        switch d.state {
        case .active:
            var parts = [sizes ?? L10n.t("Starting…")]
            if d.speed > 0 { parts.append("\(bytes(d.speed))/s") }
            var calendar = Calendar.current
            calendar.locale = L10n.locale
            timeFormatter.calendar = calendar
            if d.timeRemaining >= 0, let time = timeFormatter.string(from: max(1, d.timeRemaining)) { parts.append(L10n.t("{time} left", ["time": time])) }
            return parts.joined(separator: " · ")
        case .paused:
            return [L10n.t("Paused"), sizes].compactMap { $0 }.joined(separator: " · ")
        case .done:
            guard exists else { return L10n.t("Moved or deleted") }
            let size = d.totalBytes > 0 ? d.totalBytes
                : Int64((try? d.localURL?.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
            let host = (d.sourceURL ?? d.url).flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false) }
                .flatMap(SiteName.host).map { $0.hasPrefix("www.") ? String($0.dropFirst(4)) : $0 }
            return [size > 0 ? bytes(size) : nil, host].compactMap { $0 }.joined(separator: " · ")
        case .failed:
            if d.error == "Cancelled" { return L10n.t("Cancelled") }
            return L10n.t("Failed") + (d.error.map { " · \(readable($0))" } ?? "")
        }
    }

    /// Chromium's interrupt reasons ("NETWORK_FAILED") as words.
    private static func readable(_ reason: String) -> String {
        guard reason == reason.uppercased(), reason.contains("_") else { return reason }
        let words = reason.split(separator: "_").map { $0.lowercased() }
        let known = ["NETWORK_FAILED": L10n.t("Network error"), "NETWORK_TIMEOUT": L10n.t("Timed out"), "NETWORK_DISCONNECTED": L10n.t("Offline"),
                     "FILE_NO_SPACE": L10n.t("Disk full"), "FILE_ACCESS_DENIED": L10n.t("Can't save here"), "SERVER_FORBIDDEN": L10n.t("Forbidden"),
                     "SERVER_BAD_CONTENT": L10n.t("File not found"), "FILE_BLOCKED": L10n.t("Blocked"), "FILE_VIRUS_INFECTED": L10n.t("Virus detected"),
                     "USER_SHUTDOWN": L10n.t("Melon quit"), "CRASH": L10n.t("Interrupted")]
        return known[reason] ?? words.joined(separator: " ").capitalized(with: nil).replacingOccurrences(of: "Network ", with: "")
    }
}

// MARK: - Glass controls

/// Groups glass controls so they blend as one (Liquid Glass's container); a plain stack before macOS 26.
private struct GlassGroup<Content: View>: View {
    @ViewBuilder var content: Content
    var body: some View {
        if #available(macOS 26, *) { GlassEffectContainer(spacing: 6) { content } } else { content }
    }
}

/// A small capsule (or round) button on interactive Liquid Glass; a soft filled pill before macOS 26 or with Reduce
/// Transparency.
private struct GlassPillStyle: ButtonStyle {
    var round = false
    var size: CGFloat = 26
    @State private var hover = false

    func makeBody(configuration: Configuration) -> some View {
        let label = configuration.label
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(hover ? Theme.text : Theme.textMuted)
            .frame(width: round ? size : nil, height: size)
            .padding(.horizontal, round ? 0 : 10)
            .contentShape(Capsule())
            .opacity(configuration.isPressed ? 0.7 : 1)
            .onHover { hover = $0 }
        if #available(macOS 26, *), !A11y.reduceTransparency {
            label.glassEffect(.regular.interactive(), in: Capsule())
        } else {
            label.background(Capsule().fill(hover ? Theme.elevatedHover : Theme.elevated))
                .overlay(Capsule().strokeBorder(Theme.raisedBorder, lineWidth: 0.5))
        }
    }
}

// MARK: - Thumbnails

/// File icons and Quick Look thumbnails for the rows, made once per file.
@MainActor
final class DownloadThumbnails: ObservableObject {
    static let shared = DownloadThumbnails()
    @Published private var images: [String: NSImage] = [:]
    private var thumbnailKeys = Set<String>()
    private var pending = Set<String>()

    func isThumbnail(_ d: DownloadItem) -> Bool { thumbnailKeys.contains(key(d)) }

    private func key(_ d: DownloadItem) -> String { d.state == .done ? (d.localURL?.path ?? d.filename) : "ext:" + d.displayExtension.lowercased() }

    func image(for d: DownloadItem) -> NSImage {
        let k = key(d)
        if let img = images[k] { return img }
        let icon: NSImage
        if d.state == .done, let url = d.localURL, FileManager.default.fileExists(atPath: url.path) {
            icon = NSWorkspace.shared.icon(forFile: url.path)
            request(url, key: k)
        } else {
            icon = NSWorkspace.shared.icon(for: UTType(filenameExtension: d.displayExtension) ?? .data)
        }
        icon.size = NSSize(width: 64, height: 64)
        DispatchQueue.main.async { if self.images[k] == nil { self.images[k] = icon } }
        return icon
    }

    private func request(_ url: URL, key k: String) {
        guard pending.insert(k).inserted else { return }
        let scale = NSScreen.main?.backingScaleFactor ?? 2
        let req = QLThumbnailGenerator.Request(fileAt: url, size: CGSize(width: 68, height: 68), scale: scale,
                                               representationTypes: .thumbnail)
        QLThumbnailGenerator.shared.generateBestRepresentation(for: req) { rep, _ in
            guard let rep else { return }
            let img = rep.nsImage
            Task { @MainActor in
                self.thumbnailKeys.insert(k)
                self.images[k] = img
            }
        }
    }
}

// MARK: - Mouse: click, context menu, drag out

/// An AppKit layer over a row: a click opens, a right-click (or ⌃-click) shows the menu, and a drag carries the real
/// file out (Finder, Mail, the desktop, a web page). Clicks on the row's trailing buttons pass through to them.
private struct DownloadRowInteraction: NSViewRepresentable {
    let item: DownloadItem
    var passthroughWidth: CGFloat
    let thumbs: DownloadThumbnails
    var onClick: () -> Void
    var onRightClick: () -> Void
    var onHover: (Bool) -> Void
    var menu: () -> NSMenu

    func makeNSView(context: Context) -> DownloadRowHitView { DownloadRowHitView() }
    func updateNSView(_ v: DownloadRowHitView, context: Context) {
        v.item = item
        v.passthroughWidth = passthroughWidth
        v.dragImage = { [thumbs] in thumbs.image(for: item) }
        v.onClick = onClick
        v.onRightClick = onRightClick
        v.onHover = onHover
        v.makeMenu = menu
        DownloadRowHitView.registry.setObject(v, forKey: item.id as NSUUID)
    }
}

final class DownloadRowHitView: NSView, NSDraggingSource {
    /// Each row's view by download id (Quick Look zooms from it; dev hooks pop its menu).
    static let registry = NSMapTable<NSUUID, DownloadRowHitView>.strongToWeakObjects()

    var item: DownloadItem?
    var passthroughWidth: CGFloat = 0
    var dragImage: () -> NSImage = { NSImage() }
    var onClick: () -> Void = {}
    var onRightClick: () -> Void = {}
    var onHover: (Bool) -> Void = { _ in }
    var makeMenu: () -> NSMenu = { NSMenu() }
    private var downAt: NSPoint?
    private var dragging = false

    override var mouseDownCanMoveWindow: Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard let sv = superview else { return nil }
        let p = convert(point, from: sv)
        guard bounds.contains(p) else { return nil }
        switch NSApp.currentEvent?.type {
        case .rightMouseDown, .rightMouseUp, .otherMouseDown: return self
        default: return p.x > bounds.width - passthroughWidth ? nil : self
        }
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
                                       owner: self, userInfo: nil))
    }
    override func mouseEntered(with event: NSEvent) { onHover(true) }
    override func mouseExited(with event: NSEvent) { onHover(false) }

    override func mouseDown(with event: NSEvent) {
        if event.modifierFlags.contains(.control) { showMenu(event); return }
        downAt = event.locationInWindow
        dragging = false
    }
    override func mouseDragged(with event: NSEvent) {
        guard !dragging, let downAt, let item, item.fileExists, let url = item.localURL else { return }
        let p = event.locationInWindow
        guard hypot(p.x - downAt.x, p.y - downAt.y) > 4 else { return }
        dragging = true
        let drag = NSDraggingItem(pasteboardWriter: url as NSURL)
        let img = dragImage().copy() as? NSImage ?? NSImage()
        img.size = NSSize(width: 48, height: 48)
        let at = convert(downAt, from: nil)
        drag.setDraggingFrame(NSRect(x: at.x - 24, y: at.y - 24, width: 48, height: 48), contents: img)
        let session = beginDraggingSession(with: [drag], event: event, source: self)
        session.animatesToStartingPositionsOnCancelOrFail = true
        session.draggingFormation = .none
    }
    override func mouseUp(with event: NSEvent) {
        defer { downAt = nil }
        guard !dragging, downAt != nil else { return }
        onClick()
    }
    override func rightMouseDown(with event: NSEvent) { showMenu(event) }

    private func showMenu(_ event: NSEvent) {
        onRightClick()
        NSMenu.popUpContextMenu(makeMenu(), with: event, for: self)
    }

    // NSDraggingSource: the file is copied (or linked) out, never moved, so the row keeps pointing at it; within Melon a
    // web page gets it as a dropped file.
    func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation {
        context == .outsideApplication ? [.copy, .link] : [.copy, .generic]
    }
    func draggingSession(_ session: NSDraggingSession, willBeginAt screenPoint: NSPoint) {
        // The panel steps aside so the page under it can take the drop (its click-catcher would otherwise be in the way).
        InWindowPanel.setHiddenForDrag(true)
    }
    func draggingSession(_ session: NSDraggingSession, endedAt screenPoint: NSPoint, operation: NSDragOperation) {
        dragging = false
        downAt = nil
        if operation == [] { InWindowPanel.setHiddenForDrag(false) } else { InWindowPanel.dismiss() }
    }
}

// MARK: - Keyboard + Quick Look

/// Takes keyboard focus while the popover is open (giving it back after) and is the Quick Look panel's controller.
private struct DownloadsKeyCatcher: NSViewRepresentable {
    var handle: (NSEvent) -> Bool
    func makeNSView(context: Context) -> DownloadsKeyView { DownloadsKeyView() }
    func updateNSView(_ v: DownloadsKeyView, context: Context) { v.handle = handle }
}

final class DownloadsKeyView: NSView {
    var handle: (NSEvent) -> Bool = { _ in false }
    private weak var previous: NSResponder?

    override var acceptsFirstResponder: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        guard let window else { return }
        previous = window.firstResponder
        DispatchQueue.main.async { [weak self] in
            guard let self, let w = self.window else { return }
            w.makeFirstResponder(self)
            DownloadsQuickLook.shared.controller = self
        }
    }
    override func viewWillMove(toWindow newWindow: NSWindow?) {
        if newWindow == nil, let w = window, w.firstResponder === self {
            if let prev = previous as? NSView, prev.window === w { w.makeFirstResponder(prev) } else { w.makeFirstResponder(nil) }
        }
        super.viewWillMove(toWindow: newWindow)
    }

    override func keyDown(with event: NSEvent) {
        if !handle(event) { super.keyDown(with: event) }
    }

    override func acceptsPreviewPanelControl(_ panel: QLPreviewPanel!) -> Bool { true }
    override func beginPreviewPanelControl(_ panel: QLPreviewPanel!) {
        panel.dataSource = DownloadsQuickLook.shared
        panel.delegate = DownloadsQuickLook.shared
    }
    override func endPreviewPanelControl(_ panel: QLPreviewPanel!) {
        panel.dataSource = nil
        panel.delegate = nil
    }
}

/// Quick Look over the finished downloads, starting at one; the panel's own arrows step through the others.
@MainActor
final class DownloadsQuickLook: NSObject, QLPreviewPanelDataSource, QLPreviewPanelDelegate {
    static let shared = DownloadsQuickLook()
    weak var controller: DownloadsKeyView?
    private var entries: [(id: UUID, url: URL)] = []

    var isVisible: Bool { QLPreviewPanel.sharedPreviewPanelExists() && QLPreviewPanel.shared().isVisible }

    func toggle(_ d: DownloadItem, in items: [DownloadItem]) {
        if isVisible { close() } else { show(d, in: items) }
    }

    func show(_ d: DownloadItem, in items: [DownloadItem]) {
        entries = items.filter(\.fileExists).compactMap { i in i.localURL.map { (i.id, $0) } }
        guard let start = entries.firstIndex(where: { $0.id == d.id }) else { return }
        if let c = controller, let w = c.window, w.firstResponder !== c { w.makeFirstResponder(c) }
        let panel = QLPreviewPanel.shared()!
        if panel.isVisible {
            panel.reloadData()
        } else {
            panel.makeKeyAndOrderFront(nil)
        }
        panel.currentPreviewItemIndex = start
    }

    func close() {
        guard isVisible else { return }
        QLPreviewPanel.shared().orderOut(nil)
    }

    nonisolated func numberOfPreviewItems(in panel: QLPreviewPanel!) -> Int {
        MainActor.assumeIsolated { entries.count }
    }
    nonisolated func previewPanel(_ panel: QLPreviewPanel!, previewItemAt index: Int) -> QLPreviewItem! {
        MainActor.assumeIsolated { entries.indices.contains(index) ? entries[index].url as NSURL : nil }
    }
    /// The panel zooms out of (and back into) the row's icon.
    nonisolated func previewPanel(_ panel: QLPreviewPanel!, sourceFrameOnScreenFor item: QLPreviewItem!) -> NSRect {
        MainActor.assumeIsolated {
            guard let url = (item as? NSURL) as URL?, let e = entries.first(where: { $0.url == url }),
                  let row = DownloadRowHitView.registry.object(forKey: e.id as NSUUID), let w = row.window else { return .zero }
            let icon = NSRect(x: 8, y: row.bounds.midY - 17, width: 34, height: 34)
            return w.convertToScreen(row.convert(icon, to: nil))
        }
    }
    nonisolated func previewPanel(_ panel: QLPreviewPanel!, handle event: NSEvent!) -> Bool { false }
}

/// The Downloads button's arrival animation: when a download starts, the icon pops (scales up and back) and a ring
/// of the Space's color spreads out and fades. Nothing under Reduce Motion.
struct DownloadArrivalPulse: ViewModifier {
    @ObservedObject var model: DownloadsManager = .shared
    var accent: Color
    @State private var pop = false
    @State private var ring = false
    @State private var ringShown = false

    func body(content: Content) -> some View {
        content
            .scaleEffect(pop ? 1.3 : 1)
            .background(
                Circle()
                    .fill(accent)
                    .scaleEffect(ring ? 1.9 : 0.55)
                    .opacity(ringShown ? (ring ? 0 : 0.45) : 0)
                    .allowsHitTesting(false)
            )
            .onChange(of: model.arrivals) { _ in play() }
            // The button appears with the first download: play it then too.
            .onAppear { if Date().timeIntervalSince(model.lastArrival) < 1 { play() } }
    }

    private func play() {
        guard !A11y.reduceMotion else { return }
        // The file's icon is flying in (DownloadArrival): pop when it lands.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { burst() }
    }

    private func burst() {
        ring = false
        ringShown = true
        withAnimation(.spring(response: 0.2, dampingFraction: 0.55)) { pop = true }
        withAnimation(.easeOut(duration: 0.65)) { ring = true }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.18) {
            withAnimation(.spring(response: 0.38, dampingFraction: 0.6)) { pop = false }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.7) { ringShown = false }
    }
}

