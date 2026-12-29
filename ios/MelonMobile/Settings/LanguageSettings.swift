import SwiftUI
import MelonKit

/// Settings ▸ Language. It writes the app's own `AppleLanguages`, the same value the system's per-app Language setting
/// writes, so system screens, permission prompts and web pages follow it too. It applies after reopening Melon.
struct LanguageRow: View {
    private static let key = "AppleLanguages"
    @State private var choice = LanguageRow.stored

    private static var stored: String {
        let own = UserDefaults.standard.persistentDomain(forName: Bundle.main.bundleIdentifier ?? "")?[key] as? [String]
        return own.map { L10n.pick($0) } ?? ""
    }

    var body: some View {
        Picker(selection: $choice) {
            Text(L("System")).tag("")
            ForEach(L10n.languages, id: \.code) { Text($0.name).tag($0.code) }
        } label: {
            Label(L("Language"), systemImage: "globe")
        }
        .onChange(of: choice) { _, code in
            if code.isEmpty { UserDefaults.standard.removeObject(forKey: Self.key) }
            else { UserDefaults.standard.set([code], forKey: Self.key) }
        }
    }
}
