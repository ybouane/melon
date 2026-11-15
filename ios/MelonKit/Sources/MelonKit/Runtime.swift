import Foundation

/// Connects the facade objects to their implementations. Filled in by the Cloud/Remote layers.
@MainActor func installImplementations(_ services: MelonServices) {
    if CloudConfig.current == nil { services.account.state = .unavailable }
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
