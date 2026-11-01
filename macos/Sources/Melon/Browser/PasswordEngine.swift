import AppKit

/// Shell side of Chrome's password engine. The engine (per-WebContents ChromePasswordManagerClient subclass)
/// owns capture, storage (Chrome's login DB, encrypted via OSCrypt), autofill and chrome://password-manager;
/// the only thing the shell does is show the native Save/Update banner and relay the user's answer.
@MainActor
final class PasswordPromptController {
    static let shared = PasswordPromptController()
    private weak var banner: PasswordSaveBanner?
    private var hostView: (() -> TabHostView?)?

    func install(hostView: @escaping () -> TabHostView?) {
        self.hostView = hostView
        guard let engine = EngineBridge.shared.engine else { return }
        engine.setPasswordSaveObserver? { [weak self] promptId, _, origin, username, isUpdate in
            DispatchQueue.main.async { self?.show(promptId, origin: origin, username: username, isUpdate: isUpdate) }
        }
        engine.setPasswordSaveCanceledObserver? { [weak self] promptId in
            DispatchQueue.main.async {
                if let b = self?.banner, b.promptId == promptId { b.dismissCard() }
            }
        }
    }

    private func show(_ promptId: String, origin: String, username: String, isUpdate: Bool) {
        guard let host = hostView?() else {
            EngineBridge.shared.engine?.respondToPasswordPrompt?(promptId, action: "notnow"); return
        }
        banner?.dismissCard()   // a newer submission replaces an unanswered card (the engine withdrew the old one)
        let name = URL(string: origin)?.host ?? origin
        banner = host.showPasswordSavePrompt(promptId: promptId, host: name, username: username, isUpdate: isUpdate) { action in
            EngineBridge.shared.engine?.respondToPasswordPrompt?(promptId, action: action)
        }
    }
}

/// One-time migration of Melon's legacy Keychain-backed password store into Chrome's login database, so the
/// engine's password manager is the single source of truth and nobody loses saved logins. Chrome profiles are
/// per Space (each Space = its own profile), so the legacy (global) logins are imported into every profile
/// that exists. Idempotent: a marker file records the profiles already imported; the legacy files are kept
/// (renamed `.migrated`) once every current profile is done, never deleted.
@MainActor
enum PasswordMigration {
    private static let marker = AppPaths.support.appendingPathComponent("passwords-migrated.json")
    private static var running = false

    static func runIfNeeded(spaces: [Space]) {
        guard !running, LegacyPasswordStore.exists,
              let engine = EngineBridge.shared.engine, engine.importPasswords != nil else { return }
        var ids = Set(["default"])
        for s in spaces { ids.insert(SpaceProfiles.map[s.id] ?? s.profileId) }
        var done = Set((try? Data(contentsOf: marker)).flatMap { try? JSONDecoder().decode([String].self, from: $0) } ?? [])
        let todo = ids.subtracting(done)
        guard !todo.isEmpty else { if !spaces.isEmpty { finish() }; return }
        running = true
        // Decrypt off the main thread (Keychain read can block on an ACL prompt).
        DispatchQueue.global(qos: .utility).async {
            let legacy = LegacyPasswordStore.load()
            var entries: [[String: String]] = legacy.items.map {
                ["origin": $0.origin, "username": $0.username, "password": $0.password]
            }
            entries += legacy.never.map { ["origin": $0, "blocked": "1"] }
            DispatchQueue.main.async {
                defer { running = false }
                guard let engine = EngineBridge.shared.engine else { return }
                // Don't mark anything done if the legacy blob exists but could not be decrypted (retry next launch).
                if entries.isEmpty, FileManager.default.fileExists(atPath: LegacyPasswordStore.file.path) { return }
                for pid in todo {
                    let n = engine.importPasswords?(entries, intoProfileId: pid) ?? 0
                    NSLog("[Melon] password migration: %d legacy login(s) -> profile %@", n, pid)
                    done.insert(pid)
                }
                if let d = try? JSONEncoder().encode(Array(done)) { try? d.write(to: marker, options: .atomic) }
                // An empty Space list means the Core hasn't delivered them yet (or none exist): keep the legacy
                // files until a populated list confirms every profile was imported.
                if !spaces.isEmpty { finish() }
            }
        }
    }

    /// Every current profile imported → keep the legacy files as `.migrated` backups (never deleted) so the
    /// migration doesn't re-run and nothing reads the old store again.
    private static func finish() {
        let fm = FileManager.default
        for f in [LegacyPasswordStore.file, LegacyPasswordStore.neverFile] where fm.fileExists(atPath: f.path) {
            let dest = f.appendingPathExtension("migrated")
            try? fm.removeItem(at: dest)
            try? fm.moveItem(at: f, to: dest)
        }
    }
}
