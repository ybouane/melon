import Foundation
import Observation
import MelonKit

/// What the person chose for one website (Arc's Site Settings): its page zoom and whether it opens as the desktop site.
struct SiteSetting: Codable, Equatable {
    var zoom: Double?
    var desktop: Bool?
    /// What the person decided for the camera, microphone, motion, location, notifications and clipboard (`SitePermission.rawValue` → allowed).
    var permissions: [String: Bool]?
    var isEmpty: Bool { (zoom == nil || zoom == 1) && desktop != true && (permissions ?? [:]).isEmpty }
}

/// The sensors a website can ask for. WebKit prompts for each on every visit; Melon asks once and remembers (per site).
enum SitePermission: String, CaseIterable {
    case camera, microphone, motion, location, notifications, clipboard
    var title: String {
        switch self {
        case .camera: L("Camera"); case .microphone: L("Microphone"); case .motion: L("Motion & Orientation")
        case .location: L("Location"); case .notifications: L("Notifications"); case .clipboard: L("Clipboard")
        }
    }
    var symbol: String {
        switch self {
        case .camera: "camera"; case .microphone: "mic"; case .motion: "gyroscope"
        case .location: "location"; case .notifications: "bell"; case .clipboard: "doc.on.clipboard"
        }
    }
}

/// Per-site choices, kept on the phone by host (`www.` dropped), in their own file beside the phone's settings.
@Observable @MainActor
final class SiteSettings {
    static let shared = SiteSettings()

    /// The zoom steps (Safari's).
    static let zoomSteps: [Double] = [0.5, 0.75, 0.85, 1, 1.15, 1.25, 1.5, 1.75, 2, 2.5, 3]

    private(set) var byHost: [String: SiteSetting] = [:] { didSet { file.save(byHost) } }
    @ObservationIgnored private let file = JSONFile<[String: SiteSetting]>("site-settings")

    private init() { byHost = file.load() ?? [:] }

    static func key(_ url: URL?) -> String? {
        guard let h = url?.host(percentEncoded: false)?.lowercased(), !h.isEmpty else { return nil }
        return h.hasPrefix("www.") ? String(h.dropFirst(4)) : h
    }

    func setting(for url: URL?) -> SiteSetting { Self.key(url).flatMap { byHost[$0] } ?? SiteSetting() }
    func zoom(for url: URL?) -> Double { setting(for: url).zoom ?? 1 }
    func desktop(for url: URL?) -> Bool { setting(for: url).desktop ?? false }

    /// nil = not decided yet (ask).
    func permission(_ p: SitePermission, for url: URL?) -> Bool? { setting(for: url).permissions?[p.rawValue] }
    func setPermission(_ p: SitePermission, _ allowed: Bool?, for url: URL?) {
        update(url) {
            var m = $0.permissions ?? [:]
            m[p.rawValue] = allowed
            $0.permissions = m.isEmpty ? nil : m
        }
    }

    func setZoom(_ z: Double, for url: URL?) { update(url) { $0.zoom = abs(z - 1) < 0.001 ? nil : z } }
    func setDesktop(_ on: Bool, for url: URL?) { update(url) { $0.desktop = on ? true : nil } }
    func reset(_ url: URL?) { if let k = Self.key(url) { byHost[k] = nil } }

    private func update(_ url: URL?, _ change: (inout SiteSetting) -> Void) {
        guard let k = Self.key(url) else { return }
        var s = byHost[k] ?? SiteSetting()
        change(&s)
        byHost[k] = s.isEmpty ? nil : s
    }
}
