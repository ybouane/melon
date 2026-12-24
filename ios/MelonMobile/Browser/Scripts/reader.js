// A small readability pass: the page's article as plain blocks, which the app renders natively. Returns an object (not a
// JSON string). Shared by the iPhone and Android apps.
(function () {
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
})
