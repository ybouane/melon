/**
 * The page-side scripts behind the browser tools. Each is an expression the shell evaluates in the tab (main world) and
 * that returns a JSON-able OBJECT (the shell JSON-encodes results, so a pre-stringified value would be encoded twice).
 * Elements are named by short refs (`e1`, `e2`, …) kept in a registry on the page; a ref is only good for the snapshot
 * that made it (`gen`), so a stale ref is an error, never a click on something else.
 */

const REG = "__melonAgent";

/** Snapshot: the page's interactive elements with refs, plus a short outline of its visible text. */
export function snapshotScript(o: { selector?: string; maxElements: number; maxText: number }): string {
  return `(() => {
  const R = (window.${REG} = window.${REG} || { gen: 0, map: new Map() });
  R.gen++; R.map = new Map();
  let root = document.body;
  ${o.selector ? `try { root = document.querySelector(${JSON.stringify(o.selector)}); } catch (e) { return { error: "That isn't a valid CSS selector." }; }` : ""}
  if (!root) return { error: "No element matches the selector." };
  const MAXE = ${o.maxElements}, MAXT = ${o.maxText};
  const vis = (el) => {
    const s = getComputedStyle(el);
    if (s.visibility === "hidden" || s.display === "none" || parseFloat(s.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const SEL = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch],[role=combobox],[role=textbox],[role=searchbox],[role=slider],[contenteditable=""],[contenteditable="true"],[tabindex]:not([tabindex="-1"]),[onclick]';
  const all = [];
  const walk = (node) => {
    for (const el of node.querySelectorAll("*")) {
      if (el.matches(SEL)) all.push(el);
      if (el.shadowRoot) walk(el.shadowRoot);
    }
  };
  if (root.matches && root.matches(SEL)) all.push(root);
  walk(root);
  const label = (el) => {
    const a = el.getAttribute("aria-label"); if (a) return a;
    const lb = el.getAttribute("aria-labelledby");
    if (lb) { const t = lb.split(/\\s+/).map((i) => (document.getElementById(i) || {}).textContent || "").join(" ").trim(); if (t) return t; }
    if (el.labels && el.labels.length) { const t = [...el.labels].map((l) => l.textContent).join(" ").trim(); if (t) return t; }
    if (el.tagName === "IMG") return el.alt || "";
    const tag = el.tagName;
    if (tag !== "SELECT" && tag !== "TEXTAREA") { const t = (el.innerText || el.textContent || "").trim().replace(/\\s+/g, " "); if (t) return t; }
    const ty = (el.type || "").toLowerCase();
    return el.getAttribute("title") || el.getAttribute("placeholder") || el.getAttribute("alt") || (/^(button|submit|reset)$/.test(ty) ? el.value : "") || el.getAttribute("name") || el.id || "";
  };
  const role = (el) => {
    const r = el.getAttribute("role"); if (r) return r;
    const t = el.tagName.toLowerCase();
    if (t === "a") return "link";
    if (t === "button" || t === "summary") return "button";
    if (t === "select") return "select";
    if (t === "textarea") return "textbox";
    if (t === "input") { const ty = (el.type || "text").toLowerCase(); return ty === "checkbox" ? "checkbox" : ty === "radio" ? "radio" : /^(button|submit|reset|image)$/.test(ty) ? "button" : "textbox"; }
    return el.isContentEditable ? "textbox" : "clickable";
  };
  const out = []; let n = 0, hidden = 0;
  for (const el of all) {
    if (!vis(el)) { hidden++; continue; }
    if (n >= MAXE) break;
    const ref = "e" + (++n);
    R.map.set(ref, el);
    const r = el.getBoundingClientRect();
    const item = { ref, role: role(el), name: label(el).slice(0, 120) };
    const t = el.tagName.toLowerCase();
    if (t === "input" || t === "textarea" || t === "select") {
      item.type = (el.type || t);
      if (el.type !== "password") item.value = String(el.value || "").slice(0, 120); else item.value = el.value ? "(set)" : "";
      if (el.type === "checkbox" || el.type === "radio") item.checked = !!el.checked;
      if (el.disabled) item.disabled = true;
      if (el.required) item.required = true;
      if (t === "select") item.options = [...el.options].slice(0, 30).map((o) => o.label || o.value);
    } else if (t === "a" && el.href) { item.href = el.href; }
    if (el.disabled && !item.disabled) item.disabled = true;
    if (el.getAttribute("aria-expanded")) item.expanded = el.getAttribute("aria-expanded") === "true";
    if (el.getAttribute("aria-checked")) item.checked = el.getAttribute("aria-checked") === "true";
    if (el.getAttribute("aria-selected") === "true") item.selected = true;
    item.at = [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)];
    out.push(item);
  }
  const text = (root.innerText || "").replace(/\\n{3,}/g, "\\n\\n").trim().slice(0, MAXT);
  return {
    gen: R.gen, url: location.href, title: document.title,
    viewport: [innerWidth, innerHeight], scroll: [Math.round(scrollX), Math.round(scrollY)], page: [document.documentElement.scrollWidth, document.documentElement.scrollHeight],
    elements: out, hiddenElements: hidden, truncated: n >= MAXE, text,
  };
})()`;
}

export type ActKind = "click" | "dblclick" | "fill" | "select" | "check" | "uncheck" | "press" | "hover" | "focus" | "scroll";

/** One action on a ref (from the latest snapshot) or a CSS selector. */
export function actScript(o: { kind: ActKind; ref?: string; selector?: string; value?: string; gen?: number }): string {
  return `(() => {
  const R = window.${REG};
  const kind = ${JSON.stringify(o.kind)}, value = ${JSON.stringify(o.value ?? "")};
  let el = null;
  ${
    o.ref
      ? `if (!R || !R.map) return { ok: false, error: "No snapshot yet: call browser_snapshot first." };
  ${o.gen !== undefined ? `if (R.gen !== ${o.gen}) return { ok: false, error: "That ref is from an older snapshot. Call browser_snapshot again." };` : ""}
  el = R.map.get(${JSON.stringify(o.ref)});
  if (!el) return { ok: false, error: "No element has the ref ${o.ref.replace(/[^\w]/g, "")} in the latest snapshot." };
  if (!el.isConnected) return { ok: false, error: "That element is gone from the page. Call browser_snapshot again." };`
      : o.selector
        ? `try { el = document.querySelector(${JSON.stringify(o.selector)}); } catch (e) { return { ok: false, error: "That isn't a valid CSS selector." }; }
  if (!el) return { ok: false, error: "No element matches the selector." };`
        : `el = kind === "scroll" || kind === "press" ? (document.activeElement || document.body) : null;
  if (!el) return { ok: false, error: "Name an element (ref or selector)." };`
  }
  const fire = (type, init) => el.dispatchEvent(new (type.startsWith("pointer") ? PointerEvent : type.startsWith("key") ? KeyboardEvent : MouseEvent)(type, Object.assign({ bubbles: true, cancelable: true, composed: true, view: window }, init)));
  const center = () => { const r = el.getBoundingClientRect(); return { clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 }; };
  const setValue = (v) => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    const d = Object.getOwnPropertyDescriptor(proto, "value");
    if (d && d.set) d.set.call(el, v); else el.value = v;
  };
  try {
    if (kind !== "scroll" && kind !== "press") el.scrollIntoView({ block: "center", inline: "center" });
    if (kind === "click" || kind === "dblclick") {
      if (el.disabled) return { ok: false, error: "The element is disabled." };
      const p = center();
      const hit = document.elementFromPoint(p.clientX, p.clientY);
      let blocked = null;
      if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) blocked = (hit.tagName || "").toLowerCase() + (hit.id ? "#" + hit.id : "") + " " + String(hit.className && hit.className.baseVal === undefined ? hit.className : "").slice(0, 60);
      fire("pointerover", p); fire("pointerenter", p); fire("pointerdown", p); fire("mousedown", p);
      if (el.focus) el.focus({ preventScroll: true });
      fire("pointerup", p); fire("mouseup", p);
      if (kind === "dblclick") { el.click(); el.click(); fire("dblclick", p); } else el.click();
      return { ok: true, ...(blocked ? { note: "Something else was on top of it (" + blocked.trim() + "); the click went to the element anyway." } : {}) };
    }
    if (kind === "hover") { const p = center(); fire("pointerover", p); fire("pointerenter", p); fire("mouseover", p); fire("mouseenter", p); fire("pointermove", p); fire("mousemove", p); return { ok: true }; }
    if (kind === "focus") { el.focus(); return { ok: document.activeElement === el }; }
    if (kind === "fill") {
      if (el.disabled || el.readOnly) return { ok: false, error: "The field is disabled or read-only." };
      el.focus();
      if (el.isContentEditable) { document.execCommand("selectAll", false); document.execCommand("insertText", false, value); }
      else if ("value" in el) {
        setValue(value);
        el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: value }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      } else return { ok: false, error: "That element isn't a text field." };
      return { ok: true };
    }
    if (kind === "select") {
      if (!(el instanceof HTMLSelectElement)) return { ok: false, error: "That element isn't a <select>." };
      const o = [...el.options].find((x) => x.value === value || x.label === value || x.text.trim() === value);
      if (!o) return { ok: false, error: "No option is " + JSON.stringify(value) + ". Options: " + [...el.options].slice(0, 20).map((x) => x.label || x.value).join(" | ") };
      setValue(o.value); el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true };
    }
    if (kind === "check" || kind === "uncheck") {
      const want = kind === "check";
      if ("checked" in el) { if (el.checked !== want) el.click(); return { ok: el.checked === want }; }
      const now = el.getAttribute("aria-checked") === "true"; if (now !== want) el.click(); return { ok: true };
    }
    if (kind === "press") {
      const key = value || "Enter";
      const map = { Enter: 13, Escape: 27, Tab: 9, Backspace: 8, Delete: 46, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, " ": 32, Space: 32 };
      const k = key === "Space" ? " " : key;
      const init = { key: k, code: k.length === 1 ? (/[a-z]/i.test(k) ? "Key" + k.toUpperCase() : k) : k, keyCode: map[key] || (k.length === 1 ? k.toUpperCase().charCodeAt(0) : 0) };
      const target = document.activeElement || el;
      const down = target.dispatchEvent(new KeyboardEvent("keydown", Object.assign({ bubbles: true, cancelable: true, composed: true }, init)));
      if (down) {
        target.dispatchEvent(new KeyboardEvent("keypress", Object.assign({ bubbles: true, cancelable: true, composed: true }, init)));
        if (k === "Enter") { const f = target.form || (target.closest && target.closest("form")); if (f && target.tagName !== "TEXTAREA" && target.tagName !== "BUTTON") { if (f.requestSubmit) f.requestSubmit(); else f.submit(); } else if (target.tagName === "BUTTON" || target.tagName === "A") target.click(); }
      }
      target.dispatchEvent(new KeyboardEvent("keyup", Object.assign({ bubbles: true, cancelable: true, composed: true }, init)));
      return { ok: true };
    }
    if (kind === "scroll") {
      const m = /^(up|down|top|bottom|left|right)(?::(\\d+))?$/.exec(value || "down");
      if (!m) return { ok: false, error: "scroll value is up, down, top, bottom, left or right (optionally :pixels)." };
      const amt = m[2] ? +m[2] : Math.round(innerHeight * 0.85);
      const box = (el === document.body || el === document.documentElement) ? window : el;
      const by = (x, y) => box.scrollBy ? box.scrollBy({ left: x, top: y }) : (el.scrollLeft += x, el.scrollTop += y);
      if (m[1] === "down") by(0, amt); else if (m[1] === "up") by(0, -amt); else if (m[1] === "right") by(amt, 0); else if (m[1] === "left") by(-amt, 0);
      else if (m[1] === "top") box.scrollTo ? box.scrollTo({ top: 0 }) : (el.scrollTop = 0);
      else box.scrollTo ? box.scrollTo({ top: 1e9 }) : (el.scrollTop = 1e9);
      return { ok: true, scroll: [Math.round(scrollX), Math.round(scrollY)] };
    }
    return { ok: false, error: "Unknown action." };
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
})()`;
}

/** The page's readable text (main/article when there is one), links kept as `[text](href)`. */
export function readScript(o: { selector?: string; maxChars: number; links: boolean }): string {
  return `(() => {
  let root = null;
  try { root = ${o.selector ? `document.querySelector(${JSON.stringify(o.selector)})` : `document.querySelector("main, article, [role=main]") || document.body`}; } catch (e) { return { error: "That isn't a valid CSS selector." }; }
  if (!root) return { error: "No element matches the selector." };
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "CANVAS", "IFRAME", "NAV", "FOOTER"]);
  const out = [];
  const visit = (n) => {
    if (n.nodeType === 3) { const t = n.textContent.replace(/\\s+/g, " "); if (t.trim()) out.push(t); return; }
    if (n.nodeType !== 1) return;
    const el = n;
    if (SKIP.has(el.tagName.toUpperCase()) && el !== root) return;
    const s = getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden") return;
    const t = el.tagName;
    const block = /^(P|DIV|SECTION|ARTICLE|LI|UL|OL|TR|TABLE|H[1-6]|PRE|BLOCKQUOTE|FORM|HEADER|MAIN|ASIDE|FIGURE|DL|DT|DD)$/.test(t);
    if (block) out.push("\\n");
    if (/^H[1-6]$/.test(t)) out.push("#".repeat(+t[1]) + " ");
    if (t === "LI") out.push("- ");
    if (t === "A" && ${o.links ? "true" : "false"} && el.href) {
      const start = out.length;
      for (const c of el.childNodes) visit(c);
      const label = out.splice(start).join("").trim();
      out.push(label ? "[" + label + "](" + el.href + ")" : "");
      return;
    }
    if (t === "IMG") { if (el.alt) out.push("[image: " + el.alt + "]"); return; }
    if (t === "SELECT") { const o = el.options[el.selectedIndex]; out.push(" [select: " + (o ? (o.label || o.value) : "") + "] "); return; }
    if (t === "INPUT" || t === "TEXTAREA") { out.push(" [" + (el.type || "text") + (el.placeholder ? ": " + el.placeholder : "") + (el.type !== "password" && el.value ? " = " + el.value : "") + "] "); return; }
    if (t === "BUTTON") { out.push(" "); for (const c of el.childNodes) visit(c); out.push(" "); return; }
    if (t === "BR") { out.push("\\n"); return; }
    if (el.shadowRoot) for (const c of el.shadowRoot.childNodes) visit(c);
    for (const c of el.childNodes) visit(c);
    if (block) out.push("\\n");
  };
  visit(root);
  const text = out.join("").replace(/[ \\t]+\\n/g, "\\n").replace(/\\n{3,}/g, "\\n\\n").trim();
  return { url: location.href, title: document.title, length: text.length, text: text.slice(0, ${o.maxChars}), truncated: text.length > ${o.maxChars} };
})()`;
}

/** A cheap page state probe (used to describe what an action changed, and to wait). */
export function stateScript(): string {
  return `(() => ({ url: location.href, title: document.title, ready: document.readyState, scroll: [Math.round(scrollX), Math.round(scrollY)] }))()`;
}

/** Wait condition test: text visible on the page, a selector present, or the URL containing a string. */
export function waitProbeScript(o: { text?: string; selector?: string; urlContains?: string }): string {
  return `(() => {
  const r = { ready: document.readyState, url: location.href };
  ${o.text ? `r.text = (document.body && document.body.innerText || "").toLowerCase().includes(${JSON.stringify(o.text.toLowerCase())});` : ""}
  ${o.selector ? `try { r.selector = !!document.querySelector(${JSON.stringify(o.selector)}); } catch (e) { r.selector = false; }` : ""}
  ${o.urlContains ? `r.url_ = location.href.includes(${JSON.stringify(o.urlContains)});` : ""}
  return r;
})()`;
}

/** Draw numbered boxes over the interactive elements of the last snapshot (for a "marks" screenshot), then remove them. */
export const marksOn = `(() => {
  const R = window.${REG}; if (!R || !R.map) return { drawn: 0 };
  const layer = document.createElement("div");
  layer.id = "__melon_marks"; layer.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none;";
  let n = 0;
  for (const [ref, el] of R.map) {
    if (!el.isConnected) continue;
    const r = el.getBoundingClientRect();
    if (r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth || !r.width || !r.height) continue;
    const b = document.createElement("div");
    b.style.cssText = "position:fixed;border:2px solid #e11d48;left:" + r.left + "px;top:" + r.top + "px;width:" + r.width + "px;height:" + r.height + "px;box-sizing:border-box;";
    const t = document.createElement("span");
    t.textContent = ref.slice(1);
    t.style.cssText = "position:absolute;left:-2px;top:-16px;background:#e11d48;color:#fff;font:700 11px/14px system-ui,sans-serif;padding:0 4px;border-radius:3px;";
    b.appendChild(t); layer.appendChild(b); n++;
  }
  document.documentElement.appendChild(layer);
  return { drawn: n };
})()`;
export const marksOff = `(() => { const l = document.getElementById("__melon_marks"); if (l) l.remove(); return { removed: !!l }; })()`;

const WATCH = "__melonWatch";

/**
 * Starts noting what goes wrong on the page: console errors and warnings, exceptions, failed requests, and what is
 * clicked or typed INTO (never what is typed). Kept in the page, at most 200 of each, and only from the moment it's asked
 * for; request and response contents and headers are never looked at. `reloaded`: only on a document that hasn't got the
 * `markScript` mark, so a page on its way out isn't watched. `own`: the script shares the page's own world (macOS). On
 * Windows and Linux it runs beside it, where the page's console, exceptions and `fetch` can't be seen: files that didn't
 * load, answers with an error and clicks still can.
 */
export function watchScript(o: { reloaded?: boolean; own?: boolean } = {}): string {
  const own = o.own !== false;
  return `(() => {
  if (${o.reloaded ? `window.${WATCH}Old` : "false"}) return { ok: false, old: true };
  if (window.${WATCH}) return { ok: true, already: true };
  const MAX = 200, t0 = performance.now();
  const W = { at: Date.now(), since: Math.round(t0), log: [], net: [], steps: [], missed: 0, console: ${own} };
  Object.defineProperty(window, "${WATCH}", { value: W, configurable: true });
  const add = (list, x) => { if (list.length >= MAX) { list.shift(); W.missed++; } x.t = Math.round(performance.now()); list.push(x); };
  const say = (v) => {
    try {
      if (v instanceof Error) return String(v.stack || v.message);
      if (typeof v === "string") return v;
      if (v === null || typeof v !== "object") return String(v);
      if (v instanceof Node) return "<" + v.nodeName.toLowerCase() + ">";
      return JSON.stringify(v) || String(v);
    } catch (e) { return Object.prototype.toString.call(v); }
  };
  const cut = (s, n) => String(s).slice(0, n);
  ${own ? "" : "if (false) "}for (const level of ["error", "warn"]) {
    const real = console[level];
    console[level] = function (...a) {
      try { add(W.log, { level, text: cut(a.slice(0, 10).map(say).join(" "), 2000) }); } catch (e) { /* never the page's problem */ }
      return real.apply(this, a);
    };
  }
  addEventListener("error", (e) => {
    const el = e.target;
    if (el && el !== window && el.nodeName) add(W.net, { method: "GET", url: cut(el.currentSrc || el.src || el.href || "", 2000), status: 0, what: el.nodeName.toLowerCase() });
    else add(W.log, { level: "exception", text: cut(say(e.error) === "undefined" || !e.error ? e.message : say(e.error), 2000), where: cut((e.filename || "") + ":" + (e.lineno || 0), 500) });
  }, true);
  addEventListener("unhandledrejection", (e) => add(W.log, { level: "exception", text: cut("Unhandled rejection: " + say(e.reason), 2000) }));
  const failed = (method, url, status, from, error) => { if (status === 0 || status >= 400) { let u = String(url); try { u = new URL(u, location.href).href; } catch (e) { /* as given */ } add(W.net, { method: cut(method || "GET", 12).toUpperCase(), url: cut(u, 2000), status, ms: Math.round(performance.now() - from), ...(error ? { error: cut(error, 300) } : {}) }); } };
  const realFetch = window.fetch;
  if (${own} && realFetch) window.fetch = function (input, init) {
    const from = performance.now();
    const asked = input && typeof input === "object" && "url" in input ? input : { url: input, method: "GET" };
    const method = (init && init.method) || asked.method;
    const p = realFetch.apply(this, arguments);
    p.then((r) => { if (r.type !== "opaque" && r.type !== "opaqueredirect") failed(method, asked.url, r.status, from); }, (e) => { if (!e || e.name !== "AbortError") failed(method, asked.url, 0, from, String((e && e.message) || e)); });
    return p;
  };
  const X = window.XMLHttpRequest && XMLHttpRequest.prototype;
  if (${own} && X) {
    const open = X.open, send = X.send, asked = new WeakMap();
    X.open = function (method, url) { asked.set(this, { method, url }); return open.apply(this, arguments); };
    X.send = function () {
      const a = asked.get(this), from = performance.now();
      let aborted = false;
      if (a) { this.addEventListener("abort", () => (aborted = true)); this.addEventListener("loadend", () => { if (!aborted) failed(a.method, a.url, this.status, from); }); }
      return send.apply(this, arguments);
    };
  }
  const name = (el) => {
    const n = el.closest ? el.closest("a,button,input,select,textarea,summary,label,[role]") || el : el;
    const tag = n.nodeName.toLowerCase(), field = /^(input|select|textarea)$/.test(tag) || n.isContentEditable;
    const label = n.getAttribute("aria-label") || (field ? (n.labels && n.labels[0] && n.labels[0].textContent) || n.getAttribute("placeholder") || n.getAttribute("name") : n.innerText || n.textContent) || n.id || "";
    return tag + " " + JSON.stringify(cut(label.trim().replace(/\\s+/g, " "), 80));
  };
  addEventListener("click", (e) => { if (e.target && e.target.nodeName) add(W.steps, { did: "Clicked", on: name(e.target) }); }, true);
  addEventListener("change", (e) => { if (e.target && e.target.nodeName) add(W.steps, { did: "Changed", on: name(e.target) }); }, true);
  addEventListener("submit", (e) => { if (e.target && e.target.nodeName) add(W.steps, { did: "Submitted", on: "a form" }); }, true);
  let at = location.href;
  const moved = () => { if (location.href !== at) { at = location.href; add(W.steps, { did: "Went to", on: cut(at, 2000) }); } };
  addEventListener("popstate", moved); addEventListener("hashchange", moved);
  if (window.navigation) navigation.addEventListener("navigatesuccess", moved);
  return { ok: true };
})()`;
}

/** Marks the document that is about to be reloaded, so the next one can be told from it. */
export const markScript = `(() => { Object.defineProperty(window, "${WATCH}Old", { value: true, configurable: true }); return { ok: true }; })()`;

/** What `watchScript` noted, and what the browser kept by itself: requests that came back with an error since the page began. */
export const problemsScript = `(() => {
  const W = window.${WATCH};
  const nav = performance.getEntriesByType("navigation")[0];
  const kept = performance.getEntriesByType("resource").filter((r) => r.responseStatus >= 400).slice(-200)
    .map((r) => ({ method: "", url: String(r.name).slice(0, 2000), status: r.responseStatus, t: Math.round(r.startTime), what: r.initiatorType }));
  return {
    url: location.href, title: document.title, status: (nav && nav.responseStatus) || 0, online: navigator.onLine,
    browser: navigator.userAgent, language: navigator.language, viewport: [innerWidth, innerHeight], scale: devicePixelRatio, age: Math.round(performance.now()),
    watching: !!W, console: !!W && W.console, since: W ? W.since : 0, missed: W ? W.missed : 0,
    log: W ? W.log : [], net: W ? W.net : [], steps: W ? W.steps : [], kept,
  };
})()`;
