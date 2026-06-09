import AppKit
import SwiftUI
import WebKit

/// The extensions area in the top bar (macOS 15.4+): per-extension action buttons (with popups)
/// plus a puzzle "manage" button. Gated by availability; on older systems nothing shows.
@available(macOS 15.4, *)
struct ExtensionsBar: View {
    @ObservedObject var manager = WebExtensionsManager.shared
    @State private var showManage = false
    @State private var popupAction: WKWebExtension.Action?
    /// Bumped on tab/extension changes so action buttons re-query.
    var refreshKey: Int

    var body: some View {
        HStack(spacing: 2) {
            ForEach(Array(manager.actions().enumerated()), id: \.offset) { _, pair in
                ActionButton(item: pair.0, action: pair.1)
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
            // Anchor for an extension-requested popup (browserAction.openPopup()).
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
                Text("Extensions").font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.text)
                Spacer()
                Button(action: installFromStore) {
                    Label("Web Store", systemImage: "bag").font(.system(size: 11))
                }.buttonStyle(.plain).foregroundStyle(Theme.accent(nil))
                Button(action: loadFolder) {
                    Label("Load", systemImage: "plus").font(.system(size: 11))
                }.buttonStyle(.plain).foregroundStyle(Theme.accent(nil))
            }
            .padding(.horizontal, 12).padding(.top, 12).padding(.bottom, 8)
            Divider().overlay(Theme.separator)

            if manager.items.isEmpty {
                VStack(spacing: 6) {
                    Image(systemName: "puzzlepiece.extension").font(.system(size: 26)).foregroundStyle(Theme.textFaint)
                    Text("No extensions loaded").font(.system(size: 12)).foregroundStyle(Theme.textMuted)
                    Text("“Load” an unpacked extension folder (with manifest.json).")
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
                Text(ext.version).font(.system(size: 10)).foregroundStyle(Theme.textFaint)
            }
            Spacer()
            Toggle("", isOn: Binding(get: { ext.enabled }, set: { manager.setEnabled(ext, $0) }))
                .labelsHidden().toggleStyle(.switch).controlSize(.small)
            Menu {
                if ext.hasOptions { Button("Options") { manager.openOptions(ext) } }
                Button("Remove", role: .destructive) { manager.remove(ext) }
            } label: { Image(systemName: "ellipsis").font(.system(size: 12)).foregroundStyle(Theme.textMuted) }
                .menuStyle(.borderlessButton).frame(width: 22)
        }
        .padding(.horizontal, 8).padding(.vertical, 6)
        .background(Theme.elevated, in: RoundedRectangle(cornerRadius: 7))
    }

    private func loadFolder() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true; panel.canChooseFiles = false; panel.allowsMultipleSelection = false
        panel.prompt = "Load Extension"
        panel.message = "Choose an unpacked extension folder (contains manifest.json)."
        if panel.runModal() == .OK, let url = panel.url { manager.installFromFolder(url) }
    }

    private func installFromStore() {
        let a = NSAlert()
        a.messageText = "Install from Chrome Web Store"
        a.informativeText = "Paste a Web Store URL or extension ID. Melon downloads the extension and installs it (the store's own Add button is Chrome-only)."
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 360, height: 22))
        field.placeholderString = "https://chromewebstore.google.com/detail/…  or  id"
        a.accessoryView = field
        a.addButton(withTitle: "Install"); a.addButton(withTitle: "Cancel")
        if a.runModal() == .alertFirstButtonReturn, !field.stringValue.isEmpty {
            manager.installFromWebStore(field.stringValue)
        }
    }
}
