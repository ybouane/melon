#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif
import Foundation
import MelonVault
#if canImport(os)
import os
#endif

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
    /// The offered key that isn't the one held before, and the one the person accepted.
    private var changedKey: String?
    private var acceptedKey: String?
    private var meta = Meta()

    struct Meta: Codable, Equatable {
        struct Owed: Codable, Equatable { var removed: [String]; var epoch: Int }
        struct Seen: Codable, Equatable { var epoch: Int; var ids: [String] }
        var pins: [String: DevicePin] = [:]
        /// A device was removed and the key hasn't changed since: retried until it has.
        var pendingRotation: Owed?
        /// Who Melon Cloud listed as holding the current epoch's key: one vanishing from it (and the account) was removed.
        var seenHolders: Seen?
    }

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

    /// This phone's three codes (the first groups of its Ed25519 key's fingerprint).
    var words: String { Vault.deviceWords(device.signing.publicKey) }

    // MARK: Account

    /// Sign-in, sign-out or another account. A signed-out account's keyring and passwords are deleted from the Keychain.
    func accountChanged(_ tokens: CloudTokens?) {
        if let previous = accountId, previous != tokens?.accountId {
            secure.set(nil, for: Self.keyringAccount(previous))
            secure.set(nil, for: Self.holdersAccount(previous))
            secure.set(nil, for: Self.metaAccount(previous))
            knownHolders = []
            meta = Meta()
            changedKey = nil
            acceptedKey = nil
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
        meta = secure.codable(Meta.self, Self.metaAccount(id)) ?? Meta()
        publishPasswords()
        if let k = storedKeyring(id), anchor(id) == nil { saveAnchor(k) }     // held since before anchors
        // Known at launch (offline too); every sync confirms it against GET /v1/vault before pushing.
        if mode == .unknown, let k = storedKeyring(id) { mode = .ready(k); facade?.state = .ready }
    }

    // MARK: Continuity

    /// Kept through sign-outs: what this phone last held, per account.
    static func anchorAccount(_ accountId: String) -> String { "vault-anchor-\(accountId)" }
    static func metaAccount(_ accountId: String) -> String { "vault-meta-\(accountId)" }

    private func anchor(_ accountId: String) -> KeyringAnchor? { secure.codable(KeyringAnchor.self, Self.anchorAccount(accountId)) }
    private func saveAnchor(_ k: Keyring) { secure.setCodable(KeyringAnchor(k), for: Self.anchorAccount(k.accountId)) }

    /// Whether this phone ever held this account's key: from then on nothing unsealed is taken.
    var heldVault: Bool { accountId.map { anchor($0) != nil || storedKeyring($0) != nil } ?? false }

    private func updateMeta(_ change: (inout Meta) -> Void) {
        guard let accountId else { return }
        var next = meta
        change(&next)
        guard next != meta else { return }
        meta = next
        secure.setCodable(next, for: Self.metaAccount(accountId))
    }

    /// "Sync was reset on another device": the person takes the new key.
    func acceptNewKey() async {
        guard let changedKey else { return }
        acceptedKey = changedKey
        facade?.lastError = nil
        facade?.state = .checking
        await evaluate()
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
        facade?.heldDeletes = 0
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

    private func storedKeyring(_ accountId: String) -> Keyring? {
        guard let d = secure.data(Self.keyringAccount(accountId)), let j = JSONValue.parse(d), let k = Keyring(json: j),
              k.accountId == accountId else { return nil }
        return k
    }

    private func store(_ k: Keyring) {
        secure.set(k.canonicalData, for: Self.keyringAccount(k.accountId))
        keyGeneration += 1
    }

    private func dropKeyring() {
        keyGeneration += 1
        if let id = accountId { secure.set(nil, for: Self.keyringAccount(id)); secure.set(nil, for: Self.holdersAccount(id)) }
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
        } catch let e as CloudError where e.status == 404 || e.status == 405 {
            if heldVault {                       // never back to plain records once a key was held
                mode = .locked
                facade?.state = .failed(L("Melon Cloud isn't offering encrypted sync right now, so nothing is synced."))
                return
            }
            mode = .legacy                       // a Melon Cloud without encrypted sync
            facade?.state = .off
            return
        } catch {
            if keyring == nil, case .checking? = facade?.state { facade?.state = .failed(error.localizedDescription) }
            return
        }
        if generation != keyGeneration { evaluateAgain = true; return }   // the key changed meanwhile: ask again
        if keyring == nil, facade?.state == .off { facade?.state = .checking }
        let stored = storedKeyring(t.accountId)
        switch VaultSync.decide(info, keyring: stored, accountId: t.accountId) {
        case .ready:
            adopt(stored!, info: info)
            await upkeep(info)
        case .create:
            if stored != nil {                   // the vault was reset elsewhere: what we hold is gone
                dropKeyring()
                passwords.clear(accountId: t.accountId)
                publishPasswords()
                sync?.vaultWasReset()
            }
            mode = .locked
            // An account that had a vault has nothing readable left that this phone should take in.
            await prepareFirstDevice(accountId: t.accountId, merge: !info.hadVault && anchor(t.accountId) == nil)
        case .openEnvelope(let env):
            mode = .locked
            do {
                let k = try await openEnvelope(env, accountId: t.accountId, deviceId: t.deviceId, current: stored)
                acceptedKey = nil
                changedKey = nil
                adopt(k, info: info)
                rememberHolders([env.issuer])
                facade?.lastError = nil
                await upkeep(info)
            } catch VaultSyncError.changed(let id) {
                changedKey = id
                if stored != nil {
                    dropKeyring()
                    passwords.clear(accountId: t.accountId)
                    publishPasswords()
                    sync?.vaultWasReset()
                }
                stopWaiting()
                facade?.state = .changed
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
        if anchor(k.accountId) != KeyringAnchor(k) { saveAnchor(k) }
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

    /// After a round with the key: become trusted, register the authority key, finish a rotation that is owed.
    private func upkeep(_ info: VaultInfo) async {
        guard let k = keyring, let t = await api.tokens, k.epoch == info.epoch else { return }
        do {
            // Recovered on an older build: the envelope is stored again, now with proof that this phone holds the key.
            if info.trusted == false, info.authority != nil {
                try await putSelfEnvelope(k)
            } else if info.trusted == true, info.authority == nil, let a = Vault.authorityKey(k) {
                _ = try await api.request("PUT", "/v1/vault/authority", body: [
                    "epoch": .number(Double(k.epoch)), "publicKey": .string(B64U.encode(a.publicKey.rawRepresentation)),
                ])
            }
        } catch {
            log.warning("vault upkeep: \(error.localizedDescription, privacy: .public)")
        }
        // A holder that vanished at this epoch and from the account was removed by someone who couldn't change the key.
        let listed = info.holders.filter { $0.epoch == k.epoch }.map(\.deviceId)
        guard listed.contains(t.deviceId) else { return }
        let missing = meta.seenHolders?.epoch == k.epoch ? (meta.seenHolders?.ids ?? []).filter { $0 != t.deviceId && !listed.contains($0) } : []
        var gone: [String] = []
        if !missing.isEmpty {
            guard let account = try? await api.request("GET", "/v1/account"), let devices = account["devices"]?.array else { return }
            let ids = Set(devices.compactMap { $0["id"]?.string })
            gone = missing.filter { !ids.contains($0) }
        }
        updateMeta { m in
            m.seenHolders = .init(epoch: k.epoch, ids: listed.sorted())
            if !gone.isEmpty { m.pendingRotation = .init(removed: Array(Set((m.pendingRotation?.removed ?? []) + gone)).sorted(), epoch: k.epoch) }
        }
        guard let owed = meta.pendingRotation else { return }
        if k.epoch > owed.epoch { updateMeta { $0.pendingRotation = nil }; return }   // changed since
        guard info.trusted != false else { return }
        do {
            try await rotate(to: k.rotated(), removing: owed.removed.first)
        } catch {
            log.warning("sync key not rotated yet: \(error.localizedDescription, privacy: .public)")
        }
    }

    private func setRequests(_ list: [VaultKeyRequest]) {
        let now = Date()
        let me = cloudDeviceId ?? "", account = accountId ?? ""
        requests = Dictionary(list.filter { $0.deviceId != cloudDeviceId && $0.encPublicKey != nil && $0.expiresAt > now && $0.keysAuthentic(accountId: account) }
            .map { ($0.deviceId, $0.opened(accountId: account, to: me, encryption: device.encryption)) }, uniquingKeysWith: { $1 })
        publishApprovals()
    }

    // MARK: Device profile (§3a)

    /// This phone's name and platform as the other devices show them. Melon Cloud only ever gets them sealed.
    private var myProfile: DeviceProfile { DeviceProfile(name: DeviceInfo.name, platform: MelonPlatform.name) }
    /// With this phone's own keys: what goes in the profile sealed with the account key.
    private var myKeyedProfile: DeviceProfile { DeviceProfile(name: DeviceInfo.name, platform: MelonPlatform.name, edPub: device.publicKey, encPub: device.encPublicKey) }
    static func profileAccount(_ accountId: String) -> String { "vault-profile-\(accountId)" }

    /// Stores this phone's profile sealed with the account key (`PUT /v1/account/device-profile`), again whenever the
    /// epoch or the name changes; it also clears any plaintext name an older build left on Melon Cloud.
    func publishProfile(_ k: Keyring) async {
        guard let t = await api.tokens else { return }
        let stamp = Data("\(k.epoch)|\(myProfile.name)|keys".utf8)
        if secure.data(Self.profileAccount(t.accountId)) == stamp { return }
        guard let sealed = try? Vault.sealDeviceProfile(k, deviceId: t.deviceId, profile: myKeyedProfile) else { return }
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
            return DeviceApprovalRequest(id: r.deviceId, name: r.name, platform: r.platform, words: w, expiresAt: r.expiresAt,
                                         unsigned: r.encSig == nil)
        }
    }

    // MARK: First device

    private func prepareFirstDevice(accountId: String, merge: Bool) async {
        if let p = pendingFirst, p.keyring.accountId == accountId {
            facade?.state = .newRecoveryKey(words: Vault.recoveryWords(from: p.recoveryKey) ?? [])
            return
        }
        // Merge what the account already has (readable records from before encrypted sync) before `init` deletes it.
        do { pendingExtras = merge ? try await sync?.pullEverythingReadable() ?? [] : [] } catch {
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
            var body: [String: JSON] = ["epoch": 1, "envelope": env.bareJSON, "recovery": recovery]
            if let a = Vault.authorityKey(k) { body["authority"] = .string(B64U.encode(a.publicKey.rawRepresentation)) }
            _ = try await api.request("POST", "/v1/vault/init", body: .object(body))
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
        if let a = anchor(accountId) {
            if a.continues(k) { return k }                                    // a rotation of the key held before
            // Another key than the one held before is taken only when the person says so.
            let id = KeyringAnchor(k).idKey
            guard acceptedKey == id else { throw VaultSyncError.changed(id: id) }
        }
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
        var body = env.json.object ?? [:]
        // Proof that this phone holds the account key, not only a sign-in.
        if let a = Vault.authorityKey(k),
           let statement = Vault.selfStatement(accountId: t.accountId, deviceId: t.deviceId, epoch: k.epoch, sealed: env.sealed) {
            body["proof"] = .string(B64U.encode(try a.signature(for: statement)))
        }
        _ = try await api.request("PUT", "/v1/vault/self", body: .object(body))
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
        // This person reset it: the next key is expected to be a new one.
        if let id = accountId { secure.set(nil, for: Self.anchorAccount(id)) }
        changedKey = nil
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

    func approve(_ deviceId: String) async throws {
        guard let k = keyring, let t = await api.tokens else { throw MelonKitError.notSignedIn }
        guard let req = requests[deviceId], let enc = req.encPublicKey else {
            throw MelonKitError.server(code: "not_found", message: L("That request expired or was answered on another device."))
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
        if let ed = req.publicKey { updateMeta { $0.pins[deviceId] = DevicePin(ed: ed, enc: enc) } }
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
        guard let t = await api.tokens else { throw MelonKitError.notSignedIn }
        var sealedTo: [String] = []
        var pinned: [String: DevicePin] = [:]
        do {
            let account = try await api.request("GET", "/v1/account")
            let info = VaultInfo(try await api.request("GET", "/v1/vault"))
            let current = keyring
            var deviceKeys: [String: String] = [:]
            // Keys written inside a profile sealed with the current key: only a holder of it can have said so.
            var sealedKeys: [String: DeviceProfile] = [:]
            for d in account["devices"]?.array ?? [] {
                guard let id = d["id"]?.string else { continue }
                if let pk = meta.pins[id]?.ed ?? d["publicKey"]?.string, !pk.isEmpty { deviceKeys[id] = pk }
                if let current, let sealed = d["profile"], sealed["e"]?.int == current.epoch,
                   let p = Vault.openDeviceProfile(current, deviceId: id, sealed: sealed.vaultValue), p.edPub != nil, p.encPub != nil {
                    sealedKeys[id] = p
                }
            }
            // A device that recovered with the words signed its own envelope: its sealed profile shows it holds the key.
            let known = knownHolders.union(info.holders.filter { $0.issuer == $0.deviceId && sealedKeys[$0.deviceId] != nil }.map(\.deviceId))
            // Only verified holders get the new key: a device that was never approved (or that the cloud added) asks again.
            let trusted = VaultSync.verifiedHolders(accountId: t.accountId, selfId: t.deviceId, known: known,
                                                    holders: info.holders, deviceKeys: deviceKeys)
            var envelopes: [String: JSON] = [:]
            for d in account["devices"]?.array ?? [] {
                guard let id = d["id"]?.string, id != removing, id != t.deviceId, trusted.contains(id) else { continue }
                guard let enc = VaultSync.rotationKey(accountId: t.accountId, device: d, sealed: sealedKeys[id], pin: meta.pins[id]) else {
                    log.warning("a device's key changed since it was approved; it has to ask for the sync key again")
                    continue
                }
                envelopes[id] = try VaultSync.makeEnvelope(new, accountId: t.accountId, deviceId: id, encPublicKey: enc,
                                                           issuer: t.deviceId, signing: device.signing).bareJSON
                if let ed = sealedKeys[id]?.edPub ?? d["publicKey"]?.string { pinned[id] = DevicePin(ed: ed, enc: enc) }
            }
            envelopes[t.deviceId] = try VaultSync.makeEnvelope(new, accountId: t.accountId, deviceId: t.deviceId,
                                                               encPublicKey: device.encPublicKey, issuer: t.deviceId,
                                                               signing: device.signing).bareJSON
            sealedTo = Array(envelopes.keys)
            var body: [String: JSON] = [
                "epoch": .number(Double(new.epoch)), "envelopes": .object(envelopes), "recovery": JSON(try Vault.sealRecovery(new).jsonValue),
            ]
            if let a = Vault.authorityKey(new) { body["authority"] = .string(B64U.encode(a.publicKey.rawRepresentation)) }
            _ = try await api.request("POST", "/v1/vault/rotate", body: .object(body))
        } catch let e as CloudError {
            if e.code == "stale_epoch" { Task { await self.evaluate() } }
            throw e.kitError
        }
        store(new)
        saveAnchor(new)
        mode = .ready(new)
        rememberHolders(sealedTo)
        updateMeta { m in
            m.pendingRotation = nil
            m.pins.merge(pinned) { $1 }
            if let removing { m.pins[removing] = nil }
        }
        Task { await self.publishProfile(new) }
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

    /// A record whose proof doesn't match is ignored and reported once.
    func reportUnproven(_ key: String) {
        guard unopened.insert(key).inserted else { return }
        log.error("a synced record doesn't carry this account's proof (\(key, privacy: .public)); ignored")
    }

    // MARK: Held deletions

    func answerHeldDeletes(apply: Bool) { sync?.answerHeldDeletes(apply: apply) }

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
