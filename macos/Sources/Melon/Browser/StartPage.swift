import AppKit

/// The Melon new-tab / start page. Rendered locally (offline) into a fresh tab, in the active Space's colors: a greeting,
/// a real search / address field (the user's search engine), and the sites visited most recently. The command bar (⌘T)
/// stays the power surface; this page is the calm one.
@MainActor
enum StartPage {
    /// Built per load so the page wears the active Space's own color, and its recent sites are current.
    static var html: String {
        let light = Theme.look.mode == .paper
        let priv = Theme.look.isPrivate
        let p = palette(priv ? Theme.privateAccent : Theme.look.accentHex, light: light)
        let ink = light ? "22,22,28" : "255,255,255"
        let searchTemplate = Prefs.shared.searchURL("MELONQUERY").absoluteString
        let recent = priv ? [] : recentSites(limit: 6)
        let tiles = recent.map { s in
            """
            <a class="tile" href="\(esc(s.url))" title="\(esc(s.title))">\(iconHTML(s))<span class="nm">\(esc(s.name))</span></a>
            """
        }.joined()
        let notes = priv ? "" : CloudMessages.shared.startMessages.prefix(2).map { messageHTML($0) }.joined()
        let heading = priv ? "Private window" : greeting()
        let sub = priv
            ? "History, cookies and site data are deleted when you close all private windows. Downloads and bookmarks are kept."
            : dateLine()
        return """
    <!doctype html><html><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>New Tab</title>
    <style>
      :root { color-scheme: \(light ? "light" : "dark"); --ink: \(ink); }
      * { margin:0; box-sizing:border-box; }
      html,body { height:100%; }
      body {
        font: 14px/1.4 -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
        color: rgba(var(--ink),.94); -webkit-font-smoothing: antialiased;
        background: \(p.base); overflow:hidden; display:flex; align-items:center; justify-content:center;
      }
      /* Two soft glows in the Space's color and a cooler neighbour, drifting very slowly; then grain and a vignette. */
      .bg, .bg::before, .bg::after { position:fixed; inset:0; pointer-events:none; }
      .bg { background:
              radial-gradient(60% 55% at 18% 8%, \(p.glow1) 0%, transparent 70%),
              radial-gradient(55% 60% at 88% 92%, \(p.glow2) 0%, transparent 72%),
              radial-gradient(40% 40% at 70% 20%, \(p.glow3) 0%, transparent 70%);
            animation: drift 38s ease-in-out infinite alternate; }
      .bg::before { content:""; opacity:\(light ? ".05" : ".09"); mix-blend-mode:\(light ? "multiply" : "overlay");
        background-image:url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='160' height='160'><filter id='n'><feTurbulence type='fractalNoise' baseFrequency='.9' numOctaves='3' stitchTiles='stitch'/><feColorMatrix values='0 0 0 0 .5  0 0 0 0 .5  0 0 0 0 .5  0 0 0 1 0'/></filter><rect width='100%' height='100%' filter='url(%23n)'/></svg>"); }
      .bg::after { content:""; background: radial-gradient(120% 90% at 50% 40%, transparent 55%, \(p.vignette) 100%); }
      @keyframes drift { from { transform: scale(1) translate3d(0,0,0); } to { transform: scale(1.08) translate3d(-2%,1.5%,0); } }
      @media (prefers-reduced-motion: reduce) { .bg { animation:none; } }

      main { position:relative; width:min(600px, calc(100vw - 40px)); display:flex; flex-direction:column; align-items:center;
             transform: translateY(-4vh); }
      .date { font-size:13px; color:rgba(var(--ink),.62); letter-spacing:.01em; }
      h1 { font-size:clamp(26px, 5vw, 38px); font-weight:650; letter-spacing:-.035em; margin-top:6px; text-align:center;
           text-wrap:balance; }
      .note { max-width:440px; text-align:center; color:rgba(var(--ink),.66); font-size:13px; margin-top:10px; text-wrap:balance; }

      form { width:100%; margin-top:28px; position:relative; }
      form svg { position:absolute; z-index:1; left:18px; top:50%; transform:translateY(-50%); width:17px; height:17px;
                 stroke:rgba(var(--ink),.55); fill:none; stroke-width:1.7; stroke-linecap:round; }
      input { width:100%; height:52px; border:0; outline:0; border-radius:16px; padding:0 64px 0 46px;
              font:inherit; font-size:15px; color:rgba(var(--ink),.96);
              background: rgba(var(--ink), \(light ? ".055" : ".085"));
              box-shadow: inset 0 0 0 1px rgba(var(--ink),\(light ? ".10" : ".12")), 0 10px 30px -12px rgba(0,0,0,\(light ? ".18" : ".45"));
              -webkit-backdrop-filter: blur(18px); backdrop-filter: blur(18px);
              transition: box-shadow .16s ease, background .16s ease; }
      input::placeholder { color:rgba(var(--ink),.5); }
      input:hover { background: rgba(var(--ink), \(light ? ".075" : ".11")); }
      input:focus { background: rgba(var(--ink), \(light ? ".08" : ".12"));
                    box-shadow: inset 0 0 0 1.5px \(p.ring), 0 0 0 4px \(p.ringSoft), 0 14px 36px -12px rgba(0,0,0,\(light ? ".2" : ".5")); }
      form kbd { position:absolute; right:14px; top:50%; transform:translateY(-50%); }
      kbd { font:500 11px/1 -apple-system, system-ui, sans-serif; padding:4px 7px; border-radius:6px; white-space:nowrap;
            color:rgba(var(--ink),.62); background:rgba(var(--ink),.08); box-shadow:inset 0 0 0 .5px rgba(var(--ink),.16); }

      .tiles { display:grid; grid-template-columns:repeat(auto-fit, minmax(84px, 1fr)); gap:6px; width:100%; margin-top:22px; }
      .tile { display:flex; flex-direction:column; align-items:center; gap:8px; padding:12px 6px 10px; border-radius:14px;
              text-decoration:none; color:inherit; transition: background .14s ease, transform .14s ease; outline:none; }
      .tile:hover { background:rgba(var(--ink),.07); }
      .tile:active { transform:scale(.97); }
      .tile:focus-visible { box-shadow:0 0 0 2px \(p.ring); }
      .ic { width:44px; height:44px; border-radius:12px; display:grid; place-items:center; font-weight:650; font-size:17px;
            color:#fff; background: linear-gradient(145deg, hsl(var(--h) 46% 52%), hsl(calc(var(--h) + 18) 44% 38%));
            box-shadow: inset 0 0 0 1px rgba(255,255,255,.16), 0 6px 16px -6px rgba(0,0,0,.45); }
      .ic.img { background:none; box-shadow: 0 6px 16px -6px rgba(0,0,0,\(light ? ".28" : ".55")), inset 0 0 0 1px rgba(var(--ink),.08); overflow:hidden; }
      .ic.img img { width:100%; height:100%; display:block; }
      .ic.plate { background:\(light ? "#fff" : "rgba(255,255,255,.94)");
                  box-shadow: 0 6px 16px -6px rgba(0,0,0,\(light ? ".22" : ".55")), inset 0 0 0 1px rgba(0,0,0,.06); }
      .ic.plate img { width:24px; height:24px; display:block; }
      .nm { font-size:12px; color:rgba(var(--ink),.74); max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }

      .msgs { width:100%; margin-top:22px; display:flex; flex-direction:column; gap:10px; }
      .msg { position:relative; display:flex; gap:12px; align-items:flex-start; padding:14px 40px 14px 14px; border-radius:16px;
             background: rgba(var(--ink), \(light ? ".05" : ".07")); box-shadow: inset 0 0 0 1px rgba(var(--ink),\(light ? ".09" : ".1"));
             -webkit-backdrop-filter: blur(18px); backdrop-filter: blur(18px); }
      .msg .mi { flex:none; width:30px; height:30px; border-radius:50%; display:grid; place-items:center; background:\(p.ring); }
      .msg .mi svg { width:15px; height:15px; fill:#fff; }
      .msg h2 { font-size:13.5px; font-weight:600; letter-spacing:-.01em; }
      .msg p { font-size:12.5px; color:rgba(var(--ink),.68); margin-top:2px; text-wrap:pretty; }
      .msg .cta { display:inline-flex; align-items:center; gap:5px; margin-top:9px; height:26px; padding:0 12px; border-radius:13px;
                  font-size:12px; font-weight:600; text-decoration:none; color:\(light ? "#fff" : "#111");
                  background:\(light ? "rgba(22,22,28,.86)" : "rgba(255,255,255,.92)"); }
      .msg .cta:hover { filter:brightness(1.08); }
      .msg img.art { width:100%; border-radius:10px; margin-top:10px; display:block; }
      .msg .x { position:absolute; top:10px; right:10px; width:22px; height:22px; border-radius:50%; display:grid; place-items:center;
                color:rgba(var(--ink),.5); text-decoration:none; font-size:15px; line-height:1; }
      .msg .x:hover { background:rgba(var(--ink),.1); color:rgba(var(--ink),.85); }
      .msg.embed { padding:0; overflow:hidden; display:block; }
      .msg.embed iframe { width:100%; border:0; display:block; background:transparent; }
      .msg.embed .x { background:rgba(var(--ink),.12); }
      .hints { position:fixed; bottom:18px; left:0; right:0; display:flex; justify-content:center; flex-wrap:wrap; gap:6px 18px;
               color:rgba(var(--ink),.56); font-size:12px; padding:0 16px; }
      .hints span { display:inline-flex; gap:7px; align-items:center; white-space:nowrap; }
      @media (max-height: 520px) { .tiles, .hints { display:none; } }
      @media (max-width: 380px) { h1 { font-size:24px; } form kbd { display:none; } input { padding-right:16px; } }
    </style></head>
    <body>
    <div class="bg"></div>
    <main>
      <div class="date">\(esc(sub.count < 60 ? sub : ""))</div>
      <h1>\(esc(heading))</h1>
      \(sub.count >= 60 ? "<p class=\"note\">\(esc(sub))</p>" : "")
      <form id="f" autocomplete="off">
        <svg viewBox="0 0 24 24"><circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5 20 20"/></svg>
        <input id="q" name="q" type="text" spellcheck="false" placeholder="Search or enter address" aria-label="Search or enter address">
        <kbd>⌘ L</kbd>
      </form>
      \(tiles.isEmpty ? "" : "<nav class=\"tiles\" aria-label=\"Recently visited\">\(tiles)</nav>")
      \(notes.isEmpty ? "" : "<div class=\"msgs\">\(notes)</div>")
    </main>
    <div class="hints"><span><kbd>⌘ T</kbd> Command bar</span><span><kbd>⌘ ⇧ N</kbd> Private window</span></div>
    <script>
      // Typed text that looks like an address opens it; anything else goes to the user's search engine.
      const tpl = \(jsString(searchTemplate));
      document.getElementById('f').addEventListener('submit', e => {
        e.preventDefault();
        const q = document.getElementById('q').value.trim();
        if (!q) return;
        const isAddr = /^[a-z][a-z0-9+.-]*:\\/\\//i.test(q) || (!/\\s/.test(q) && (/^localhost(:\\d+)?(\\/|$)/i.test(q) || /^[^\\s/]+\\.[a-z]{2,}(:\\d+)?(\\/|$)/i.test(q)));
        location.href = isAddr ? (/^[a-z][a-z0-9+.-]*:\\/\\//i.test(q) ? q : 'https://' + q) : tpl.replace('MELONQUERY', encodeURIComponent(q));
      });
    </script>
    </body></html>
    """
    }

    // MARK: - Pieces

    /// A Melon Cloud announcement as a card: text and a link, or a survey/feature page in a sandboxed frame that can't
    /// reach this page or the browser. Dismissing rides the URL (`melon://start?dismiss=<id>`), like the history page.
    static func messageHTML(_ m: CloudMessage) -> String {
        CloudMessages.shared.markShown(m.id)
        let close = (m.dismissible ?? true)
            ? "<a class=\"x\" href=\"melon://start?dismiss=\(esc(m.id))\" title=\"Dismiss\" aria-label=\"Dismiss\">&times;</a>" : ""
        if m.kind == "embed", let e = m.embed, let u = URL(string: e.url), allowedEmbed(u) {
            let h = min(480, max(120, e.height))
            return "<section class=\"msg embed\"><iframe src=\"\(esc(u.absoluteString))\" height=\"\(h)\" sandbox=\"allow-scripts allow-forms allow-popups\" referrerpolicy=\"no-referrer\" loading=\"lazy\" title=\"\(esc(m.title ?? "Melon"))\"></iframe>\(close)</section>"
        }
        guard m.kind == "notice" else { return "" }
        let sparkle = "<svg viewBox=\"0 0 24 24\"><path d=\"M12 2l2.2 6.3L20.5 10.5l-6.3 2.2L12 19l-2.2-6.3L3.5 10.5l6.3-2.2z\"/></svg>"
        var out = "<section class=\"msg\"><span class=\"mi\">\(sparkle)</span><div>"
        if let t = m.title { out += "<h2>\(esc(t))</h2>" }
        if let b = m.body { out += "<p>\(esc(b))</p>" }
        if let img = m.image, let u = URL(string: img), u.scheme == "https" { out += "<img class=\"art\" alt=\"\" src=\"\(esc(u.absoluteString))\">" }
        if let c = m.cta, let u = URL(string: c.url), ["https", "melon"].contains(u.scheme ?? "") {
            out += "<a class=\"cta\" href=\"\(esc(u.absoluteString))\">\(esc(c.label)) &rarr;</a>"
        }
        return out + "</div>\(close)</section>"
    }

    /// Frames load over https (the server allows only its own origin and an allow-list, and the list is signed); plain
    /// http only from Melon Cloud's own origin, for local development.
    private static func allowedEmbed(_ u: URL) -> Bool {
        guard let base = CloudConfig.baseURL else { return false }
        if u.scheme == "https" { return true }
        return u.scheme == base.scheme && u.host == base.host && u.port == base.port
    }

    struct Palette { var base, glow1, glow2, glow3, vignette, ring, ringSoft: String }

    /// The page's colors from the Space's hue: a deep base, the hue itself and a cooler neighbour as glows. (The chrome's
    /// mesh shifts its warm stop toward yellow, which turns greens olive — fine for a 40pt sidebar, muddy full-page.)
    /// The same base and glows as native colors, for the empty-Space view that stands in for this page.
    static func nativePalette(_ hex: String?, light: Bool) -> (base: NSColor, glow1: NSColor, glow2: NSColor) {
        func color(_ css: String) -> NSColor {
            let v = css.dropFirst(5).dropLast().split(separator: ",").map { Double($0.trimmingCharacters(in: .whitespaces)) ?? 0 }
            return NSColor(srgbRed: v[0] / 255, green: v[1] / 255, blue: v[2] / 255, alpha: v[3])
        }
        let p = palette(hex, light: light)
        return (color(p.base), color(p.glow1), color(p.glow2))
    }

    static func palette(_ hex: String?, light: Bool) -> Palette {
        let c = Theme.nsAccent(hex).usingColorSpace(.sRGB) ?? .gray
        var h: CGFloat = 0, s: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        c.getHue(&h, saturation: &s, brightness: &b, alpha: &a)
        let neutral = s < 0.14
        let sat = neutral ? s : min(0.78, max(0.5, s))
        // The second glow leans toward blue whichever side of it the hue is on, so it reads cooler and never muddy.
        let cool: CGFloat = h >= 0.6 || h < 0.08 ? -0.08 : 0.08
        func hsla(_ dh: CGFloat, _ sat: CGFloat, _ bri: CGFloat, _ alpha: CGFloat) -> String {
            var nh = (h + dh).truncatingRemainder(dividingBy: 1); if nh < 0 { nh += 1 }
            let col = NSColor(calibratedHue: nh, saturation: sat, brightness: bri, alpha: 1).usingColorSpace(.sRGB) ?? .gray
            return String(format: "rgba(%d,%d,%d,%.2f)", Int(col.redComponent * 255), Int(col.greenComponent * 255),
                          Int(col.blueComponent * 255), alpha)
        }
        if light {
            return Palette(base: hsla(0, sat * 0.12, 0.975, 1), glow1: hsla(0, sat * 0.55, 0.95, 0.9),
                           glow2: hsla(cool, sat * 0.45, 0.95, 0.8), glow3: hsla(0.04, sat * 0.3, 1, 0.7),
                           vignette: hsla(0, sat * 0.25, 0.88, 0.5), ring: hsla(0, sat, 0.55, 0.9), ringSoft: hsla(0, sat, 0.6, 0.18))
        }
        return Palette(base: hsla(0, sat * 0.55, 0.075, 1), glow1: hsla(0, sat, 0.42, 0.75),
                       glow2: hsla(cool, sat * 0.95, 0.34, 0.6), glow3: hsla(0.03, sat * 0.7, 0.5, 0.22),
                       vignette: "rgba(0,0,0,.42)", ring: hsla(0, sat * 0.75, 0.82, 0.85), ringSoft: hsla(0, sat, 0.7, 0.18))
    }

    struct Site { var url, title, name, letter: String; var hue: Int; var icon: FaviconStore.Icon? = nil }

    /// The site's own icon when one is stored (full-bleed touch icon, or a favicon on a white plate); else a lettered tile.
    static func iconHTML(_ s: Site) -> String {
        switch s.icon?.kind {
        case .touch?: return "<span class=\"ic img\"><img alt=\"\" src=\"\(s.icon!.dataURI)\"></span>"
        case .favicon?: return "<span class=\"ic plate\"><img alt=\"\" src=\"\(s.icon!.dataURI)\"></span>"
        case nil: return "<span class=\"ic\" style=\"--h:\(s.hue)\">\(esc(s.letter))</span>"
        }
    }

    /// The most recently visited sites, one per host (web pages only).
    static func recentSites(limit: Int) -> [Site] {
        var seen = Set<String>()
        var out: [Site] = []
        for e in HistoryStore().items.sorted(by: { $0.date > $1.date }) {
            guard let u = URL(string: e.url), u.scheme == "http" || u.scheme == "https", var host = u.host, !host.isEmpty else { continue }
            if host.hasPrefix("www.") { host.removeFirst(4) }
            guard seen.insert(host).inserted else { continue }
            // The site's own name: the label before the public suffix (developer.mozilla.org → mozilla, bbc.co.uk → bbc).
            let parts = host.split(separator: ".").map(String.init)
            let twoPartSuffix = parts.count >= 3 && parts[parts.count - 2].count <= 3 && parts.last!.count == 2
            let label = parts.count >= 2 ? parts[parts.count - (twoPartSuffix ? 3 : 2)] : host
            // Local addresses (localhost, 127.0.0.1, a LAN IP) have no site name: show the address and the page's initial.
            let isLocal = host == "localhost" || host.allSatisfy { $0.isNumber || $0 == "." || $0 == ":" }
            let name = isLocal ? host + (u.port.map { ":\($0)" } ?? "") : siteName(title: e.title, label: label)
            let initial = String((isLocal ? (e.title.first(where: { $0.isLetter }).map(String.init) ?? "•") : label).prefix(1)).uppercased()
            let hue = Int(host.unicodeScalars.reduce(UInt32(7)) { ($0 &* 31) &+ $1.value } % 360)
            let icon = FaviconStore.shared.icon(host: host)
            if icon == nil { FaviconStore.shared.warm(pageURL: e.url) }   // ready next time a tab opens
            out.append(Site(url: "\(u.scheme!)://\(u.host!)\(u.port.map { ":\($0)" } ?? "")/", title: e.title.isEmpty ? host : e.title, name: name,
                            letter: initial, hue: hue, icon: icon))
            if out.count == limit { break }
        }
        return out
    }

    /// How the site names itself: the title segment that spells the domain label ("GitHub" for github.com), else a short
    /// last segment ("Hacker News" for news.ycombinator.com), else the capitalised label.
    static func siteName(title: String, label: String) -> String {
        let segs = title.components(separatedBy: CharacterSet(charactersIn: "|·—–:")).flatMap { $0.components(separatedBy: " - ") }
            .map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        let flat = { (x: String) in x.lowercased().filter { $0.isLetter || $0.isNumber } }
        if let m = segs.first(where: { flat($0) == flat(label) }) { return m }
        if segs.count >= 1, let last = segs.last, last.count <= 18, segs.count > 1 || last.split(separator: " ").count <= 2 { return last }
        return label.prefix(1).uppercased() + label.dropFirst()
    }

    static func greeting(_ now: Date = Date()) -> String {
        switch Calendar.current.component(.hour, from: now) {
        case 5..<12: return "Good morning"
        case 12..<18: return "Good afternoon"
        case 18..<23: return "Good evening"
        default: return "Working late"
        }
    }

    static func dateLine(_ now: Date = Date()) -> String {
        let f = DateFormatter()
        f.setLocalizedDateFormatFromTemplate("EEEEMMMMd")
        return f.string(from: now)
    }

    static func esc(_ s: String) -> String {
        s.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;").replacingOccurrences(of: "\"", with: "&quot;")
            .replacingOccurrences(of: "'", with: "&#39;")
    }

    static func jsString(_ s: String) -> String {
        let data = (try? JSONSerialization.data(withJSONObject: [s])) ?? Data("[\"\"]".utf8)
        let arr = String(decoding: data, as: UTF8.self)
        return String(arr.dropFirst().dropLast()).replacingOccurrences(of: "</", with: "<\\/")
    }
}
