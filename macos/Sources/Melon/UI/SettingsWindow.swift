import AppKit
import SwiftUI

/// How the browser chrome (the frame behind the sidebar + around the cards) is rendered. A BROWSER-WIDE
/// choice (not per-Space) — each Space's color tints whichever mode is active.
enum AppearanceMode: String, CaseIterable, Identifiable {
    case noise      // an opaque flat space-color frame with film grain
    case gradient   // an opaque lit gradient derived from the space color, with grain (Arc)
    case aurora     // the same gradient, translucent over a desktop blur
    case glass      // a clear blurred window, lightly tinted by the color (Zen)
    case midnight   // near-black, with only a faint glow of the space color
    case paper      // a light, pastel frame with dark text
    var id: String { rawValue }
    var title: String {
        switch self {
        case .noise: return "Flat"
        case .gradient: return "Gradient"
        case .aurora: return "Aurora"
        case .glass: return "Glass"
        case .midnight: return "Midnight"
        case .paper: return "Paper"
        }
    }
    /// Whether the window is see-through (needs a blur, a non-opaque window, and falls back under Reduce Transparency).
    var isTranslucent: Bool { self == .aurora || self == .glass }
}

extension Notification.Name {
    /// Posted when an appearance pref (mode / noise amount / frost) changes, so the window re-applies it.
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
    /// Hours before an untouched tab is archived (0 = never). Pinned and folder tabs are exempt.
    @Published var autoArchiveHours: Int { didSet { d.set(autoArchiveHours, forKey: "autoArchiveHours") } }

    /// Browser-wide chrome appearance + the per-mode intensity (0…1). `noiseAmount` drives the grain
    /// strength; `glassFrost` drives how much the space color tints (frosts) the glass.
    @Published var appearanceMode: AppearanceMode { didSet { d.set(appearanceMode.rawValue, forKey: "appearanceMode"); notifyAppearance() } }
    @Published var noiseAmount: Double { didSet { d.set(noiseAmount, forKey: "noiseAmount"); notifyAppearance() } }
    @Published var glassFrost: Double { didSet { d.set(glassFrost, forKey: "glassFrost"); notifyAppearance() } }
    @Published var addressPlacement: AddressPlacement { didSet { d.set(addressPlacement.rawValue, forKey: "addressPlacement"); notifyAppearance() } }
    @Published var tabPillStyle: TabPillStyle { didSet { d.set(tabPillStyle.rawValue, forKey: "tabPillStyle"); notifyAppearance() } }
    @Published var spaceSwitcherStyle: SpaceSwitcherStyle { didSet { d.set(spaceSwitcherStyle.rawValue, forKey: "spaceSwitcherStyle"); notifyAppearance() } }
    @Published var cardInset: Double { didSet { d.set(cardInset, forKey: "cardInset"); notifyAppearance() } }
    @Published var cardRadius: Double { didSet { d.set(cardRadius, forKey: "cardRadius"); notifyAppearance() } }
    @Published var tabDensity: TabDensity { didSet { d.set(tabDensity.rawValue, forKey: "tabDensity"); notifyAppearance() } }
    @Published var toolTheme: ToolTheme { didSet { d.set(toolTheme.rawValue, forKey: "toolTheme"); notifyAppearance() } }

    private init() {
        searchEngine = d.string(forKey: "searchEngine") ?? "Google"
        homepage = d.string(forKey: "homepage") ?? "melon://start"
        autoArchiveHours = d.object(forKey: "autoArchiveHours") as? Int ?? 12
        // MELON_UI_<key> overrides the stored value for one run, so tests never write to the user's real defaults domain.
        let d = self.d
        func stored(_ key: String) -> String? { ProcessInfo.processInfo.environment["MELON_UI_" + key] ?? d.string(forKey: key) }
        func amount(_ key: String) -> Double? {
            ProcessInfo.processInfo.environment["MELON_UI_" + key].flatMap(Double.init) ?? (d.object(forKey: key) as? Double)
        }
        appearanceMode = AppearanceMode(rawValue: stored("appearanceMode") ?? "") ?? .noise
        noiseAmount = amount("noiseAmount") ?? 0.5
        glassFrost = amount("glassFrost") ?? 0.5
        addressPlacement = AddressPlacement(rawValue: stored("addressPlacement") ?? "") ?? .top
        tabPillStyle = TabPillStyle(rawValue: stored("tabPillStyle") ?? "") ?? .soft
        spaceSwitcherStyle = SpaceSwitcherStyle(rawValue: stored("spaceSwitcherStyle") ?? "") ?? .tiles
        cardInset = amount("cardInset") ?? 8
        cardRadius = amount("cardRadius") ?? 11
        tabDensity = TabDensity(rawValue: stored("tabDensity") ?? "") ?? .regular
        toolTheme = ToolTheme(rawValue: stored("toolTheme") ?? "") ?? .match
        syncLook()
    }

    private func syncLook() {
        Theme.look.mode = effectiveAppearanceMode
        Theme.look.address = addressPlacement
        Theme.look.pill = tabPillStyle
        Theme.look.switcher = spaceSwitcherStyle
        Theme.look.cardInset = CGFloat(cardInset)
        Theme.look.cardRadius = CGFloat(cardRadius)
        Theme.look.density = tabDensity
    }

    /// What the mini apps should render as right now.
    var resolvedToolTheme: String {
        switch toolTheme {
        case .dark: return "dark"
        case .light: return "light"
        case .match: return Theme.look.mode == .paper ? "light" : "dark"
        }
    }

    /// Puts every appearance choice back to how Melon ships. Search and homepage aren't appearance, so they stay.
    func resetAppearance() {
        appearanceMode = .noise; noiseAmount = 0.5; glassFrost = 0.5
        addressPlacement = .top; tabPillStyle = .soft; spaceSwitcherStyle = .tiles
        cardInset = 8; cardRadius = 11; tabDensity = .regular; toolTheme = .match
    }

    private func notifyAppearance() { syncLook(); NotificationCenter.default.post(name: .melonAppearanceChanged, object: nil) }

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
            Section("Search") {
                Picker("Search engine", selection: $prefs.searchEngine) {
                    Text("Google").tag("Google"); Text("Bing").tag("Bing")
                    Text("DuckDuckGo").tag("DuckDuckGo"); Text("Brave").tag("Brave")
                }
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
            Section("Background") {
                // Pick the browser-wide chrome texture with a live preview of each (like the macOS
                // appearance picker) — not a plain menu.
                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 10), count: 3), spacing: 12) {
                    ForEach(AppearanceMode.allCases) { m in
                        AppearancePreviewCard(mode: m, selected: prefs.appearanceMode == m)
                            .onTapGesture { Motion.with(.easeOut(duration: 0.15)) { prefs.appearanceMode = m } }
                            .a11yButton("\(m.title) appearance", value: prefs.appearanceMode == m ? "Selected" : nil,
                                        hint: m.isTranslucent && A11y.reduceTransparency
                                            ? "Reduce Transparency is on, so this is shown as opaque" : nil,
                                        selected: prefs.appearanceMode == m,
                                        activate: { prefs.appearanceMode = m })
                            .a11yKeyboard(cornerRadius: 10, activate: { prefs.appearanceMode = m })
                    }
                }
                .padding(.vertical, 4)
                intensityRow("Grain", "circle.grid.cross", value: $prefs.noiseAmount)
                if prefs.appearanceMode.isTranslucent {
                    intensityRow("Tint", "drop.halffull", value: $prefs.glassFrost)
                }
                note("paintpalette", "This is the default for every Space. To give a Space its own background or a second gradient color, right-click it in the sidebar and choose Edit Space.")
            }
            Section("Layout") {
                segmented("Address bar", $prefs.addressPlacement) { $0.title }
                if prefs.addressPlacement == .sidebar {
                    note("sidebar.left", "The field follows the focused pane. In a split, each pane keeps a small label, and a mini map in the field shows which pane it means. Tools show their name and project; clicking opens a new search instead of replacing the tool.")
                }
                segmented("Active tab", $prefs.tabPillStyle) { $0.title }
                segmented("Tab rows", $prefs.tabDensity) { $0.title }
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

    private func intensityRow(_ title: String, _ icon: String, value: Binding<Double>) -> some View {
        HStack(spacing: 10) {
            Label(title, systemImage: icon).frame(width: 90, alignment: .leading)
            Image(systemName: "minus").font(.system(size: 9)).foregroundStyle(.tertiary)
            Slider(value: value, in: 0...1).accessibilityLabel(title).accessibilityValue("\(Int((value.wrappedValue * 100).rounded())) percent")
            Image(systemName: "plus").font(.system(size: 9)).foregroundStyle(.tertiary)
            Text("\(Int((value.wrappedValue * 100).rounded()))%")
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

/// A live preview tile of an appearance mode — a tiny browser window (colored frame + sidebar rows + a page
/// card) rendered with that mode's actual texture, so the choice reads at a glance (macOS-settings style).
private struct AppearancePreviewCard: View {
    let mode: AppearanceMode
    let selected: Bool
    /// A representative Space color for the preview (real windows use the active Space's own color).
    private let sample = Color(hex: 0x3E9B8F)
    private var rowInk: Color { mode == .paper ? .black.opacity(0.45) : .white.opacity(0.55) }

    var body: some View {
        VStack(spacing: 7) {
            ZStack {
                texture
                miniWindow
            }
            .frame(height: 82)
            .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous)
                .strokeBorder(selected ? Color.accentColor : Color.primary.opacity(0.14),
                              lineWidth: selected ? 2.5 : 1))
            .shadow(color: .black.opacity(selected ? 0.18 : 0), radius: 6, y: 2)
            HStack(spacing: 5) {
                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                    .font(.system(size: 12)).foregroundStyle(selected ? Color.accentColor : .secondary)
                Text(mode.title).font(.system(size: 12.5, weight: selected ? .semibold : .regular))
            }
        }
        .contentShape(Rectangle())
    }

    /// The frame texture itself, drawn by the same code as the real window.
    @ViewBuilder private var texture: some View {
        let hex = "3E9B8F"
        switch mode {
        case .noise:
            Color(nsColor: Theme.nsFrame(hex))
        case .gradient, .midnight, .paper:
            if let img = Theme.meshImage(hex, mode: mode) { Image(decorative: img, scale: 1).resizable() }
        case .aurora, .glass:
            ZStack {
                // Something colorful behind so the material has a "desktop" to blur.
                LinearGradient(colors: [.orange, .pink, .purple, .blue], startPoint: .topLeading, endPoint: .bottomTrailing)
                Rectangle().fill(.ultraThinMaterial)
                if mode == .aurora, let img = Theme.meshImage(hex, mode: .gradient) {
                    Image(decorative: img, scale: 1).resizable().opacity(0.6)
                } else { sample.opacity(0.22) }
            }
        }
    }

    /// A tiny window mock over the texture: sidebar rows on the left + a solid page card — so the tile reads
    /// as "the browser chrome", not an abstract swatch.
    private var miniWindow: some View {
        HStack(spacing: 5) {
            VStack(alignment: .leading, spacing: 4) {
                ForEach(0..<3, id: \.self) { _ in
                    Capsule().fill(rowInk).frame(width: 24, height: 4)
                }
                Spacer()
            }
            .padding(.vertical, 9)
            .frame(width: 36)
            RoundedRectangle(cornerRadius: 6, style: .continuous).fill(Color(white: 0.97))
                .padding(.vertical, 8).padding(.trailing, 8)
        }
        .padding(.leading, 8)
    }
}
