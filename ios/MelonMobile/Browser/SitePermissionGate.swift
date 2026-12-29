import Foundation
import MelonKit

// What Melon asks about a website, and how it decides, free of any UI. The iPhone and Android apps both run this.

/// The origin asking for something.
struct SiteOrigin: Equatable {
    var scheme: String
    var host: String
    /// 0 when the origin has none of its own.
    var port: Int

    var url: URL? { URL(string: "\(scheme)://\(host)") }
}

enum SiteChoice { case deny, once, always }

/// One question to the person, in the same words on every platform.
struct SitePrompt: Equatable {
    var title: String
    var message: String
    var cancel: String
    /// The other buttons, in order.
    var actions: [String]
    var preferred: String?

    private static func names(_ what: [SitePermission]) -> String { what.map(\.title).joined(separator: " and ") }

    /// "host would like to use your Camera and Microphone": the one prompt Melon shows (and remembers) per site.
    /// `inside` is the page's site when the request comes from another site's frame: that is allowed once or not at all.
    static func permission(_ what: [SitePermission], host: String, inside: String? = nil) -> SitePrompt {
        SitePrompt(title: L("\"{host}\" Would Like to Use Your {value}", ["host": host, "value": names(what)]),
                   message: inside.map { L("{host} is a part of the page you're on, {value}.", ["host": host, "value": $0]) }
                       ?? L("Always Allow remembers this for the site. You can change it later in the page's Site Settings."),
                   cancel: L("Don't Allow"), actions: inside == nil ? [L("Allow Once"), L("Always Allow")] : [L("Allow Once")],
                   preferred: inside == nil ? L("Always Allow") : nil)
    }

    /// "Camera is blocked for host": the person said Don't Allow before (Always) and the site is asking again.
    static func blocked(_ what: [SitePermission], host: String) -> SitePrompt {
        SitePrompt(title: L("{value} Is Blocked for \"{host}\"", ["value": names(what), "host": host]),
                   message: L("You chose Don't Allow for this site before. You can change it in the page's Site Settings."),
                   cancel: L("Keep Blocked"), actions: [L("Ask Again")], preferred: nil)
    }

    /// The system's own switch is off for Melon.
    static func turnedOff(_ titles: [String], host: String) -> SitePrompt {
        let what = titles.joined(separator: " and ")
                return SitePrompt(title: LN(titles.count, "{what} is off for Melon", "{what} are off for Melon", ["what": what]),
                          message: LN(titles.count, "{host} wants to use your {what}. Turn it on for Melon in Settings, then try again.", "{host} wants to use your {what}. Turn them on for Melon in Settings, then try again.", ["host": host, "what": what.lowercased()]),
                          cancel: L("Not Now"), actions: [L("Open Settings")], preferred: L("Open Settings"))
    }

    static func openInAnotherApp(scheme: String, host: String) -> SitePrompt {
        SitePrompt(title: L("Open in Another App?"),
                   message: L("{value} wants to open a {scheme} link.", ["value": host.isEmpty ? L("This page") : host, "scheme": scheme]),
                   cancel: L("Cancel"), actions: [L("Open")], preferred: nil)
    }
}

/// What the platform does when the gate needs the person or the system.
@MainActor
protocol SitePermissionAsking {
    func ask(_ what: [SitePermission], host: String, inside: String?) async -> SiteChoice
    /// The site is blocked from before: does the person want to be asked again?
    func askAgain(_ what: [SitePermission], host: String) async -> Bool
    /// The system's own switches for these, asking for the ones not decided yet. The titles of those that are off.
    func turnedOff(_ needed: [SitePermission]) async -> [String]
    func explainTurnedOff(_ titles: [String], host: String)
}

/// Decides what one page may use. Melon asks once (Don't Allow / Allow Once / Always Allow) and remembers the answer per
/// site (`SiteSettings`), then makes sure the system itself lets Melon use the hardware.
@MainActor
final class SitePermissionGate {
    /// "Allow Once" answers, kept until the page navigates (permission rawValue + host).
    private var onceGrants: Set<String> = []

    func navigated() { onceGrants = [] }

    /// The address a per-site choice is stored under: the page itself, or the frame's own origin when it's another site's.
    /// An origin without a host (a sandboxed or `data:` frame) has none, and never the page's.
    static func siteURL(page: URL?, origin: SiteOrigin) -> URL? {
        if origin.host.isEmpty { return nil }
        if let page, SiteSettings.key(page) == SiteSettings.key(origin.url) { return page }
        return origin.url ?? page
    }

    /// `page` is read again after "Ask Again": the person may be on another page by then.
    func decide(_ needed: [SitePermission], page current: @autoclosure () -> URL?, origin: SiteOrigin, isPrivate: Bool, asking: any SitePermissionAsking) async -> Bool {
        guard !needed.isEmpty, !origin.host.isEmpty else { return false }
        let page = current()
        let url = Self.siteURL(page: page, origin: origin)
        let host = origin.host
        let settings = SiteSettings.shared
        // Another site's frame inside the page: both are named, and it can only be allowed once, whatever was saved.
        let pageSite = SiteSettings.key(page)
        let embedded = pageSite != SiteSettings.key(origin.url)
        let saved = needed.map { p -> Bool? in
            let answer = settings.permission(p, for: url)
            return embedded && answer == true ? nil : answer
        }
        if saved.contains(false) {
            if embedded { return false }
            // A remembered "Don't Allow" used to refuse in silence, which looks like a missing dialog: say so, and offer to allow.
            let blocked = zip(needed, saved).filter { $0.1 == false }.map(\.0)
            guard await asking.askAgain(blocked, host: host) else { return false }
            blocked.forEach { settings.setPermission($0, nil, for: url) }
            return await decide(needed, page: current(), origin: origin, isPrivate: isPrivate, asking: asking)
        }
        if saved.contains(nil) {
            let pending = zip(needed, saved).filter { $0.1 == nil && !onceGrants.contains("\($0.0.rawValue)@\(host)") }.map(\.0)
            if !pending.isEmpty {
                switch await asking.ask(pending, host: host, inside: embedded ? pageSite ?? L("this page") : nil) {
                case .deny:
                    // Not remembered (an accidental tap would silence the site for ever): the next request asks again.
                    // Blocking a site for good is the Site Settings picker's job.
                    return false
                case .once: pending.forEach { onceGrants.insert("\($0.rawValue)@\(host)") }
                case .always:
                    if !isPrivate { pending.forEach { settings.setPermission($0, true, for: url) } }
                    else { pending.forEach { onceGrants.insert("\($0.rawValue)@\(host)") } }
                }
            }
        }
        // The system's own switch: ask once when undecided, explain when it's off.
        let off = await asking.turnedOff(needed)
        guard off.isEmpty else {
            asking.explainTurnedOff(off, host: host)
            return false
        }
        return true
    }
}

/// A link to something other than a web page (tel:, mailto:, an app). Only the page and its own site's frames get here,
/// and only for a tap (or a new window).
enum ExternalLink {
    enum Action: Equatable {
        /// Melon's own links (pairing with a computer is one of them): a page never reaches them.
        case ignore
        /// A tapped mail, phone or message link goes without a question.
        case open
        case ask
    }

    static func action(scheme: String, tapped: Bool) -> Action {
        if scheme == "melon" || scheme == "melon-pair" { return .ignore }
        return tapped && ["mailto", "tel", "sms"].contains(scheme) ? .open : .ask
    }
}
