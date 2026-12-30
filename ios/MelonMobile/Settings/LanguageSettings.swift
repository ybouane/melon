import SwiftUI
import MelonKit

/// Settings ▸ Language. It writes the app's own `AppleLanguages`, the same value the system's per-app Language setting
/// writes. Melon's own screens switch at once; system menus, permission prompts and web pages' preferred language
/// follow the next time Melon opens.
struct LanguageRow: View {
    private static let key = "AppleLanguages"
    @State private var choice = LanguageRow.stored

    private static var stored: String {
        let own = UserDefaults.standard.persistentDomain(forName: Bundle.main.bundleIdentifier ?? "")?[key] as? [String]
        return own.map { L10n.pick($0) } ?? ""
    }

    /// The device's own preference, whatever Melon was opened with.
    private static var systemChoice: String {
        let device = UserDefaults.standard.persistentDomain(forName: UserDefaults.globalDomain)?[key] as? [String]
        return L10n.pick(device ?? Locale.preferredLanguages)
    }

    /// Switches the running app: the text, and the direction of every window.
    private static func apply(_ language: String) {
        L10n.use(language: language)
        let rtl = L10n.isRightToLeft
        for case let scene as UIWindowScene in UIApplication.shared.connectedScenes {
            scene.traitOverrides.layoutDirection = rtl ? .rightToLeft : .leftToRight
        }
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
            Self.apply(code.isEmpty ? Self.systemChoice : code)
        }
    }
}
