import AppKit
import SwiftUI

/// Arc-style "controls" button (a single sliders icon) that replaces the old two puzzle icons. Opens a
/// popover with: a quick-action row (copy / share / screenshot / dev-tools), the Extensions grid
/// (including unpinned ones), page tools, and a security indicator. One entry point for everything that
/// used to be scattered, matching Arc's controls menu.
@available(macOS 15.4, *)
struct BrowserControlsButton: View {
    @ObservedObject var browser: BrowserModel
    @ObservedObject var perms = PermissionStore.shared
    let tabId: UUID
    var accentHex: String?
    var refreshKey: Int
    /// True when the address bar is too narrow to show the nav cluster inline — the popover then hosts
    /// back/forward/reload at the top so they stay reachable.
    var compact: Bool = false
    @State private var anchor = PanelAnchor()

    /// A pending permission request makes the sliders icon glow so it's obvious where to decide. Only on the address
    /// bar of the tab that asked (the store shows a request only while that tab is on screen and focused).
    private var hasPending: Bool { Self.isFor(perms.pending, tabId: tabId, browser: browser) }
    private static func isFor(_ p: PermissionStore.Pending?, tabId: UUID, browser: BrowserModel) -> Bool {
        guard let p else { return false }
        // An engine that doesn't say which tab asked: the focused tab, as before.
        return p.tabId.map { $0 == tabId } ?? (browser.activeTabId == tabId)
    }

    var body: some View {
        Button { toggle() } label: {
            Image(systemName: "slider.horizontal.3")
                .font(.system(size: 13, weight: .medium))
                .frame(width: 30, height: 30)
                .foregroundStyle(hasPending ? Theme.accent(accentHex) : Theme.frameText(accentHex).opacity(0.82))
                .background { if hasPending { Circle().fill(Theme.accent(accentHex).opacity(0.16)) } }
                .contentShape(Rectangle())
        }
        .buttonStyle(ChromeButtonStyle(accentHex: accentHex))
        .background(PanelAnchorReader(anchor: anchor))
        .help(t("Controls & Extensions"))
        .accessibilityLabel(t("Controls and Extensions"))
        // A permission request for THIS (focused) tab pops the menu open so the user can decide right
        // where the address-bar tools live — the request UI is part of the same popover.
        .onChange(of: perms.pending?.id) { _, _ in presentIfPending() }
        // Coming back to a tab whose request was waiting: this address bar may be built after the store picked it.
        .onAppear { DispatchQueue.main.async { presentIfPending() } }
    }

    private func presentIfPending() {
        guard hasPending, !InWindowPanel.isShowing(tabId) else { return }
        // Never from an address bar that isn't on screen (a hidden sidebar's, a parked pane's).
        guard let view = anchor.view, view.window?.isVisible == true, !view.isHiddenOrHasHiddenAncestor else { return }
        present()
    }

    private func toggle() {
        if InWindowPanel.isShowing(tabId) { InWindowPanel.dismiss() } else { present() }
    }
    private func present() {
        guard let view = anchor.view else { return }
        InWindowPanel.show(owner: tabId, from: view) {
            BrowserControlsPopover(browser: browser, tabId: tabId, compact: compact, dismiss: { InWindowPanel.dismiss() }).id(refreshKey)
        }
    }
}

@available(macOS 15.4, *)
private struct BrowserControlsPopover: View {
    @ObservedObject var browser: BrowserModel
    @ObservedObject var manager = WebExtensionsManager.shared
    let tabId: UUID
    var compact: Bool = false
    var dismiss: () -> Void = {}
    @State private var extHeaderHover = false

    private var info: TabInfo? { browser.info(tabId) }
    /// The connection's real state (certificate and mixed content), not just the address's scheme.
    private var secure: Bool { (info?.url.hasPrefix("https://") ?? false) && browser.securityInfo(tabId)["secure"] as? Bool == true }
    private var hasPage: Bool { !(info?.url.isEmpty ?? true) }
    /// Plain HTTP on loopback: not encrypted, but not exposed either, and the browser treats it as a secure context.
    private var local: Bool { (info?.url.hasPrefix("http://") ?? false) && !PaneHeader.isInsecure(info?.url) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // A pending capability request (clipboard/camera/…) shows right here, at the top of the menu.
            PermissionRequestBanner()

            // When the address bar collapsed the nav cluster (narrow pane), surface it here so back/forward/
            // reload stay one tap away.
            if compact {
                HStack(spacing: 6) {
                    navItem("chevron.backward", t("Back"), info?.canGoBack ?? false) { browser.back(tabId) }
                    navItem("chevron.forward", t("Forward"), info?.canGoForward ?? false) { browser.forward(tabId) }
                    navItem(info?.isLoading == true ? "xmark" : "arrow.clockwise", t("Reload"), true) {
                        if info?.isLoading == true { browser.stop(tabId) } else { browser.reload(tabId) }
                    }
                }
                .padding(.horizontal, 12).padding(.top, 12).padding(.bottom, 2)
            }

            // Quick actions (Arc's top icon row).
            HStack(spacing: 8) {
                action("square.and.arrow.up", t("Share")) { share() }
                action("camera", t("Screenshot")) { screenshot() }
                recordAction
                action("chevron.left.forwardslash.chevron.right", t("Developer Tools")) {
                    browser.hostView?.toggleDevTools(for: tabId)
                    dismiss()   // close the control center — DevTools opens behind it
                }
            }
            .padding(.horizontal, 12).padding(.top, 12).padding(.bottom, 10)

            extensionsHeader
            extensionsGrid
                .padding(.horizontal, 12).padding(.bottom, 10)

            sectionDivider
            sectionLabel(t("Page")).padding(.top, 2)
            settingRow("textformat.size", t("Zoom")) {
                HStack(spacing: 8) {
                    miniBtn("minus") { browser.zoomOut() }
                    Text("\(browser.activeZoomPercent)%").font(.system(size: 11, weight: .medium))
                        .foregroundStyle(Theme.textMuted).frame(width: 40)
                        .contentShape(Rectangle()).onTapGesture { browser.zoomReset() }
                    miniBtn("plus") { browser.zoomIn() }
                }
            }
            tapRow("chevron.left.slash.chevron.right", t("View Source")) {
                if let u = info?.url, !u.isEmpty, !u.hasPrefix("view-source:"), !u.hasPrefix("melon:") {
                    browser.newTab(url: URL(string: "view-source:\(u)"))
                }
            }
            tapRow("printer", t("Print")) { printPage() }
            // Cast (media router) — opens Chrome's device picker for this tab; only when available.
            if browser.canCast(tabId) {
                tapRow("airplayvideo", t("Cast…")) { browser.castTab(tabId) }
            }

            // Per-site permissions (camera/mic/location/notifications/clipboard) for the current page,
            // editable inline — the same per-Space content settings the prompt writes to.
            PermissionSettingsSection(browser: browser, tabId: tabId)
            ContentBlockingRow(browser: browser, tabId: tabId)
                .padding(.bottom, 4)

            sectionDivider
            HStack(spacing: 8) {
                // Opens the connection-security / certificate details in a standalone modal window.
                Button { if hasPage { SecurityInfoWindow.show(info: browser.securityInfo(tabId)) } } label: {
                    HStack(spacing: 8) {
                        Image(systemName: secure ? "lock.fill" : (local ? "house" : "exclamationmark.triangle.fill"))
                            .font(.system(size: 11)).foregroundStyle(secure ? Theme.doneUnseen : (local ? Theme.textMuted : Theme.needsYou))
                        Text(secure ? t("Secure") : (local ? t("Local page") : (hasPage ? t("Not Secure") : "—")))
                            .font(.system(size: 12)).foregroundStyle(Theme.text)
                        if hasPage { Image(systemName: "info.circle").font(.system(size: 10)).foregroundStyle(Theme.textFaint) }
                    }.contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(secure ? t("Connection secure") : (local ? t("Local page") : (hasPage ? t("Connection not secure") : t("No page"))))
                .accessibilityHint(t("Shows certificate details"))
                Spacer()
                Menu {
                    Button(t("Open Web Store")) { browser.newTab(url: URL(string: "https://chromewebstore.google.com")) }
                    Button(t("Load Unpacked Extension…")) { loadFolder() }
                    Button(t("Install from ID / URL…")) { installPrompt() }
                    Divider()
                    Button(t("Show History")) { browser.newTab(url: URL(string: "melon://history")) }
                    Button(t("Clear Browsing History"), role: .destructive) { browser.history?.clear() }
                } label: {
                    Image(systemName: "ellipsis.circle").font(.system(size: 14)).foregroundStyle(Theme.textMuted)
                }
                .menuStyle(.borderlessButton).menuIndicator(.hidden).frame(width: 26)
            }
            .padding(.horizontal, 14).padding(.top, 6).padding(.bottom, 12)
        }
        .padding(.bottom, 2)
        .frame(width: 320)
    }

    // MARK: - Extensions grid

    private var enabledExts: [ExtItem] { manager.items }   // engine already filters component built-ins

    private var installingCount: Int { manager.installing.subtracting(Set(enabledExts.map { $0.id })).count }

    @ViewBuilder private var extensionsGrid: some View {
        if enabledExts.isEmpty && installingCount == 0 {
            HStack(spacing: 8) {
                Image(systemName: "puzzlepiece.extension").font(.system(size: 13)).foregroundStyle(Theme.textFaint)
                Text(t("No extensions")).font(.system(size: 12)).foregroundStyle(Theme.textMuted)
                Spacer()
                addTile
            }
        } else {
            LazyVGrid(columns: Array(repeating: GridItem(.fixed(46), spacing: 8), count: 5), spacing: 8) {
                ForEach(enabledExts) { ext in ExtensionTile(item: ext, browser: browser, tabId: tabId) }
                ForEach(0..<installingCount, id: \.self) { _ in
                    ProgressView().controlSize(.small).frame(width: 46, height: 46)
                        .background(Theme.elevated, in: RoundedRectangle(cornerRadius: 11)).help(t("Installing…"))
                }
                addTile
            }
        }
    }

    private var addTile: some View {
        Menu {
            Button(t("Open Web Store")) { browser.newTab(url: URL(string: "https://chromewebstore.google.com")) }
            Button(t("Load Unpacked Extension…")) { loadFolder() }
            Button(t("Install from ID / URL…")) { installPrompt() }
        } label: {
            Image(systemName: "plus").font(.system(size: 14, weight: .medium))
                .frame(width: 46, height: 46).foregroundStyle(Theme.textMuted)
                .background(Theme.elevated, in: RoundedRectangle(cornerRadius: 11))
                .contentShape(Rectangle())
        }
        .menuStyle(.borderlessButton).menuIndicator(.hidden)
    }

    // MARK: - Row builders

    /// Separators between sections: inset from the edges, with room above and below (they sat flush on the rows).
    private var sectionDivider: some View {
        Divider().overlay(Theme.separator).padding(.horizontal, 12).padding(.vertical, 6)
    }

    private func sectionLabel(_ s: String) -> some View {
        Text(s.uppercased()).font(.system(size: 10, weight: .semibold)).foregroundStyle(Theme.textFaint)
            .padding(.horizontal, 14).padding(.top, 2).padding(.bottom, 6)
    }
    /// The "Extensions" section header doubles as a button: click it (or its hover "Manage" affordance) to
    /// open the full chrome://extensions manager.
    private var extensionsHeader: some View {
        Button { browser.newTab(url: URL(string: "chrome://extensions")); dismiss() } label: {
            HStack(spacing: 5) {
                Text(t("EXTENSIONS")).font(.system(size: 10, weight: .semibold)).foregroundStyle(Theme.textFaint)
                if extHeaderHover {
                    Image(systemName: "arrow.up.forward").font(.system(size: 8, weight: .semibold))
                    Text(t("Manage")).font(.system(size: 9.5, weight: .medium))
                }
                Spacer()
            }
            .foregroundStyle(extHeaderHover ? Theme.textMuted : Theme.textFaint)
            .padding(.horizontal, 14).padding(.top, 2).padding(.bottom, 6)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { extHeaderHover = $0 }
        .help(t("Manage extensions — chrome://extensions"))
    }
    private func action(_ icon: String, _ help: String, _ run: @escaping () -> Void) -> some View {
        Button(action: run) {
            Image(systemName: icon).font(.system(size: 14)).foregroundStyle(Theme.text)
                .frame(maxWidth: .infinity).frame(height: 38)
                .background(Theme.elevated, in: RoundedRectangle(cornerRadius: 9))
                .contentShape(Rectangle())
        }.buttonStyle(.plain).help(help).accessibilityLabel(help)
    }

    /// A compact nav button for the popover's collapsed-header nav row (back/forward/reload).
    private func navItem(_ icon: String, _ help: String, _ enabled: Bool, _ run: @escaping () -> Void) -> some View {
        Button { browser.focusPane(tabId); run() } label: {
            Image(systemName: icon).font(.system(size: 13, weight: .medium))
                .foregroundStyle(enabled ? Theme.text : Theme.textFaint)
                .frame(maxWidth: .infinity).frame(height: 34)
                .background(Theme.elevated, in: RoundedRectangle(cornerRadius: 8))
                .contentShape(Rectangle())
        }.buttonStyle(.plain).disabled(!enabled).help(help).accessibilityLabel(help)
    }

    /// Screen-recording control: while idle it's a menu to pick the scope (this tab / window / full
    /// screen); while recording it turns red and stops on click. Uses ScreenCaptureKit (macOS 13+).
    @ViewBuilder private var recordAction: some View {
        if #available(macOS 13.0, *) {
            RecordMenu(browser: browser, tabId: tabId)
        } else {
            action("record.circle", t("Record")) {}.disabled(true)
        }
    }
    private func settingRow<T: View>(_ icon: String, _ title: String, @ViewBuilder trailing: () -> T) -> some View {
        HStack(spacing: 10) {
            Image(systemName: icon).font(.system(size: 13)).foregroundStyle(Theme.textMuted).frame(width: 22)
            Text(title).font(.system(size: 12)).foregroundStyle(Theme.text)
            Spacer()
            trailing()
        }.padding(.horizontal, 14).padding(.vertical, 7)
    }
    private func tapRow(_ icon: String, _ title: String, _ run: @escaping () -> Void) -> some View {
        ControlsTapRow(icon: icon, title: title, run: run)
    }
    private func miniBtn(_ icon: String, _ run: @escaping () -> Void) -> some View {
        Button(action: run) {
            Image(systemName: icon).font(.system(size: 11, weight: .medium)).frame(width: 24, height: 24)
                .foregroundStyle(Theme.text).background(Theme.elevated, in: RoundedRectangle(cornerRadius: 6))
                .contentShape(Rectangle())
        }.buttonStyle(.plain)
        .accessibilityLabel(icon == "minus" ? t("Zoom out") : icon == "plus" ? t("Zoom in") : icon)
    }

    // MARK: - Actions

    private func share() {
        guard let u = info?.url, let url = URL(string: u) else { return }
        let picker = NSSharingServicePicker(items: [url])
        if let win = NSApp.keyWindow, let cv = win.contentView {
            picker.show(relativeTo: .zero, of: cv, preferredEdge: .minY)
        }
    }
    private func screenshot() {
        // Ask WHAT to capture (visible / full page / region / element), then open the editor modal.
        guard let window = browser.hostView?.window ?? NSApp.keyWindow else { return }
        browser.focusPane(tabId)
        ScreenshotCapture.shared.begin(browser: browser, over: window)
    }
    private func printPage() {
        guard let host = browser.host(for: tabId), let engine = EngineBridge.shared.engine,
              engine.printToPDF != nil, hasPage else { return }
        engine.printToPDF!(host.view) { data in
            guard let data, !data.isEmpty else { return }
            let url = FileManager.default.temporaryDirectory.appendingPathComponent(t("Melon Page.pdf"))
            if Log.attempt("write page PDF", { try data.write(to: url) }) != nil { NSWorkspace.shared.open(url) }
        }
    }
    private func loadFolder() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true; panel.canChooseFiles = false; panel.allowsMultipleSelection = false
        panel.prompt = t("Load Extension")
        if panel.runModal() == .OK, let url = panel.url { manager.installFromFolder(url) }
    }
    private func installPrompt() {
        let a = NSAlert()
        a.messageText = t("Install Extension")
        a.informativeText = t("Paste a Chrome Web Store URL or a 32-char extension ID.")
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 360, height: 22))
        field.placeholderString = t("https://chromewebstore.google.com/detail/…  or  id")
        a.accessoryView = field
        a.addButton(withTitle: t("Install")); a.addButton(withTitle: t("Cancel"))
        if a.runModal() == .alertFirstButtonReturn, !field.stringValue.isEmpty {
            manager.installFromWebStore(field.stringValue)
        }
    }
}

/// The main per-site permissions (camera · microphone · location · notifications · clipboard) shown
/// inline in the tool menu, Chrome/Arc style. Reads/writes the Space's content settings via the engine.
@available(macOS 15.4, *)
private struct PermissionSettingsSection: View {
    @ObservedObject var browser: BrowserModel
    @ObservedObject private var perms = PermissionStore.shared
    let tabId: UUID
    @State private var states: [String: String] = [:]
    @State private var showAll = false
    private static let order = ["camera", "microphone", "location", "notifications", "clipboard"]
    /// Permissions this site has an answer for. Anything still at the default stays behind the disclosure.
    private var decided: [String] { Self.order.filter { (states[$0] ?? "ask") != "ask" } }
    private var shown: [String] { showAll ? Self.order : decided }

    /// Only meaningful for real web pages (skip melon://, blank, chrome://).
    private var url: String? {
        guard let u = browser.info(tabId)?.url, u.hasPrefix("http://") || u.hasPrefix("https://") else { return nil }
        return u
    }

    var body: some View {
        if let url, let view = browser.host(for: tabId)?.view {
            Divider().overlay(Theme.separator).padding(.horizontal, 12).padding(.top, 8).padding(.bottom, 4)
            Button { Motion.with(.easeOut(duration: 0.16)) { showAll.toggle() } } label: {
                HStack(spacing: 10) {
                    Image(systemName: "hand.raised").font(.system(size: 13)).foregroundStyle(Theme.textMuted).frame(width: 22)
                    Text(t("Site permissions")).font(.system(size: 12)).foregroundStyle(Theme.text)
                    Spacer()
                    if !showAll && decided.isEmpty {
                        Text(t("Default")).font(.system(size: 11)).foregroundStyle(Theme.textFaint)
                    }
                    Image(systemName: "chevron.forward").font(.system(size: 9, weight: .semibold)).foregroundStyle(Theme.textFaint)
                        .rotationEffect(.degrees(showAll ? 90 : 0))
                }
                .padding(.horizontal, 14).padding(.vertical, 8).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(showAll ? t("expanded") : t("collapsed"))
            .onAppear { reload(view, url) }
            // The menu stays open across a decision made in its banner, and the page may navigate under it: read the
            // Space's settings again then, or a just-allowed permission kept showing "Ask".
            .onChange(of: perms.decisions) { _, _ in
                reload(view, url)
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { reload(view, url) }
            }
            .onChange(of: url) { _, u in reload(view, u) }
            ForEach(shown, id: \.self) { key in row(key: key, url: url, view: view) }
                .transition(.opacity)
            Color.clear.frame(height: shown.isEmpty ? 0 : 4)
        }
    }

    private func reload(_ view: NSView, _ url: String) {
        states = EngineBridge.shared.engine?.permissionStates?(forView: view, url: url) ?? [:]
    }

    private func set(_ key: String, _ state: String, _ view: NSView, _ url: String) {
        EngineBridge.shared.engine?.setPermission?(forView: view, url: url, type: key, state: state)
        states = EngineBridge.shared.engine?.permissionStates?(forView: view, url: url) ?? states
    }

    @ViewBuilder private func row(key: String, url: String, view: NSView) -> some View {
        let meta = PermissionMeta.info(key)
        let state = states[key] ?? "ask"
        HStack(spacing: 10) {
            Image(systemName: meta.icon).font(.system(size: 13)).foregroundStyle(Theme.textMuted).frame(width: 22)
            Text(meta.noun).font(.system(size: 12)).foregroundStyle(Theme.text)
            Spacer()
            Menu {
                Button(t("Allow")) { set(key, "allow", view, url) }
                Button(t("Block")) { set(key, "block", view, url) }
                Button(t("Ask (default)")) { set(key, "ask", view, url) }
            } label: {
                HStack(spacing: 3) {
                    Text(label(state)).font(.system(size: 11, weight: .medium)).foregroundStyle(color(state))
                    Image(systemName: "chevron.up.chevron.down").font(.system(size: 8)).foregroundStyle(Theme.textFaint)
                }.contentShape(Rectangle())
            }.menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
        }.padding(.horizontal, 14).padding(.vertical, 5)
    }
    private func label(_ s: String) -> String { s == "allow" ? t("Allowed") : s == "block" ? t("Blocked") : t("Ask") }
    private func color(_ s: String) -> Color { s == "allow" ? Theme.doneUnseen : s == "block" ? Theme.needsYou : Theme.textMuted }
}

/// "Block ads and trackers" for this site: turning it off exempts the site (and reloads it) when blocking breaks it.
private struct ContentBlockingRow: View {
    @ObservedObject var browser: BrowserModel
    @ObservedObject var blocker = ContentBlocker.shared
    @ObservedObject var prefs = Prefs.shared
    let tabId: UUID

    var body: some View {
        if prefs.blockAds, let u = browser.info(tabId)?.url, u.hasPrefix("http"), let host = URL(string: u)?.host {
            HStack(spacing: 10) {
                Image(systemName: "shield.lefthalf.filled").font(.system(size: 13)).foregroundStyle(Theme.textMuted).frame(width: 22)
                Text(t("Block ads and trackers")).font(.system(size: 12)).foregroundStyle(Theme.text)
                Spacer()
                Toggle("", isOn: Binding(get: { blocker.isBlocking(on: host) },
                                         set: { blocker.setBlocking($0, for: host); browser.reload() }))
                    .labelsHidden().toggleStyle(.switch).controlSize(.mini)
                    .accessibilityLabel(t("Block ads and trackers on {site}", ["site": ContentBlocker.site(host)]))
            }
            .padding(.horizontal, 14).padding(.vertical, 5)
        }
    }
}

/// One extension icon tile in the controls grid: click opens its popup (or dispatches onClicked),
/// right-click → Options / Remove. Reuses the engine popup-hosting path.
@available(macOS 15.4, *)
private struct ExtensionTile: View {
    let item: ExtItem
    @ObservedObject var browser: BrowserModel
    let tabId: UUID

    var body: some View {
        Button {
            ExtensionPopupWindow.dismiss()   // tear down any existing popover BEFORE creating the new popup,
                                             // else the old popover's dismiss frees the NEW popup's WebContents
            InWindowPanel.dismiss()          // the popup takes over from the controls panel it was opened from
            guard let activeView = browser.host(for: tabId)?.view else { return }
            // Borderless child window (an NSPopover renders the Chromium popup blank), anchored at the click.
            if let v = EngineBridge.shared.engine?.makeExtensionPopupView?(forId: item.id, inActiveView: activeView) ?? nil {
                ExtensionPopupWindow.show(v, anchorScreenPoint: browser.activeCardTopRight ?? NSEvent.mouseLocation) {
                    EngineBridge.shared.engine?.dismissExtensionPopup?()
                }
            }
        } label: {
            Group {
                if let img = item.icon {
                    Image(nsImage: img).resizable().scaledToFit().frame(width: 22, height: 22)
                } else {
                    Image(systemName: "puzzlepiece.extension.fill").font(.system(size: 15)).foregroundStyle(Theme.textMuted)
                }
            }
            .frame(width: 46, height: 46)
            .background(Theme.elevated, in: RoundedRectangle(cornerRadius: 11))
            .opacity(item.enabled ? 1 : 0.4)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(item.name)
        .accessibilityLabel(item.name)
        .accessibilityValue(item.enabled ? "" : "disabled")
        .contextMenu {
            let m = WebExtensionsManager.shared
            Button(m.isPinned(item.id) ? t("Unpin from Toolbar") : t("Pin to Toolbar")) { m.togglePinned(item.id) }
            Toggle(t("Enabled"), isOn: Binding(get: { item.enabled }, set: { m.setEnabled(item, $0) }))
            if item.hasOptions { Button(t("Options")) { m.openOptions(item) } }
            Button(t("Remove"), role: .destructive) { m.remove(item) }
        }
        .overlay(alignment: .topTrailing) {
            if WebExtensionsManager.shared.isPinned(item.id) {
                Image(systemName: "pin.fill").font(.system(size: 7)).foregroundStyle(Theme.accent(nil))
                    .padding(3)
            }
        }
    }
}

/// A pinned extension icon shown directly in the address-bar header (Chrome's pinned-extension toolbar).
/// Click opens its popup; right-click unpins / options / remove.
@available(macOS 15.4, *)
struct PinnedExtensionsStrip: View {
    @ObservedObject var manager = WebExtensionsManager.shared
    @ObservedObject var browser: BrowserModel
    let tabId: UUID

    var body: some View {
        HStack(spacing: 1) {
            ForEach(manager.pinnedItems.filter { $0.enabled }) { item in
                ExtensionToolbarButton(item: item, browser: browser, tabId: tabId)
            }
            // A spinner while a freshly-requested extension is still installing.
            if !manager.installing.isEmpty {
                ProgressView().controlSize(.small).scaleEffect(0.6).frame(width: 26, height: 26)
                    .help(t("Installing extension…"))
            }
        }
    }
}

/// A single extension icon button in the header toolbar (pinned). Opens the engine popup on click.
@available(macOS 15.4, *)
struct ExtensionToolbarButton: View {
    let item: ExtItem
    @ObservedObject var browser: BrowserModel
    let tabId: UUID

    var body: some View {
        Button {
            ExtensionPopupWindow.dismiss()   // tear down any existing popover BEFORE creating the new popup,
                                             // else the old popover's dismiss frees the NEW popup's WebContents
            guard let activeView = browser.host(for: tabId)?.view else { return }
            // Borderless child window (an NSPopover renders the Chromium popup blank), anchored at the click.
            if let v = EngineBridge.shared.engine?.makeExtensionPopupView?(forId: item.id, inActiveView: activeView) ?? nil {
                ExtensionPopupWindow.show(v, anchorScreenPoint: browser.activeCardTopRight ?? NSEvent.mouseLocation) {
                    EngineBridge.shared.engine?.dismissExtensionPopup?()
                }
            }
        } label: {
            Group {
                if let img = item.icon { Image(nsImage: img).resizable().scaledToFit().frame(width: 16, height: 16) }
                else { Image(systemName: "puzzlepiece.extension").font(.system(size: 12)).foregroundStyle(Theme.frameTextMuted(browser.accentHex)) }
            }
            .frame(width: 26, height: 26).contentShape(Rectangle())
        }
        .buttonStyle(.plain).help(item.name).accessibilityLabel(item.name)
        .contextMenu {
            let m = WebExtensionsManager.shared
            Button(t("Unpin from Toolbar")) { m.togglePinned(item.id) }
            if item.hasOptions { Button(t("Options")) { m.openOptions(item) } }
            Button(t("Remove"), role: .destructive) { m.remove(item) }
        }
    }
}

/// A full-width tappable row in the controls popover (View Source, Print, Cast…). Shows an inset
/// rounded highlight on hover so it reads as clickable, matching the command-bar rows.
private struct ControlsTapRow: View {
    let icon: String
    let title: String
    let run: () -> Void
    @State private var hover = false
    var body: some View {
        Button(action: run) {
            HStack(spacing: 10) {
                Image(systemName: icon).font(.system(size: 13)).foregroundStyle(Theme.textMuted).frame(width: 22)
                Text(title).font(.system(size: 12)).foregroundStyle(Theme.text)
                Spacer()
            }
            .padding(.horizontal, 14).padding(.vertical, 7)
            .background(
                RoundedRectangle(cornerRadius: 7)
                    .fill(hover ? Theme.elevatedHover : Color.clear)
                    .padding(.horizontal, 6)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .animation(Motion.anim(.easeOut(duration: 0.12)), value: hover)
    }
}

/// The screen-recording control inside the controls popover: a scope menu when idle, a red stop button
/// while recording. Lives here so it can read the active tab/window for ScreenCaptureKit.
@available(macOS 13.0, *)
private struct RecordMenu: View {
    @ObservedObject var browser: BrowserModel
    let tabId: UUID
    @ObservedObject var recorder = ScreenRecorder.shared

    var body: some View {
        Group {
            if recorder.isRecording {
                Button { Task { await RecordingController.shared.stopAndSave() } } label: {
                    Image(systemName: "stop.fill").font(.system(size: 13)).foregroundStyle(.white)
                        .frame(maxWidth: .infinity).frame(height: 38)
                        .background(Color.red, in: RoundedRectangle(cornerRadius: 9))
                        .contentShape(Rectangle())
                }.buttonStyle(.plain).help(t("Stop Recording")).accessibilityLabel(t("Stop Recording"))
            } else {
                Button { begin() } label: {
                    Image(systemName: "record.circle").font(.system(size: 14)).foregroundStyle(Theme.text)
                        .frame(maxWidth: .infinity).frame(height: 38)
                        .background(Theme.elevated, in: RoundedRectangle(cornerRadius: 9))
                        .contentShape(Rectangle())
                }.buttonStyle(.plain).help(t("Record")).accessibilityLabel(t("Record"))
                    .accessibilityHint(t("Choose what to record"))
            }
        }
    }

    private func begin() {
        guard let window = browser.hostView?.window ?? NSApp.keyWindow else { return }
        browser.focusPane(tabId)
        RecordingController.shared.begin(tabId: tabId, browser: browser, over: window)
    }
}

/// SSL / connection-security details for the active page, shown when the Secure indicator is clicked
/// (the engine's `securityInfoForView:`). Mirrors Chrome's Page-Info → Connection / Certificate detail
/// and Arc's site-info panel: connection state + any cert-error reasons, the TLS handshake details
/// (protocol version, cipher, key-exchange, MAC), and the full certificate (subject, issuer, validity,
/// serial, SHA-256 fingerprint, Subject Alternative Names).
struct CertificatePopover: View {
    let info: [String: Any]

    private var secure: Bool { (info["secure"] as? Bool) ?? false }
    private var host: String { (info["host"] as? String) ?? "" }
    private var hasCert: Bool { (info["hasCert"] as? Bool) ?? false }
    private var scheme: String { (info["scheme"] as? String) ?? "" }
    private var certErrors: [String] { (info["certErrors"] as? [String]) ?? [] }
    private var sans: [String] { (info["san"] as? [String]) ?? [] }
    private var hasConnectionDetails: Bool { !str("tlsVersion").isEmpty || !str("cipher").isEmpty }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // Header — overall verdict.
            HStack(spacing: 8) {
                Image(systemName: secure ? "lock.fill" : "lock.open.fill")
                    .font(.system(size: 13)).foregroundStyle(secure ? Theme.doneUnseen : Theme.needsYou)
                VStack(alignment: .leading, spacing: 1) {
                    Text(secure ? t("Connection is secure") : t("Connection is not secure"))
                        .font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.text)
                    Text(host.isEmpty ? scheme : host).font(.system(size: 11))
                        .foregroundStyle(Theme.textMuted).lineLimit(1).textSelection(.enabled)
                }
                Spacer(minLength: 0)
            }.padding(12)

            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    // Certificate problems, when present — the WHY behind a "not secure" verdict.
                    if !certErrors.isEmpty {
                        section(t("Problems")) {
                            ForEach(certErrors, id: \.self) { e in
                                HStack(alignment: .top, spacing: 6) {
                                    Image(systemName: "exclamationmark.triangle.fill")
                                        .font(.system(size: 10)).foregroundStyle(Theme.needsYou)
                                    Text(e).font(.system(size: 12)).foregroundStyle(Theme.text)
                                }
                            }
                        }
                    }

                    if !hasCert && !secure {
                        Text(t("This site does not use a secure (HTTPS) connection. Information you send can be read by others."))
                            .font(.system(size: 11)).foregroundStyle(Theme.textMuted)
                            .fixedSize(horizontal: false, vertical: true).padding(12)
                    }

                    // Connection (TLS handshake) — present for any HTTPS page even without a full cert.
                    if hasConnectionDetails {
                        section(t("Connection")) {
                            if !str("tlsVersion").isEmpty { row(t("Protocol"), str("tlsVersion")) }
                            if !str("cipher").isEmpty { row(t("Cipher"), str("cipher")) }
                            if !str("keyExchange").isEmpty { row(t("Key exchange"), str("keyExchange")) }
                            if !str("mac").isEmpty { row("MAC", str("mac")) }
                        }
                    }

                    // Certificate identity + validity + fingerprints.
                    if hasCert {
                        section(t("Certificate")) {
                            row(t("Issued to"), str("subject"))
                            if !str("org").isEmpty { row(t("Organization"), str("org")) }
                            row(t("Issued by"), str("issuer"))
                            if !str("issuerOrg").isEmpty { row(t("Issuer org"), str("issuerOrg")) }
                            row(t("Valid from"), date("validFrom"))
                            row(t("Valid until"), date("validTo"))
                            if !str("serial").isEmpty { row(t("Serial number"), str("serial"), mono: true, lines: 3) }
                            if !str("sha256").isEmpty { row(t("SHA-256 fingerprint"), str("sha256"), mono: true, lines: 6) }
                            if !sans.isEmpty { row(t("Subject alt. names"), sans.joined(separator: "\n"), lines: 6) }
                        }
                    } else if secure {
                        Text(t("Certificate details unavailable."))
                            .font(.system(size: 11)).foregroundStyle(Theme.textMuted).padding(12)
                    }
                }
            }
        }
        .frame(width: 340)
        .background(Theme.sidebarTop)
    }

    private func str(_ k: String) -> String { (info[k] as? String) ?? "" }
    private func date(_ k: String) -> String {
        guard let s = info[k] as? Double, s > 0 else { return "—" }
        let f = DateFormatter(); f.locale = L10n.locale; f.dateStyle = .medium; f.timeStyle = .short
        return f.string(from: Date(timeIntervalSince1970: s))
    }
    @ViewBuilder private func section(_ title: String, @ViewBuilder _ content: () -> some View) -> some View {
        Divider().overlay(Theme.separator)
        VStack(alignment: .leading, spacing: 8) {
            Text(title.uppercased()).font(.system(size: 9, weight: .semibold)).foregroundStyle(Theme.textFaint)
            content()
        }.frame(maxWidth: .infinity, alignment: .leading).padding(12)
    }
    private func row(_ label: String, _ value: String, mono: Bool = false, lines: Int = 2) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(label.uppercased()).font(.system(size: 9, weight: .semibold)).foregroundStyle(Theme.textFaint)
            Text(value.isEmpty ? "—" : value)
                .font(mono ? .system(size: 11, design: .monospaced) : .system(size: 12))
                .foregroundStyle(Theme.text)
                .textSelection(.enabled).lineLimit(lines)
                .fixedSize(horizontal: false, vertical: true)
        }.frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// Presents the connection-security / SSL certificate details in a standalone modal panel (the user
/// asked for a real modal rather than an inline popover row).
@MainActor
final class SecurityInfoWindow: NSObject, NSWindowDelegate {
    static let shared = SecurityInfoWindow()
    private var window: NSWindow?

    static func show(info: [String: Any]) { shared.present(info) }

    private func present(_ info: [String: Any]) {
        window?.close()
        let host = NSHostingView(rootView: CertificatePopover(info: info).frame(width: 340))
        // Cap the height so a cert with long SANs / fingerprints scrolls instead of growing off-screen.
        let h = min(620, max(180, host.fittingSize.height))
        let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 340, height: h),
                            styleMask: [.titled, .closable, .utilityWindow], backing: .buffered, defer: false)
        panel.title = t("Site Information")
        panel.isReleasedWhenClosed = false
        panel.delegate = self
        panel.contentView = host
        panel.center()
        panel.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        window = panel
    }
    func windowWillClose(_ notification: Notification) { window = nil }
}

/// Hosts an engine extension popup in a popover that AUTO-SIZES to the popup's real content. The engine
/// turns on preferred-size mode on the popup WebContents and reports its natural size via the
/// "MelonExtensionPopupResized" notification (and `extensionPopupPreferredSize` on first appear); this
/// container tracks that size and drives the SwiftUI frame, so the NSPopover grows/shrinks to fit
/// instead of being stuck at a fixed guess. Starts compact and expands once the first size arrives.
@available(macOS 15.4, *)
struct ExtensionPopupContainer: View {
    let view: NSView
    /// A sensible compact starting size used only until the renderer reports its real one.
    @State private var size = CGSize(width: 320, height: 360)

    var body: some View {
        ControlsPopupHost(view: view, size: size)
            .frame(width: size.width, height: size.height)
            .onAppear {
                if let s = EngineBridge.shared.engine?.extensionPopupPreferredSize?(),
                   s.width > 1, s.height > 1 { size = CGSize(width: s.width, height: s.height) }
                // The view is now in the on-screen popover window — re-assert visibility so the popup's
                // compositor attaches a surface and paints (the create-time WasShown ran while the view
                // was 0×0 / window-less → blank). Deferred a runloop so layout has placed it in the window.
                DispatchQueue.main.async { EngineBridge.shared.engine?.presentExtensionPopupContents?() }
            }
            .onReceive(NotificationCenter.default.publisher(for: .melonExtensionPopupResized)) { note in
                if let w = note.userInfo?["width"] as? CGFloat, let h = note.userInfo?["height"] as? CGFloat,
                   w > 1, h > 1 { size = CGSize(width: w, height: h) }
            }
    }
}

extension Notification.Name {
    /// Posted by the engine when the live extension popup's preferred content size changes.
    static let melonExtensionPopupResized = Notification.Name("MelonExtensionPopupResized")
}

/// Hosts an engine extension popup's WebContents NSView, sized to `size` (the popup's reported content
/// size). The web view fills the container and follows it via autoresizing.
///
/// OPACITY FIX: a Chromium popup surface can composite with alpha, so any transparent pixels let
/// whatever is BEHIND the NSPopover (Melon's space-color window frame) bleed through and tint the
/// popup — the "weird blended look". We give the container an OPAQUE white backing layer so those
/// transparent regions composite over white (a neutral popup background) instead of the green frame.
@available(macOS 15.4, *)
private struct ControlsPopupHost: NSViewRepresentable {
    let view: NSView
    var size: CGSize = CGSize(width: 320, height: 360)
    func makeNSView(context: Context) -> NSView {
        let container = OpaqueContainer(frame: NSRect(origin: .zero, size: size))
        container.wantsLayer = true
        container.layer?.backgroundColor = NSColor.white.cgColor
        container.layer?.masksToBounds = true
        view.frame = container.bounds; view.autoresizingMask = [.width, .height]
        container.addSubview(view)
        return container
    }
    func updateNSView(_ nsView: NSView, context: Context) {
        nsView.frame = NSRect(origin: .zero, size: size)
    }

    /// An always-opaque NSView so AppKit never blends it with the popover material behind it.
    final class OpaqueContainer: NSView { override var isOpaque: Bool { true } }
}


/// Fallback for macOS < 15.4 where the full control center (built on the Web Extensions APIs) is
/// unavailable: a plain menu with navigation (when the address bar is compact), screenshot, share,
/// zoom and DevTools, so no core action disappears on older systems.
struct LegacyControlsMenu: View {
    @ObservedObject var browser: BrowserModel
    let tabId: UUID
    var accentHex: String?
    var compact: Bool = false

    var body: some View {
        let info = browser.info(tabId)
        Menu {
            if compact {
                Button(t("Back")) { browser.back(tabId) }.disabled(!(info?.canGoBack ?? false))
                Button(t("Forward")) { browser.forward(tabId) }.disabled(!(info?.canGoForward ?? false))
                Button(t("Reload")) { browser.reload(tabId) }
                Divider()
            }
            Button(t("Screenshot…")) {
                guard let window = browser.hostView?.window ?? NSApp.keyWindow else { return }
                browser.focusPane(tabId)
                ScreenshotCapture.shared.begin(browser: browser, over: window)
            }
            Button(t("Share…")) {
                guard let u = info?.url, let url = URL(string: u), let cv = NSApp.keyWindow?.contentView else { return }
                NSSharingServicePicker(items: [url]).show(relativeTo: .zero, of: cv, preferredEdge: .minY)
            }
            Divider()
            Button(t("Zoom In")) { browser.zoomIn() }
            Button(t("Zoom Out")) { browser.zoomOut() }
            Button(t("Actual Size")) { browser.zoomReset() }
            Divider()
            Button(t("Developer Tools")) { browser.hostView?.toggleDevTools(for: tabId) }
        } label: {
            ChromeMenuLabel(icon: "slider.horizontal.3", accentHex: accentHex)
        }
        .chromeMenu(accentHex: accentHex)
        .help(t("Controls"))
    }
}
