import AppKit
import SwiftUI

/// Arc-style "controls" button (a single sliders icon) that replaces the old two puzzle icons. Opens a
/// popover with: a quick-action row (copy / share / screenshot / dev-tools), the Extensions grid
/// (including unpinned ones), page tools, and a security indicator. One entry point for everything that
/// used to be scattered, matching Arc's controls menu.
@available(macOS 15.4, *)
struct BrowserControlsButton: View {
    @ObservedObject var browser: BrowserModel
    let tabId: UUID
    var accentHex: String?
    var refreshKey: Int
    @State private var show = false

    var body: some View {
        Button { show.toggle() } label: {
            Image(systemName: "slider.horizontal.3")
                .font(.system(size: 13, weight: .medium))
                .frame(width: 30, height: 30)
                .foregroundStyle(Theme.frameText(accentHex).opacity(0.82))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help("Controls & Extensions")
        .popover(isPresented: $show, arrowEdge: .bottom) {
            BrowserControlsPopover(browser: browser, tabId: tabId).id(refreshKey)
        }
    }
}

@available(macOS 15.4, *)
private struct BrowserControlsPopover: View {
    @ObservedObject var browser: BrowserModel
    @ObservedObject var manager = WebExtensionsManager.shared
    let tabId: UUID

    private var info: TabInfo? { browser.info(tabId) }
    private var secure: Bool { info?.url.hasPrefix("https://") ?? false }
    private var hasPage: Bool { !(info?.url.isEmpty ?? true) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // Quick actions (Arc's top icon row).
            HStack(spacing: 8) {
                action("square.and.arrow.up", "Share") { share() }
                action("doc.on.doc", "Copy Link") { browser.copyLink(tabId) }
                action("camera", "Screenshot") { screenshot() }
                action("chevron.left.forwardslash.chevron.right", "Developer Tools") {
                    browser.hostView?.toggleDevTools(for: tabId)
                }
            }
            .padding(.horizontal, 12).padding(.top, 12).padding(.bottom, 10)

            sectionLabel("Extensions")
            extensionsGrid
                .padding(.horizontal, 12).padding(.bottom, 10)

            Divider().overlay(Theme.separator)
            sectionLabel("Page").padding(.top, 4)
            settingRow("textformat.size", "Zoom") {
                HStack(spacing: 8) {
                    miniBtn("minus") { browser.zoomOut() }
                    Text("\(browser.activeZoomPercent)%").font(.system(size: 11, weight: .medium))
                        .foregroundStyle(Theme.textMuted).frame(width: 40)
                        .contentShape(Rectangle()).onTapGesture { browser.zoomReset() }
                    miniBtn("plus") { browser.zoomIn() }
                }
            }
            tapRow("chevron.left.slash.chevron.right", "View Source") {
                if let u = info?.url, !u.isEmpty, !u.hasPrefix("view-source:"), !u.hasPrefix("melon:") {
                    browser.newTab(url: URL(string: "view-source:\(u)"))
                }
            }
            tapRow("printer", "Print") { printPage() }

            Divider().overlay(Theme.separator)
            HStack(spacing: 8) {
                // Opens the connection-security / certificate details in a standalone modal window.
                Button { if hasPage { SecurityInfoWindow.show(info: browser.securityInfo(tabId)) } } label: {
                    HStack(spacing: 8) {
                        Image(systemName: secure ? "lock.fill" : "exclamationmark.triangle.fill")
                            .font(.system(size: 11)).foregroundStyle(secure ? Theme.doneUnseen : Theme.needsYou)
                        Text(secure ? "Secure" : (hasPage ? "Not Secure" : "—"))
                            .font(.system(size: 12)).foregroundStyle(Theme.text)
                        if hasPage { Image(systemName: "info.circle").font(.system(size: 10)).foregroundStyle(Theme.textFaint) }
                    }.contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                Spacer()
                Menu {
                    Button("Open Web Store") { browser.newTab(url: URL(string: "https://chromewebstore.google.com")) }
                    Button("Load Unpacked Extension…") { loadFolder() }
                    Button("Install from ID / URL…") { installPrompt() }
                    Divider()
                    Button("Show History") { browser.newTab(url: URL(string: "melon://history")) }
                    Button("Clear Browsing History", role: .destructive) { browser.history?.clear() }
                } label: {
                    Image(systemName: "ellipsis.circle").font(.system(size: 14)).foregroundStyle(Theme.textMuted)
                }
                .menuStyle(.borderlessButton).menuIndicator(.hidden).frame(width: 26)
            }
            .padding(.horizontal, 12).padding(.vertical, 10)
        }
        .frame(width: 320)
        .background(Theme.sidebarTop)
    }

    // MARK: - Extensions grid

    private var enabledExts: [ExtItem] { manager.items }   // engine already filters component built-ins

    @ViewBuilder private var extensionsGrid: some View {
        if enabledExts.isEmpty {
            HStack(spacing: 8) {
                Image(systemName: "puzzlepiece.extension").font(.system(size: 13)).foregroundStyle(Theme.textFaint)
                Text("No extensions").font(.system(size: 12)).foregroundStyle(Theme.textMuted)
                Spacer()
                addTile
            }
        } else {
            LazyVGrid(columns: Array(repeating: GridItem(.fixed(46), spacing: 8), count: 5), spacing: 8) {
                ForEach(enabledExts) { ext in ExtensionTile(item: ext, browser: browser, tabId: tabId) }
                addTile
            }
        }
    }

    private var addTile: some View {
        Menu {
            Button("Open Web Store") { browser.newTab(url: URL(string: "https://chromewebstore.google.com")) }
            Button("Load Unpacked Extension…") { loadFolder() }
            Button("Install from ID / URL…") { installPrompt() }
        } label: {
            Image(systemName: "plus").font(.system(size: 14, weight: .medium))
                .frame(width: 46, height: 46).foregroundStyle(Theme.textMuted)
                .background(Theme.elevated, in: RoundedRectangle(cornerRadius: 11))
                .contentShape(Rectangle())
        }
        .menuStyle(.borderlessButton).menuIndicator(.hidden)
    }

    // MARK: - Row builders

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
    private func tapRow(_ icon: String, _ title: String, _ run: @escaping () -> Void) -> some View {
        Button(action: run) {
            HStack(spacing: 10) {
                Image(systemName: icon).font(.system(size: 13)).foregroundStyle(Theme.textMuted).frame(width: 22)
                Text(title).font(.system(size: 12)).foregroundStyle(Theme.text)
                Spacer()
            }.padding(.horizontal, 14).padding(.vertical, 7).contentShape(Rectangle())
        }.buttonStyle(.plain)
    }
    private func miniBtn(_ icon: String, _ run: @escaping () -> Void) -> some View {
        Button(action: run) {
            Image(systemName: icon).font(.system(size: 11, weight: .medium)).frame(width: 24, height: 24)
                .foregroundStyle(Theme.text).background(Theme.elevated, in: RoundedRectangle(cornerRadius: 6))
                .contentShape(Rectangle())
        }.buttonStyle(.plain)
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
        guard let view = browser.host(for: tabId)?.view,
              let data = EngineBridge.shared.engine?.snapshotPNG?(for: view) ?? nil else { return }
        let dir = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        let name = "Melon Screenshot \(Int(Date().timeIntervalSince1970)).png"
        let url = dir.appendingPathComponent(name)
        do { try data.write(to: url); NSWorkspace.shared.activateFileViewerSelecting([url]) }
        catch { NSLog("[Melon] screenshot failed: \(error)") }
    }
    private func printPage() {
        guard let host = browser.host(for: tabId), let engine = EngineBridge.shared.engine,
              engine.printToPDF != nil, hasPage else { return }
        engine.printToPDF!(host.view) { data in
            guard let data, !data.isEmpty else { return }
            let url = FileManager.default.temporaryDirectory.appendingPathComponent("Melon Page.pdf")
            try? data.write(to: url); NSWorkspace.shared.open(url)
        }
    }
    private func loadFolder() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true; panel.canChooseFiles = false; panel.allowsMultipleSelection = false
        panel.prompt = "Load Extension"
        if panel.runModal() == .OK, let url = panel.url { manager.installFromFolder(url) }
    }
    private func installPrompt() {
        let a = NSAlert()
        a.messageText = "Install Extension"
        a.informativeText = "Paste a Chrome Web Store URL or a 32-char extension ID."
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 360, height: 22))
        field.placeholderString = "https://chromewebstore.google.com/detail/…  or  id"
        a.accessoryView = field
        a.addButton(withTitle: "Install"); a.addButton(withTitle: "Cancel")
        if a.runModal() == .alertFirstButtonReturn, !field.stringValue.isEmpty {
            manager.installFromWebStore(field.stringValue)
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
    @State private var popupView: NSView?
    @State private var showPopup = false

    var body: some View {
        Button {
            guard let activeView = browser.host(for: tabId)?.view else { return }
            if let v = EngineBridge.shared.engine?.makeExtensionPopupView?(forId: item.id, inActiveView: activeView) ?? nil {
                popupView = v; showPopup = true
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
        .popover(isPresented: $showPopup, arrowEdge: .bottom) {
            if let v = popupView { ControlsPopupHost(view: v) }
        }
        .onChange(of: showPopup) { _, shown in
            if !shown { EngineBridge.shared.engine?.dismissExtensionPopup?(); popupView = nil }
        }
        .contextMenu {
            Toggle("Enabled", isOn: Binding(get: { item.enabled }, set: { WebExtensionsManager.shared.setEnabled(item, $0) }))
            if item.hasOptions { Button("Options") { WebExtensionsManager.shared.openOptions(item) } }
            Button("Remove", role: .destructive) { WebExtensionsManager.shared.remove(item) }
        }
    }
}

/// SSL / connection-security details for the active page, shown when the Secure indicator is clicked
/// (the engine's `securityInfoForView:`): connection state, who the cert was issued to / by, validity.
struct CertificatePopover: View {
    let info: [String: Any]

    private var secure: Bool { (info["secure"] as? Bool) ?? false }
    private var host: String { (info["host"] as? String) ?? "" }
    private var hasCert: Bool { (info["hasCert"] as? Bool) ?? false }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: secure ? "lock.fill" : "lock.open.fill")
                    .font(.system(size: 13)).foregroundStyle(secure ? Theme.doneUnseen : Theme.needsYou)
                VStack(alignment: .leading, spacing: 1) {
                    Text(secure ? "Connection is secure" : "Connection is not secure")
                        .font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.text)
                    Text(host).font(.system(size: 11)).foregroundStyle(Theme.textMuted).lineLimit(1)
                }
                Spacer(minLength: 0)
            }.padding(12)
            Divider().overlay(Theme.separator)
            if hasCert {
                VStack(alignment: .leading, spacing: 8) {
                    row("Issued to", str("subject"))
                    if !str("org").isEmpty { row("Organization", str("org")) }
                    row("Issued by", str("issuer"))
                    row("Valid from", date("validFrom"))
                    row("Valid until", date("validTo"))
                }.padding(12)
            } else {
                Text(secure ? "Certificate details unavailable." : "This site does not use a secure (HTTPS) connection. Information you send can be read by others.")
                    .font(.system(size: 11)).foregroundStyle(Theme.textMuted)
                    .fixedSize(horizontal: false, vertical: true).padding(12)
            }
        }
        .frame(width: 300)
        .background(Theme.sidebarTop)
    }

    private func str(_ k: String) -> String { (info[k] as? String) ?? "" }
    private func date(_ k: String) -> String {
        guard let s = info[k] as? Double, s > 0 else { return "—" }
        let f = DateFormatter(); f.dateStyle = .medium; f.timeStyle = .none
        return f.string(from: Date(timeIntervalSince1970: s))
    }
    private func row(_ label: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(label.uppercased()).font(.system(size: 9, weight: .semibold)).foregroundStyle(Theme.textFaint)
            Text(value.isEmpty ? "—" : value).font(.system(size: 12)).foregroundStyle(Theme.text)
                .textSelection(.enabled).lineLimit(2)
        }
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
        let host = NSHostingView(rootView: CertificatePopover(info: info).frame(width: 320))
        let h = max(160, host.fittingSize.height)
        let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 320, height: h),
                            styleMask: [.titled, .closable, .utilityWindow], backing: .buffered, defer: false)
        panel.title = "Site Information"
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

/// Hosts an engine extension popup's WebContents NSView in a popover (controls-grid variant).
@available(macOS 15.4, *)
private struct ControlsPopupHost: NSViewRepresentable {
    let view: NSView
    func makeNSView(context: Context) -> NSView {
        let container = NSView(frame: NSRect(x: 0, y: 0, width: 380, height: 480))
        view.frame = container.bounds; view.autoresizingMask = [.width, .height]
        container.addSubview(view)
        return container
    }
    func updateNSView(_ nsView: NSView, context: Context) {}
}
