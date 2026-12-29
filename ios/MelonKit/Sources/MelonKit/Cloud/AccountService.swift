import Foundation
import MelonVault

/// Email + code sign-in to Melon Cloud, the device-key registration and sign-out.
@MainActor
final class AccountService: AccountImpl {
    let api: CloudAPI
    let device: DeviceIdentity
    weak var account: MelonAccount?
    /// Told when the signed-in state changes (sync starts/stops, environments drop).
    var onChange: (() -> Void)?
    private var challengeId: String?

    init(api: CloudAPI, device: DeviceIdentity, account: MelonAccount, stored: CloudTokens?) {
        self.api = api
        self.device = device
        self.account = account
        if let t = stored { account.state = .signedIn(email: t.email, deviceId: t.deviceId) }   // known at launch, offline too
        Task { [weak self] in
            guard let self else { return }
            await api.setSignedOutHandler { [weak self] in Task { @MainActor in self?.signedOutElsewhere() } }
            if await api.tokens != nil {
                self.onChange?()
                await self.registerDeviceKey()
            }
        }
    }

    func startSignIn(email: String, account: MelonAccount) async throws {
        let email = email.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard email.contains("@"), email.contains(".") else {
            account.lastError = L("Enter a valid email address.")
            throw MelonKitError.server(code: "invalid_email", message: L("Enter a valid email address."))
        }
        account.lastError = nil
        do {
            let r = try await api.request("POST", "/v1/auth/start", body: ["email": .string(email)], auth: false)
            challengeId = r["challengeId"]?.string
            account.state = .awaitingCode(email: email)
        } catch let e as CloudError {
            account.lastError = e.message
            throw e.kitError
        }
    }

    func verify(code: String, account: MelonAccount) async throws {
        guard case .awaitingCode = account.state, let challengeId else { throw MelonKitError.notSignedIn }
        let digits = code.filter(\.isNumber)
        guard digits.count == 6 else {
            account.lastError = L("The code has 6 digits.")
            throw MelonKitError.server(code: "invalid_code", message: L("The code has 6 digits."))
        }
        account.lastError = nil
        do {
            // No device name or platform: Melon Cloud never sees them (SYNC-E2E §3a). The phone stores them sealed with the
            // account key once it has it, and seals them to the other devices when it asks for the key.
            let r = try await api.request("POST", "/v1/auth/verify", body: [
                "challengeId": .string(challengeId), "code": .string(digits),
            ], auth: false)
            try await api.adopt(r)
            // App Review's demo account: Melon Cloud sends its recovery words with the session, so sync unlocks by itself
            // instead of waiting for another device's approval (melon-cloud config.reviewRecovery). Other accounts never
            // get them.
            ReviewUnlock.pending = r["reviewRecovery"]?.string
            self.challengeId = nil
            if let t = await api.tokens { account.state = .signedIn(email: t.email, deviceId: t.deviceId) }
            onChange?()
            await registerDeviceKey()
        } catch let e as CloudError {
            account.lastError = e.message
            throw e.kitError
        }
    }

    func signOut(account: MelonAccount) async {
        if await api.tokens != nil { _ = try? await api.request("POST", "/v1/auth/logout") }
        await api.clear()
        challengeId = nil
        account.state = .signedOut
        onChange?()
    }

    func deleteAccount(confirmEmail: String, account: MelonAccount) async throws {
        account.lastError = nil
        do {
            _ = try await api.request("DELETE", "/v1/account", body: [
                "confirm": .string(confirmEmail.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()),
            ])
        } catch let e as CloudError {
            account.lastError = e.message
            throw e.kitError
        }
        // The account is gone, so its tokens are too: forget them here without a logout call.
        await api.clear()
        challengeId = nil
        account.state = .signedOut
        onChange?()
    }

    /// Registers this device's public keys with Melon Cloud (idempotent): the Ed25519 identity owners bind access to and
    /// the X25519 key access grants are sealed to. (Not its own id: Melon Cloud doesn't need it.)
    func registerDeviceKey() async {
        var body: [String: JSON] = ["publicKey": .string(device.publicKey), "encPublicKey": .string(device.encPublicKey)]
        // The signature binds the encryption key to this device.
        if let t = await api.tokens,
           let sig = try? device.signing.signature(for: Vault.deviceKeyStatement(accountId: t.accountId, deviceId: t.deviceId,
                                                                                 encPublicKey: device.encPublicKey)) {
            body["encSig"] = .string(B64U.encode(sig))
        }
        _ = try? await api.request("PUT", "/v1/account/device-key", body: .object(body))
    }

    private func signedOutElsewhere() {
        account?.state = .signedOut
        account?.lastError = L("You were signed out of Melon.")
        onChange?()
    }
}
