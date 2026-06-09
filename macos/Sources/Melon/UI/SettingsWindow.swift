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
        default: return URL(string: "https://www.google.com/search?q=\(enc)")!
        }
    }
}

@MainActor
final class SettingsWindowController: NSWindowController {
    convenience init() {
        let win = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 460, height: 280),
                           styleMask: [.titled, .closable], backing: .buffered, defer: false)
        win.title = "Settings"; win.center()
        win.contentView = NSHostingView(rootView: SettingsView())
        self.init(window: win)
    }
}

private struct SettingsView: View {
    @ObservedObject var prefs = Prefs.shared

    var body: some View {
        Form {
            Section("Search") {
                Picker("Search engine", selection: $prefs.searchEngine) {
                    Text("Google").tag("Google"); Text("Bing").tag("Bing"); Text("DuckDuckGo").tag("DuckDuckGo")
                }
            }
            Section("General") {
                TextField("Homepage", text: $prefs.homepage)
            }
            Section {
                Text("Web Store extensions and the Chromium engine activate once the engine framework is built (engine/).")
                    .font(.system(size: 11)).foregroundStyle(.secondary)
            }
        }
        .formStyle(.grouped)
        .frame(width: 460, height: 280)
    }
}
