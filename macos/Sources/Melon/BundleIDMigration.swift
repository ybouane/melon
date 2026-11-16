import Foundation

/// Melon's bundle id moved from com.melon.browser to surf.melon.browser (2026-11). Settings live in the defaults domain
/// named after the bundle id, so the first launch under the new id copies the old domain over once. Spaces, profiles
/// and web data are in ~/Library/Application Support/Melon and don't depend on the id.
enum BundleIDMigration {
    static let oldDomain = "com.melon.browser"
    private static let doneKey = "melon.bundleIDMigrated"

    static func run() {
        // Test copies point MELON_APP_SUPPORT at their own folder and must not import the owner's settings.
        guard getenv("MELON_APP_SUPPORT") == nil, let id = Bundle.main.bundleIdentifier, id != oldDomain else { return }
        let d = UserDefaults.standard
        guard !d.bool(forKey: doneKey) else { return }
        defer { d.set(true, forKey: doneKey) }
        guard let old = d.persistentDomain(forName: oldDomain), !old.isEmpty else { return }
        var merged = old
        merged.merge(d.persistentDomain(forName: id) ?? [:]) { _, new in new }   // anything already set here wins
        d.setPersistentDomain(merged, forName: id)
        NSLog("%@", "Melon: settings carried over from \(oldDomain) (\(old.count) keys)")
    }
}
