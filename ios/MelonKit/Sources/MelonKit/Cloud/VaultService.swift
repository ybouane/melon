import CryptoKit
import Foundation
import MelonVault
import os

/// The phone's side of vault v1 (docs/SYNC-E2E.md §4–5): keeps the account keyring in the Keychain, decides after
/// sign-in and on every sync whether this phone creates the vault, opens its envelope, or asks another device for the
/// key, answers other devices' key requests, and rotates the key for a new recovery key. Sync (SyncService) pushes and
/// applies records only while `mode` is `.ready` (sealed); with `.legacy` (a Melon Cloud without encrypted sync) it only reads.
/// The demo account's recovery words from its sign-in, used once by the vault and then forgotten.
@MainActor
enum ReviewUnlock {
    static var pending: String?
    static func take() -> String? {
        defer { pending = nil }
        return pending
    }
}

@MainActor
final class VaultService: VaultImpl {
    enum Mode: Equatable {
        /// Not checked yet (or signed out).
        case unknown
        /// Melon Cloud has no vault API: what it holds is read, nothing is sent.
        case legacy
        /// There is (or is about to be) a vault and this phone doesn't hold its key: no push, no apply.
        case locked
        case ready(Keyring)
    }

    let api: CloudAPI
    let device: DeviceIdentity
    let secure: SecureStore
    weak var facade: SyncVault?
    weak var sync: SyncService?
    let passwords: PasswordVault

    private(set) var mode: Mode = .unknown
    private var accountId: String?
    private var cloudDeviceId: String?
    /// First device: the keyring and recovery key made before `init`, while the person saves the words.
    private var pendingFirst: (keyring: Keyring, recoveryKey: Data)?
    /// Records read from the account before `init` that the phone doesn't keep (history, extensions, prefs): re-uploaded
    /// sealed after `init`, which deletes every readable record.
    private var pendingExtras: [(collection: String, id: String, data: JSON, hlc: String)] = []
    private var pendingNewRecovery: Data?
    private var requestExpiresAt: Date?
    private var declined = false
    private var requests: [String: VaultKeyRequest] = [:]
    private var evaluating = false
    private var evaluateAgain = false
    private var waitTask: Task<Void, Never>?
    private var unopened = Set<String>()
    /// Bumped whenever the key held changes, so a `GET /v1/vault` answer from before the change isn't acted on.
    private var keyGeneration = 0
    private let log = Logger(subsystem: "surf.melon.mobile", category: "vault")

    /// How often the approval screen checks for an envelope when the live socket is quiet.
    var waitPollInterval: Duration = .seconds(10)

    init(api: CloudAPI, device: DeviceIdentity, secure: SecureStore, facade: SyncVault) {
        self.api = api
        self.device = device
        self.secure = secure
        self.facade = facade
        passwords = PasswordVault(secure: secure)
    }

    var keyring: Keyring? { if case .ready(let k) = mode { k } else { nil } }

    /// This phone's three codes, over both its keys (SYNC-E2E §4).
    var words: String { Vault.vaultWords(edPublicKey: device.publicKey, encPublicKey: device.encPublicKey) }

    // MARK: Account

    /// Sign-in, sign-out or another account. A signed-out account's keyring and passwords are deleted from the Keychain.
    func accountChanged(_ tokens: CloudTokens?) {
        if let previous = accountId, previous != tokens?.accountId {
            secure.set(nil, for: Self.keyringAccount(previous))
            secure.set(nil, for: Self.holdersAccount(previous))
            secure.set(nil, for: Self.encKeysAccount(previous))
            knownHolders = []
            passwords.clear(accountId: previous)
            reset(state: .off)
            mode = .unknown
        }
        accountId = tokens?.accountId
        cloudDeviceId = tokens?.deviceId
        guard let id = tokens?.accountId else {
            reset(state: .off)
            mode = .unknown
            facade?.passwords = []
            return
        }
        passwords.load(accountId: id)
        loadKnownHolders(id)
        publishPasswords()
        // Known at launch (offline too); every sync confirms it against GET /v1/vault before pushing.
        if mode == .unknown, let k = storedKeyring(id) { mode = .ready(k); facade?.state = .ready }
    }

    private func reset(state: SyncVault.State) {
        pendingFirst = nil
        pendingExtras = []
        pendingNewRecovery = nil
        requestExpiresAt = nil
        declined = false
        requests = [:]
        unopened = []
        stopWaiting()
        facade?.state = state
        facade?.approvals = []
        facade?.pendingRecoveryWords = nil
        facade?.lastError = nil
    }

    static func keyringAccount(_ accountId: String) -> String { "vault-keyring-\(accountId)" }
    static func holdersAccount(_ accountId: String) -> String { "vault-holders-\(accountId)" }

    /// Devices this phone knows hold the key: it approved them, heard `vault-resolved approved:true`, got its own envelope
    /// from them, or sealed theirs in a rotation. The roots of "verified holders".
    private(set) var knownHolders: Set<String> = []

    private func loadKnownHolders(_ accountId: String) {
        knownHolders = Set(secure.codable([String].self, Self.holdersAccount(accountId)) ?? [])
    }

    func rememberHolders(_ ids: some Sequence<String>) {
        guard let accountId else { return }
        let next = knownHolders.union(ids)
        guard next != knownHolders else { return }
        knownHolders = next
        secure.setCodable(knownHolders.sorted(), for: Self.holdersAccount(accountId))
    }

    static func encKeysAccount(_ accountId: String) -> String { "vault-enc-keys-\(accountId)" }

    /// The encryption keys of other devices this phone is sure of (compared words, or their sealed profile): id → base64url.
    private func rememberEncKeys(_ keys: [String: String]) {
        guard let accountId else { return }
        let all = (secure.codable([String: String].self, Self.encKeysAccount(accountId)) ?? [:]).merging(keys) { $1 }
        secure.setCodable(all, for: Self.encKeysAccount(accountId))
    }

    /// A device's encryption key as one of the account's devices vouched for it: from the profile sealed under the CURRENT
    /// account key (a removed device still has the older ones), else the key this phone was sure of before. The key the
    /// cloud lists is never enough.
    private func verifiedEnc(_ k: Keyring, _ d: JSON, accountId: String) -> String? {
        guard let id = d["id"]?.string else { return nil }
        if let sealed = d["profile"], sealed["e"]?.int == k.epoch,
           let enc = Vault.openDeviceProfile(k, deviceId: id, sealed: sealed.vaultValue)?.enc { return enc }
        return secure.codable([String: String].self, Self.encKeysAccount(accountId))?[id]
    }

    private func storedKeyring(_ accountId: String) -> Keyring? {
        guard let d = secure.data(Self.keyringAccount(accountId)), let j = JSONValue.parse(d), let k = Keyring(json: j),
              k.accountId == accountId else { return nil }
        return k
    }

    static func encryptedAccount(_ accountId: String) -> String { "vault-encrypted-\(accountId)" }

    /// Whether this account's sync is encrypted, as far as this phone has ever seen. From then on "there is no vault here"
    /// is a failure like any other, never a reason to send or read records in the clear.
    private func knownEncrypted(_ accountId: String) -> Bool {
        secure.data(Self.encryptedAccount(accountId)) != nil || storedKeyring(accountId) != nil
    }

    private func rememberEncrypted(_ accountId: String) {
        if secure.data(Self.encryptedAccount(accountId)) == nil { secure.set(Data([1]), for: Self.encryptedAccount(accountId)) }
    }

    private func store(_ k: Keyring) {
        secure.set(k.canonicalData, for: Self.keyringAccount(k.accountId))
        keyGeneration += 1
    }

    private func dropKeyring() {
        keyGeneration += 1
        if let id = accountId { secure.set(nil, for: Self.keyringAccount(id)); secure.set(nil, for: Self.holdersAccount(id)); secure.set(nil, for: Self.encKeysAccount(id)) }
        knownHolders = []
        if case .ready = mode { mode = .locked }
    }

    // MARK: State machine

    func refresh() async { await evaluate() }

    /// Reads `GET /v1/vault` and moves to the right state. Called by every sync round, the approval screen's poll and
    /// the live socket. Never throws: problems end up in `facade.lastError` / `.failed`.
    func evaluate() async {
        guard let t = await api.tokens else { return }
        if evaluating { evaluateAgain = true; return }
        evaluating = true
        defer {
            evaluating = false
            if evaluateAgain { evaluateAgain = false; Task { await self.evaluate() } }
        }
        if accountId != t.accountId { accountChanged(t) }
        let generation = keyGeneration
        let info: VaultInfo
        do {
            info = VaultInfo(try await api.request("GET", "/v1/vault"))
        } catch let e as CloudError where (e.status == 404 || e.status == 405) && !knownEncrypted(t.accountId) {
            mode = .legacy                       // a Melon Cloud without encrypted sync
            facade?.state = .off
            return
        } catch {
            if keyring == nil, case .checking? = facade?.state { facade?.state = .failed(error.localizedDescription) }
            return
        }
        rememberEncrypted(t.accountId)
        if generation != keyGeneration { evaluateAgain = true; return }   // the key changed meanwhile: ask again
        if keyring == nil, facade?.state == .off { facade?.state = .checking }
        let stored = storedKeyring(t.accountId)
        switch VaultSync.decide(info, keyring: stored, accountId: t.accountId) {
        case .ready:
            adopt(stored!, info: info)
        case .create:
            if stored != nil {                   // the vault was reset elsewhere: what we hold is gone
                dropKeyring()
                passwords.clear(accountId: t.accountId)
                publishPasswords()
                sync?.vaultWasReset()
            }
            mode = .locked
            await prepareFirstDevice(accountId: t.accountId)
        case .openEnvelope(let env):
            mode = .locked
            do {
                let k = try await openEnvelope(env, accountId: t.accountId, deviceId: t.deviceId, current: stored)
                adopt(k, info: info)
                rememberHolders([env.issuer])
                facade?.lastError = nil
            } catch {
                log.error("refused an envelope: \(error.localizedDescription, privacy: .public)")
                facade?.lastError = error.localizedDescription
                await requestKey()
            }
        case .request:
            if stored != nil { dropKeyring() }   // removed from the account's key (rotated without this phone)
            mode = .locked
            await requestKey()
        }
    }

    private func adopt(_ k: Keyring, info: VaultInfo?) {
        let wasReady = keyring != nil
        if storedKeyring(k.accountId) != k { store(k) }
        mode = .ready(k)
        pendingFirst = nil
        pendingExtras = []
        requestExpiresAt = nil
        declined = false
        stopWaiting()
        facade?.state = .ready
        if let info { setRequests(info.requests) }
        if let info, info.envelope == nil { Task { try? await self.putSelfEnvelope(k) } }
        Task { await self.publishProfile(k) }
        if !wasReady { sync?.syncSoon() }
    }

    private func setRequests(_ list: [VaultKeyRequest]) {
        let now = Date()
        let me = cloudDeviceId ?? "", account = accountId ?? ""
        requests = Dictionary(list.filter { $0.deviceId != cloudDeviceId && $0.encPublicKey != nil && $0.expiresAt > now }
            .map { ($0.deviceId, $0.opened(accountId: account, to: me, encryption: device.encryption)) }, uniquingKeysWith: { $1 })
        publishApprovals()
    }

    // MARK: Device profile (§3a)

    /// This phone's name and platform as the other devices show them. Melon Cloud only ever gets them sealed.
    private var myProfile: DeviceProfile { DeviceProfile(name: DeviceInfo.name, platform: "ios") }
    static func profileAccount(_ accountId: String) -> String { "vault-profile-\(accountId)" }

    /// Stores this phone's profile sealed with the account key (`PUT /v1/account/device-profile`), again whenever the
    /// epoch or the name changes; it also clears any plaintext name an older build left on Melon Cloud.
    func publishProfile(_ k: Keyring) async {
        guard let t = await api.tokens else { return }
        var profile = myProfile
        profile.enc = device.encPublicKey
        let stamp = Data("\(k.epoch)|\(profile.name)|\(device.encPublicKey)".utf8)
        if secure.data(Self.profileAccount(t.accountId)) == stamp { return }
        guard let sealed = try? Vault.sealDeviceProfile(k, deviceId: t.deviceId, profile: profile) else { return }
        do {
            _ = try await api.request("PUT", "/v1/account/device-profile", body: ["profile": JSON(sealed.jsonValue)])
            secure.set(stamp, for: Self.profileAccount(t.accountId))
        } catch {
            log.warning("sealed device profile not stored: \(error.localizedDescription, privacy: .public)")
        }
    }

    /// A device's name and platform from an entry of `GET /v1/account`: its sealed profile opened with the account key,
    /// else the plaintext copy a device on an older build still has there.
    func profile(of entry: JSON) -> DeviceProfile? {
        if let k = keyring, let id = entry["id"]?.string, let sealed = entry["profile"], sealed != .null,
           let p = Vault.openDeviceProfile(k, deviceId: id, sealed: sealed.vaultValue) { return p }
        if let n = entry["name"]?.string, !n.isEmpty { return DeviceProfile(name: n, platform: entry["platform"]?.string ?? "") }
        return nil
    }

    /// This phone's profile sealed to each other device with an encryption key, for its key request.
    private func joinProfiles() async -> JSON {
        guard let t = await api.tokens, let account = try? await api.request("GET", "/v1/account") else { return [:] }
        var out: [String: JSON] = [:]
        for d in account["devices"]?.array ?? [] {
            guard let id = d["id"]?.string, id != t.deviceId, let raw = d["encPublicKey"]?.string.flatMap(B64U.decode),
                  let pub = try? Curve25519.KeyAgreement.PublicKey(rawRepresentation: raw),
                  let sealed = try? Vault.sealJoinProfile(myProfile, accountId: t.accountId, from: t.deviceId, to: id, encPublicKey: pub)
            else { continue }
            out[id] = .string(sealed)
        }
        return .object(out)
    }

    private func publishApprovals() {
        facade?.approvals = requests.values.sorted { ($0.requestedAt, $0.deviceId) < ($1.requestedAt, $1.deviceId) }.compactMap { r in
            guard let w = r.words else { return nil }
            return DeviceApprovalRequest(id: r.deviceId, name: r.name, platform: r.platform, words: w, expiresAt: r.expiresAt)
        }
    }

    // MARK: First device

    private func prepareFirstDevice(accountId: String) async {
        if let p = pendingFirst, p.keyring.accountId == accountId {
            facade?.state = .newRecoveryKey(words: Vault.recoveryWords(from: p.recoveryKey) ?? [])
            return
        }
        // Merge what the account already has (readable records from before encrypted sync) before `init` deletes it.
        do { pendingExtras = try await sync?.pullEverythingReadable() ?? [] } catch {
            facade?.state = .failed(error.localizedDescription)
            return
        }
        let r = Vault.newRecoveryKey()
        pendingFirst = (Keyring.new(accountId: accountId, recoveryKey: r), r)
        facade?.state = .newRecoveryKey(words: Vault.recoveryWords(from: r) ?? [])
    }

    func finishSetup() async throws {
        guard let t = await api.tokens, let first = pendingFirst else { return }
        let k = first.keyring
        let env = try VaultSync.makeEnvelope(k, accountId: t.accountId, deviceId: t.deviceId, encPublicKey: device.encPublicKey,
                                             issuer: t.deviceId, signing: device.signing)
        let recovery = JSON(try Vault.sealRecovery(k).jsonValue)
        do {
            _ = try await api.request("POST", "/v1/vault/init", body: ["epoch": 1, "envelope": env.bareJSON, "recovery": recovery])
        } catch let e as CloudError where e.code == "vault_exists" {
            // Another device made it first: ask it for the key instead.
            pendingFirst = nil
            pendingExtras = []
            await evaluate()
            return
        } catch let e as CloudError {
            throw e.kitError
        }
        let extras = pendingExtras
        adopt(k, info: nil)
        sync?.reuploadAfterInit(k, extras: extras)
    }

    // MARK: Opening an envelope

    private func openEnvelope(_ env: VaultEnvelope, accountId: String, deviceId: String, current: Keyring?) async throws -> Keyring {
        let account = try await api.request("GET", "/v1/account")
        var keys: [String: String] = [:]
        for d in account["devices"]?.array ?? [] {
            if let id = d["id"]?.string, let pk = d["publicKey"]?.string, !pk.isEmpty { keys[id] = pk }
        }
        let k = try VaultSync.openEnvelope(env, accountId: accountId, deviceId: deviceId, issuerKeys: keys, encryption: device.encryption)
        if let current, VaultSync.continues(k, from: current) { return k }   // a rotation: it still opens all we could
        guard try await opensExistingData(k) else { throw VaultSyncError.refused }
        return k
    }

    /// The existing-data check: when the account has any live record, at least one must open with `k`.
    func opensExistingData(_ k: Keyring) async throws -> Bool {
        var cursor = 0
        var sawLive = false
        while true {
            let r = try await api.request("GET", "/v1/sync/pull?cursor=\(cursor)&limit=500")
            if r["reset"]?.bool == true {
                guard cursor != 0 else { return !sawLive }
                cursor = 0
                continue
            }
            switch VaultSync.check(k, records: r["records"]?.array ?? []) {
            case .opens: return true
            case .refused: sawLive = true
            case .noData: break
            }
            guard r["more"]?.bool == true, let next = r["cursor"]?.int, next > cursor else { return !sawLive }
            cursor = next
        }
    }

    private func putSelfEnvelope(_ k: Keyring) async throws {
        guard let t = await api.tokens else { return }
        let env = try VaultSync.makeEnvelope(k, accountId: t.accountId, deviceId: t.deviceId, encPublicKey: device.encPublicKey,
                                             issuer: t.deviceId, signing: device.signing)
        _ = try await api.request("PUT", "/v1/vault/self", body: env.json)
    }

    // MARK: Asking for the key

    private func requestKey(force: Bool = false) async {
        // The demo account signed in with its recovery words (`ReviewUnlock`): unlock with them, no approval needed.
        if let review = ReviewUnlock.take() {
            do {
                try await useRecoveryKey(review)
                return
            } catch {
                facade?.lastError = error.localizedDescription
            }
        }
        if declined && !force {
            facade?.state = .waitingForApproval(words: words, expiresAt: nil, declined: true)
            return
        }
        if !force, let exp = requestExpiresAt, exp.timeIntervalSinceNow > 5 {
            facade?.state = .waitingForApproval(words: words, expiresAt: exp, declined: false)
            startWaiting()
            return
        }
        do {
            let profiles = await joinProfiles()
            let r = try await api.request("POST", "/v1/vault/request", body: profiles == [:] ? [:] : ["profiles": profiles])
            requestExpiresAt = VaultKeyRequest(r)?.expiresAt ?? Date().addingTimeInterval(VaultKeyRequest.ttl)
            declined = false
            facade?.state = .waitingForApproval(words: words, expiresAt: requestExpiresAt, declined: false)
        } catch {
            facade?.lastError = error.localizedDescription
            facade?.state = .waitingForApproval(words: words, expiresAt: nil, declined: false)
        }
        startWaiting()
    }

    func askAgain() async {
        declined = false
        facade?.lastError = nil
        await requestKey(force: true)
    }

    private func startWaiting() {
        guard waitTask == nil else { return }
        waitTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let interval = self?.waitPollInterval else { return }
                try? await Task.sleep(for: interval)
                guard !Task.isCancelled, let self, self.keyring == nil, !self.declined else { return }
                await self.evaluate()        // re-requests once the request expired
            }
        }
    }

    private func stopWaiting() {
        waitTask?.cancel()
        waitTask = nil
    }

    // MARK: Recovery and reset

    func useRecoveryKey(_ words: String) async throws {
        let r = try Vault.parseRecoveryWords(words)
        guard let t = await api.tokens else { throw MelonKitError.notSignedIn }
        let res: JSON
        do { res = try await api.request("GET", "/v1/vault/recovery") } catch let e as CloudError {
            throw e.status == 404 ? VaultSyncError.noRecovery : e.kitError
        }
        guard let box = res["recovery"].flatMap({ RecoveryBox(json: $0.vaultValue) }) else { throw VaultSyncError.noRecovery }
        guard let k = Vault.openRecovery(box, recoveryKey: r, accountId: t.accountId) else { throw VaultSyncError.badRecovery }
        guard try await opensExistingData(k) else { throw VaultSyncError.refused }
        do { try await putSelfEnvelope(k) } catch let e as CloudError { throw e.kitError }
        facade?.lastError = nil
        adopt(k, info: nil)
    }

    func resetSync(confirmEmail: String) async throws {
        do {
            _ = try await api.request("DELETE", "/v1/vault", body: ["confirm": .string(confirmEmail.trimmingCharacters(in: .whitespaces))])
        } catch let e as CloudError {
            throw e.kitError
        }
        await vaultReset()
    }

    /// The vault is gone (reset here or elsewhere): drop the key and every synced copy, then start over.
    func vaultReset() async {
        dropKeyring()
        if let id = accountId { passwords.clear(accountId: id) }
        publishPasswords()
        reset(state: .checking)
        mode = .locked
        sync?.vaultWasReset()
        await evaluate()
    }

    // MARK: Approving other devices

    /// `words`: the ones the person compared. A request replaced meanwhile has others and isn't approved.
    func approve(_ deviceId: String, words: String) async throws {
        guard let k = keyring, let t = await api.tokens else { throw MelonKitError.notSignedIn }
        guard let req = requests[deviceId], let enc = req.encPublicKey else {
            throw MelonKitError.server(code: "not_found", message: "That request expired or was answered on another device.")
        }
        guard req.words == words else {
            throw MelonKitError.server(code: "conflict", message: "That request changed. Compare the new codes, then approve it.")
        }
        let env = try VaultSync.makeEnvelope(k, accountId: t.accountId, deviceId: deviceId, encPublicKey: enc, issuer: t.deviceId,
                                             signing: device.signing)
        do {
            _ = try await api.request("PUT", "/v1/vault/envelopes/\(deviceId)", body: env.json)
        } catch let e as CloudError {
            if e.status == 404 { resolved(deviceId) }
            if e.code == "stale_epoch" { Task { await self.evaluate() } }
            throw e.kitError
        }
        rememberHolders([deviceId])
        rememberEncKeys([deviceId: enc])
        resolved(deviceId)
    }

    func decline(_ deviceId: String) async {
        _ = try? await api.request("DELETE", "/v1/vault/requests/\(deviceId)")
        resolved(deviceId)
    }

    private func resolved(_ deviceId: String) {
        requests[deviceId] = nil
        publishApprovals()
    }

    // MARK: Rotation

    func prepareNewRecoveryKey() {
        let r = Vault.newRecoveryKey()
        pendingNewRecovery = r
        facade?.pendingRecoveryWords = Vault.recoveryWords(from: r)
    }

    func cancelNewRecoveryKey() { pendingNewRecovery = nil }

    func commitNewRecoveryKey() async throws {
        guard let k = keyring, let r = pendingNewRecovery else { return }
        try await rotate(to: k.withNewRecovery(recoveryKey: r), removing: nil)
        pendingNewRecovery = nil
        facade?.pendingRecoveryWords = nil
    }

    /// A new epoch sealed to every remaining device that has an encryption key, plus the recovery envelope
    /// (`POST /v1/vault/rotate`). `removing`: the device being signed out, which gets no envelope.
    func rotate(to new: Keyring, removing: String?) async throws {
        guard let t = await api.tokens, let current = keyring else { throw MelonKitError.notSignedIn }
        var sealedTo: [String: String] = [:]
        do {
            let account = try await api.request("GET", "/v1/account")
            let info = VaultInfo(try await api.request("GET", "/v1/vault"))
            var deviceKeys: [String: String] = [:]
            for d in account["devices"]?.array ?? [] {
                if let id = d["id"]?.string, let pk = d["publicKey"]?.string, !pk.isEmpty { deviceKeys[id] = pk }
            }
            // Only verified holders get the new key: a device that was never approved (or that the cloud added) asks again.
            let trusted = VaultSync.verifiedHolders(accountId: t.accountId, selfId: t.deviceId, known: knownHolders,
                                                    holders: info.holders, deviceKeys: deviceKeys)
            var envelopes: [String: JSON] = [:]
            sealedTo = [t.deviceId: device.encPublicKey]
            for d in account["devices"]?.array ?? [] {
                guard let id = d["id"]?.string, id != removing, id != t.deviceId, trusted.contains(id),
                      let enc = verifiedEnc(current, d, accountId: t.accountId) else { continue }
                sealedTo[id] = enc
                envelopes[id] = try VaultSync.makeEnvelope(new, accountId: t.accountId, deviceId: id, encPublicKey: enc,
                                                           issuer: t.deviceId, signing: device.signing).bareJSON
            }
            envelopes[t.deviceId] = try VaultSync.makeEnvelope(new, accountId: t.accountId, deviceId: t.deviceId,
                                                               encPublicKey: device.encPublicKey, issuer: t.deviceId,
                                                               signing: device.signing).bareJSON
            _ = try await api.request("POST", "/v1/vault/rotate", body: [
                "epoch": .number(Double(new.epoch)), "envelopes": .object(envelopes), "recovery": JSON(try Vault.sealRecovery(new).jsonValue),
            ])
        } catch let e as CloudError {
            if e.code == "stale_epoch" { Task { await self.evaluate() } }
            throw e.kitError
        }
        store(new)
        mode = .ready(new)
        rememberHolders(sealedTo.keys)
        rememberEncKeys(sealedTo.filter { $0.key != t.deviceId })
        sync?.syncSoon()
    }

    // MARK: Live

    /// A `/v1/sync/live` frame whose type starts with `vault-`.
    func live(_ m: JSON) {
        switch m["type"]?.string {
        case "vault-request", "vault-envelope", "vault-rotated":
            Task { await evaluate() }
        case "vault-resolved":
            if let id = m["deviceId"]?.string {
                if m["approved"]?.bool == true, keyring != nil { rememberHolders([id]) }
                resolved(id)
            }
        case "vault-declined":
            guard keyring == nil else { return }
            declined = true
            stopWaiting()
            facade?.state = .waitingForApproval(words: words, expiresAt: nil, declined: true)
        case "vault-reset":
            Task { await vaultReset() }
        default: break
        }
    }

    // MARK: Records

    /// A record that didn't open is ignored and reported once.
    func reportUnopened(_ key: String, epoch: Int?) {
        guard unopened.insert(key).inserted else { return }
        log.error("a synced record didn't open (\(key, privacy: .public), epoch \(epoch ?? -1)); ignored")
        if let e = epoch, let k = keyring, e > k.epoch { Task { await evaluate() } }   // a rotation we haven't seen yet
    }

    // MARK: Passwords

    func password(for id: String) -> String? { passwords.logins[id]?.password }

    func publishPasswords() {
        let list = passwords.logins.compactMap { id, l -> SavedPassword? in
            l.blocked ? nil : SavedPassword(id: id, origin: l.origin, username: l.username, profileId: l.profileId)
        }.sorted { ($0.site, $0.username, $0.id) < ($1.site, $1.username, $1.id) }
        if facade?.passwords != list { facade?.passwords = list }
    }
}

/// Synced passwords, decrypted, in the Keychain (`AfterFirstUnlockThisDeviceOnly`, never synced by iCloud): one item per
/// account holding every login by record id. Read-only on the phone; another device's deletion removes them here.
final class PasswordVault {
    struct Login: Codable, Equatable, Sendable {
        var profileId: String
        var origin: String
        var username: String
        var password: String
        var blocked: Bool
    }

    let secure: SecureStore
    private(set) var logins: [String: Login] = [:]
    private(set) var hlcs: [String: String] = [:]
    private var accountId: String?

    private struct Stored: Codable { var logins: [String: Login]; var hlcs: [String: String] }

    init(secure: SecureStore) { self.secure = secure }

    static func account(_ accountId: String) -> String { "vault-passwords-\(accountId)" }

    func load(accountId: String) {
        guard self.accountId != accountId else { return }
        self.accountId = accountId
        let s = secure.codable(Stored.self, Self.account(accountId))
        logins = s?.logins ?? [:]
        hlcs = s?.hlcs ?? [:]
    }

    func save() {
        guard let accountId else { return }
        secure.setCodable(Stored(logins: logins, hlcs: hlcs), for: Self.account(accountId))
    }

    func clear(accountId: String) {
        secure.set(nil, for: Self.account(accountId))
        if self.accountId == accountId { logins = [:]; hlcs = [:] }
    }

    /// The record data of `passwords` (`{ profileId, origin, username, password, blocked }`) as a login.
    static func login(_ d: JSON) -> Login? {
        guard let p = d["profileId"]?.string, let o = d["origin"]?.string else { return nil }
        return Login(profileId: p, origin: o, username: d["username"]?.string ?? "", password: d["password"]?.string ?? "",
                     blocked: d["blocked"]?.bool ?? false)
    }

    /// Applies one record (nil data = deleted). Returns whether anything changed.
    @discardableResult
    func apply(id: String, hlc: String, data: JSON?) -> Bool {
        if let h = hlcs[id], h >= hlc { return false }
        hlcs[id] = hlc
        if let data, let l = Self.login(data) { logins[id] = l } else { logins[id] = nil }
        return true
    }

    func isNewer(id: String, hlc: String) -> Bool { hlcs[id].map { $0 < hlc } ?? true }

    /// After a full re-pull: forget what the server no longer has.
    func keepOnly(_ ids: Set<String>) {
        for id in logins.keys where !ids.contains(id) { logins[id] = nil }
        for id in hlcs.keys where !ids.contains(id) { hlcs[id] = nil }
    }

    func removeAll() { logins = [:]; hlcs = [:] }
}
