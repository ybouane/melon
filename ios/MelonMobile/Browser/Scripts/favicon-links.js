// The page's own icon links, as [href, rel, sizes, type] rows (FaviconStore picks from them). Shared by the iPhone and
// Android apps.
(function () {
  return Array.from(document.querySelectorAll('link[rel~="icon" i], link[rel="apple-touch-icon" i], link[rel="apple-touch-icon-precomposed" i]'))
    .map(l => [l.href, l.rel, l.getAttribute('sizes') || '', l.type || '']);
})
