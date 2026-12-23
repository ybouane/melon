import SwiftUI
import MelonKit

/// The whole app: the current page or tool full screen, the address field over it, and the drawer.
struct RootView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.horizontalSizeClass) private var sizeClass

    /// An iPad window wide enough for the sidebar layout (not a narrow Split View or Slide Over window, nor an iPhone).
    private var isPadLayout: Bool { UIDevice.current.userInterfaceIdiom == .pad && sizeClass == .regular }

    var body: some View {
        @Bindable var model = model
        Group {
            if isPadLayout { padBody } else { phoneBody }
        }
        .onChange(of: isPadLayout, initial: true) { _, on in
            model.padLayout = on
            if on {
                model.isDrawerPresented = false
                model.padSelectListedSpace()
            }
        }
        .environment(\.padLayout, isPadLayout)
        .preferredColorScheme(model.isPrivateSelected && model.currentRef?.isPrivate != false ? .dark : nil)
        .background { KeyboardShortcuts() }
        .modifier(VaultPrompts())
    }

    private var padBody: some View {
        PadRootView()
            .appSheets(when: false)
    }

    private var phoneBody: some View {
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
        // The drawer is part of this view now, so menus in it present from here too.
        .appSheets(when: model.isDrawerPresented)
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
            .alert("\(model.services?.vault.heldDeletes ?? 0) Items Deleted Elsewhere", isPresented: $askingAboutDeletes) {
                Button("Delete Them Here Too", role: .destructive) { model.services?.vault.answerHeldDeletes(apply: true) }
                Button("Keep Them") { model.services?.vault.answerHeldDeletes(apply: false) }
                Button("Later", role: .cancel) {}
            } message: {
                Text("Many synced items were deleted at once. Keeping them puts them back on your other devices.")
            }
            .onChange(of: model.services?.vault.heldDeletes ?? 0, initial: true) { old, n in
                if n > 0, old == 0 || old == n { askingAboutDeletes = !model.isDemo }
                if n == 0 { askingAboutDeletes = false }
            }
    }

    @State private var askingAboutDeletes = false

    private var needsKey: Bool {
        switch model.services?.vault.state {
        case .newRecoveryKey, .waitingForApproval, .changed: true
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
            Button("Split View") { model.togglePadSplit() }
                .keyboardShortcut("\\", modifiers: .command)
            Button("Sidebar") { model.showDrawer() }
                .keyboardShortcut("s", modifiers: [.command, .control])
            Button("Sidebar") { model.showDrawer() }   // the same key as on Mac, Windows and Linux
                .keyboardShortcut("/", modifiers: .command)
            ForEach(1...9, id: \.self) { n in
                Button("Tab \(n)") { model.openTab(number: n) }
                    .keyboardShortcut(KeyEquivalent(Character("\(n)")), modifiers: .command)
            }
            Button("Open Location") { model.showSearch(newTab: false) }
                .keyboardShortcut("l", modifiers: .command)
        }
        .opacity(0)
        .frame(width: 0, height: 0)
        .accessibilityHidden(true)
    }
}
