import Foundation
import MelonKit

/// The Melon account, encrypted sync (the key, other devices, the recovery words) and the synced passwords.
enum AccountFeature {
    private static var model: AppModel { AppHost.model! }
    private static var account: MelonAccount? { model.services?.account }
    private static var vault: SyncVault? { model.services?.vault }

    private struct Account: Encodable {
        /// "signedIn", "awaitingCode", "signedOut" or "unavailable".
        var state: String
        var email = ""
        var lastError: String?
    }

    private struct Request: Encodable {
        var id: String
        var name: String
        var platform: String
        var words: String
        var unsigned: Bool
        var expiresAt: Date
    }

    private struct Vault: Encodable {
        /// "off", "checking", "ready", "newRecoveryKey", "waiting", "changed" or "failed".
        var state: String
        var summary = ""
        /// The words of a new account's recovery key.
        var words: [String] = []
        /// This device's codes, while another one approves it.
        var codes: String?
        var expiresAt: Date?
        var declined = false
        var message: String?
        var lastError: String?
        var heldDeletes = 0
        var approvals: [Request] = []
        /// A new recovery key being made (Settings › Account).
        var pendingWords: [String]?
    }

    private struct Password: Encodable {
        var id: String
        var site: String
        var username: String
    }

    static func register() {
        Bridge.topic("account") {
            var out = Account(state: "unavailable", lastError: account?.lastError)
            switch account?.state {
            case .signedIn(let email, _): out.state = "signedIn"; out.email = email
            case .awaitingCode(let email): out.state = "awaitingCode"; out.email = email
            case .signedOut: out.state = "signedOut"
            case .unavailable, nil: break
            }
            return out
        }
        Bridge.topic("vault") { vaultState() }
        Bridge.topic("passwords") {
            (vault?.passwords ?? []).map { Password(id: $0.id, site: $0.site, username: $0.username) }
        }

        struct Email: Decodable { var email: String }
        struct Code: Decodable { var code: String }
        Bridge.query("account.start") { (p: Email) in
            try await account?.startSignIn(email: p.email.trimmingCharacters(in: .whitespaces))
            return Bridge.Empty()
        }
        Bridge.query("account.verify") { (p: Code) in
            try await account?.verify(code: p.code)
            Haptics.success()
            Task { await model.directory.refresh() }
            return Bridge.Empty()
        }
        Bridge.action("account.cancel") { account?.cancelSignIn() }
        Bridge.action("account.signOut") { await account?.signOut() }
        Bridge.query("account.delete") { (p: Email) in
            guard let account else { throw MelonKitError.cloudUnavailable }
            do {
                try await account.deleteAccount(confirmEmail: p.email)
            } catch {
                throw Bridge.Failure(message: account.lastError ?? L("Couldn't delete the account. Check your connection and try again."))
            }
            return Bridge.Empty()
        }

        Bridge.query("vault.finishSetup") {
            try await vault?.finishSetup()
            Haptics.success()
            return Bridge.Empty()
        }
        Bridge.action("vault.acceptNewKey") { await vault?.acceptNewKey() }
        Bridge.action("vault.refresh") { await vault?.refresh() }
        Bridge.action("vault.askAgain") { await vault?.askAgain() }
        struct Words: Decodable { var words: String }
        Bridge.query("vault.useRecovery") { (p: Words) in
            try await vault?.useRecoveryKey(p.words)
            Haptics.success()
            return Bridge.Empty()
        }
        Bridge.query("vault.reset") { (p: Email) in
            try await vault?.resetSync(confirmEmail: p.email)
            return Bridge.Empty()
        }
        struct Id: Decodable { var id: String }
        Bridge.query("vault.approve") { (p: Id) in
            if let request = vault?.approvals.first(where: { $0.id == p.id }) {
                try await vault?.approve(request)
                Haptics.success()
            }
            return Bridge.Empty()
        }
        Bridge.query("vault.decline") { (p: Id) in
            if let request = vault?.approvals.first(where: { $0.id == p.id }) { await vault?.decline(request) }
            return Bridge.Empty()
        }
        Bridge.action("vault.prepareRecovery") { vault?.prepareNewRecoveryKey() }
        Bridge.query("vault.commitRecovery") {
            try await vault?.commitNewRecoveryKey()
            Haptics.success()
            return Bridge.Empty()
        }
        Bridge.action("vault.cancelRecovery") { if vault?.pendingRecoveryWords != nil { vault?.cancelNewRecoveryKey() } }
        Bridge.action("vault.copied") { Haptics.success() }
        struct Secret: Encodable { var password: String? }
        /// Kotlin asks for the screen lock first.
        Bridge.query("vault.password") { (p: Id) in Secret(password: vault?.password(for: p.id)) }
    }

    private static func vaultState() -> Vault {
        guard let vault else { return Vault(state: "off") }
        var out = Vault(state: "off", summary: SettingsText.vault(vault.state), lastError: vault.lastError, heldDeletes: vault.heldDeletes,
                        approvals: vault.approvals.map {
                            Request(id: $0.id, name: $0.name, platform: $0.platformName, words: $0.words, unsigned: $0.unsigned,
                                    expiresAt: $0.expiresAt)
                        },
                        pendingWords: vault.pendingRecoveryWords)
        switch vault.state {
        case .off: break
        case .checking: out.state = "checking"
        case .ready: out.state = "ready"
        case .newRecoveryKey(let words): out.state = "newRecoveryKey"; out.words = words
        case .waitingForApproval(let codes, let expiresAt, let declined):
            out.state = "waiting"; out.codes = codes; out.expiresAt = expiresAt; out.declined = declined
        case .changed: out.state = "changed"
        case .failed(let why): out.state = "failed"; out.message = why
        }
        return out
    }
}
