import AppKit
import SwiftUI
import WebKit

/// The extensions area in the top bar (macOS 15.4+): per-extension action buttons (with popups)
/// plus a puzzle "manage" button. On the Chromium engine the actions come from the engine's
/// //extensions (clicking shows the real popup or dispatches onClicked); on the WKWebExtension
/// fallback they come from WebKit.
@available(macOS 15.4, *)
struct ExtensionsBar: View {
    @ObservedObject var manager = WebExtensionsManager.shared
    @ObservedObject var browser: BrowserModel
    @State private var showManage = false
    @State private var popupAction: WKWebExtension.Action?
    /// Bumped on tab/extension changes so action buttons re-query.
    var refreshKey: Int

    private var onEngine: Bool { EngineBridge.shared.isAvailable }

    var body: some View {
        HStack(spacing: 2) {
            if onEngine {
                // Real Chromium extensions: one clickable icon each. The bar mirrors the engine's
                // installed set (manager.items); clicking drives the engine action (popup/onClicked).
                ForEach(manager.items.filter { $0.enabled }) { item in
                    EngineActionButton(item: item, browser: browser)
                }
            } else {
                ForEach(Array(manager.actions().enumerated()), id: \.offset) { _, pair in
                    ActionButton(item: pair.0, action: pair.1)
                }
            }
            Button { showManage.toggle() } label: {
                Image(systemName: "puzzlepiece.extension")
                    .font(.system(size: 13, weight: .medium))
                    .frame(width: 30, height: 30).foregroundStyle(Theme.textMuted)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .popover(isPresented: $showManage, arrowEdge: .bottom) {
                ManagePopover(manager: manager)
            }
        }
        .id(refreshKey)
        .onReceive(NotificationCenter.default.publisher(for: .melonPresentExtensionPopup)) { note in
            popupAction = note.object as? WKWebExtension.Action
        }
        .background(
            // Anchor for a WK extension-requested popup (browserAction.openPopup()).
            Group {
                if let a = popupAction {
                    Color.clear.popover(isPresented: .constant(true), arrowEdge: .bottom) {
                        ActionPopup(action: a).onDisappear { popupAction = nil }
                    }
                }
            }
        )
    }
}

/// A clickable engine-extension toolbar icon. Clicking asks the engine for the action's popup view
/// (hosted in an NSPopover, no tab hijack); if the action has no popup, the engine dispatches
/// chrome.action.onClicked and we show nothing. Right-click → Options / Remove.
@available(macOS 15.4, *)
private struct EngineActionButton: View {
    let item: ExtItem
    @ObservedObject var browser: BrowserModel

    var body: some View {
        Button {
            ExtensionPopupWindow.dismiss()   // tear down any existing popover BEFORE creating the new popup,
                                             // else the old popover's dismiss frees the NEW popup's WebContents
            guard let activeView = browser.activeTabId.flatMap({ browser.host(for: $0)?.view }) else { return }
            // Host the popup in a borderless child WINDOW (an NSPopover renders the Chromium WebContents
            // blank), anchored at the click.
            if let v = EngineBridge.shared.engine?.makeExtensionPopupView?(forId: item.id, inActiveView: activeView) ?? nil {
                ExtensionPopupWindow.show(v, anchorScreenPoint: browser.activeCardTopRight ?? NSEvent.mouseLocation) {
                    EngineBridge.shared.engine?.dismissExtensionPopup?()
                }
            }
            // else: onClicked was dispatched engine-side; nothing to present.
        } label: {
            icon.frame(width: 30, height: 30).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(item.name)
        .contextMenu {
            if item.hasSidePanel {
                Button(SidePanelWindow.shared.currentExtId == item.id ? t("Close Side Panel") : t("Open Side Panel")) {
                    openSidePanel()
                }
            }
            if item.hasOptions { Button(t("Options")) { WebExtensionsManager.shared.openOptions(item) } }
            Button(t("Remove"), role: .destructive) { WebExtensionsManager.shared.remove(item) }
        }
    }

    private func openSidePanel() {
        if SidePanelWindow.shared.currentExtId == item.id { SidePanelWindow.close(); return }
        guard let activeView = browser.activeTabId.flatMap({ browser.host(for: $0)?.view }),
              let win = activeView.window else { return }
        if let v = EngineBridge.shared.engine?.makeExtensionSidePanelView?(forId: item.id, inActiveView: activeView) ?? nil {
            SidePanelWindow.toggle(v, extId: item.id, title: item.name, over: win) {
                EngineBridge.shared.engine?.dismissExtensionSidePanel?()
            }
        }
    }

    private var icon: some View {
        Group {
            if let img = item.icon {
                Image(nsImage: img).resizable().scaledToFit().frame(width: 17, height: 17)
            } else {
                Image(systemName: "puzzlepiece.extension").font(.system(size: 13)).foregroundStyle(Theme.textMuted)
            }
        }
    }
}

@available(macOS 15.4, *)
private struct ActionButton: View {
    let item: ExtItem
    let action: WKWebExtension.Action
    @State private var showPopup = false

    var body: some View {
        Button {
            if action.presentsPopup { showPopup.toggle() } else { /* perform handled by WebKit */ }
        } label: {
            icon.frame(width: 30, height: 30).contentShape(Rectangle())
                .overlay(alignment: .topTrailing) {
                    if !action.badgeText.isEmpty {
                        Text(action.badgeText).font(.system(size: 8, weight: .bold))
                            .padding(.horizontal, 3).padding(.vertical, 1)
                            .background(Theme.accent(nil), in: Capsule()).foregroundStyle(.black)
                            .offset(x: 2, y: -2)
                    }
                }
        }
        .buttonStyle(.plain)
        .help(action.label ?? item.name)
        .popover(isPresented: $showPopup, arrowEdge: .bottom) { ActionPopup(action: action) }
    }

    private var icon: some View {
        Group {
            if let img = action.icon(for: CGSize(width: 18, height: 18)) ?? item.icon {
                Image(nsImage: img).resizable().scaledToFit().frame(width: 17, height: 17)
            } else {
                Image(systemName: "puzzlepiece.extension").font(.system(size: 13)).foregroundStyle(Theme.textMuted)
            }
        }
    }
}

/// Hosts an extension popup's WKWebView in a popover.
@available(macOS 15.4, *)
private struct ActionPopup: NSViewRepresentable {
    let action: WKWebExtension.Action
    func makeNSView(context: Context) -> NSView {
        let container = NSView(frame: NSRect(x: 0, y: 0, width: 380, height: 480))
        if let web = action.popupWebView {
            web.frame = container.bounds; web.autoresizingMask = [.width, .height]
            container.addSubview(web)
        }
        return container
    }
    func updateNSView(_ nsView: NSView, context: Context) {}
}

@available(macOS 15.4, *)
struct ManagePopover: View {
    @ObservedObject var manager: WebExtensionsManager

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(t("Extensions")).font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.text)
                Spacer()
                Button(action: installFromStore) {
                    Label(t("Web Store"), systemImage: "bag").font(.system(size: 11))
                }.buttonStyle(.plain).foregroundStyle(Theme.accent(nil))
                Button(action: loadFolder) {
                    Label(t("Load"), systemImage: "plus").font(.system(size: 11))
                }.buttonStyle(.plain).foregroundStyle(Theme.accent(nil))
            }
            .padding(.horizontal, 12).padding(.top, 12).padding(.bottom, 8)
            Divider().overlay(Theme.separator)

            if manager.items.isEmpty {
                VStack(spacing: 6) {
                    Image(systemName: "puzzlepiece.extension").font(.system(size: 26)).foregroundStyle(Theme.textFaint)
                    Text(t("No extensions loaded")).font(.system(size: 12)).foregroundStyle(Theme.textMuted)
                    Text(t("“Load” an unpacked extension folder (with manifest.json)."))
                        .font(.system(size: 11)).foregroundStyle(Theme.textFaint).multilineTextAlignment(.center)
                }
                .frame(maxWidth: .infinity).padding(.horizontal, 16).padding(.vertical, 24)
            } else {
                ScrollView { VStack(spacing: 2) { ForEach(manager.items) { row($0) } }.padding(6) }
                    .frame(maxHeight: 340)
            }
        }
        .frame(width: 330)
        .background(Theme.sidebarTop)
    }

    private func row(_ ext: ExtItem) -> some View {
        HStack(spacing: 10) {
            if let img = ext.icon { Image(nsImage: img).resizable().scaledToFit().frame(width: 20, height: 20) }
            else { Image(systemName: "puzzlepiece.extension.fill").font(.system(size: 14)).foregroundStyle(Theme.textFaint).frame(width: 20) }
            VStack(alignment: .leading, spacing: 1) {
                Text(ext.name).font(.system(size: 12)).foregroundStyle(Theme.text).lineLimit(1)
                Text(ext.needsPermissions ? t("Needs new permissions. Turn on to review.") : ext.version)
                    .font(.system(size: 10)).foregroundStyle(ext.needsPermissions ? Theme.needsYou : Theme.textFaint)
            }
            Spacer()
            Toggle("", isOn: Binding(get: { ext.enabled }, set: { manager.setEnabled(ext, $0) }))
                .labelsHidden().toggleStyle(.switch).controlSize(.small)
            Menu {
                if ext.hasOptions { Button(t("Options")) { manager.openOptions(ext) } }
                Button(t("Remove"), role: .destructive) { manager.remove(ext) }
            } label: { Image(systemName: "ellipsis").font(.system(size: 12)).foregroundStyle(Theme.textMuted) }
                .menuStyle(.borderlessButton).frame(width: 22)
        }
        .padding(.horizontal, 8).padding(.vertical, 6)
        .background(Theme.elevated, in: RoundedRectangle(cornerRadius: 7))
    }

    private func loadFolder() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true; panel.canChooseFiles = false; panel.allowsMultipleSelection = false
        panel.prompt = t("Load Extension")
        panel.message = t("Choose an unpacked extension folder (contains manifest.json).")
        if panel.runModal() == .OK, let url = panel.url { manager.installFromFolder(url) }
    }

    private func installFromStore() {
        let a = NSAlert()
        a.messageText = t("Install from Chrome Web Store")
        a.informativeText = t("Paste a Web Store URL or extension ID. Melon downloads the extension and installs it (the store's own Add button is Chrome-only).")
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 360, height: 22))
        field.placeholderString = t("https://chromewebstore.google.com/detail/…  or  id")
        a.accessoryView = field
        a.addButton(withTitle: t("Install")); a.addButton(withTitle: t("Cancel"))
        if a.runModal() == .alertFirstButtonReturn, !field.stringValue.isEmpty {
            manager.installFromWebStore(field.stringValue)
        }
    }
}
