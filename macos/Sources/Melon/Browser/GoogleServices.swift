import Foundation

/// The features that rely on Google, each with its own switch in Settings ▸ Privacy ▸ Google services, and what Melon
/// does instead when one is off:
/// - Google Translate (off by default): no page translation.
/// - Google's favicon service (off): icons come only from the sites themselves.
/// - Google Safe Browsing (off; offered only when the build carries a Safe Browsing API key): Melon's local
///   malware and phishing list, which is on by default and has its own switch.
/// - Chrome Web Store extension updates (on): extensions stay at the installed version.
/// - Cast (on, next launch): no casting.
/// - Widevine, Google's DRM module, copied from an installed Chrome (on, next launch): protected video doesn't play.
@MainActor
enum GoogleServices {
    /// The Safe Browsing API key the release was built with (Info.plist `MelonSafeBrowsingKey`), or one from the
    /// environment for testing. Without one, Google Safe Browsing isn't offered.
    static var safeBrowsingKey: String? {
        let env = ProcessInfo.processInfo.environment["MELON_SAFE_BROWSING_KEY"]
        let key = env ?? (Bundle.main.object(forInfoDictionaryKey: "MelonSafeBrowsingKey") as? String)
        return key.flatMap { $0.isEmpty ? nil : $0 }
    }

    /// Before the engine starts: the launch-time switches go to it through the environment.
    nonisolated static func prepareLaunch() {
        let d = UserDefaults.standard
        func off(_ key: String) -> Bool {
            if let v = ProcessInfo.processInfo.environment["MELON_UI_" + key] { return v == "0" || v == "false" }
            return d.object(forKey: key) as? Bool == false
        }
        if getenv("MELON_CAST") == nil, off("castEnabled") { setenv("MELON_CAST", "0", 1) }
        if getenv("MELON_WIDEVINE") == nil, off("widevine") { setenv("MELON_WIDEVINE", "0", 1) }
        // The Core needn't download Melon's malware list while it's switched off.
        if getenv("MELON_BLOCKLIST") == nil, off("localSafeBrowsing") { setenv("MELON_BLOCKLIST", "0", 1) }
    }

    /// Push the runtime switches to the engine (at launch and whenever one changes).
    static func apply() {
        let p = Prefs.shared
        let engine = EngineBridge.shared.engine
        engine?.setSafeBrowsing?(localList: p.localSafeBrowsing, google: p.googleSafeBrowsing && safeBrowsingKey != nil,
                                 apiKey: safeBrowsingKey)
        engine?.setExtensionUpdatesEnabled?(p.extensionUpdates)
    }
}
