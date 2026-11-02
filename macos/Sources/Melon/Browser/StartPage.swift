import Foundation

/// The Melon new-tab / start page. Rendered locally (offline) into a fresh tab. Intentionally
/// minimal and on-brand — the real surface for "go somewhere" is the command bar (⌘T / ⌘L).
enum StartPage {
    /// Built per load so the page wears the active Space's own gradient, not a fixed navy unrelated to the chrome around it.
    static var html: String {
        let light = Theme.look.mode == .paper
        let priv = Theme.look.isPrivate
        let mesh = Theme.cssMesh(priv ? Theme.privateAccent : Theme.look.accentHex, hex2: priv ? nil : Theme.look.accent2Hex)
        let ink = light ? "20,20,24" : "255,255,255"
        return """
    <!doctype html><html><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <style>
      :root { color-scheme: \(light ? "light" : "dark"); }
      * { margin:0; box-sizing:border-box; }
      html,body { height:100%; }
      body {
        font: 13px -apple-system, system-ui, sans-serif;
        background: \(mesh);
        color: rgba(\(ink),.94); display:flex; align-items:center; justify-content:center;
        -webkit-font-smoothing: antialiased;
      }
      .wrap { text-align:center; transform: translateY(-6%); }
      .wrap { padding:0 20px; }
      .mark { width:72px; height:72px; object-fit:contain; filter: drop-shadow(0 8px 20px rgba(0,0,0,.28)); }
      h1 { font-size:24px; font-weight:600; margin-top:16px; letter-spacing:-.4px; }
      p { color:rgba(\(ink),.68); margin-top:6px; font-size:13px; }
      .hint { margin-top:26px; display:flex; flex-wrap:wrap; justify-content:center; gap:6px 14px;
              color:rgba(\(ink),.72); font-size:12px; }
      .hint span { display:inline-flex; gap:6px; align-items:center; white-space:nowrap; }
      kbd { font:inherit; font-size:11px; padding:2px 6px; border-radius:5px; white-space:nowrap;
            background:rgba(\(ink),.12); box-shadow:inset 0 0 0 .5px rgba(\(ink),.18); }
    </style></head>
    <body><div class="wrap">
      \(priv ? "<h1>Private window</h1><p>Your history, cookies and site data are deleted when you close all private windows.<br>Downloads and bookmarks are kept.</p>"
              : "<img class=\"mark\" src=\"\(Branding.logoDataURI)\" alt=\"Melon\" /><h1>Melon</h1><p>Your project-centric, AI-first browser.</p>")
      <div class="hint"><span><kbd>⌘ T</kbd> Go somewhere</span><span><kbd>⌘ L</kbd> Type a URL</span></div>
    </div></body></html>
    """
    }
}
