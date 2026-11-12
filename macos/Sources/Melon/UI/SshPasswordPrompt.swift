import AppKit
import UniformTypeIdentifiers

/// The dialog a remote Space's connection asks for when its host wants a password (T3 Code's in-app prompt): the
/// answer goes to the Core, which keeps it in memory until Melon quits and answers ssh's prompts with it.
@MainActor
enum SshPasswordPrompt {
    private static var showing = Set<String>()
    /// Open dialogs by request, so one answered elsewhere can be closed.
    private static var open: [String: NSAlert] = [:]
    private static var settledEarly = Set<String>()

    static func present(id: String, host: String, attempt: Int, model: AppModel, answer: @escaping (String?) -> Void) {
        guard showing.insert(host).inserted else { return }
        Task {
            let name = host.hasPrefix("ssh://") ? String(host.dropFirst(6)) : host
            let dest = await model.resolveSsh(host).map { $0.user.isEmpty ? $0.hostName : "\($0.user)@\($0.hostName)" } ?? name

            let alert = NSAlert()
            alert.messageText = attempt > 1 ? "That password wasn't accepted" : "Sign in to \(name)"
            alert.informativeText = (attempt > 1 ? "Try the password for \(dest) again." : "Enter the password or verification code for \(dest).")
                + " Melon keeps it until you quit and never saves it."
            alert.icon = NSImage(systemSymbolName: "lock.fill", accessibilityDescription: nil)
            let field = NSSecureTextField(frame: NSRect(x: 0, y: 0, width: 260, height: 24))
            field.placeholderString = "Password"
            alert.accessoryView = field
            alert.addButton(withTitle: "Sign In")
            alert.addButton(withTitle: "Cancel")
            alert.window.initialFirstResponder = field

            // Answered elsewhere while the host was being resolved: nothing to ask.
            if settledEarly.remove(id) != nil { showing.remove(host); return }
            open[id] = alert
            let finish: (NSApplication.ModalResponse) -> Void = { r in
                showing.remove(host)
                open[id] = nil
                let pw = field.stringValue
                answer(r == .alertFirstButtonReturn && !pw.isEmpty ? pw : nil)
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
