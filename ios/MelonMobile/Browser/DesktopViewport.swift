import Foundation

/// The page's layout width for Request Desktop Site and page zoom, as Safari does it.
///
/// WKWebView's `.desktop` content mode only changes the user agent on iPhone: a page that declares
/// `width=device-width` (most sites now) still lays out at phone width, and a page wider than 980 px isn't shrunk to fit.
/// `pageZoom` below 100% doesn't help a page laid out at a fixed 980 px either: WebKit fits that width to the screen again,
/// so 50% looks like 100%. So the page's viewport is set here instead (Scripts/desktop-viewport.js):
/// - desktop site: always 1,200 px divided by the zoom, widened once to the page's content if that is wider;
/// - mobile site at a zoom other than 100%: only a page with no viewport of its own (a desktop-only page) gets
///   1,200 px divided by the zoom. Pages that follow the device width zoom through `pageZoom`.
///
/// The Android app runs the same file: System WebView has no page zoom, so there the pages that follow the device width
/// are zoomed by their layout width too (`reflow`).
enum DesktopViewport {
    /// The desktop layout width at 100% (wider than WebKit's 980 px default, which sits under the 1,012 px where GitHub
    /// and many others leave their tablet layout). A zoom of 50% doubles it, 200% halves it.
    static let desktopWidth = 1200.0

    /// The arguments of the viewport script for a page at `zoom`, as the desktop site or not.
    static func arguments(desktop: Bool, zoom: Double, reflow: Bool = false) -> String {
        let active = desktop || abs(zoom - 1) > 0.001
        let width = Int((desktopWidth / max(zoom, 0.25)).rounded())
        return "\(active), \(desktop), \(width), \(max(zoom, 0.25)), \(reflow)"
    }

    /// The `pageZoom` to use with the script above: the zoom is in the layout width for the desktop site.
    static func pageZoom(desktop: Bool, zoom: Double) -> Double { desktop ? 1 : zoom }
}
