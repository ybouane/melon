import AppKit
import Security

/// Apple's iCloud Passwords extension only works in browsers Apple's helper accepts (Chrome, Edge, or an app signed
/// with the web-browser entitlement; see memory icloud-passwords-and-extension-apis). In a Melon build without that
/// entitlement it never gets a session, and the broken extension still does harm: its content script
/// believes its suggestion list was requested and swallows Return in sign-in fields (forms don't submit), and it
/// takes over the "offer to save passwords" setting, so Melon's own password saving goes off. When it is installed
/// and on in such a build, Melon says so once per profile and offers to turn it off (the person decides).
@MainActor
final class ICloudPasswordsGuard {
    static let shared = ICloudPasswordsGuard()
    static let extensionId = "pejdijmoenmkgeppbflobdenhhabjlaj"
    private static let askedKey = "melon.icloudPasswordsAsked"
    private var started = false
    private var asking = false

    /// Whether this app is signed with the entitlement Apple's helper checks for.
    static let entitled: Bool = {
        var code: SecCode?
        guard SecCodeCopySelf([], &code) == errSecSuccess, let code else { return false }
        var staticCode: SecStaticCode?
        guard SecCodeCopyStaticCode(code, [], &staticCode) == errSecSuccess, let staticCode else { return false }
        var info: CFDictionary?
        guard SecCodeCopySigningInformation(staticCode, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
              let dict = info as? [String: Any], let ents = dict[kSecCodeInfoEntitlementsDict as String] as? [String: Any] else { return false }
        return ents["com.apple.developer.web-browser.public-key-credential"] as? Bool == true
    }()

    private var providerAt = Date.distantPast
    private var providerValue = false
    /// Whether the iCloud Passwords extension is installed and on in a build Apple's helper accepts: it offers the
    /// passwords itself, in a popover in the page. Melon's own macOS suggestion must then stay out of its way: it takes
    /// the keyboard focus from the page's field, the page sees the field lose focus and the popover closes at once.
    var offersPasswords: Bool {
        guard Self.entitled, let engine = EngineBridge.shared.engine else { return false }
        if Date().timeIntervalSince(providerAt) < 5 { return providerValue }
        providerAt = Date()
        let ext = engine.listExtensions().first { $0["id"] as? String == Self.extensionId }
        providerValue = ext != nil && (ext?["enabled"] as? Bool ?? true)
        return providerValue
    }

    /// Check now, and whenever the installed extensions change.
    func start() {
        guard !started, EngineBridge.shared.engine != nil else { return }
        started = true
        EngineBridge.shared.engine?.observeExtensions { DispatchQueue.main.async { ICloudPasswordsGuard.shared.check() } }
        DispatchQueue.main.asyncAfter(deadline: .now() + 4) { self.check() }
    }

    func check() {
        guard !Self.entitled, !asking, let engine = EngineBridge.shared.engine else { return }
        let ext = engine.listExtensions().first { $0["id"] as? String == Self.extensionId }
        guard let ext, ext["enabled"] as? Bool ?? true else { return }
        // Once per profile the extension is in (extensions are per Space profile; the list is the active one's).
        let profile = (ext["profileId"] as? String) ?? "default"
        var asked = UserDefaults.standard.stringArray(forKey: Self.askedKey) ?? []
        guard !asked.contains(profile) else { return }
        guard let window = NSApp.keyWindow ?? NSApp.mainWindow, window.attachedSheet == nil else {
            // No window to ask in yet: try again shortly.
            DispatchQueue.main.asyncAfter(deadline: .now() + 5) { self.check() }
            return
        }
        asking = true
        let a = NSAlert()
        a.messageText = t("Turn Off iCloud Passwords?")
        a.informativeText = t("iCloud Passwords can't connect to Melon: Apple only lets it work in browsers it has approved. While it's on, it stops Return from submitting sign-in forms and turns off Melon's own password saving.\n\nYou can turn it back on in Extensions.")
        a.addButton(withTitle: t("Turn Off"))
        a.addButton(withTitle: t("Keep It On"))
        a.beginSheetModal(for: window) { response in
            Task { @MainActor in
                self.asking = false
                asked.append(profile)
                UserDefaults.standard.set(asked, forKey: Self.askedKey)
                if response == .alertFirstButtonReturn { EngineBridge.shared.engine?.setExtension(Self.extensionId, enabled: false) }
            }
        }
    }
}
