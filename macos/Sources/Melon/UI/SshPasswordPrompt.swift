import AppKit
import Security
import UniformTypeIdentifiers

/// The dialog a remote Space's connection asks for when its host wants a password (T3 Code's in-app prompt): the
/// answer goes to the Core, which keeps it in memory until Melon quits and answers ssh's prompts with it.
@MainActor
enum SshPasswordPrompt {
    private static var showing = Set<String>()
    /// Open dialogs by request, so one answered elsewhere can be closed.
    private static var open: [String: NSAlert] = [:]
    private static var settledEarly = Set<String>()

    /// `answer` gets the password (nil = cancelled) and whether to remember it in the Keychain.
    /// `reason`: why Melon needs to sign in over SSH right now (e.g. the tunnel can't be reached), shown first.
    static func present(id: String, host: String, attempt: Int, reason: String? = nil, model: AppModel, answer: @escaping (String?, Bool) -> Void) {
        guard showing.insert(host).inserted else { return }
        Task {
            let name = host.hasPrefix("ssh://") ? String(host.dropFirst(6)) : host
            let dest = await model.resolveSsh(host).map { $0.user.isEmpty ? $0.hostName : "\($0.user)@\($0.hostName)" } ?? name

            let alert = NSAlert()
            alert.messageText = attempt > 1 ? t("That password wasn't accepted") : t("Sign in to {name}", ["name": name])
            let why = reason.map { $0 + "\n\n" } ?? ""
            alert.informativeText = why + (attempt > 1 ? t("Try the password for {dest} again.", ["dest": dest]) : t("Enter the password or verification code for {dest}.", ["dest": dest]))
                + t(" Unless you remember it, Melon keeps it only until you quit.")
            alert.icon = NSImage(systemSymbolName: "lock.fill", accessibilityDescription: nil)
            let field = NSSecureTextField(frame: NSRect(x: 0, y: 0, width: 260, height: 24))
            field.placeholderString = t("Password")
            alert.accessoryView = field
            alert.addButton(withTitle: t("Sign In"))
            alert.addButton(withTitle: t("Cancel"))
            alert.window.initialFirstResponder = field
            alert.showsSuppressionButton = true
            alert.suppressionButton?.title = t("Remember in my Keychain")
            alert.suppressionButton?.state = SshPasswordStore.has(host) ? .on : .off

            // Answered elsewhere while the host was being resolved: nothing to ask.
            if settledEarly.remove(id) != nil { showing.remove(host); return }
            open[id] = alert
            let finish: (NSApplication.ModalResponse) -> Void = { r in
                showing.remove(host)
                open[id] = nil
                let pw = field.stringValue
                answer(r == .alertFirstButtonReturn && !pw.isEmpty ? pw : nil, alert.suppressionButton?.state == .on)
            }
            if let w = NSApp.keyWindow ?? NSApp.mainWindow, w.isVisible, w.attachedSheet == nil {
                alert.beginSheetModal(for: w, completionHandler: finish)
            } else {
                NSApp.activate(ignoringOtherApps: true)
                finish(alert.runModal())
            }
        }
    }

    /// The request was answered some other way (the Space editor, a timeout): close its dialog.
    static func dismiss(id: String) {
        guard let alert = open.removeValue(forKey: id) else { settledEarly.insert(id); return }
        if let parent = alert.window.sheetParent {
            parent.endSheet(alert.window, returnCode: .abort)
        } else {
            NSApp.abortModal()
        }
    }
}

/// ~/.ssh/config, which is where Melon finds hosts: opened in the person's text editor, made (empty, owner-only) first
/// if there isn't one.
enum SshConfigFile {
    static var url: URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".ssh/config")
    }

    static func open() {
        let fm = FileManager.default
        let dir = url.deletingLastPathComponent()
        if !fm.fileExists(atPath: dir.path) {
            try? fm.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        }
        if !fm.fileExists(atPath: url.path) {
            let starter = """
            # Each Host here shows up in Melon when you set up a remote Space. For example:
            #
            # Host my-server
            #   HostName 203.0.113.10
            #   User me
            #   Port 22
            #   IdentityFile ~/.ssh/id_ed25519

            """
            fm.createFile(atPath: url.path, contents: Data(starter.utf8), attributes: [.posixPermissions: 0o600])
        }
        // The file has no extension, so ask for whatever edits plain text (TextEdit unless the person picked another).
        let editor = NSWorkspace.shared.urlForApplication(toOpen: .plainText)
            ?? URL(fileURLWithPath: "/System/Applications/TextEdit.app")
        NSWorkspace.shared.open([url], withApplicationAt: editor, configuration: NSWorkspace.OpenConfiguration())
    }

    /// This Mac's public key (the one `ssh-copy-id` would send), for pasting into a host's authorized_keys.
    static var publicKey: String? {
        let dir = url.deletingLastPathComponent()
        for n in ["id_ed25519", "id_ecdsa", "id_rsa"] {
            if let s = try? String(contentsOf: dir.appendingPathComponent("\(n).pub"), encoding: .utf8) {
                return s.trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        return nil
    }
}

/// SSH passwords the person chose to remember, one Keychain item per host (service "surf.melon.ssh", account = the host
/// as the Space names it). Only the app reads them, and only when a connection asks; the Core still holds a password in
/// memory only. Isolated test runs (`MELON_MOCK_KEYCHAIN=1`) use a 0600 file instead.
enum SshPasswordStore {
    private static let service = "surf.melon.ssh"
    /// Items saved by 156.0.8078.47-d/-e under the old com.melon.ssh name are moved over once per run.
    private static let renamed: Void = KeychainRename.move(from: "com.melon.ssh", to: service)
    private static var mock: Bool { ProcessInfo.processInfo.environment["MELON_MOCK_KEYCHAIN"] == "1" }
    private static var mockFile: URL { AppPaths.support.appendingPathComponent("ssh-passwords.json") }

    private static func base(_ host: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: host]
    }
    private static func mockMap() -> [String: String] {
        (try? Data(contentsOf: mockFile)).flatMap { try? JSONDecoder().decode([String: String].self, from: $0) } ?? [:]
    }
    private static func writeMock(_ m: [String: String]) {
        guard let d = try? JSONEncoder().encode(m) else { return }
        try? d.write(to: mockFile, options: .atomic)
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: mockFile.path)
    }

    /// Whether one is stored, without reading it (so no Keychain access prompt).
    static func has(_ host: String) -> Bool {
        if mock { return mockMap()[host] != nil }
        _ = renamed
        var q = base(host)
        q[kSecReturnAttributes as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        return SecItemCopyMatching(q as CFDictionary, nil) == errSecSuccess
    }

    /// The stored password. Reading can show the Keychain's own access prompt, so this runs off the main thread.
    static func load(_ host: String) async -> String? {
        await Task.detached {
            if mock { return mockMap()[host] }
            var q = base(host)
            q[kSecReturnData as String] = true
            q[kSecMatchLimit as String] = kSecMatchLimitOne
            var out: CFTypeRef?
            guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let d = out as? Data else { return nil }
            return String(data: d, encoding: .utf8)
        }.value
    }

    static func save(_ host: String, _ password: String) {
        if mock { var m = mockMap(); m[host] = password; writeMock(m); return }
        let data = Data(password.utf8)
        var add = base(host)
        add[kSecValueData as String] = data
        add[kSecAttrLabel as String] = "Melon SSH password (\(host))"
        add[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        if SecItemAdd(add as CFDictionary, nil) == errSecDuplicateItem {
            SecItemUpdate(base(host) as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        }
    }

    static func delete(_ host: String) {
        if mock { var m = mockMap(); m[host] = nil; writeMock(m); return }
        SecItemDelete(base(host) as CFDictionary)
    }
}
