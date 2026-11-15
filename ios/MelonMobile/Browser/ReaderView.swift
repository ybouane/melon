import SwiftUI

/// A page's article, extracted by a small readability pass in the page and rendered natively.
struct ReaderArticle: Equatable {
    enum Block: Equatable, Identifiable {
        case heading(String, level: Int)
        case paragraph(String)
        case quote(String)
        case listItem(String)
        case code(String)
        case image(URL, alt: String)
        var id: String {
            switch self {
            case .heading(let s, let l): "h\(l)\(s.hashValue)"
            case .paragraph(let s): "p\(s.hashValue)"
            case .quote(let s): "q\(s.hashValue)"
            case .listItem(let s): "li\(s.hashValue)"
            case .code(let s): "c\(s.hashValue)"
            case .image(let u, _): "img\(u.absoluteString.hashValue)"
            }
        }
    }
    var title: String
    var byline: String?
    var site: String?
    var blocks: [Block]

    /// Returns an object (not a JSON string): evaluateJavaScript bridges it to a dictionary.
    static let script = #"""
    (() => {
      const pick = () => {
        const cands = [...document.querySelectorAll('article, main, [role=main], .post, .entry-content, .article, #content, .content')];
        let best = null, bestScore = 0;
        const all = cands.length ? cands : [document.body];
        for (const el of all) {
          const ps = el.querySelectorAll('p');
          let s = 0; ps.forEach(p => { s += Math.min(p.innerText.length, 600); });
          if (s > bestScore) { bestScore = s; best = el; }
        }
        if (!best || bestScore < 400) {
          let parents = new Map();
          document.querySelectorAll('p').forEach(p => {
            const par = p.parentElement; if (!par) return;
            parents.set(par, (parents.get(par) || 0) + Math.min(p.innerText.length, 600));
          });
          for (const [el, s] of parents) if (s > bestScore) { bestScore = s; best = el; }
        }
        return best || document.body;
      };
      const root = pick();
      const skip = 'nav, header, footer, aside, form, script, style, noscript, button, iframe, [aria-hidden=true], .share, .social, .related, .advert, .ad, .comments';
      const blocks = [];
      const seen = new Set();
      const walk = (el) => {
        for (const n of el.children) {
          if (n.matches(skip)) continue;
          const tag = n.tagName.toLowerCase();
          const text = (n.innerText || '').replace(/\s+\n/g, '\n').trim();
          if (/^h[1-6]$/.test(tag)) { if (text) blocks.push({t: 'h', l: +tag[1], s: text}); }
          else if (tag === 'p') { if (text.length > 1 && !seen.has(text)) { seen.add(text); blocks.push({t: 'p', s: text}); } }
          else if (tag === 'blockquote') { if (text) blocks.push({t: 'q', s: text}); }
          else if (tag === 'pre') { blocks.push({t: 'c', s: n.innerText}); }
          else if (tag === 'li') { if (text) blocks.push({t: 'li', s: text}); }
          else if (tag === 'img') { const src = n.currentSrc || n.src; if (src && n.naturalWidth > 120) blocks.push({t: 'img', s: src, a: n.alt || ''}); }
          else if (tag === 'figure' || tag === 'picture') {
            const img = n.querySelector('img'); if (img) { const src = img.currentSrc || img.src; if (src) blocks.push({t: 'img', s: src, a: img.alt || ''}); }
            const cap = n.querySelector('figcaption'); if (cap && cap.innerText.trim()) blocks.push({t: 'q', s: cap.innerText.trim()});
          }
          else walk(n);
        }
      };
      walk(root);
      const meta = (k) => (document.querySelector(`meta[property="${k}"], meta[name="${k}"]`) || {}).content || null;
      return {
        title: meta('og:title') || document.title || '',
        byline: meta('author') || (document.querySelector('[rel=author], .byline, .author') || {}).innerText || null,
        site: meta('og:site_name') || location.hostname,
        blocks: blocks.slice(0, 600)
      };
    })()
    """#

    init?(js: Any?) {
        guard let d = js as? [String: Any], let raw = d["blocks"] as? [[String: Any]] else { return nil }
        title = d["title"] as? String ?? ""
        byline = (d["byline"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        site = d["site"] as? String
        blocks = raw.compactMap { b in
            let s = b["s"] as? String ?? ""
            switch b["t"] as? String {
            case "h": return .heading(s, level: b["l"] as? Int ?? 2)
            case "p": return .paragraph(s)
            case "q": return .quote(s)
            case "li": return .listItem(s)
            case "c": return .code(s)
            case "img": return URL(string: s).map { .image($0, alt: b["a"] as? String ?? "") }
            default: return nil
            }
        }
        // Too little text isn't an article.
        let words = blocks.reduce(0) { n, b in if case .paragraph(let s) = b { n + s.split(separator: " ").count } else { n } }
        if words < 60 { return nil }
    }
}

extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}

struct ReaderView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var article: ReaderArticle?
    @State private var loading = true
    @AppStorage("reader.fontScale") private var fontScale = 1.0
    @AppStorage("reader.serif") private var serif = true

    var body: some View {
        NavigationStack {
            Group {
                if loading {
                    ProgressView()
                } else if let article {
                    ScrollView {
                        content(article)
                            .padding(.horizontal, 22)
                            .padding(.vertical, 20)
                            .frame(maxWidth: 680)
                            .frame(maxWidth: .infinity)
                    }
                } else {
                    ContentUnavailableView("Reader Unavailable", systemImage: "doc.plaintext",
                                           description: Text("Melon couldn't find an article on this page."))
                }
            }
            .navigationTitle(article?.site ?? "Reader")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
                ToolbarItem(placement: .topBarLeading) {
                    Menu {
                        Button("Larger Text", systemImage: "textformat.size.larger") { fontScale = min(1.8, fontScale + 0.1) }
                        Button("Smaller Text", systemImage: "textformat.size.smaller") { fontScale = max(0.8, fontScale - 0.1) }
                        Toggle("Serif", systemImage: "textformat", isOn: $serif)
                    } label: { Image(systemName: "textformat.size") }
                    .accessibilityLabel("Text options")
                }
            }
        }
        .task { await extract() }
    }

    private func extract() async {
        guard let page = model.currentPage else { loading = false; return }
        article = ReaderArticle(js: await page.evaluate(ReaderArticle.script))
        loading = false
    }

    private var bodyFont: Font {
        .system(size: 18 * fontScale, design: serif ? .serif : .default)
    }

    @ViewBuilder private func content(_ a: ReaderArticle) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(a.title)
                .font(.system(size: 28 * fontScale, weight: .bold, design: serif ? .serif : .default))
            if let by = a.byline { Text(by).font(.subheadline).foregroundStyle(.secondary) }
            Divider().padding(.vertical, 4)
            ForEach(Array(a.blocks.enumerated()), id: \.offset) { _, block in
                switch block {
                case .heading(let s, let level):
                    Text(s).font(.system(size: (level <= 2 ? 22 : 19) * fontScale, weight: .semibold, design: serif ? .serif : .default))
                        .padding(.top, 6)
                        .accessibilityAddTraits(.isHeader)
                case .paragraph(let s):
                    Text(s).font(bodyFont).lineSpacing(5)
                case .quote(let s):
                    Text(s).font(bodyFont.italic()).foregroundStyle(.secondary)
                        .padding(.leading, 14)
                        .overlay(alignment: .leading) { Capsule().fill(.tint).frame(width: 3) }
                case .listItem(let s):
                    HStack(alignment: .firstTextBaseline, spacing: 8) { Text("•"); Text(s) }.font(bodyFont)
                case .code(let s):
                    ScrollView(.horizontal) {
                        Text(s).font(.system(size: 14 * fontScale, design: .monospaced)).padding(12)
                    }
                    .background(.quaternary.opacity(0.5), in: .rect(cornerRadius: 10))
                case .image(let url, let alt):
                    AsyncImage(url: url) { img in img.resizable().scaledToFit() } placeholder: { Color.secondary.opacity(0.1).frame(height: 160) }
                        .clipShape(.rect(cornerRadius: 10))
                        .accessibilityLabel(alt.isEmpty ? "Image" : alt)
                }
            }
        }
        .textSelection(.enabled)
    }
}
