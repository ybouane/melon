// The page's layout width for Request Desktop Site and page zoom, as Safari does it (see DesktopViewport.swift).
// Shared by the iPhone and Android apps: `active` (something to change), `desktop`, `width` (the desktop layout width at
// this zoom), `zoom`, and `reflow`: the engine has no page zoom of its own (Android), so a page that follows the device
// width is zoomed by laying it out at the screen width divided by the zoom.
(function (active, desktop, width, zoom, reflow) {
  const vp = window.__melonViewport || (window.__melonViewport = { installed: false });
  vp.active = active;
  vp.desktop = desktop;
  vp.width = width;
  vp.zoom = zoom;
  vp.reflow = reflow;
  vp.fit = vp.fit || 0;
  const meta = () => document.querySelector('meta[name="viewport" i]');
  // WebKit doesn't zoom out past 25%: a wider layout would only leave part of it out of reach.
  const cap = () => Math.floor((screen.width || 400) / 0.25);
  // A page with a viewport of its own, zoomed by its width (no page zoom in the engine).
  const byWidth = (m) => !vp.desktop && vp.reflow && m && (!m.dataset.melon || m.dataset.melonOwn !== undefined);
  const target = (m) => Math.min(cap(), vp.desktop ? Math.max(vp.width, vp.fit)
    : byWidth(m) ? Math.round((screen.width || 400) / vp.zoom) : vp.width);
  vp.apply = () => {
    if (!vp.active) {
      // Back to the page's own viewport, when it had one we replaced.
      const m = meta();
      if (m && m.dataset.melon) {
        const own = m.dataset.melonOwn;
        if (own === undefined) m.remove();
        // (Android keeps the scale it was last given unless one is named.)
        else m.content = vp.reflow && !/initial-scale/i.test(own) ? own + ', initial-scale=1' : own;
      }
      return;
    }
    let m = meta();
    if (!vp.desktop) {
      // A page that follows the device width zooms through pageZoom; only a desktop-only page is widened.
      if (m && !m.dataset.melon && !vp.reflow) return;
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
    // Android's WebView doesn't fit a viewport that changes after the first layout: it is told the scale.
    const t = target(m);
    const content = 'width=' + t + (vp.reflow ? ', initial-scale=' + (screen.width || 400) / t : '');
    if (m.content !== content) {
      m.content = content;
      if (vp.desktop && document.readyState === 'complete') setTimeout(vp.measure, 250);
    }
  };
  // Content wider than the layout (a site fixed at 1200 px) is shrunk to fit. Measured against the layout width
  // at the time, so a zoomed-out layout isn't taken for wide content.
  // WebKit takes a viewport that is changed while the page is still being parsed without laying out again: the
  // meta says 1,200 but the page stays phone wide. A value that differs a little, then the real one, makes it.
  vp.settle = () => {
    const m = meta();
    if (!vp.active || !vp.desktop || !m || !m.dataset.melon || Math.abs(innerWidth - target(m)) <= 8) return;
    // A fresh element is what WebKit lays out for.
    const content = m.content;
    m.remove();
    const n = document.createElement('meta');
    n.name = 'viewport';
    n.dataset.melon = '1';
    if (m.dataset.melonOwn !== undefined) n.dataset.melonOwn = m.dataset.melonOwn;
    n.content = content;
    document.head.prepend(n);
  };
  vp.measure = () => {
    const w = Math.ceil(document.documentElement.scrollWidth);
    if (vp.desktop && w > innerWidth + 8 && w > target(meta())) { vp.fit = w; vp.apply(); }
  };
  // Android's WebView keeps the page's scale across a reload, whatever the viewport then says (a desktop site would show
  // zoomed in): once loaded it is told again, with a value that differs a little and then the real one.
  vp.rescale = () => {
    const m = meta();
    if (!vp.reflow || !vp.active || !m || !m.dataset.melon) return;
    const t = target(m);
    if (Math.abs(visualViewport.scale * t - (screen.width || 400)) < 8) return;
    const content = m.content;
    m.content = 'width=' + (t + 1) + ', initial-scale=' + (screen.width || 400) / (t + 1);
    m.content = content;
  };
  if (!vp.installed) {
    vp.installed = true;
    // The desktop site's viewport wins over the page's, also one the page adds or changes later.
    new MutationObserver(() => { if (vp.active && vp.desktop) vp.apply(); })
      .observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['content'] });
    addEventListener('DOMContentLoaded', () => { vp.apply(); vp.settle(); }, { once: true });
    addEventListener('load', () => { vp.settle(); vp.measure(); setTimeout(vp.rescale, 100); }, { once: true });
  }
  vp.apply();
})
