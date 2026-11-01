import AppKit
import SwiftUI

/// How the browser chrome (the frame behind the sidebar + around the cards) is rendered. A BROWSER-WIDE
/// choice (not per-Space) — each Space's color tints whichever mode is active.
enum AppearanceMode: String, CaseIterable, Identifiable {
    case noise   // an opaque space-color frame with a subtle film grain (the original Arc look)
    case glass   // a translucent, blurred "liquid glass" window (NSVisualEffectView) tinted by the color
    var id: String { rawValue }
    var title: String { self == .noise ? "Noise" : "Glass" }
}

extension Notification.Name {
    /// Posted when an appearance pref (mode / noise amount / frost) changes, so the window re-applies it.
    static let melonAppearanceChanged = Notification.Name("melonAppearanceChanged")
}

/// Lightweight preferences (PLAN.md §6B configurable). Persists to UserDefaults; read by the
/// command bar / new-tab routing. Minimal but real — not a placeholder.
@MainActor
final class Prefs: ObservableObject {
    static let shared = Prefs()
    private let d = UserDefaults.standard

    @Published var searchEngine: String { didSet { d.set(searchEngine, forKey: "searchEngine") } }
    @Published var homepage: String { didSet { d.set(homepage, forKey: "homepage") } }

    /// Browser-wide chrome appearance + the per-mode intensity (0…1). `noiseAmount` drives the grain
    /// strength; `glassFrost` drives how much the space color tints (frosts) the glass.
    @Published var appearanceMode: AppearanceMode { didSet { d.set(appearanceMode.rawValue, forKey: "appearanceMode"); notifyAppearance() } }
    @Published var noiseAmount: Double { didSet { d.set(noiseAmount, forKey: "noiseAmount"); notifyAppearance() } }
    @Published var glassFrost: Double { didSet { d.set(glassFrost, forKey: "glassFrost"); notifyAppearance() } }

    private init() {
        searchEngine = d.string(forKey: "searchEngine") ?? "Google"
        homepage = d.string(forKey: "homepage") ?? "melon://start"
        appearanceMode = AppearanceMode(rawValue: d.string(forKey: "appearanceMode") ?? "") ?? .noise
        noiseAmount = d.object(forKey: "noiseAmount") as? Double ?? 0.5
        glassFrost = d.object(forKey: "glassFrost") as? Double ?? 0.5
    }

    private func notifyAppearance() { NotificationCenter.default.post(name: .melonAppearanceChanged, object: nil) }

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
        let win = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 480, height: 540),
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
            Section("Search") {
                Picker("Search engine", selection: $prefs.searchEngine) {
                    Text("Google").tag("Google"); Text("Bing").tag("Bing")
                    Text("DuckDuckGo").tag("DuckDuckGo"); Text("Brave").tag("Brave")
                }
            }
            Section("General") {
                TextField("Homepage", text: $prefs.homepage)
            }
            Section("Appearance") {
                // Pick the browser-wide chrome texture with a live preview of each (like the macOS
                // appearance picker) — not a plain menu.
                HStack(spacing: 16) {
                    ForEach(AppearanceMode.allCases) { m in
                        AppearancePreviewCard(mode: m, selected: prefs.appearanceMode == m)
                            .onTapGesture { Motion.with(.easeOut(duration: 0.15)) { prefs.appearanceMode = m } }
                            .a11yButton("\(m.title) appearance", value: prefs.appearanceMode == m ? "Selected" : nil,
                                        hint: m == .glass && A11y.reduceTransparency
                                            ? "Reduce Transparency is on, so Glass is shown as opaque" : nil,
                                        selected: prefs.appearanceMode == m,
                                        activate: { prefs.appearanceMode = m })
                            .a11yKeyboard(cornerRadius: 10, activate: { prefs.appearanceMode = m })
                    }
                    Spacer(minLength: 0)
                }
                .padding(.vertical, 4)

                // Per-mode intensity — only the relevant control shows.
                if prefs.appearanceMode == .noise {
                    intensityRow("Noise", "circle.grid.cross", value: $prefs.noiseAmount)
                } else {
                    intensityRow("Frost", "snowflake", value: $prefs.glassFrost)
                }

                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "paintpalette").foregroundStyle(.secondary)
                    Text("Each Space keeps its OWN color — pick it from the circle next to a Space's name in "
                       + "the sidebar. That color tints whichever appearance you choose here.")
                        .font(.system(size: 11)).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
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
        .frame(width: 480, height: 540)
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
              let mwc = NSApp.windows.compactMap({ $0.windowController as? MainWindowController }).first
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

    var body: some View {
        VStack(spacing: 7) {
            ZStack {
                texture
                miniWindow
            }
            .frame(width: 138, height: 90)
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

    /// The frame texture itself — grain over the color (noise), or a blurred glass tinted by the color.
    @ViewBuilder private var texture: some View {
        switch mode {
        case .noise:
            sample.overlay(
                Image(nsImage: Theme.grain).resizable(resizingMode: .tile)
                    .opacity(0.35).blendMode(.plusLighter))
        case .glass:
            ZStack {
                // Something colorful behind so the material has a "desktop" to blur — selling the glass look.
                LinearGradient(colors: [.orange, .pink, .purple, .blue],
                               startPoint: .topLeading, endPoint: .bottomTrailing)
                Rectangle().fill(.ultraThinMaterial)   // the frosted blur
                sample.opacity(0.30)                    // the Space-color tint
            }
        }
    }

    /// A tiny window mock over the texture: sidebar rows on the left + a solid page card — so the tile reads
    /// as "the browser chrome", not an abstract swatch.
    private var miniWindow: some View {
        HStack(spacing: 5) {
            VStack(alignment: .leading, spacing: 4) {
                ForEach(0..<3, id: \.self) { _ in
                    Capsule().fill(.white.opacity(0.55)).frame(width: 24, height: 4)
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
