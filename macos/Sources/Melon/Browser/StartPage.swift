import Foundation

/// The Melon new-tab / start page. Rendered locally (offline) into a fresh tab. Intentionally
/// minimal and on-brand — the real surface for "go somewhere" is the command bar (⌘T / ⌘L).
enum StartPage {
    static let html = """
    <!doctype html><html><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <style>
      :root { color-scheme: dark; }
      * { margin:0; box-sizing:border-box; }
      html,body { height:100%; }
      body {
        font: 13px -apple-system, system-ui, sans-serif;
        background: radial-gradient(120% 120% at 50% 0%, #1d2030 0%, #14161f 55%, #0f1118 100%);
        color: #e7e9f0; display:flex; align-items:center; justify-content:center;
        -webkit-font-smoothing: antialiased;
      }
      .wrap { text-align:center; transform: translateY(-6%); }
      .mark { width:92px; height:92px; object-fit:contain; filter: drop-shadow(0 8px 26px rgba(120,200,90,.22)); }
      h1 { font-size:26px; font-weight:600; margin-top:18px; letter-spacing:-.4px; }
      p { color:rgba(255,255,255,.62); margin-top:8px; font-size:13px; }
      .hint { margin-top:28px; display:inline-flex; gap:8px; align-items:center;
              padding:9px 14px; border-radius:10px; background:rgba(255,255,255,.05);
              border:1px solid rgba(255,255,255,.08); color:rgba(255,255,255,.72); }
      kbd { font:inherit; font-size:12px; padding:2px 7px; border-radius:6px;
            background:rgba(255,255,255,.09); border:1px solid rgba(255,255,255,.12); }
    </style></head>
    <body><div class="wrap">
      <img class="mark" src="\(Branding.logoDataURI)" alt="Melon" />
      <h1>Melon</h1>
      <p>Your project-centric, AI-first browser.</p>
      <div class="hint">Press <kbd>⌘ T</kbd> to go somewhere · <kbd>⌘ L</kbd> to type a URL</div>
    </div></body></html>
    """
}
