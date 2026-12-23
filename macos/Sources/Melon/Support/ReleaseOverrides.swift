import Foundation

/// Environment variables that change what Melon trusts or runs (its update feed and signing key, its cloud, the programs
/// it starts) are for development. A release build ignores them: whoever can set a variable for a signed app could
/// otherwise point it at their own feed or run their own code with the app's permissions.
///
/// A release build is one with a release key or a cloud build key in its Info.plist. A test copy of one says so in its
/// Info.plist (`MelonTestOverrides`, set by `MELON_TEST_OVERRIDES=1 tooling/build-app.sh`, or added to a copy that is
/// then signed again); only the signed bundle can say it, never the environment. Self-builds have neither key.
enum ReleaseOverrides {
    static let locked = isLocked(Bundle.main.infoDictionary ?? [:])

    static func isLocked(_ info: [String: Any]) -> Bool {
        let release = ["MelonReleasePublicKey", "MelonCloudBuildKey"].contains { !((info[$0] as? String) ?? "").isEmpty }
        return release && info["MelonTestOverrides"] as? Bool != true
    }

    /// An override from the environment; nil in a release build.
    static func env(_ name: String) -> String? {
        locked ? nil : ProcessInfo.processInfo.environment[name]
    }

    /// What a release build's Core doesn't take over from the app's environment. The Windows and Linux shells have the
    /// same list (engine/overlay/melon/desktop_shell/shell/core_process.cc).
    static let coreVariables = [
        "MELON_UPDATE_URL", "MELON_RELEASE_PUBKEY", "MELON_CORE_VERSION", "MELON_SECRET_KEY", "MELON_SECRET_KEY_FRESH",
        "MELON_CLOUD_URL", "MELON_CLOUD_PUBKEY", "MELON_CLOUD_BUILD_KEY", "MELON_CLOUD_VERSION", "MELON_CLOUD_ALLOW_UNSIGNED",
        "MELON_WEBAPP_DIR", "MELON_CLOUDFLARED", "MELON_SSH_BIN", "MELON_RG_PATH", "MELON_ZSTD_BIN", "MELON_MCP_BRIDGE",
        "MELON_CORE_BIN", "MELON_RUNTIME_SOURCE", "MELON_MODELS_BASE", "NODE_OPTIONS", "NODE_PATH",
    ]

    static func scrub(_ environment: inout [String: String], locked: Bool = ReleaseOverrides.locked) {
        guard locked else { return }
        for name in coreVariables { environment[name] = nil }
    }
}
