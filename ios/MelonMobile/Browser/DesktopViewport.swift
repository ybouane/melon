import WebKit

/// The page's layout width for Request Desktop Site and page zoom, as Safari does it.
///
/// WKWebView's `.desktop` content mode only changes the user agent on iPhone: a page that declares
/// `width=device-width` (most sites now) still lays out at phone width, and a page wider than 980 px isn't shrunk to fit.
/// `pageZoom` below 100% doesn't help a page laid out at a fixed 980 px either: WebKit fits that width to the screen again,
/// so 50% looks like 100%. So the page's viewport is set here instead:
/// - desktop site: always 980 px divided by the zoom, widened once to the page's content if that is wider;
/// - mobile site at a zoom other than 100%: only a page with no viewport of its own (a desktop-only page) gets
///   980 px divided by the zoom. Pages that follow the device width zoom through `pageZoom`.
enum DesktopViewport {
    /// The width WebKit lays out a page with no viewport of its own at.
    static let desktopWidth = 980.0

    /// The script for a page at `zoom`, as the desktop site or not. Running it again on a loaded page (`source`) moves
    /// that page to the new width.
    static func script(desktop: Bool, zoom: Double) -> WKUserScript {
        WKUserScript(source: source(desktop: desktop, zoom: zoom), injectionTime: .atDocumentStart, forMainFrameOnly: true)
    }

    static func source(desktop: Bool, zoom: Double) -> String {
        let active = desktop || abs(zoom - 1) > 0.001
        let width = Int((desktopWidth / max(zoom, 0.25)).rounded())
        return """
        (() => {
          const vp = window.__melonViewport || (window.__melonViewport = { installed: false });
          vp.active = \(active ? "true" : "false");
          vp.desktop = \(desktop ? "true" : "false");
          vp.width = \(width);
          vp.fit = vp.fit || 0;
          const meta = () => document.querySelector('meta[name="viewport" i]');
          // WebKit doesn't zoom out past 25%: a wider layout would only leave part of it out of reach.
          const cap = () => Math.floor((screen.width || 400) / 0.25);
          const target = () => Math.min(cap(), vp.desktop ? Math.max(vp.width, vp.fit) : vp.width);
          vp.apply = () => {
            if (!vp.active) {
              // Back to the page's own viewport, when it had one we replaced.
              const m = meta();
              if (m && m.dataset.melon) { if (m.dataset.melonOwn !== undefined) m.content = m.dataset.melonOwn; else m.remove(); }
              return;
            }
            let m = meta();
            if (!vp.desktop) {
              // A page that follows the device width zooms through pageZoom; only a desktop-only page is widened.
              if (m && !m.dataset.melon) return;
              if (!m && document.readyState === 'loading') return;
            }
            if (!m) {
              if (!document.head) return;
              m = document.createElement('meta');
              m.name = 'viewport';
              m.dataset.melon = '1';
              document.head.prepend(m);
            }
            if (!m.dataset.melon) { m.dataset.melonOwn = m.content || ''; m.dataset.melon = '1'; }
            const content = 'width=' + target();
            if (m.content !== content) {
              m.content = content;
              if (vp.desktop && document.readyState === 'complete') setTimeout(vp.measure, 250);
            }
          };
          // Content wider than the layout (a site fixed at 1200 px) is shrunk to fit. Measured against the layout width
          // at the time, so a zoomed-out layout isn't taken for wide content.
          vp.measure = () => {
            const w = Math.ceil(document.documentElement.scrollWidth);
            if (vp.desktop && w > innerWidth + 8 && w > target()) { vp.fit = w; vp.apply(); }
          };
          if (!vp.installed) {
            vp.installed = true;
            // The desktop site's viewport wins over the page's, also one the page adds or changes later.
            new MutationObserver(() => { if (vp.active && vp.desktop) vp.apply(); })
              .observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['content'] });
            addEventListener('DOMContentLoaded', () => vp.apply(), { once: true });
            addEventListener('load', () => vp.measure(), { once: true });
          }
          vp.apply();
        })();
        """
    }

    /// The `pageZoom` to use with the script above: the zoom is in the layout width for the desktop site.
    static func pageZoom(desktop: Bool, zoom: Double) -> Double { desktop ? 1 : zoom }
}
