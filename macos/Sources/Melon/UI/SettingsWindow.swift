import AppKit
import SwiftUI

/// Lightweight preferences (PLAN.md §6B configurable). Persists to UserDefaults; read by the
/// command bar / new-tab routing. Minimal but real — not a placeholder.
@MainActor
final class Prefs: ObservableObject {
    static let shared = Prefs()
    private let d = UserDefaults.standard

    @Published var searchEngine: String { didSet { d.set(searchEngine, forKey: "searchEngine") } }
    @Published var homepage: String { didSet { d.set(homepage, forKey: "homepage") } }

    private init() {
        searchEngine = d.string(forKey: "searchEngine") ?? "Google"
        homepage = d.string(forKey: "homepage") ?? "melon://start"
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
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "paintpalette").foregroundStyle(.secondary)
                    Text("Melon themes each Space with its own color — pick a color from the circle next to a "
                       + "Space's name in the sidebar and the window chrome and tabs follow it.")
                        .font(.system(size: 11)).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Section("Advanced") {
                pageButton("Advanced Settings", "gearshape.2", "chrome://settings")
                pageButton("Experimental Features", "flag", "chrome://flags")
                pageButton("Extensions", "puzzlepiece.extension", "chrome://extensions")
                pageButton("Passwords", "key", "melon://passwords")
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
