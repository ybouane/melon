import Foundation

/// A page's alert, confirm and prompt on a phone or tablet: what each is titled, so none passes for Melon's own, and
/// when the person may turn them off. One per tab.
public struct PageDialogGate: Sendable {
    public struct Dialog: Equatable, Sendable {
        /// Names the site that opened it.
        public var title: String
        /// From a site's second dialog on, the person can stop the rest.
        public var canStop: Bool
    }

    /// The button that stops them.
    public static var stopTitle: String { L("Block More Dialogs") }

    private var site: String?
    private var shown = 0
    private var stopped = false

    public init() {}

    /// The dialog a frame at `frame` asks for on the page at `page`: nil when the person turned them off.
    /// The count and the choice last while the tab stays on the same site, reloads included.
    public mutating func next(frame: URL?, page: URL?) -> Dialog? {
        let current = page?.host()?.lowercased() ?? ""
        if current != site { (site, shown, stopped) = (current, 0, false) }
        guard !stopped else { return nil }
        shown += 1
        return Dialog(title: Self.title(frame: frame, page: page), canStop: shown > 1)
    }

    public mutating func stop() { stopped = true }

    static func title(frame: URL?, page: URL?) -> String {
        let host = frame?.host() ?? ""
        if origin(frame) == origin(page) { return host.isEmpty ? L("This page says") : "\(host) says" }
        return host.isEmpty ? L("An embedded page says") : L("An embedded page at {host} says", ["host": host])
    }

    private static func origin(_ url: URL?) -> String {
        guard let url, let scheme = url.scheme?.lowercased(), let host = url.host()?.lowercased() else { return "" }
        let standard = scheme == "https" ? 443 : 80
        return "\(scheme)://\(host):\(url.port ?? standard)"
    }
}
