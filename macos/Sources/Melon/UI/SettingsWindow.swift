import AppKit
import SwiftUI

extension Notification.Name {
    /// Posted when an appearance pref (the default background or a layout choice) changes, so the window re-applies it.
    static let melonAppearanceChanged = Notification.Name("melonAppearanceChanged")
    /// Posted when something that affects pane geometry changes (card size, address placement, sidebar shown/hidden).
    static let melonChromeLayoutChanged = Notification.Name("melonChromeLayoutChanged")
}

/// Lightweight preferences (PLAN.md §6B configurable). Persists to UserDefaults; read by the
/// command bar / new-tab routing. Minimal but real — not a placeholder.
@MainActor
final class Prefs: ObservableObject {
    static let shared = Prefs()
    private let d = UserDefaults.standard

    @Published var searchEngine: String { didSet { d.set(searchEngine, forKey: "searchEngine") } }
    @Published var homepage: String { didSet { d.set(homepage, forKey: "homepage") } }
    /// The AI chat the omnibar asks longer questions (4+ words, or ending in "?"). "Off" keeps every query a search.
    @Published var askProvider: String { didSet { d.set(askProvider, forKey: "askProvider") } }
    /// Hours before an untouched tab is archived (0 = never). Pinned and folder tabs are exempt.
    @Published var autoArchiveHours: Int { didSet { d.set(autoArchiveHours, forKey: "autoArchiveHours") } }

    /// The background a Space wears until it is given its own, and the starting point for new Spaces.
    @Published var background: SpaceBackground { didSet { d.set(background.raw, forKey: "background"); notifyAppearance() } }
    @Published var addressPlacement: AddressPlacement { didSet { d.set(addressPlacement.rawValue, forKey: "addressPlacement"); notifyAppearance() } }
    @Published var tabPillStyle: TabPillStyle { didSet { d.set(tabPillStyle.rawValue, forKey: "tabPillStyle"); notifyAppearance() } }
    @Published var spaceSwitcherStyle: SpaceSwitcherStyle { didSet { d.set(spaceSwitcherStyle.rawValue, forKey: "spaceSwitcherStyle"); notifyAppearance() } }
    @Published var cardInset: Double { didSet { d.set(cardInset, forKey: "cardInset"); notifyAppearance() } }
    @Published var cardRadius: Double { didSet { d.set(cardRadius, forKey: "cardRadius"); notifyAppearance() } }
    @Published var tabDensity: TabDensity { didSet { d.set(tabDensity.rawValue, forKey: "tabDensity"); notifyAppearance() } }
    @Published var toolTheme: ToolTheme { didSet { d.set(toolTheme.rawValue, forKey: "toolTheme"); notifyAppearance() } }
    @Published var splitTabStyle: SplitTabStyle { didSet { d.set(splitTabStyle.rawValue, forKey: "splitTabStyle"); notifyAppearance() } }

    private init() {
        searchEngine = d.string(forKey: "searchEngine") ?? "Google"
        homepage = d.string(forKey: "homepage") ?? "melon://start"
        askProvider = ProcessInfo.processInfo.environment["MELON_UI_askProvider"] ?? d.string(forKey: "askProvider") ?? "ChatGPT"
        autoArchiveHours = d.object(forKey: "autoArchiveHours") as? Int ?? 12
        // MELON_UI_<key> overrides the stored value for one run, so tests never write to the user's real defaults domain.
        let d = self.d
        func stored(_ key: String) -> String? { ProcessInfo.processInfo.environment["MELON_UI_" + key] ?? d.string(forKey: key) }
        func amount(_ key: String) -> Double? {
            ProcessInfo.processInfo.environment["MELON_UI_" + key].flatMap(Double.init) ?? (d.object(forKey: key) as? Double)
        }
        // Older versions stored a mode and two browser-wide amounts; they carry over into the default background.
        var bg = SpaceBackground(raw: stored("background")) ?? SpaceBackground(raw: stored("appearanceMode")) ?? SpaceBackground()
        if stored("background") == nil {
            bg.noise = amount("noiseAmount") ?? bg.noise
            bg.seeThrough = amount("glassFrost").map { 1 - $0 } ?? bg.seeThrough
        }
        background = bg
        addressPlacement = AddressPlacement(rawValue: stored("addressPlacement") ?? "") ?? .top
        tabPillStyle = TabPillStyle(rawValue: stored("tabPillStyle") ?? "") ?? .soft
        spaceSwitcherStyle = SpaceSwitcherStyle(rawValue: stored("spaceSwitcherStyle") ?? "") ?? .tiles
        cardInset = amount("cardInset") ?? 8
        cardRadius = amount("cardRadius") ?? 11
        tabDensity = TabDensity(rawValue: stored("tabDensity") ?? "") ?? .regular
        toolTheme = ToolTheme(rawValue: stored("toolTheme") ?? "") ?? .match
        splitTabStyle = SplitTabStyle(rawValue: stored("splitTabStyle") ?? "") ?? .hybrid
        syncLook()
    }

    private func syncLook() {
        Theme.look.background = effective(background)
        Theme.look.address = addressPlacement
        Theme.look.pill = tabPillStyle
        Theme.look.switcher = spaceSwitcherStyle
        Theme.look.cardInset = CGFloat(cardInset)
        Theme.look.cardRadius = CGFloat(cardRadius)
        Theme.look.density = tabDensity
        Theme.look.splitTabs = splitTabStyle
    }

    /// What the mini apps should render as right now.
    var resolvedToolTheme: String {
        switch toolTheme {
        case .dark: return "dark"
        case .light: return "light"
        case .match: return Theme.look.background.isLight ? "light" : "dark"
        }
    }

    /// Puts every appearance choice back to how Melon ships. Search and homepage aren't appearance, so they stay.
    func resetAppearance() {
        background = SpaceBackground()
        addressPlacement = .top; tabPillStyle = .soft; spaceSwitcherStyle = .tiles
        cardInset = 8; cardRadius = 11; tabDensity = .regular; toolTheme = .match
        splitTabStyle = .hybrid
    }

    private func notifyAppearance() { syncLook(); NotificationCenter.default.post(name: .melonAppearanceChanged, object: nil) }

    /// The chat page that asks `q` right away, for the chosen provider (nil when asking is off).
    func askURL(_ q: String) -> URL? {
        var allowed = CharacterSet.urlQueryAllowed
        allowed.remove(charactersIn: "&+=?#")
        let enc = q.addingPercentEncoding(withAllowedCharacters: allowed) ?? q
        switch askProvider {
        case "Claude": return URL(string: "https://claude.ai/new?q=\(enc)")
        case "Perplexity": return URL(string: "https://www.perplexity.ai/search?q=\(enc)")
        case "ChatGPT": return URL(string: "https://chatgpt.com/?q=\(enc)")
        default: return nil
        }
    }

    /// Whether an omnibar query reads as a question for the AI rather than a search: four or more words, or a
    /// question mark at the end. One to three words stay a web search.
    static func isQuestion(_ q: String) -> Bool {
        let t = q.trimmingCharacters(in: .whitespacesAndNewlines)
        let words = t.split(whereSeparator: { $0.isWhitespace }).count
        return words >= 4 || (t.hasSuffix("?") && t.count > 1)
    }

    /// Build a search URL for the chosen engine.
    func searchURL(_ q: String) -> URL {
        let enc = q.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? q
        switch searchEngine {
        case "Bing": return URL(string: "https://www.bing.com/search?q=\(enc)")!
        case "DuckDuckGo": return URL(string: "https://duckduckgo.com/?q=\(enc)")!
        case "Brave": return URL(string: "https://search.brave.com/search?q=\(enc)")!
        default: return URL(string: "https://www.google.com/search?q=\(enc)")!
        }
    }
}

@MainActor
final class SettingsWindowController: NSWindowController {
    convenience init() {
        let win = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 560, height: 720),
                           styleMask: [.titled, .closable], backing: .buffered, defer: false)
        win.title = "Settings"; win.center()
        win.contentView = NSHostingView(rootView: SettingsView())
        self.init(window: win)
    }
}

/// The Melon "basic" settings (Arc model): the few things Melon owns — search engine, homepage, appearance
/// — plus a launchpad into the full Chromium settings/flags for everything advanced. The Chromium sections
/// Melon owns (Search engine, Appearance, On startup, Google/Sync) are hidden in chrome://settings so the
/// two never disagree about who's in charge.
private struct SettingsView: View {
    @ObservedObject var prefs = Prefs.shared

    var body: some View {
        Form {
            AccountSection()
            if Updater.isAvailable { UpdatesSection() }
            Section("Search") {
                Picker("Search engine", selection: $prefs.searchEngine) {
                    Text("Google").tag("Google"); Text("Bing").tag("Bing")
                    Text("DuckDuckGo").tag("DuckDuckGo"); Text("Brave").tag("Brave")
                }
                Picker("Ask questions with", selection: $prefs.askProvider) {
                    Text("ChatGPT").tag("ChatGPT"); Text("Claude").tag("Claude"); Text("Perplexity").tag("Perplexity")
                    Divider()
                    Text("Off (always search)").tag("Off")
                }
                Text("Type four or more words, or end with a question mark, and Return asks it in a small Quick Ask window. Shorter queries search the web.")
                    .font(.caption).foregroundStyle(.secondary)
            }
            Section("General") {
                TextField("Homepage", text: $prefs.homepage)
            }
            Section("Tabs") {
                Picker("Archive tabs after", selection: $prefs.autoArchiveHours) {
                    Text("12 hours").tag(12); Text("24 hours").tag(24); Text("7 days").tag(168)
                    Text("30 days").tag(720); Text("Never").tag(0)
                }
                Text("Pinned tabs and tabs in folders are never archived. Find archived tabs with the clock at the bottom of the sidebar.")
                    .font(.caption).foregroundStyle(.secondary)
            }
            Section("Style") {
                BackgroundControls(background: $prefs.background, hex: "3E9B8F")
                note("paintpalette", "This is the background for Spaces that don't have their own. To give a Space its own background or color, right-click it in the sidebar and choose Edit Space.")
            }
            Section("Layout") {
                segmented("Address bar", $prefs.addressPlacement) { $0.title }
                if prefs.addressPlacement == .sidebar {
                    note("sidebar.left", "The field follows the focused pane. In a split, each pane keeps a small label, and a mini map in the field shows which pane it means. Tools show their name and project; clicking opens a new search instead of replacing the tool.")
                }
                segmented("Active tab", $prefs.tabPillStyle) { $0.title }
                segmented("Tab rows", $prefs.tabDensity) { $0.title }
                SplitTabStylePicker(style: $prefs.splitTabStyle, hex: "3E9B8F", background: prefs.background)
                segmented("Space switcher", $prefs.spaceSwitcherStyle) { $0.title }
                pointsRow("Page margin", "rectangle.inset.filled", value: $prefs.cardInset, range: 3...18)
                pointsRow("Page corners", "app", value: $prefs.cardRadius, range: 0...22)
            }
            Section("Mini apps") {
                segmented("Theme", $prefs.toolTheme) { $0.title }
                Button("Reset Appearance to Defaults") { prefs.resetAppearance() }
            }
            Section("Connections") {
                Button { ConnectionsWindowController.shared.present() } label: {
                    HStack {
                        Label("Remote environments, devices & Melon Connect…", systemImage: "network")
                        Spacer()
                        Image(systemName: "arrow.up.right").font(.system(size: 10)).foregroundStyle(.tertiary)
                    }.contentShape(Rectangle())
                }.buttonStyle(.plain)
            }
            Section("Import") {
                Button { ImportSheetController.shared.present() } label: {
                    HStack {
                        Label("Import bookmarks, history & passwords from another browser…", systemImage: "square.and.arrow.down")
                        Spacer()
                    }.contentShape(Rectangle())
                }.buttonStyle(.plain)
            }
            DiagnosticsSection()
            Section("Advanced") {
                pageButton("Advanced Settings", "gearshape.2", "chrome://settings")
                pageButton("Experimental Features", "flag", "chrome://flags")
                pageButton("Extensions", "puzzlepiece.extension", "chrome://extensions")
                pageButton("Passwords", "key", "chrome://password-manager")
                pageButton("Clear Browsing Data", "trash", "chrome://settings/clearBrowserData")
            }
            Section {
                Text("Advanced opens the full Chromium settings. The sections Melon owns above are hidden "
                   + "there, so settings never disagree about who's in charge.")
                    .font(.system(size: 11)).foregroundStyle(.secondary)
            }
        }
        .formStyle(.grouped)
        .frame(width: 560, height: 720)
    }

    private func segmented<T: Hashable & Identifiable & CaseIterable>(_ title: String, _ value: Binding<T>, label: @escaping (T) -> String) -> some View where T.AllCases: RandomAccessCollection {
        Picker(title, selection: value) {
            ForEach(T.allCases) { Text(label($0)).tag($0) }
        }
        .pickerStyle(.segmented)
    }

    private func note(_ icon: String, _ text: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: icon).foregroundStyle(.secondary).frame(width: 16)
            Text(text).font(.system(size: 11)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
    }

    private func pointsRow(_ title: String, _ icon: String, value: Binding<Double>, range: ClosedRange<Double>) -> some View {
        HStack(spacing: 10) {
            Label(title, systemImage: icon).frame(width: 118, alignment: .leading)
            Slider(value: value, in: range, step: 1).accessibilityLabel(title).accessibilityValue("\(Int(value.wrappedValue)) points")
            Text("\(Int(value.wrappedValue)) pt")
                .font(.system(size: 11, design: .monospaced)).foregroundStyle(.secondary).frame(width: 38, alignment: .trailing)
        }
    }

    private func pageButton(_ title: String, _ icon: String, _ url: String) -> some View {
        Button { openPage(url) } label: {
            HStack {
                Label(title, systemImage: icon)
                Spacer()
                Image(systemName: "arrow.up.right").font(.system(size: 10)).foregroundStyle(.tertiary)
            }.contentShape(Rectangle())
        }.buttonStyle(.plain)
    }

    /// Open a chrome:// / melon:// page as a tab in the main browser window (and bring it to front).
    private func openPage(_ urlString: String) {
        guard let url = URL(string: urlString),
              let mwc = NSApp.windows.compactMap({ $0.windowController as? MainWindowController }).first(where: { !$0.isPrivate })
        else { return }
        mwc.window?.makeKeyAndOrderFront(nil)
        mwc.browser.newTab(url: url)
    }
}

/// Settings ▸ Diagnostics: automatic crash reports and the way to file one (official builds), and the logs (every build).
private struct DiagnosticsSection: View {
    @ObservedObject var diagnostics = Diagnostics.shared

    var body: some View {
        Section("Diagnostics") {
            if diagnostics.canSend {
                Toggle("Send crash and error reports automatically", isOn: $diagnostics.autoSend)
                Text("A report says what crashed, in which part of Melon, and your Melon and system versions. It never includes the pages you visit, your tabs, your files or your passwords.")
                    .font(.caption).foregroundStyle(.secondary)
                Button("Report a Problem…") { FeedbackWindowController.present(kind: .bug) }
            }
            Button("Show Logs in Finder") { diagnostics.revealLogs() }
        }
    }
}
