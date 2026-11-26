import SwiftUI
import MelonKit

/// The whole app: the current page or tool full screen, the address field over it, and the drawer.
struct RootView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        @Bindable var model = model
        ZStack {
            switch model.route {
            case .web(let ref):
                BrowserScreen(ref: ref)
                    .transition(.opacity)
            case .tool(let tabId):
                ToolScreen(tabId: tabId)
                    .id(tabId)
                    .transition(.opacity)
            case .notes(let spaceId):
                NotesScreen(spaceId: spaceId)
                    .id(spaceId)
                    .transition(.opacity)
            case nil:
                Color(uiColor: .systemBackground).ignoresSafeArea()
            }
            if model.isAddressEntryActive || model.route == nil {
                AddressEntryView()
                    .transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
                    .zIndex(1)
            }
            if model.isDrawerPresented {
                DrawerPanel()
                    .transition(reduceMotion ? .opacity : .move(edge: .bottom))
                    .zIndex(2)
            }
        }
        .animation(reduceMotion ? .easeInOut(duration: 0.2) : .spring(response: 0.42, dampingFraction: 0.88), value: model.isDrawerPresented)
        .animation(reduceMotion ? .easeInOut(duration: 0.15) : .spring(response: 0.36, dampingFraction: 0.86), value: model.isAddressEntryActive)
        .animation(.easeInOut(duration: 0.2), value: model.route)
        .preferredColorScheme(model.isPrivateSelected && model.currentRef?.isPrivate != false ? .dark : nil)
        // The drawer is part of this view now, so menus in it present from here too.
        .appSheets(when: model.isDrawerPresented)
        .background { KeyboardShortcuts() }
        .modifier(VaultPrompts())
    }
}

/// Encrypted sync asks for the person on its own: the recovery key / approval screen when this phone needs the key, and
/// an approval prompt when another device asks this phone for it. Never over another sheet (Settings shows both too).
private struct VaultPrompts: ViewModifier {
    @Environment(AppModel.self) private var model

    func body(content: Content) -> some View {
        content
            .onChange(of: needsKey, initial: true) { _, needs in if needs { present(.syncKey) } }
            .onChange(of: model.services?.vault.approvals.first?.id) { _, id in if id != nil { present(.approveDevice) } }
    }

    private var needsKey: Bool {
        switch model.services?.vault.state {
        case .newRecoveryKey, .waitingForApproval: true
        default: false
        }
    }

    private func present(_ sheet: AppSheet) {
        guard !model.isDemo, model.sheet == nil else { return }
        model.sheet = sheet
    }
}

/// Hardware-keyboard shortcuts that aren't attached to a visible control.
private struct KeyboardShortcuts: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Group {
            Button("New Tab") { model.isDrawerPresented = false; model.newTabPanel() }
                .keyboardShortcut("t", modifiers: .command)
            Button("Close Tab") { if let ref = model.currentRef { model.close(ref) } }
                .keyboardShortcut("w", modifiers: .command)
            Button("Reload") { model.currentPage?.reload() }
                .keyboardShortcut("r", modifiers: .command)
            Button("Back") { model.currentPage?.goBack() }
                .keyboardShortcut("[", modifiers: .command)
            Button("Forward") { model.currentPage?.goForward() }
                .keyboardShortcut("]", modifiers: .command)
            Button("Next Tab") { model.switchTab(by: 1) }
                .keyboardShortcut("]", modifiers: [.command, .shift])
            Button("Previous Tab") { model.switchTab(by: -1) }
                .keyboardShortcut("[", modifiers: [.command, .shift])
            Button("Spaces") { if model.isDrawerPresented { model.isDrawerPresented = false } else { model.showDrawer() } }
                .keyboardShortcut("s", modifiers: [.command, .shift])
            Button("Open Location") { model.showSearch(newTab: false) }
                .keyboardShortcut("l", modifiers: .command)
        }
        .opacity(0)
        .frame(width: 0, height: 0)
        .accessibilityHidden(true)
    }
}
