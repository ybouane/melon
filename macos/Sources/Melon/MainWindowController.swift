import AppKit
import SwiftUI
import Combine

/// The main window (PLAN.md §1.3, §16). AppKit-cored NSSplitViewController: native SwiftUI sidebar
/// (Arc tabs + spaces) | AppKit tab-host content area (web views) | native SwiftUI right rail.
/// The two chrome items are the fixed elements (§1.3); the center hosts the active tab(s).
@MainActor
final class MainWindowController: NSWindowController {
    let model = AppModel()
    let browser = BrowserModel()
    private let commandBar = CommandBarController()
    private let tabHost = TabHostView()
    private var cancellables: Set<AnyCancellable> = []

    convenience init() {
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1340, height: 860),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.title = "Melon"
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.isMovableByWindowBackground = false
        window.center()
        window.setFrameAutosaveName("MelonMainWindow")
        self.init(window: window)
        buildUI()
        model.start()
        bind()
        // Open with one tab so the window is never empty.
        browser.newTab()
    }

    private func buildUI() {
        let split = NSSplitViewController()

        let sidebar = NSHostingController(rootView: SidebarView(
            browser: browser, model: model,
            openCommandBar: { [weak self] mode in self?.showCommandBar(mode) },
            onNewSpace: { [weak self] in self?.promptNewSpace() }
        ))
        let sidebarItem = NSSplitViewItem(sidebarWithViewController: sidebar)
        sidebarItem.minimumThickness = 240
        sidebarItem.maximumThickness = 380
        sidebarItem.canCollapse = true
        split.addSplitViewItem(sidebarItem)

        let contentVC = NSViewController()
        contentVC.view = tabHost
        browser.hostView = tabHost
        let contentItem = NSSplitViewItem(viewController: contentVC)
        contentItem.minimumThickness = 520
        split.addSplitViewItem(contentItem)

        let rail = NSHostingController(rootView: RightRailView(model: model))
        let railItem = NSSplitViewItem(viewController: rail)
        railItem.minimumThickness = 54
        railItem.maximumThickness = 54
        railItem.canCollapse = true
        split.addSplitViewItem(railItem)

        window?.contentViewController = split
    }

    private func bind() {
        // Keep the browser's visible-tab scope in sync with the active Space (§1.1).
        model.$activeSpaceId
            .receive(on: RunLoop.main)
            .sink { [weak self] id in self?.browser.currentSpaceId = id }
            .store(in: &cancellables)

        // target=_blank / window.open from web content → a new Melon tab.
        NotificationCenter.default.publisher(for: .melonOpenInNewTab)
            .compactMap { $0.object as? URL }
            .receive(on: RunLoop.main)
            .sink { [weak self] url in self?.browser.newTab(url: url) }
            .store(in: &cancellables)
    }

    // MARK: - Command bar

    private func showCommandBar(_ mode: CommandBarMode) {
        guard let window else { return }
        let initial = mode == .editURL ? (browser.activeTab?.url ?? "") : ""
        commandBar.present(mode: mode, initialText: initial, over: window) { [weak self] url in
            guard let self else { return }
            switch mode {
            case .newTab: self.browser.newTab(url: url)
            case .editURL:
                if self.browser.activeTabId != nil { self.browser.go(url.absoluteString) }
                else { self.browser.newTab(url: url) }
            }
        }
    }

    // MARK: - Menu actions (wired in AppDelegate)

    @objc func newTabCommand(_ sender: Any?)      { showCommandBar(.newTab) }
    @objc func focusAddressCommand(_ sender: Any?) { showCommandBar(.editURL) }
    @objc func reloadCommand(_ sender: Any?)      { browser.reload() }
    @objc func goBackCommand(_ sender: Any?)      { browser.goBack() }
    @objc func goForwardCommand(_ sender: Any?)   { browser.goForward() }
    @objc func toggleSplitCommand(_ sender: Any?) { browser.toggleSplit() }
    @objc func newSpaceCommand(_ sender: Any?)    { promptNewSpace() }

    @objc func closeTabCommand(_ sender: Any?) {
        if let id = browser.activeTabId { browser.closeTab(id) }
        else { window?.performClose(sender) }
    }

    // MARK: - New Space

    private func promptNewSpace() {
        let alert = NSAlert()
        alert.messageText = "New Space (project)"
        alert.informativeText = "Name and optional folder path. A folder-backed Space scopes git/terminal/agents to it (§1.1)."
        let name = NSTextField(frame: NSRect(x: 0, y: 28, width: 300, height: 22))
        name.placeholderString = "Name"
        let folder = NSTextField(frame: NSRect(x: 0, y: 0, width: 300, height: 22))
        folder.placeholderString = "Folder path (optional)"
        let stack = NSView(frame: NSRect(x: 0, y: 0, width: 300, height: 52))
        stack.addSubview(name); stack.addSubview(folder)
        alert.accessoryView = stack
        alert.addButton(withTitle: "Create")
        alert.addButton(withTitle: "Cancel")
        if let window {
            alert.beginSheetModal(for: window) { [weak self] resp in
                if resp == .alertFirstButtonReturn, !name.stringValue.isEmpty {
                    self?.model.createSpace(name: name.stringValue, folder: folder.stringValue)
                }
            }
        }
    }
}
