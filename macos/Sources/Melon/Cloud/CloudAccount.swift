import Foundation

/// The Melon account, managed entirely inside the browser: sign in with an emailed code, see and sign out your devices.
/// Tokens never leave the Keychain except as the bearer header to Melon Cloud.
@MainActor
final class CloudAccount: ObservableObject {
    static let shared = CloudAccount()

    enum Phase: Equatable { case signedOut, sendingCode, awaitingCode(email: String), verifying(email: String), signedIn }
    struct Device: Identifiable, Equatable {
        var id, name, platform: String
        /// Day granularity: Melon Cloud keeps only the day a device last used its session.
        var lastSeenAt: Date
        var current: Bool

        /// "Active today", "Last seen yesterday", "Last seen 3 days ago" (the day is UTC, as Melon Cloud keeps it).
        static func lastSeen(_ day: Date, now: Date = Date()) -> String {
            if day.timeIntervalSince1970 <= 0 { return L10n.t("Not seen yet") }
            let days = Int((now.timeIntervalSince1970 / 86_400).rounded(.down) - (day.timeIntervalSince1970 / 86_400).rounded(.down))
            switch days {
            case ..<1: return L10n.t("Active today")
            case 1: return L10n.t("Last seen yesterday")
            default: return L10n.t("Last seen {days} days ago", ["days": days])
            }
        }
        var lastSeenText: String { current ? L10n.t("Active now") : Self.lastSeen(lastSeenAt) }
    }

    @Published private(set) var phase: Phase = .signedOut
    @Published private(set) var session: CloudSession?
    @Published private(set) var devices: [Device] = []
    @Published var error: String?
    /// False in a self-build (no cloud configured): the account UI is hidden and nothing is read or sent.
    var available: Bool { CloudConfig.enabled }
    var email: String? { session?.email }

    private var challengeId: String?
    private var refreshing: Task<String, Error>?

    private init() {
        session = CloudConfig.enabled ? CloudSessionStore.load() : nil
        phase = session == nil ? .signedOut : .signedIn
        CloudClient.shared.tokenProvider = { [weak self] force in
            guard let self else { throw CloudError(status: 401, code: "signed_out", message: L10n.t("Signed out.")) }
            return try await self.accessToken(forceRefresh: force)
        }
    }

    // MARK: Sign in

    func sendCode(to email: String) {
        let email = email.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard email.contains("@"), email.contains(".") else { error = L10n.t("Enter a valid email address."); return }
        error = nil
        phase = .sendingCode
        Task {
            do {
                let r = try await CloudClient.shared.json("POST", "/v1/auth/start", body: ["email": email])
                challengeId = r["challengeId"] as? String
                phase = .awaitingCode(email: email)
            } catch {
                self.error = error.localizedDescription
                phase = .signedOut
            }
        }
    }

    func verify(code: String) {
        guard case .awaitingCode(let email) = phase, let challengeId else { return }
        let digits = code.filter(\.isNumber)
        guard digits.count == 6 else { error = L10n.t("The code has 6 digits."); return }
        error = nil
        phase = .verifying(email: email)
        Task {
            do {
                // No device name or platform: Melon Cloud never sees them. This Mac stores them sealed with the account key
                // once it has it (`CloudVault.publishProfile`), and seals them to the other devices when it asks for the key.
                let r = try await CloudClient.shared.json("POST", "/v1/auth/verify", body: [
                    "challengeId": challengeId, "code": digits,
                ])
                try adopt(r)
                self.challengeId = nil
                phase = .signedIn
                loadDevices()
                CloudSync.shared.accountChanged()
            } catch {
                self.error = error.localizedDescription
                phase = .awaitingCode(email: email)
            }
        }
    }

    func cancelSignIn() { challengeId = nil; error = nil; phase = .signedOut }

    func signOut() {
        let had = session != nil
        Task {
            if had { _ = try? await CloudClient.shared.call("POST", "/v1/auth/logout", auth: true) }
            clearSession()
        }
    }

    /// Approve a headless host (Melon Connect's device flow) with the code it shows.
    func approveDevice(userCode: String) async throws {
        _ = try await CloudClient.shared.call("POST", "/v1/auth/device/approve",
                                              body: ["userCode": userCode.uppercased()], auth: true)
    }

    // MARK: Devices

    func loadDevices() {
        guard session != nil else { return }
        Task {
            guard let r = try? await CloudClient.shared.json("GET", "/v1/account", auth: true),
                  let list = r["devices"] as? [[String: Any]] else { return }
            devices = list.compactMap { d in
                guard let id = d["id"] as? String else { return nil }
                let current = d["current"] as? Bool ?? false
                // Names come from each device's sealed profile (opened with the account key); a device still on an older
                // build has a plaintext one; this Mac knows its own.
                let p = CloudVault.shared.profile(of: id, in: d)
                return Device(id: id, name: p?.name ?? (current ? CloudConfig.deviceName : L10n.t("Device")),
                              platform: p.flatMap { $0.platform.isEmpty ? nil : $0.platform } ?? (current ? "mac" : ""),
                              lastSeenAt: Date(timeIntervalSince1970: (d["lastSeenAt"] as? Double ?? 0) / 1000),
                              current: current)
            }
        }
    }

    func signOutDevice(_ id: String) {
        Task {
            do {
                // Its device key, read before it's gone: its access to the account's servers is revoked there too.
                let acct = try? await CloudClient.shared.json("GET", "/v1/account", auth: true)
                let publicKey = (acct?["devices"] as? [[String: Any]])?.first { $0["id"] as? String == id }?["publicKey"] as? String
                _ = try await CloudClient.shared.call("DELETE", "/v1/account/devices/\(id)", auth: true)
                devices.removeAll { $0.id == id }
                // It may hold the sync key: everyone else moves to a new one it doesn't have.
                await CloudVault.shared.deviceRemoved(id, publicKey: publicKey)
            } catch { self.error = error.localizedDescription }
        }
    }

    /// The other account device with this key, signed out. One revoked on a computer alone still holds the account's
    /// key and would be let back in.
    func signOutDevice(publicKey: String) async {
        guard session != nil, let acct = try? await CloudClient.shared.json("GET", "/v1/account", auth: true),
              let id = (acct["devices"] as? [[String: Any]])?
                  .first(where: { $0["publicKey"] as? String == publicKey && $0["current"] as? Bool != true })?["id"] as? String
        else { return }
        signOutDevice(id)
    }

    func deleteAccount() {
        guard let email = session?.email else { return }
        Task {
            do {
                _ = try await CloudClient.shared.call("DELETE", "/v1/account", body: ["confirm": email], auth: true)
                clearSession()
            } catch { self.error = error.localizedDescription }
        }
    }

    // MARK: Tokens

    /// A valid access token, refreshing it (once, shared by concurrent callers) when it's about to expire or the server
    /// rejected it.
    func accessToken(forceRefresh: Bool) async throws -> String {
        guard let s = session else { throw CloudError(status: 401, code: "signed_out", message: L10n.t("Signed out.")) }
        if !forceRefresh, s.expiresAt.timeIntervalSinceNow > 60 { return s.accessToken }
        if let t = refreshing { return try await t.value }
        let t = Task<String, Error> {
            defer { refreshing = nil }
            do {
                let r = try await CloudClient.shared.json("POST", "/v1/auth/refresh", body: ["refreshToken": s.refreshToken])
                try adopt(r)
                return session!.accessToken
            } catch let e as CloudError where (e.status == 401 || e.status == 403) && !e.isBuildRefusal {
                clearSession()          // revoked elsewhere, or a reused refresh token: this device is signed out
                throw e
            }
        }
        refreshing = t
        return try await t.value
    }

    private func adopt(_ r: [String: Any]) throws {
        guard let access = r["accessToken"] as? String, let refresh = r["refreshToken"] as? String,
              let account = r["account"] as? [String: Any], let accountId = account["id"] as? String,
              let deviceId = r["deviceId"] as? String else {
            throw CloudError(status: 0, code: "bad_response", message: L10n.t("Melon Cloud sent an unexpected answer."))
        }
        let s = CloudSession(accessToken: access, refreshToken: refresh,
                             expiresAt: Date().addingTimeInterval(r["expiresIn"] as? Double ?? 3600),
                             accountId: accountId, email: account["email"] as? String ?? session?.email ?? "",
                             deviceId: deviceId)
        session = s
        CloudSessionStore.save(s)
    }

    private func clearSession() {
        session = nil
        devices = []
        CloudSessionStore.save(nil)
        phase = .signedOut
        CloudSync.shared.accountChanged()
    }
}
