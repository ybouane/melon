import Foundation
import Observation

// The surface the app's UI uses. Signatures here are a contract between the UI (ios/MelonMobile) and the
// implementation (the rest of MelonKit): change a signature only together with its callers.

public enum MelonKitError: Error, LocalizedError, Sendable {
    case notImplemented(String)
    case notSignedIn
    case cloudUnavailable
    case server(code: String, message: String)
    case noAccess(String)
    case offline(String)
    case identityMismatch
    case protocolError(String)

    public var errorDescription: String? {
        switch self {
        case .notImplemented(let what): L("{what} isn't available yet.", ["what": what])
        case .notSignedIn: L("Sign in to Melon to see your synced Spaces.")
        case .cloudUnavailable: L("Melon Cloud isn't configured in this build.")
        case .server(_, let message): message
        case .noAccess(let why): why
        case .offline(let why): why
        case .identityMismatch: L("This server's identity key changed. Melon stopped connecting to it: check the server, then pair again.")
        case .protocolError(let why): why
        }
    }
}

// MARK: - JSON

/// Dynamic JSON for RPC params/results and event payloads.
public enum JSON: Hashable, Sendable, Codable, ExpressibleByDictionaryLiteral, ExpressibleByArrayLiteral,
    ExpressibleByStringLiteral, ExpressibleByIntegerLiteral, ExpressibleByBooleanLiteral, ExpressibleByNilLiteral {
    case null, bool(Bool), number(Double), string(String), array([JSON]), object([String: JSON])

    public init(dictionaryLiteral elements: (String, JSON)...) { self = .object(Dictionary(elements, uniquingKeysWith: { $1 })) }
    public init(arrayLiteral elements: JSON...) { self = .array(elements) }
    public init(stringLiteral value: String) { self = .string(value) }
    public init(integerLiteral value: Int) { self = .number(Double(value)) }
    public init(booleanLiteral value: Bool) { self = .bool(value) }
    public init(nilLiteral: ()) { self = .null }

    public init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let n = try? c.decode(Double.self) { self = .number(n) }
        else if let s = try? c.decode(String.self) { self = .string(s) }
        else if let a = try? c.decode([JSON].self) { self = .array(a) }
        else { self = .object(try c.decode([String: JSON].self)) }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null: try c.encodeNil()
        case .bool(let b): try c.encode(b)
        case .number(let n): try c.encode(n)
        case .string(let s): try c.encode(s)
        case .array(let a): try c.encode(a)
        case .object(let o): try c.encode(o)
        }
    }

    public subscript(key: String) -> JSON? { if case .object(let o) = self { o[key] } else { nil } }
    public subscript(index: Int) -> JSON? { if case .array(let a) = self, a.indices.contains(index) { a[index] } else { nil } }
    public var string: String? { if case .string(let s) = self { s } else { nil } }
    public var number: Double? { if case .number(let n) = self { n } else { nil } }
    public var int: Int? { number.map { Int($0) } }
    public var bool: Bool? { if case .bool(let b) = self { b } else { nil } }
    public var array: [JSON]? { if case .array(let a) = self { a } else { nil } }
    public var object: [String: JSON]? { if case .object(let o) = self { o } else { nil } }

    /// Decode into a Codable type (round-trips through JSONEncoder).
    public func decode<T: Decodable>(_ type: T.Type) throws -> T {
        try JSONDecoder().decode(T.self, from: JSONEncoder().encode(self))
    }

    public static func from<T: Encodable>(_ value: T) throws -> JSON {
        try JSONDecoder().decode(JSON.self, from: JSONEncoder().encode(value))
    }
}

// MARK: - Account

@Observable @MainActor
public final class MelonAccount {
    public enum State: Equatable, Sendable {
        case unavailable                // no cloud configured in this build
        case signedOut
        case awaitingCode(email: String)
        case signedIn(email: String, deviceId: String)
    }

    public internal(set) var state: State = .signedOut
    public internal(set) var lastError: String?

    /// Set by the implementation (Cloud/AccountService.swift).
    @ObservationIgnored var impl: AccountImpl?

    public init() {}

    public func startSignIn(email: String) async throws { try await requireImpl().startSignIn(email: email, account: self) }
    public func verify(code: String) async throws { try await requireImpl().verify(code: code, account: self) }
    public func cancelSignIn() { state = .signedOut }
    public func signOut() async { await impl?.signOut(account: self) }
    /// Deletes the Melon account and everything synced with it (`confirmEmail` must be the account's email), then signs
    /// this phone out. Other devices are signed out when they next reach Melon Cloud.
    public func deleteAccount(confirmEmail: String) async throws { try await requireImpl().deleteAccount(confirmEmail: confirmEmail, account: self) }

    private func requireImpl() throws -> AccountImpl {
        guard let impl else { throw MelonKitError.cloudUnavailable }
        return impl
    }
}

@MainActor protocol AccountImpl: AnyObject {
    func startSignIn(email: String, account: MelonAccount) async throws
    func verify(code: String, account: MelonAccount) async throws
    func signOut(account: MelonAccount) async
    func deleteAccount(confirmEmail: String, account: MelonAccount) async throws
}

// MARK: - Synced Spaces

public enum SyncStatus: Equatable, Sendable {
    case off            // signed out / unavailable
    case syncing
    case upToDate(at: Date)
    case offline
    case failed(String)
    /// Sync is end-to-end encrypted and this phone doesn't have the account key yet (see `SyncVault`).
    case locked
}

/// The desktop Spaces the user chose to sync, with their tabs, folders and split layouts, kept live.
@Observable @MainActor
public final class SyncedSpacesStore {
    public internal(set) var spaces: [SyncedSpace] = []
    public internal(set) var tabs: [SyncedTab] = []
    public internal(set) var folders: [SyncedFolder] = []
    public internal(set) var splits: [String: SplitLayout] = [:]
    public internal(set) var shares: [String: SpaceShare] = [:]
    public internal(set) var status: SyncStatus = .off
    /// Account device names by id ("Yassine's MacBook Pro"), for "Running on …".
    public internal(set) var deviceNames: [String: String] = [:]

    @ObservationIgnored var impl: SyncImpl?

    public init() {}

    public func tabs(in spaceId: String) -> [SyncedTab] {
        EverywhereFavorites.tabs(in: spaceId, all: tabs, spaces: spaces).sorted { $0.order < $1.order }
    }
    /// A tab by id, also another profile's page of a favorite shown in every Space.
    public func tab(id: String) -> SyncedTab? {
        let primary = EverywhereFavorites.primaryId(id)
        guard let tab = tabs.first(where: { $0.id == primary }) else { return nil }
        guard primary != id else { return tab }
        let space = String(id.dropFirst(primary.count + 1))
        return tab.isEverywhere ? EverywhereFavorites.copy(tab, in: space) : nil
    }
    public func folders(in spaceId: String) -> [SyncedFolder] {
        folders.filter { $0.spaceId == spaceId }.sorted { $0.order < $1.order }
    }
    /// The split group a tab belongs to (nil for a single-view tab).
    public func split(of tab: SyncedTab) -> SplitLayout? { tab.splitId.flatMap { splits[$0] } }
    /// The tabs of a split group, in the layout's reading order.
    public func leaves(of split: SplitLayout) -> [SyncedTab] {
        let byId = Dictionary(tabs.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        return split.tree.leaves.compactMap { byId[$0] }
    }
    public func ownerName(of space: SyncedSpace) -> String? { space.ownerDeviceId.flatMap { deviceNames[$0] } }

    public func refresh() async { await impl?.refresh(store: self) }

    /// Tabs opened, navigated and closed on the phone in a synced Space: they sync to every device like any other
    /// device's (the phone is just another device). Split layouts are never written from the phone.
    /// `listPinned`: at the bottom of the Space's Pinned section (with this address as its pinned page), not of Today.
    public func openWebTab(spaceId: String, url: String, title: String, listPinned: Bool = false) -> SyncedTab? {
        impl?.openWebTab(spaceId: spaceId, url: url, title: title, listPinned: listPinned, store: self)
    }
    /// Rows moved by hand in a Space's sidebar (`SidebarMove.changes`): only their `order` is written.
    public func reorder(spaceId: String, _ changes: [SidebarMove.Change]) { impl?.reorder(spaceId: spaceId, changes, store: self) }
    public func updateWebTab(id: String, url: String, title: String) { impl?.updateWebTab(id: id, url: url, title: title, store: self) }
    /// A tool tab the phone opened (a terminal, an agent's run, Files…): a `tooltabs` record the Space's owner computer
    /// opens too, on the same live session (terminal `sid`, agent `runId`). Nil when the Space can't take it (not
    /// synced here, sync off): the caller keeps the tab on the phone instead.
    public func openToolTab(spaceId: String, kind: ToolKind, sid: String? = nil, runId: String? = nil, path: String? = nil,
                            title: String) -> SyncedTab? {
        impl?.openToolTab(spaceId: spaceId, kind: kind, sid: sid, runId: runId, path: path, title: title, store: self)
    }
    /// Closes a web or tool tab here and on the Space's other devices.
    /// "Show in All Spaces" on a web tab: it becomes a Favorite of every Space, or (off) stays one of its own only.
    public func setEverywhere(id: String, _ on: Bool) { impl?.setEverywhere(id: EverywhereFavorites.primaryId(id), on, store: self) }
    public func closeTab(id: String) { impl?.closeTab(id: EverywhereFavorites.primaryId(id), store: self) }
    /// Moves a web tab between the Space's Favorites, its Pinned section and Today (what the desktop's Pin / Favorite do).
    public func setPlacement(id: String, _ placement: SidebarPlacement) { impl?.setPlacement(id: EverywhereFavorites.primaryId(id), placement, store: self) }

    /// Switch a synced Space's "Available on all my devices" (docs/ACCOUNT-ACCESS.md). Written into its encrypted record;
    /// turning it off also narrows the server's account access, signing out the devices that were let in that way.
    public func setAvailableOnAllDevices(spaceId: String, _ on: Bool) { impl?.setAvailableOnAllDevices(spaceId: spaceId, on, store: self) }
}

@MainActor protocol SyncImpl: AnyObject {
    func setAvailableOnAllDevices(spaceId: String, _ on: Bool, store: SyncedSpacesStore)
    func refresh(store: SyncedSpacesStore) async
    func openWebTab(spaceId: String, url: String, title: String, listPinned: Bool, store: SyncedSpacesStore) -> SyncedTab?
    func reorder(spaceId: String, _ changes: [SidebarMove.Change], store: SyncedSpacesStore)
    func updateWebTab(id: String, url: String, title: String, store: SyncedSpacesStore)
    func openToolTab(spaceId: String, kind: ToolKind, sid: String?, runId: String?, path: String?, title: String,
                     store: SyncedSpacesStore) -> SyncedTab?
    func closeTab(id: String, store: SyncedSpacesStore)
    func setEverywhere(id: String, _ on: Bool, store: SyncedSpacesStore)
    func setPlacement(id: String, _ placement: SidebarPlacement, store: SyncedSpacesStore)
}

/// Where a web tab sits in a Space's sidebar.
public enum SidebarPlacement: Sendable { case today, pinned, favorite }

// MARK: - End-to-end encrypted sync (vault v1, docs/SYNC-E2E.md)

/// Another device asking this phone (which holds the account key) for the key.
public struct DeviceApprovalRequest: Identifiable, Hashable, Sendable {
    /// The requesting device's Melon Cloud id.
    public var id: String
    public var name: String
    /// "macos", "ios", …
    public var platform: String
    /// The three short codes the other device shows.
    public var words: String
    public var expiresAt: Date
    /// The asking device runs a build that doesn't sign its encryption key: the approval screen says so.
    public var unsigned: Bool

    public init(id: String, name: String, platform: String, words: String, expiresAt: Date, unsigned: Bool = false) {
        self.id = id
        self.name = name
        self.platform = platform
        self.words = words
        self.expiresAt = expiresAt
        self.unsigned = unsigned
    }

    public var platformName: String {
        switch platform.lowercased() {
        case "macos", "mac", "darwin": "Mac"
        case "ios": "iPhone"
        case "android": "Android"
        case "ipados": "iPad"
        case "linux": "Linux"
        case "windows", "win32": "Windows"
        case "": "device"
        default: platform
        }
    }
}

/// A password synced from another device (read-only on the phone). The password itself stays in the Keychain:
/// read it with `SyncVault.password(for:)` after the person authenticates.
public struct SavedPassword: Identifiable, Hashable, Sendable {
    public var id: String
    public var origin: String
    public var username: String
    public var profileId: String

    public init(id: String, origin: String, username: String, profileId: String) {
        self.id = id
        self.origin = origin
        self.username = username
        self.profileId = profileId
    }

    /// The site as people read it ("github.com").
    public var site: String {
        let host = URLComponents(string: origin)?.host ?? origin
        return host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
    }
}

/// The account key that encrypts sync. Melon Cloud stores synced data but can't read it: a new device gets the key from
/// another device (approved there after comparing three codes) or from the 24-word recovery key.
@Observable @MainActor
public final class SyncVault {
    public enum State: Equatable, Sendable {
        /// Signed out, or a Melon Cloud without encrypted sync.
        case off
        case checking
        /// This phone holds the key; sync runs.
        case ready
        /// This is the account's first device: show the recovery key, then `finishSetup()`.
        case newRecoveryKey(words: [String])
        /// Waiting for another device to approve this phone. `words` are this phone's codes.
        case waitingForApproval(words: String, expiresAt: Date?, declined: Bool)
        /// Sync was set up again elsewhere: nothing syncs until the person takes the new key (`acceptNewKey()`).
        case changed
        case failed(String)
    }

    public internal(set) var state: State = .off
    /// Devices asking this phone for the key.
    public internal(set) var approvals: [DeviceApprovalRequest] = []
    /// Synced passwords, by site.
    public internal(set) var passwords: [SavedPassword] = []
    /// Deletions from another device waiting for the person's answer (0: none).
    public internal(set) var heldDeletes = 0
    /// The words of a new recovery key being made ("Create New Recovery Key"), until committed or cancelled.
    public internal(set) var pendingRecoveryWords: [String]?
    /// The last problem worth showing (a refused key, a failed request).
    public internal(set) var lastError: String?

    @ObservationIgnored var impl: VaultImpl?

    public init() {}

    /// The person saved the recovery words: create the vault and upload this phone's data encrypted.
    public func finishSetup() async throws { try await requireImpl().finishSetup() }
    /// Unlock with the 24-word recovery key. Throws a `LocalizedError` naming the first wrong word.
    public func useRecoveryKey(_ words: String) async throws { try await requireImpl().useRecoveryKey(words) }
    /// Ask the other devices again (after a decline or expiry).
    public func askAgain() async { await impl?.askAgain() }
    /// After `.changed`: take the key of the new sync.
    public func acceptNewKey() async { await impl?.acceptNewKey() }
    /// About `heldDeletes`: delete those items here too, or keep them (and put them back on the other devices).
    public func answerHeldDeletes(apply: Bool) { impl?.answerHeldDeletes(apply: apply) }
    /// Last resort: delete every synced record and key of the account. `email` must be the account's.
    public func resetSync(confirmEmail email: String) async throws { try await requireImpl().resetSync(confirmEmail: email) }
    public func approve(_ request: DeviceApprovalRequest) async throws { try await requireImpl().approve(request.id) }
    public func decline(_ request: DeviceApprovalRequest) async { await impl?.decline(request.id) }
    /// Makes a new recovery key and puts its words in `pendingRecoveryWords`.
    public func prepareNewRecoveryKey() { impl?.prepareNewRecoveryKey() }
    /// Replaces the recovery key with the pending one (a new account-key epoch sealed to every device).
    public func commitNewRecoveryKey() async throws { try await requireImpl().commitNewRecoveryKey() }
    public func cancelNewRecoveryKey() { pendingRecoveryWords = nil; impl?.cancelNewRecoveryKey() }
    /// A synced password, read from the Keychain. Authenticate the person first.
    public func password(for id: String) -> String? { impl?.password(for: id) }
    /// Check the vault again now.
    public func refresh() async { await impl?.refresh() }

    private func requireImpl() throws -> VaultImpl {
        guard let impl else { throw MelonKitError.cloudUnavailable }
        return impl
    }
}

@MainActor protocol VaultImpl: AnyObject {
    func finishSetup() async throws
    func useRecoveryKey(_ words: String) async throws
    func askAgain() async
    func acceptNewKey() async
    func answerHeldDeletes(apply: Bool)
    func resetSync(confirmEmail: String) async throws
    func approve(_ deviceId: String) async throws
    func decline(_ deviceId: String) async
    func prepareNewRecoveryKey()
    func commitNewRecoveryKey() async throws
    func cancelNewRecoveryKey()
    func password(for id: String) -> String?
    func refresh() async
}

// MARK: - Environments

public enum EnvironmentStatus: Equatable, Sendable {
    /// This phone has no way into the Space's server: not available to all the account's devices, no share, no grant.
    case notShared
    /// The phone can open the Space (account access, a grant, a pinned server) and hasn't connected yet.
    case notConnected
    case requestingAccess               // grant pending on the owner computer (Spaces not available to all devices)
    /// Available on all the account's devices, but no server lists it yet and its record has no link to one: nothing
    /// to connect to until its server publishes it (or a device repairs the record).
    case waitingForServer
    case connecting
    case connected(route: Route.Kind)
    case offline(String)                // owner unreachable (asleep, no route)
    case revoked
    /// The server presented a different identity key than the one pinned at pairing. Melon stopped and never re-pins on
    /// its own: verify the server and pair again (or forget it).
    case keyChanged
    /// Paired by an older Melon (no pinned server key): pair again.
    case needsPairing
}

/// How a server's live session reaches it, how fast, and what this phone knows about its other routes (the server
/// settings and the connection status show it). The phone moves to a better route on its own when one answers.
public struct LinkRoutes: Equatable, Sendable {
    public enum State: Equatable, Sendable {
        /// The live session runs over it.
        case active
        /// Answered the last check, in this many milliseconds.
        case reachable(ms: Int)
        /// Didn't answer the last check (or the last connection attempt).
        case unreachable(String)
        /// Not checked yet (or not worth checking: no better than the active route).
        case notChecked
    }

    public struct Entry: Equatable, Sendable, Identifiable {
        public var route: Route
        public var state: State
        public var checkedAt: Date?
        public var id: String { route.url }

        public init(route: Route, state: State, checkedAt: Date? = nil) {
            self.route = route
            self.state = state
            self.checkedAt = checkedAt
        }
    }

    /// The live session's route (nil while not connected).
    public var active: Route?
    /// The session's first round trip (hello → welcome on the new link), in milliseconds.
    public var handshakeMs: Int?
    /// The rolling round trip of the session's keep-alive pings, in milliseconds (nil until the first pong).
    public var rttMs: Int?
    /// Every known route, best first.
    public var entries: [Entry]

    public init(active: Route? = nil, handshakeMs: Int? = nil, rttMs: Int? = nil, entries: [Entry] = []) {
        self.active = active
        self.handshakeMs = handshakeMs
        self.rttMs = rttMs
        self.entries = entries
    }

    /// The best estimate of the live session's latency: the rolling ping round trip, else the first one.
    public var latencyMs: Int? { active == nil ? nil : rttMs ?? handshakeMs }
}

/// Progress of a QR / link pairing.
public enum PairingProgress: Equatable, Sendable {
    case connecting
    /// The server accepted the invitation and is waiting for another device to approve this phone. `words` are this
    /// phone's short fingerprint, shown on the approving device too.
    case waitingForApproval(words: String, fingerprint: String, expiresAt: Date?)
    case paired(serverName: String)
}

/// A Melon Server this phone holds a pinned identity for (or a record from an older Melon that needs pairing again).
public struct PairedServer: Identifiable, Hashable, Sendable {
    public var id: String
    public var name: String
    /// The server key's display fingerprint (`abcd-efgh-…`); nil when it needs pairing again.
    public var fingerprint: String?
    public var needsPairing: Bool
    public var keyChanged: Bool
    public var addresses: [Route]
    public var spaceIds: [String]
    /// Paired with this phone by its code (stays when signing out), or reached through the account.
    public var pairedHere: Bool

    public init(id: String, name: String, fingerprint: String?, needsPairing: Bool = false, keyChanged: Bool = false,
                addresses: [Route] = [], spaceIds: [String] = [], pairedHere: Bool = true) {
        self.id = id
        self.pairedHere = pairedHere
        self.name = name
        self.fingerprint = fingerprint
        self.needsPairing = needsPairing
        self.keyChanged = keyChanged
        self.addresses = addresses
        self.spaceIds = spaceIds
    }
}

/// Connections to the computers that own synced Spaces, one per environment, shared by every tool view of that Space.
@Observable @MainActor
public final class EnvironmentHub {
    public internal(set) var statuses: [String: EnvironmentStatus] = [:]   // by spaceId
    /// Link status per server id (also for servers paired directly, outside any Space).
    public internal(set) var environmentStatuses: [String: EnvironmentStatus] = [:]
    /// Every paired server, by name.
    public internal(set) var servers: [PairedServer] = []
    /// The live route, latency and other routes per server id, and the same by Space id (for a Space's status).
    public internal(set) var linkRoutes: [String: LinkRoutes] = [:]
    public internal(set) var spaceLinkRoutes: [String: LinkRoutes] = [:]
    /// Server names by server id: the pinned servers' and the account's registrations in Melon Cloud (`GET /v1/servers`).
    public internal(set) var serverNames: [String: String] = [:]
    /// This phone's identity fingerprint, and its first three groups (what an approval prompt shows).
    public internal(set) var deviceFingerprint = ""
    public internal(set) var deviceFingerprintWords = ""

    @ObservationIgnored var impl: EnvironmentImpl?

    public init() {}

    /// The Space's live status, else what it is before connecting: `.notConnected` when the phone can open it, else
    /// `.notShared`. A stored `.notShared` is looked at again (access may have been turned on since).
    public func status(for spaceId: String) -> EnvironmentStatus {
        if let s = statuses[spaceId], s != .notShared { return s }
        return impl?.idleStatus(spaceId: spaceId) ?? statuses[spaceId] ?? .notShared
    }

    /// Where the Space runs: its server (by the name this phone knows for it) or its owner computer.
    public func place(of space: SyncedSpace, ownerName: String?) -> SpacePlace {
        SpacePlace.of(space, ownerName: ownerName, serverName: space.serverId.flatMap { serverNames[$0] })
    }

    /// The live session for a Space's environment: requests access if needed, connects over the best route, resumes events.
    public func session(for spaceId: String) async throws -> RemoteSession {
        guard let impl else { throw MelonKitError.cloudUnavailable }
        return try await impl.session(for: spaceId, hub: self)
    }

    /// Pair from a `melon://pair?v=2&…` link or QR code: verifies the link's identity, connects with its invitation, and
    /// (unless pre-approved) waits for another device to approve this phone. A link without an invitation updates the
    /// address of an already-paired server instead.
    @discardableResult
    public func pair(url: String, progress: @escaping @MainActor (PairingProgress) -> Void = { _ in }) async throws -> PairedServer {
        guard let impl else { throw MelonKitError.cloudUnavailable }
        return try await impl.pair(url: url, progress: progress)
    }

    /// "Update server address": a pairing link for the same server or a `wss://` URL, without pairing again.
    public func updateAddress(serverId: String, input: String) async throws {
        guard let impl else { throw MelonKitError.cloudUnavailable }
        try await impl.updateAddress(serverId: serverId, input: input)
    }

    /// Re-probe every link now (call on app foreground; network changes are handled internally).
    public func reconnectAll() async { await impl?.reconnectAll(hub: self) }

    /// The app went to the background (false) or came back (true): looking for servers on the local network and the
    /// periodic better-route checks only run in the foreground.
    public func setForeground(_ on: Bool) { impl?.setForeground(on) }

    /// The session of a paired server, by its server id.
    public func session(environmentId: String) async throws -> RemoteSession {
        guard let impl else { throw MelonKitError.cloudUnavailable }
        return try await impl.session(environmentId: environmentId)
    }

    /// Server ids this phone is paired with.
    public var pairedEnvironmentIds: [String] { servers.map(\.id) }

    /// Forget a paired server (this phone stays authorized there until it is removed on the server).
    public func forget(environmentId: String) async { await impl?.forget(environmentId: environmentId) }

    /// The Spaces the app lists now: a server none of them runs on has nothing to do, so its connection is closed (it
    /// opens again when one of its Spaces is used).
    public func retain(spaceIds: Set<String>) { impl?.retain(spaceIds: spaceIds) }
}

@MainActor protocol EnvironmentImpl: AnyObject {
    func idleStatus(spaceId: String) -> EnvironmentStatus
    func session(for spaceId: String, hub: EnvironmentHub) async throws -> RemoteSession
    func session(environmentId: String) async throws -> RemoteSession
    func pair(url: String, progress: @escaping @MainActor (PairingProgress) -> Void) async throws -> PairedServer
    func updateAddress(serverId: String, input: String) async throws
    func reconnectAll(hub: EnvironmentHub) async
    func forget(environmentId: String) async
    func setForeground(_ on: Bool)
    func retain(spaceIds: Set<String>)
}

/// A bus event from the environment (`agent.event`, `git.changed`, `fs.changed`, `pty.exited`, …).
public struct RemoteEvent: Sendable {
    public var name: String
    public var payload: JSON
    public var seq: Int
    public init(name: String, payload: JSON, seq: Int) { self.name = name; self.payload = payload; self.seq = seq }
}

/// One authenticated connection to an environment (Core). Thread-safe; survives route changes and reconnects.
public protocol RemoteSession: AnyObject, Sendable {
    var environmentId: String { get }
    /// Call an RPC method; params/results are the Core's JSON shapes (packages/rpc-protocol/src/methods.ts).
    func call(_ method: String, _ params: JSON) async throws -> JSON
    /// Live bus events. After a reconnect with a gap, a synthetic `RemoteEvent(name: "melon.resync")` tells views to refetch;
    /// after every reconnect, `melon.reconnected` tells per-session subscribers (agent threads) to subscribe again.
    func events() -> AsyncStream<RemoteEvent>
    /// Attach to (or start) a terminal. `resize: false` attaches without changing the shared PTY's size.
    func terminal(spaceId: String, sid: String?, cols: Int, rows: Int, resize: Bool) async throws -> TerminalStream
}

/// The sid prefix of a terminal the phone opened in a Space (sized by the phone, unlike the desktop's terminals).
public let phoneTerminalSidPrefix = "phone-"

/// A shared PTY: the same session the desktop shows.
public protocol TerminalStream: AnyObject, Sendable {
    var id: String { get }
    var cols: Int { get }
    var rows: Int { get }
    /// Bounded scrollback at attach time (≤256 KB), then live output.
    var scrollback: String { get }
    /// Live output. After a re-attach (reconnect, or the shell restarted under the same `sid`) it yields
    /// `terminalResetSequence` (ESC c) followed by the new scrollback, so feeding it to `TerminalEmulator` never duplicates.
    func output() -> AsyncStream<String>
    /// Typed alternative to `output()`: `.output`, `.reset(scrollback)` after a re-attach, `.exited`.
    func terminalEvents() -> AsyncStream<TerminalEvent>
    func send(_ text: String)
    func resize(cols: Int, rows: Int) async
    /// Detach this view; the PTY keeps running on the computer.
    func close()
}

public extension TerminalStream {
    /// Default for other conformers (previews, mocks): `output()` as `.output` events.
    func terminalEvents() -> AsyncStream<TerminalEvent> {
        let out = output()
        return AsyncStream { cont in
            let t = Task {
                for await s in out { cont.yield(.output(s)) }
                cont.yield(.exited(nil))
                cont.finish()
            }
            cont.onTermination = { _ in t.cancel() }
        }
    }
}

// MARK: - Typed tool shapes (packages/types)

public struct GitStatus: Codable, Hashable, Sendable {
    public struct File: Codable, Hashable, Sendable { public var path: String; public var worktree: String; public var index: String }
    public var branch: String?
    public var upstream: String?
    public var ahead: Int
    public var behind: Int
    public var dirty: Bool
    public var files: [File]
}

public struct GitBranch: Codable, Hashable, Sendable { public var name: String; public var current: Bool; public var upstream: String? }

public struct GitFileDiff: Codable, Hashable, Sendable {
    public struct Hunk: Codable, Hashable, Sendable {
        public struct Line: Codable, Hashable, Sendable { public var kind: String; public var content: String }
        public var header: String
        public var oldStart: Int, oldLines: Int, newStart: Int, newLines: Int
        public var lines: [Line]
    }
    public var path: String
    public var oldPath: String?
    public var hunks: [Hunk]
    public var binary: Bool?
}

public struct GitCommitInfo: Codable, Hashable, Sendable {
    public var hash: String
    public var shortHash: String
    public var author: String
    /// Milliseconds since 1970 (the Core sends a number).
    public var date: Double
    public var subject: String
    public var when: Date { Date(timeIntervalSince1970: date / 1000) }
}

public struct FsEntry: Codable, Hashable, Sendable, Identifiable {
    public var path: String
    public var name: String
    public var kind: String   // "file" | "dir" | "symlink"
    public var size: Double?
    public var mtime: Double?
    public var git: String?
    public var id: String { path }
    public var isDirectory: Bool { kind == "dir" }

    public init(path: String, name: String, kind: String) {
        self.path = path
        self.name = name
        self.kind = kind
    }
}

public struct AgentRun: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var spaceId: String
    public var adapter: String
    public var model: String?
    public var permissionMode: String?
    public var effort: String?
    public var cwd: String
    public var state: String
    public var title: String?
    public var startedAt: Double?
    public var endedAt: Double?
    /// When the current (or last) turn began.
    public var turnStartedAt: Double?
    /// Follow-ups waiting for the running turn (a Core without the thread protocol keeps them on the run).
    public var queued: [Queued]?

    public struct Queued: Codable, Hashable, Sendable {
        public var id: String
        public var text: String
        public var at: Double?
    }
}

/// One entry of an agent conversation, normalized from the Core's AgentEvent union (`t`).
public struct AgentItem: Hashable, Sendable, Identifiable {
    public enum Kind: Hashable, Sendable {
        case message(role: String, text: String)
        case thinking(text: String)
        case toolCall(id: String, name: String, summary: String)
        case toolResult(id: String, text: String, isError: Bool)
        case permission(requestId: String, tool: String, summary: String)
        case question(requestId: String, text: String)
        case diff(path: String, patch: String)
        case status(text: String)
    }
    public var id: String
    public var seq: Int
    public var kind: Kind
    public var at: Date?
    public init(id: String, seq: Int, kind: Kind, at: Date?) { self.id = id; self.seq = seq; self.kind = kind; self.at = at }
}

// MARK: - Typed calls

public extension RemoteSession {
    func gitStatus(spaceId: String) async throws -> GitStatus { try await call("git.status", ["spaceId": .string(spaceId)]).decode(GitStatus.self) }
    func gitBranches(spaceId: String) async throws -> [GitBranch] { try await call("git.branches", ["spaceId": .string(spaceId)]).decode([GitBranch].self) }
    func gitDiff(spaceId: String, path: String?, staged: Bool) async throws -> [GitFileDiff] {
        var p: [String: JSON] = ["spaceId": .string(spaceId), "staged": .bool(staged)]
        if let path { p["path"] = .string(path) }
        return try await call("git.diff", .object(p)).decode([GitFileDiff].self)
    }
    func gitStage(spaceId: String, paths: [String]) async throws { _ = try await call("git.stage", ["spaceId": .string(spaceId), "paths": .array(paths.map(JSON.string))]) }
    func gitUnstage(spaceId: String, paths: [String]) async throws { _ = try await call("git.unstage", ["spaceId": .string(spaceId), "paths": .array(paths.map(JSON.string))]) }
    func gitCommit(spaceId: String, message: String) async throws -> GitCommitInfo {
        try await call("git.commit", ["spaceId": .string(spaceId), "message": .string(message)]).decode(GitCommitInfo.self)
    }
    func gitCheckout(spaceId: String, branch: String) async throws { _ = try await call("git.checkout", ["spaceId": .string(spaceId), "branch": .string(branch)]) }

    func fsTree(spaceId: String, dir: String) async throws -> [FsEntry] { try await call("fs.tree", ["spaceId": .string(spaceId), "dir": .string(dir)]).decode([FsEntry].self) }
    /// `lossy`: the file isn't UTF-8 text, so what was read can't be saved back over it.
    func fsRead(spaceId: String, path: String) async throws -> (content: String, lossy: Bool) {
        let r = try await call("fs.read", ["spaceId": .string(spaceId), "path": .string(path)])
        return (r["content"]?.string ?? "", r["lossy"]?.bool ?? false)
    }
    func fsStat(spaceId: String, path: String) async throws -> JSON { try await call("fs.stat", ["spaceId": .string(spaceId), "path": .string(path)]) }
    func fsWrite(spaceId: String, path: String, content: String) async throws { _ = try await call("fs.write", ["spaceId": .string(spaceId), "path": .string(path), "content": .string(content)]) }

    func agentRuns(spaceId: String) async throws -> [AgentRun] { try await call("agents.list", ["spaceId": .string(spaceId)]).decode([AgentRun].self) }
    /// Durable, sequenced events of a run after `afterSeq` (0 = all), normalized.
    func agentItems(runId: String, afterSeq: Int) async throws -> (items: [AgentItem], headSeq: Int) {
        let r = try await call("agents.events", ["runId": .string(runId), "afterSeq": .number(Double(afterSeq))])
        var folder = AgentFolder()
        for e in r["events"]?.array ?? [] { folder.apply(event: e["event"] ?? .null, seq: e["seq"]?.int ?? 0, ts: e["ts"]?.number) }
        return (folder.items, r["headSeq"]?.int ?? afterSeq)
    }
    func agentSend(runId: String, text: String) async throws { _ = try await call("agents.sendMessage", ["runId": .string(runId), "text": .string(text)]) }
    /// Answer a `question` request: question id → chosen option labels (or typed text).
    func agentAnswer(runId: String, requestId: String, answers: [String: [String]]) async throws {
        let a = JSON.object(answers.mapValues { .array($0.map(JSON.string)) })
        _ = try await call("agents.permission", ["runId": .string(runId), "requestId": .string(requestId), "decision": ["decision": "allow", "answers": a]])
    }
    func agentInterrupt(runId: String) async throws { _ = try await call("agents.interrupt", ["runId": .string(runId)]) }
    func agentAllow(runId: String, requestId: String) async throws {
        _ = try await call("agents.permission", ["runId": .string(runId), "requestId": .string(requestId), "decision": ["decision": "allow"]])
    }
    func agentDeny(runId: String, requestId: String) async throws {
        _ = try await call("agents.permission", ["runId": .string(runId), "requestId": .string(requestId), "decision": ["decision": "deny"]])
    }
}

// MARK: - Bootstrap

/// Wires account, sync and environments together. The app creates one at launch.
@MainActor
public final class MelonServices {
    public let account = MelonAccount()
    public let spaces = SyncedSpacesStore()
    public let environments = EnvironmentHub()
    public let vault = SyncVault()
    /// Notes of every synced Space (docs/NOTES.md §7), on this phone and synced end to end encrypted.
    public let notes = NotesStore()
    let runtime = ServicesRuntime()

    public init() {
        installImplementations(self)
    }
}
