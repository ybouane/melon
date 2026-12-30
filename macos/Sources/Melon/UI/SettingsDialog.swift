import AppKit
import SwiftUI
import UniformTypeIdentifiers

/// Melon's Settings: a floating dialog over the browser window in the Space editor's style, with the panes in a
/// sidebar. Every change applies right away, so a click on the window behind simply closes it. The full Chromium
/// settings stay one click away under Advanced; the sections Melon owns are hidden there, so the two never disagree.
@MainActor
enum SettingsDialog {
    enum Pane: String, CaseIterable, Identifiable {
        case general, appearance, spaces, shortcuts, account, privacy, importing, connections, remoteAccess, agents, about, advanced
        var id: String { rawValue }

        var title: String {
            switch self {
            case .general: return t("General")
            case .appearance: return t("Appearance")
            case .spaces: return t("Spaces")
            case .shortcuts: return t("Shortcuts")
            case .account: return t("Account & Sync")
            case .privacy: return t("Privacy")
            case .importing: return t("Import")
            case .connections: return t("Connections")
            case .remoteAccess: return t("Remote Access")
            case .agents: return t("Agents")
            case .about: return t("About Melon")
            case .advanced: return t("Advanced")
            }
        }

        var icon: String {
            switch self {
            case .general: return "gearshape.fill"
            case .appearance: return "paintpalette.fill"
            case .spaces: return "square.grid.2x2.fill"
            case .shortcuts: return "keyboard.fill"
            case .account: return "person.crop.circle.fill"
            case .privacy: return "hand.raised.fill"
            case .importing: return "square.and.arrow.down.fill"
            case .connections: return "network"
            case .remoteAccess: return "lock.shield.fill"
            case .agents: return "sparkles"
            case .about: return "info.circle.fill"
            case .advanced: return "slider.horizontal.3"
            }
        }

        var tint: Color {
            switch self {
            case .general: return Color(hex: 0x9AA4B2)
            case .appearance: return Color(hex: 0xF0A0C8)
            case .spaces: return Color(hex: 0x8FD1C7)
            case .shortcuts: return Color(hex: 0xF5A97D)
            case .account: return Color(hex: 0x7DB7F5)
            case .privacy: return Color(hex: 0x6FD3A8)
            case .importing: return Color(hex: 0xF5C47D)
            case .connections: return Color(hex: 0xA8A0F5)
            case .remoteAccess: return Color(hex: 0x8FC7E8)
            case .agents: return Color(hex: 0xC7A0F0)
            case .about: return Color(hex: 0x8FD19E)
            case .advanced: return Color(hex: 0xB9B9C2)
            }
        }
    }

    static let size = NSSize(width: 820, height: 600)
    private static let dialog = FloatingDialog()
    private static let state = SettingsState()

    static var isVisible: Bool { dialog.isVisible }
    /// The Settings panel while it's open (dialogs it opens sit over it).
    static var window: NSWindow? { dialog.isVisible ? dialog.panel : nil }

    static func present(over window: NSWindow, pane: Pane? = nil) {
        if let pane { state.pane = pane }
        if dialog.isVisible, dialog.panel?.parent === window { dialog.panel?.makeKeyAndOrderFront(nil); return }
        dialog.present(SettingsDialogView(state: state, close: { dialog.close() }), size: size, over: window, onClose: {})
        Telemetry.shared.track("settings_open", ["pane": state.pane.rawValue])
    }

    static func close() { dialog.close() }

    /// Switch the open dialog to another pane.
    static func select(_ pane: Pane) { Motion.with(.easeOut(duration: 0.18)) { state.pane = pane } }
}

@MainActor
final class SettingsState: ObservableObject {
    @Published var pane: SettingsDialog.Pane = .general
}

private struct SettingsDialogView: View {
    @ObservedObject var state: SettingsState
    let close: () -> Void

    var body: some View {
        HStack(spacing: 0) {
            sidebar
            Rectangle().fill(DialogTheme.stroke).frame(width: 1)
            VStack(spacing: 0) {
                HStack {
                    Text(state.pane.title).font(.system(size: 17, weight: .semibold)).foregroundStyle(DialogTheme.text)
                        .id(state.pane).transition(.opacity)
                    Spacer()
                    Button(action: close) {
                        Image(systemName: "xmark").font(.system(size: 11, weight: .bold)).foregroundStyle(DialogTheme.secondary)
                            .frame(width: 26, height: 26).background(Circle().fill(Color.white.opacity(0.07)))
                    }
                    .buttonStyle(.plain).keyboardShortcut(.cancelAction).help(t("Close Settings"))
                    .accessibilityLabel(t("Close Settings"))
                }
                .padding(.horizontal, 26).padding(.top, 20).padding(.bottom, 12)
                ScrollView {
                    pane
                        .padding(.horizontal, 26).padding(.bottom, 26).padding(.top, 4)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .id(state.pane)
                        .transition(.asymmetric(insertion: .opacity.combined(with: .offset(y: 8)), removal: .opacity))
                }
            }
            .animation(Motion.anim(.easeOut(duration: 0.2)), value: state.pane)
        }
        .frame(width: SettingsDialog.size.width, height: SettingsDialog.size.height)
        .dialogSurface()
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Color.white.opacity(0.08), lineWidth: 1))
    }

    private var sidebar: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 9) {
                Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 26, height: 26)
                Text(t("Settings")).font(.system(size: 15, weight: .semibold)).foregroundStyle(DialogTheme.text)
            }
            .padding(.horizontal, 10).padding(.top, 22).padding(.bottom, 16)
            ForEach(SettingsDialog.Pane.allCases) { p in
                let on = state.pane == p
                Button { Motion.with(.easeOut(duration: 0.18)) { state.pane = p } } label: {
                    HStack(spacing: 10) {
                        Image(systemName: p.icon).font(.system(size: 11, weight: .semibold)).foregroundStyle(Color.black.opacity(0.75))
                            .frame(width: 22, height: 22)
                            .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(p.tint))
                        Text(p.title).font(.system(size: 13, weight: on ? .semibold : .regular)).foregroundStyle(DialogTheme.text)
                        Spacer()
                    }
                    .padding(.horizontal, 8).padding(.vertical, 6)
                    .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(on ? Color.white.opacity(0.09) : .clear))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(on ? .isSelected : [])
                if p == .shortcuts || p == .agents { Spacer().frame(height: 10) }
            }
            Spacer()
            Text(CloudConfig.shortVersionLine).font(.system(size: 10.5)).foregroundStyle(DialogTheme.label)
                .padding(.horizontal, 10).padding(.bottom, 16)
        }
        .padding(.horizontal, 10)
        .frame(width: 210)
        .background(Color.black.opacity(0.18))
    }

    @ViewBuilder private var pane: some View {
        switch state.pane {
        case .general: GeneralPane()
        case .appearance: AppearancePane()
        case .spaces:
            if let wc = MainWindowController.frontmost { SpacesSettingsPane(model: wc.model, browser: wc.browser) }
        case .shortcuts: ShortcutsPane()
        case .account: AccountPane()
        case .privacy: PrivacyPane()
        case .importing: ImportPane()
        case .connections: ConnectionsPane(close: close)
        case .remoteAccess: RemoteAccessPane()
        case .agents: AgentsSettingsPane()
        case .about: AboutPane()
        case .advanced: AdvancedPane(close: close)
        }
    }
}

// MARK: - Panes

private struct GeneralPane: View {
    @ObservedObject var prefs = Prefs.shared
    @State private var homepage = Prefs.shared.homepage
    @State private var memorySaver = EngineBridge.shared.engine?.memorySaverEnabled?() ?? true
    @State private var language = L10n.choice
    private func choose(_ code: String) { language = code; L10n.choice = code }
    private var languageNote: String? {
        if !L10n.appliesAtOnce { return language != "system" && L10n.pick([language]) != L10n.launchLanguage ? t("Reopen Melon to use the new language.") : nil }
        return L10n.language != L10n.launchLanguage ? t("Some menu items and windows that macOS draws change after you reopen Melon.") : nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            DialogSection(title: t("Language"), footer: languageNote) {
                DialogCard {
                    DialogRow(icon: "globe", title: t("Language"), reset: { choose("system") }) {
                        DialogMenu(title: L10n.languages.first { $0.code == language }?.name ?? t("System")) {
                            Button(t("System")) { choose("system") }
                            Divider()
                            ForEach(L10n.languages, id: \.code) { l in Button(l.name) { choose(l.code) } }
                        }
                    }
                }
            }
            DialogSection(title: t("Search"), footer: t("Type five or more words, or end with a question mark, and Return asks it in a small Quick Ask window. Shorter queries search the web.")) {
                DialogCard {
                    DialogRow(icon: "magnifyingglass", title: t("Search engine"), reset: { prefs.searchEngine = "Google" }) {
                        DialogMenu(title: prefs.searchEngine) {
                            ForEach(["Google", "Bing", "DuckDuckGo", "Brave"], id: \.self) { e in Button(e) { prefs.searchEngine = e } }
                        }
                    }
                    DialogRow(icon: "text.magnifyingglass", title: t("Search suggestions"),
                              detail: t("Suggestions from {searchEngine} as you type. Never in private windows.", ["searchEngine": prefs.searchEngine]),
                              reset: { prefs.searchSuggestions = true }) {
                        Toggle("", isOn: $prefs.searchSuggestions).labelsHidden().toggleStyle(.switch).controlSize(.small)
                    }
                    DialogRow(icon: "sparkles", title: t("Ask questions with"), reset: { prefs.askProvider = "ChatGPT" }) {
                        DialogMenu(title: prefs.askProvider == "Off" ? t("Off (always search)") : prefs.askProvider) {
                            ForEach(["ChatGPT", "Claude", "Perplexity"], id: \.self) { e in Button(e) { prefs.askProvider = e } }
                            Divider()
                            Button(t("Off (always search)")) { prefs.askProvider = "Off" }
                        }
                    }
                }
            }
            DialogSection(title: t("New tabs")) {
                DialogCard {
                    DialogRow(icon: "house", title: t("Homepage"), detail: t("melon://start is Melon's start page."),
                              reset: { homepage = "melon://start"; prefs.homepage = homepage }) {
                        TextField("", text: $homepage)
                            .textFieldStyle(.plain).font(.system(size: 12.5)).foregroundStyle(DialogTheme.text)
                            .padding(.horizontal, 9).padding(.vertical, 6).frame(width: 220)
                            .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.black.opacity(0.25)))
                            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(DialogTheme.stroke))
                            .onSubmit { commitHomepage() }
                            .onDisappear { commitHomepage() }
                    }
                }
            }
            DialogSection(title: t("Tabs"), footer: t("Pinned tabs and tabs in folders are never archived. Find archived tabs in History ▸ Archived Tabs, or by right-clicking the sidebar. Memory Saver unloads a tab you haven't looked at for a few hours (it stays in the sidebar and reloads when you open it); tabs playing sound or sharing your camera, microphone or screen are kept.")) {
                DialogCard {
                    DialogRow(icon: "archivebox", title: t("Archive tabs after"), reset: { prefs.autoArchiveHours = 168 }) {
                        DialogMenu(title: archiveTitle(prefs.autoArchiveHours)) {
                            ForEach([12, 24, 168, 720, 0], id: \.self) { h in Button(archiveTitle(h)) { prefs.autoArchiveHours = h } }
                        }
                    }
                    if let engine = EngineBridge.shared.engine, engine.setMemorySaverEnabled != nil {
                        DialogRow(icon: "memorychip", title: t("Memory Saver"), reset: { memorySaver = true; engine.setMemorySaverEnabled?(true) }) {
                            Toggle("", isOn: Binding(get: { memorySaver }, set: { memorySaver = $0; engine.setMemorySaverEnabled?($0) }))
                                .labelsHidden().toggleStyle(.switch).controlSize(.small)
                        }
                    }
                }
            }
            DialogSection(title: t("Browsing")) {
                DialogCard {
                    DialogRow(icon: "macwindow.on.rectangle", title: t("Open links from other apps in Little Melon"),
                              detail: t("Off opens them as tabs."), reset: { prefs.linksInLittleMelon = true }) {
                        Toggle("", isOn: $prefs.linksInLittleMelon).labelsHidden().toggleStyle(.switch).controlSize(.small)
                    }
                    DialogRow(icon: "pip", title: t("Picture in Picture when you switch tabs"),
                              detail: t("A playing video keeps playing in a small window."), reset: { prefs.autoPictureInPicture = true }) {
                        Toggle("", isOn: $prefs.autoPictureInPicture).labelsHidden().toggleStyle(.switch).controlSize(.small)
                    }
                }
            }
            DefaultBrowserCard()
        }
    }

    private func commitHomepage() {
        let h = homepage.trimmingCharacters(in: .whitespaces)
        if !h.isEmpty, h != prefs.homepage { prefs.homepage = h }
    }

    private func archiveTitle(_ h: Int) -> String {
        switch h {
        case 0: return t("Never")
        case 168: return t("7 days")
        case 720: return t("30 days")
        default: return "\(h) hours"
        }
    }
}

/// Whether Melon opens links from other apps, with the button to make it so.
struct DefaultBrowserCard: View {
    @State private var isDefault = DefaultBrowser.isMelon
    @State private var current = DefaultBrowser.currentName
    @State private var asking = false

    var body: some View {
        DialogSection(title: t("Default browser")) {
            DialogCard {
                DialogRow(icon: "link", iconTint: isDefault ? DialogTheme.accent : DialogTheme.secondary,
                          title: isDefault ? t("Melon is your default browser") : t("Make Melon the default browser"),
                          detail: isDefault ? t("Links from Mail, Messages and other apps open in Melon.")
                              : t("Links from other apps open in {current} now. macOS asks you to confirm.", ["current": current ?? t("another browser")])) {
                    if isDefault {
                        Image(systemName: "checkmark.circle.fill").foregroundStyle(DialogTheme.accent).font(.system(size: 16))
                    } else {
                        Button(asking ? t("Waiting…") : t("Make Default")) {
                            asking = true
                            DefaultBrowser.makeMelon { _ in asking = false; refresh() }
                        }
                        .disabled(asking)
                        .buttonStyle(SoftButton(prominent: false))
                    }
                }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in refresh() }
    }

    private func refresh() {
        isDefault = DefaultBrowser.isMelon
        current = DefaultBrowser.currentName
    }
}

/// Where the default browser is set. The live one is NSWorkspace (macOS shows its own confirmation); tests and
/// `MELON_TEST_DEFAULT_BROWSER_DRYRUN=1` record the calls instead, so the Mac's real default never changes.
protocol DefaultAppSetting {
    func defaultApp(forScheme scheme: String) -> URL?
    func defaultApp(forType type: UTType) -> URL?
    func setDefault(_ app: URL, scheme: String, done: @escaping (Error?) -> Void)
    func setDefault(_ app: URL, type: UTType, done: @escaping (Error?) -> Void)
}

struct LiveDefaultAppSetting: DefaultAppSetting {
    func defaultApp(forScheme scheme: String) -> URL? {
        URL(string: "\(scheme)://example.com").flatMap { NSWorkspace.shared.urlForApplication(toOpen: $0) }
    }
    func defaultApp(forType type: UTType) -> URL? { NSWorkspace.shared.urlForApplication(toOpen: type) }
    func setDefault(_ app: URL, scheme: String, done: @escaping (Error?) -> Void) {
        NSWorkspace.shared.setDefaultApplication(at: app, toOpenURLsWithScheme: scheme, completion: done)
    }
    func setDefault(_ app: URL, type: UTType, done: @escaping (Error?) -> Void) {
        NSWorkspace.shared.setDefaultApplication(at: app, toOpen: type, completion: done)
    }
}

/// Records what would be set, and answers as if it had been (dry runs and unit tests).
final class RecordingDefaultAppSetting: DefaultAppSetting {
    private(set) var calls: [String] = []
    var schemes: [String: URL] = [:]
    var types: [String: URL] = [:]
    var failing: Set<String> = []
    func defaultApp(forScheme scheme: String) -> URL? { schemes[scheme] }
    func defaultApp(forType type: UTType) -> URL? { types[type.identifier] }
    func setDefault(_ app: URL, scheme: String, done: @escaping (Error?) -> Void) {
        calls.append(scheme)
        NSLog("[Melon] default browser (dry run): %@ → %@", scheme, app.path)
        if failing.contains(scheme) { done(CocoaError(.userCancelled)); return }
        schemes[scheme] = app
        // macOS's confirmation for http sets https with it.
        if scheme == "http" { schemes["https"] = app }
        done(nil)
    }
    func setDefault(_ app: URL, type: UTType, done: @escaping (Error?) -> Void) {
        calls.append(type.identifier)
        NSLog("[Melon] default browser (dry run): %@ → %@", type.identifier, app.path)
        if failing.contains(type.identifier) { done(CocoaError(.userCancelled)); return }
        types[type.identifier] = app
        done(nil)
    }
}

/// Asking macOS to make Melon the default browser (macOS confirms it with its own prompt).
enum DefaultBrowser {
    @MainActor static var setting: DefaultAppSetting =
        ProcessInfo.processInfo.environment["MELON_TEST_DEFAULT_BROWSER_DRYRUN"] == "1" ? RecordingDefaultAppSetting() : LiveDefaultAppSetting()

    /// The web schemes and the files a default browser opens.
    static let schemes = ["http", "https"]
    static let types: [UTType] = [.html] + (UTType("public.xhtml").map { [$0] } ?? [])

    static func isApp(_ url: URL?, bundleId: String? = Bundle.main.bundleIdentifier) -> Bool {
        guard let url, let bundleId else { return false }
        return Bundle(url: url)?.bundleIdentifier == bundleId
    }

    /// Melon opens both http and https links.
    @MainActor static var isMelon: Bool { schemes.allSatisfy { isApp(setting.defaultApp(forScheme: $0)) } }

    /// The app links open in now ("Safari"), when it isn't Melon.
    @MainActor static var currentName: String? {
        guard let url = setting.defaultApp(forScheme: "https"), !isApp(url) else { return nil }
        return FileManager.default.displayName(atPath: url.path).replacingOccurrences(of: ".app", with: "")
    }

    /// Sets http first (that is the call macOS confirms, and confirming it sets https too), then whatever is still not
    /// Melon's: https, then HTML files. Stops at the first refusal so a declined prompt never asks again in a row.
    /// `done(true)` when Melon now opens web links.
    @MainActor static func makeMelon(app: URL = Bundle.main.bundleURL, bundleId: String? = Bundle.main.bundleIdentifier,
                                     _ done: @escaping (Bool) -> Void) {
        let s = setting
        var steps: [(@escaping (Error?) -> Void) -> Void] = []
        for scheme in schemes {
            steps.append { next in
                if isApp(s.defaultApp(forScheme: scheme), bundleId: bundleId) { next(nil); return }
                s.setDefault(app, scheme: scheme, done: next)
            }
        }
        for type in types {
            steps.append { next in
                if isApp(s.defaultApp(forType: type), bundleId: bundleId) { next(nil); return }
                s.setDefault(app, type: type, done: next)
            }
        }
        func run(_ i: Int) {
            guard i < steps.count else { finish(nil); return }
            let step = steps[i]
            step { error in
                DispatchQueue.main.async {
                    // Only the web schemes decide; a refused HTML file type still leaves links working.
                    if let error, i < schemes.count { finish(error) } else { run(i + 1) }
                }
            }
        }
        func finish(_ error: Error?) {
            let ok = error == nil && schemes.allSatisfy { isApp(s.defaultApp(forScheme: $0), bundleId: bundleId) }
            Telemetry.shared.track("default_browser_set", ["ok": ok])
            done(ok)
        }
        run(0)
    }
}

private struct AppearancePane: View {
    @ObservedObject var prefs = Prefs.shared

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            DialogSection(title: t("Layout"), footer: t("Each Space has its own color and background: right-click it in the sidebar and choose Edit Space. Double-click a setting to put it back to its default.")) {
                DialogCard {
                    segmentedRow(t("Address bar"), "rectangle.topthird.inset.filled", $prefs.addressPlacement, default: .top) { $0.title }
                    if prefs.addressPlacement == .sidebar {
                        DialogRow(icon: "sidebar.left", title: t("In the sidebar"),
                                  detail: t("The field follows the focused pane. In a split, each pane keeps a small label, and a mini map in the field shows which pane it means."))
                    }
                    segmentedRow(t("Active tab"), "capsule", $prefs.tabPillStyle, default: .soft) { $0.title }
                    segmentedRow(t("Tab rows"), "list.bullet", $prefs.tabDensity, default: .regular) { $0.title }
                    segmentedRow(t("Space switcher"), "circle.grid.2x1", $prefs.spaceSwitcherStyle, default: .tiles) { $0.title }
                    segmentedRow(t("Switcher position"), "sidebar.left", $prefs.spaceSwitcherPosition, default: .bottom) { $0.title }
                    pointsRow(t("Page margin"), "rectangle.inset.filled", value: $prefs.cardInset, range: 3...18, default: 8)
                    pointsRow(t("Page corners"), "app", value: $prefs.cardRadius, range: 0...22, default: 11)
                }
            }
            DialogSection(title: t("Split tabs")) {
                SplitTabStylePicker(style: $prefs.splitTabStyle, hex: "3E9B8F", background: prefs.background)
                    .padding(14)
                    .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(DialogTheme.card))
                    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(DialogTheme.stroke))
            }
            DialogSection(title: t("Mini apps")) {
                DialogCard {
                    segmentedRow(t("Theme"), "terminal", $prefs.toolTheme, default: .match) { $0.title }
                }
            }
            Button(t("Reset Appearance to Defaults")) { prefs.resetAppearance() }.buttonStyle(SoftButton(prominent: false))
        }
    }

    private func segmentedRow<T: Hashable & CaseIterable>(_ title: String, _ icon: String, _ value: Binding<T>, default def: T,
                                                           label: @escaping (T) -> String) -> some View where T.AllCases: RandomAccessCollection {
        DialogRow(icon: icon, title: title, reset: { value.wrappedValue = def }) {
            DialogSegmented(options: Array(T.allCases), selection: value, label: label).frame(width: 310)
        }
    }

    private func pointsRow(_ title: String, _ icon: String, value: Binding<Double>, range: ClosedRange<Double>, default def: Double) -> some View {
        DialogRow(icon: icon, title: title, reset: { value.wrappedValue = def }) {
            HStack(spacing: 10) {
                Slider(value: value, in: range, step: 1).accessibilityLabel(title).accessibilityValue(t("{value} points", ["value": Int(value.wrappedValue)]))
                Text(t("{value} pt", ["value": Int(value.wrappedValue)])).font(.system(size: 11, design: .monospaced)).foregroundStyle(DialogTheme.label)
                    .frame(width: 38, alignment: .trailing)
            }
            .frame(width: 310)
        }
    }
}

private struct PrivacyPane: View {
    @ObservedObject var prefs = Prefs.shared
    @ObservedObject var telemetry = Telemetry.shared
    @ObservedObject var diagnostics = Diagnostics.shared
    /// Cast and Widevine as this launch has them (they change at the next launch).
    private let launchCast = Prefs.shared.castEnabled
    private let launchWidevine = Prefs.shared.widevine

    private func toggle(_ on: Binding<Bool>) -> some View {
        Toggle("", isOn: on).labelsHidden().toggleStyle(.switch).controlSize(.small)
    }

    private func restartNote(_ now: Bool, launch: Bool) -> String {
        now == launch ? "" : t(" Changes when Melon restarts.")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            if telemetry.available || diagnostics.canSend {
                DialogSection(title: t("Help improve Melon"), footer: t("Statistics say which features are used, never the pages you visit, what you search, your tabs, files or passwords. Crash reports say what crashed and your Melon and system versions.")) {
                    DialogCard {
                        if telemetry.available {
                            DialogRow(icon: "chart.bar.xaxis", title: t("Share anonymous usage statistics"),
                                      detail: t("Counts like how many Spaces you use and which settings you change, with a random id that isn't your account.")) {
                                Toggle("", isOn: $telemetry.enabled).labelsHidden().toggleStyle(.switch).controlSize(.small)
                            }
                        }
                        if diagnostics.canSend {
                            DialogRow(icon: "ladybug", title: t("Send crash and error reports automatically")) {
                                Toggle("", isOn: $diagnostics.autoSend).labelsHidden().toggleStyle(.switch).controlSize(.small)
                            }
                            DialogRow(icon: "exclamationmark.bubble", title: t("Report a problem"), detail: t("Tell us what went wrong, with a screenshot if you like.")) {
                                Button(t("Report…")) { FeedbackWindowController.present(kind: .bug) }.buttonStyle(SoftButton(prominent: false))
                            }
                        }
                    }
                }
            }
            DialogSection(title: t("Ads and trackers"), footer: t("Requests to known ad and tracker domains are blocked when a page loads them from another site. If a site breaks, turn blocking off for it in the page's controls menu.")) {
                DialogCard {
                    DialogRow(icon: "shield.lefthalf.filled", title: t("Block ads and trackers"), reset: { prefs.blockAds = true }) {
                        Toggle("", isOn: $prefs.blockAds).labelsHidden().toggleStyle(.switch).controlSize(.small)
                    }
                }
            }
            DialogSection(title: t("Safe Browsing"), footer: GoogleServices.safeBrowsingKey == nil
                          ? t("Melon's list of known malware and phishing sites is kept on this Mac and updated daily. The sites you visit are never sent anywhere to be checked.")
                          : t("Melon's list of known malware and phishing sites is kept on this Mac and updated daily. Google Safe Browsing keeps Google's lists on this Mac too: when a site matches one, only a short piece of the site's hash goes to Google to confirm it, never its address.")) {
                DialogCard {
                    DialogRow(icon: "exclamationmark.shield", title: t("Block dangerous sites with Melon's list"),
                              reset: { prefs.localSafeBrowsing = true }) {
                        toggle($prefs.localSafeBrowsing)
                    }
                    if GoogleServices.safeBrowsingKey != nil {
                        DialogRow(icon: "checkmark.shield", title: t("Also check sites with Google Safe Browsing"),
                                  reset: { prefs.googleSafeBrowsing = false }) {
                            toggle($prefs.googleSafeBrowsing)
                        }
                    }
                }
            }
            DialogSection(title: t("Google services"), footer: t("Each of these sends something to Google or runs Google's code. Melon works without them. Usage statistics, when you share them, stay with Melon Cloud as anonymous daily counts.")) {
                DialogCard {
                    DialogRow(icon: "character.bubble", title: t("Translate pages with Google Translate"),
                              detail: t("A page's text goes to Google when you translate it."), reset: { prefs.googleTranslate = false }) {
                        toggle($prefs.googleTranslate)
                    }
                    DialogRow(icon: "text.bubble", title: t("Offer to translate pages in other languages"),
                              reset: { prefs.offerTranslation = true }) {
                        toggle($prefs.offerTranslation).disabled(!prefs.googleTranslate)
                    }
                    DialogRow(icon: "app.dashed", title: t("Site icons from Google"),
                              detail: t("When a site has no icon of its own, ask Google's favicon service. Google sees the site's name."),
                              reset: { prefs.googleFavicons = false }) {
                        toggle($prefs.googleFavicons)
                    }
                    DialogRow(icon: "puzzlepiece.extension", title: t("Extension updates from the Chrome Web Store"),
                              detail: t("Every few hours, asks Google for newer versions of your extensions. Off keeps the versions you have."),
                              reset: { prefs.extensionUpdates = true }) {
                        toggle($prefs.extensionUpdates)
                    }
                    DialogRow(icon: "tv.and.mediabox", title: t("Cast to TVs and speakers"),
                              detail: t("Chromecast and other Google Cast devices on your network.") + restartNote(prefs.castEnabled, launch: launchCast),
                              reset: { prefs.castEnabled = true }) {
                        toggle($prefs.castEnabled)
                    }
                    DialogRow(icon: "play.rectangle", title: t("Play protected video (Widevine)"),
                              detail: t("Google's DRM module, taken from Google Chrome on this Mac, plays Netflix, Disney+ and Spotify.") + restartNote(prefs.widevine, launch: launchWidevine),
                              reset: { prefs.widevine = true }) {
                        toggle($prefs.widevine)
                    }
                }
            }
            DialogSection(title: t("Browsing data")) {
                DialogCard {
                    pageRow(t("Clear browsing data"), "trash", "chrome://settings/clearBrowserData")
                    pageRow(t("Passwords"), "key", "chrome://password-manager")
                    pageRow(t("Site settings and permissions"), "lock.shield", "chrome://settings/content")
                }
            }
            DialogSection(title: t("Legal")) {
                DialogCard {
                    linkRow(t("Privacy Policy"), "doc.text", "https://melon.surf/privacy")
                    linkRow(t("Terms of Service"), "doc.plaintext", "https://melon.surf/terms")
                }
            }
            DialogSection(title: t("Logs")) {
                DialogCard {
                    DialogRow(icon: "folder", title: t("Melon's logs"), detail: t("Kept on this device.")) {
                        Button(t("Show in Finder")) { diagnostics.revealLogs() }.buttonStyle(SoftButton(prominent: false))
                    }
                }
            }
        }
    }
}

private struct ImportPane: View {
    @StateObject private var vm = ImportViewModel(context: "settings")

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(t("Bring your open tabs, bookmarks, history, passwords, extensions and Arc Spaces into Melon. Importing again only adds what's new."))
                .font(.system(size: 12)).foregroundStyle(DialogTheme.secondary).fixedSize(horizontal: false, vertical: true)
            ImportPanel(vm: vm)
            if vm.phase == .choosing, !vm.browsers.isEmpty {
                HStack {
                    Spacer()
                    Button { vm.run() } label: { Text(t("Import")).frame(minWidth: 80) }
                        .buttonStyle(SoftButton(prominent: true)).disabled(!vm.canImport)
                }
            }
        }
    }
}

private struct ConnectionsPane: View {
    let close: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            DialogSection(title: t("Remote work"), footer: t("Run Spaces on your servers over SSH, pair devices with this Mac and approve who can use it.")) {
                DialogCard {
                    DialogRow(icon: "server.rack", title: t("Remote servers & authorized devices")) {
                        Button(t("Open…")) { close(); ConnectionsWindowController.shared.present() }.buttonStyle(SoftButton(prominent: false))
                    }
                    DialogRow(icon: "lock.shield", title: t("Prepare this Mac for remote access"),
                              detail: t("Allow the folders and permissions macOS would otherwise ask about here while you're away.")) {
                        Button(t("Review…")) { SettingsDialog.select(.remoteAccess) }
                            .buttonStyle(SoftButton(prominent: false))
                    }
                }
            }
        }
    }
}

private struct AboutPane: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            HStack(spacing: 16) {
                Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 64, height: 64)
                    .shadow(color: .black.opacity(0.35), radius: 10, y: 4)
                VStack(alignment: .leading, spacing: 3) {
                    Text("Melon").font(.system(size: 22, weight: .bold)).foregroundStyle(DialogTheme.text)
                    Text(CloudConfig.versionLine + (CloudConfig.updateChannel == "dev" ? t(" · dev channel") : ""))
                        .font(.system(size: 12)).foregroundStyle(DialogTheme.label)
                }
            }
            if Updater.isAvailable {
                DialogSection(title: t("Updates")) { UpdatesCard() }
            }
            DialogSection(title: t("Links")) {
                DialogCard {
                    linkRow("melon.surf", "globe", "https://melon.surf")
                    linkRow(t("Source code on GitHub"), "chevron.left.forwardslash.chevron.right", "https://github.com/ybouane/melon")
                    linkRow(t("@ybouane on X"), "at", "https://x.com/ybouane")
                    linkRow(t("Privacy Policy"), "doc.text", "https://melon.surf/privacy")
                    linkRow(t("Terms of Service"), "doc.plaintext", "https://melon.surf/terms")
                }
            }
        }
    }
}

private struct AdvancedPane: View {
    let close: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            DialogSection(title: "Chromium", footer: t("These open the full Chromium settings. The sections Melon owns are hidden there, so settings never disagree about who's in charge.")) {
                DialogCard {
                    pageRow(t("Advanced settings"), "gearshape.2", "chrome://settings", close: close)
                    pageRow(t("Extensions"), "puzzlepiece.extension", "chrome://extensions", close: close)
                    pageRow(t("Experimental features"), "flag", "chrome://flags", close: close)
                }
            }
        }
    }
}

// MARK: - Rows that open something

/// A row that opens a chrome:// page as a tab in the browser window.
@MainActor private func pageRow(_ title: String, _ icon: String, _ url: String, close: (() -> Void)? = nil) -> some View {
    Button {
        guard let u = URL(string: url),
              let mwc = NSApp.windows.compactMap({ $0.windowController as? MainWindowController }).first(where: { !$0.isPrivate }) else { return }
        close?() ?? SettingsDialog.close()
        mwc.window?.makeKeyAndOrderFront(nil)
        mwc.browser.newTab(url: u)
    } label: {
        DialogRow(icon: icon, title: title) {
            Image(systemName: "arrow.up.right").font(.system(size: 10, weight: .semibold)).foregroundStyle(DialogTheme.label)
        }
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
}

/// A row that opens a web page in a new tab.
@MainActor private func linkRow(_ title: String, _ icon: String, _ url: String) -> some View {
    pageRow(title, icon, url)
}
