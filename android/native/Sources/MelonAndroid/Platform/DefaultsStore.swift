import Foundation

/// `UserDefaults` lasts as long as the process on Android: CoreFoundation writes it under `/Apple`, which no app can
/// create. The app's own domain is kept in a property list beside its other files: put back at launch, written when the
/// app leaves the screen (and by `save()` after a change that must not wait for that).
nonisolated enum DefaultsStore {
    /// HOME, which `melon_start` sets; `NSHomeDirectory` is `/Apple` here too.
    private static var url: URL { URL(fileURLWithPath: (ProcessInfo.processInfo.environment["HOME"] ?? "") + "/defaults.plist") }

    /// Before anything reads a preference.
    static func install() {
        guard let data = try? Data(contentsOf: url),
              let saved = (try? PropertyListSerialization.propertyList(from: data, format: nil)) as? [String: Any] else { return }
        for (key, value) in saved { UserDefaults.standard.set(value, forKey: key) }
    }

    static func save() {
        // `persistentDomain(forName:)` comes back empty; everything Foundation has here is what the app set.
        let values = UserDefaults.standard.dictionaryRepresentation()
        guard let data = try? PropertyListSerialization.data(fromPropertyList: values, format: .binary, options: 0) else { return }
        try? data.write(to: url, options: .atomic)
    }
}
