import Foundation

/// Connects the facade objects to their implementations.
@MainActor func installImplementations(_ services: MelonServices) {
    let secure = SecureStore.standard()
    let device = DeviceIdentity.loadOrCreate(secure)
    let env = EnvironmentService(device: device, secure: secure, hub: services.environments)
    services.environments.impl = env
    // The app looks for its servers on the local network (Bonjour; needs NSBonjourServices `_melon._tcp`). Not in the
    // macOS test runs.
    #if os(iOS) || os(Android)
    env.discoversNearby = true
    #endif
    services.runtime.environments = env
    guard let config = CloudConfig.current else {
        services.account.state = .unavailable
        return
    }
    let api = CloudAPI(config: config, store: secure)
    let account = AccountService(api: api, device: device, account: services.account,
                                 stored: secure.codable(CloudTokens.self, "cloud-session"))
    let sync = SyncService(api: api, store: services.spaces)
    let vault = VaultService(api: api, device: device, secure: secure, facade: services.vault)
    vault.sync = sync
    sync.vault = vault
    services.vault.impl = vault
    services.runtime.vault = vault
    env.vault = vault
    env.sync = sync
    env.cloud = api
    sync.onSharesChanged = { [weak env] in env?.sharesChanged() }
    sync.onEndpoint = { [weak env] serverId in env?.endpointChanged(serverId: serverId) }
    sync.onAccountAccessChanged = { [weak env] spaceId, on in env?.accountAccessChanged(spaceId: spaceId, on: on) }
    // Notes (docs/NOTES.md §7.1): their own cursor and queue, sealed with the notes key, pushed for synced Spaces only.
    let notes = NotesSync(api: api, store: services.notes, keyring: { [weak vault] in vault?.keyring })
    services.notes.syncedSpaces = { [weak spaces = services.spaces] in
        Set((spaces?.spaces ?? []).filter { !$0.isDetached }.map(\.id))
    }
    sync.onCloudChanged = { [weak notes] in notes?.cloudChanged() }
    sync.onKeyedRound = { [weak notes] in notes?.keyringMayHaveChanged() }
    sync.onVaultReset = { [weak notes] in notes?.vaultWasReset() }
    services.runtime.notes = notes
    account.onChange = { [weak sync, weak env, weak notes, api] in
        Task { @MainActor in
            await sync?.accountChanged()
            if await api.tokens == nil { await env?.signedOut() }
            env?.sharesChanged()
            await notes?.accountChanged()
        }
    }
    services.account.impl = account
    services.spaces.impl = sync
    services.runtime.account = account
    services.runtime.sync = sync
    // Signed out already (before this cleanup existed, or the session ended while the app was closed): the servers known
    // only through the account are forgotten now, as signing out does.
    Task { @MainActor [weak env] in
        if await api.tokens == nil { await env?.signedOut() }
    }
}

/// Keeps the implementation objects alive for the services' lifetime.
@MainActor final class ServicesRuntime {
    var account: AccountService?
    var sync: SyncService?
    var environments: EnvironmentService?
    var vault: VaultService?
    var notes: NotesSync?
}

/// Melon Cloud settings baked into the app's Info.plist (`MelonCloudURL`, `MelonCloudBuildKey`, `MelonCloudVersion`),
/// or the `MELON_CLOUD_URL` / `MELON_CLOUD_BUILD_KEY` / `MELON_CLOUD_VERSION` environment in development and tests.
public struct CloudConfig: Sendable {
    public var baseURL: URL
    public var buildKey: String?
    public var version: String

    public static var current: CloudConfig? {
        let env = ProcessInfo.processInfo.environment
        let info = Bundle.main.infoDictionary ?? [:]
        guard let raw = env["MELON_CLOUD_URL"] ?? info["MelonCloudURL"] as? String, !raw.isEmpty, let url = URL(string: raw) else { return nil }
        let key = env["MELON_CLOUD_BUILD_KEY"] ?? info["MelonCloudBuildKey"] as? String
        let version = env["MELON_CLOUD_VERSION"] ?? info["MelonCloudVersion"] as? String ?? "ios-0.1"
        return CloudConfig(baseURL: url, buildKey: key, version: version)
    }

    public init(baseURL: URL, buildKey: String?, version: String) { self.baseURL = baseURL; self.buildKey = buildKey; self.version = version }
}
