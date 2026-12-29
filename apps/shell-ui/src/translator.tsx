/**
 * Page translation with Google Translate, as macOS does it (Browser/PageTranslator.swift): off until the person turns it
 * on (Settings ▸ Privacy, or the first Translate Page), and a page's text goes to Google only when that page is
 * translated. Once on, a page that finishes loading in another language gets a card offering to translate it (the
 * language is told on this computer). The page is translated in place a block at a time, its text nodes marked with
 * `<a i=N>` tags the way Google's website translator sends them; text the page adds later is picked up, pages opened
 * from a translated page in the same tab are translated too, and translating again shows the original.
 * The engine runs the page scripts in a world of their own and makes the request (page_translate.cc).
 */
import type { Command, Event, Host } from "@melon/bridge";
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode, type Ref } from "react";
import { Icon } from "./icons.js";
import { AlertDialog } from "./Prompts.js";
import type { Settings } from "./settings.js";
import { track } from "./telemetry.js";
import { t } from "@melon/i18n";

export interface Translator {
  /** A card or a question is up and takes the overlay. */
  active: boolean;
  render(ref: Ref<HTMLDivElement>, cardStyle: CSSProperties | undefined): ReactNode;
  /** Translate Page: translates the page in front, or shows its original when it's translated. */
  toggle(): void;
}

type Offer = { page: string; source: string };
type Reply = Extract<Event, { type: "translate.result" | "translate.language" | "translate.translated" }>;
type Ask = Extract<Command, { type: "translate.eval" | "translate.detect" | "translate.request" }>;
type Unnumbered<T> = T extends unknown ? Omit<T, "id"> : never;

const isWeb = (url?: string): url is string => !!url && /^https?:/.test(url);

/** A language tag as Google names it. */
export function googleCode(tag: string): string {
  const [code = "en", ...rest] = tag.split("-");
  if (code === "zh") return rest.some((p) => ["Hant", "TW", "HK", "MO"].includes(p)) ? "zh-TW" : "zh-CN";
  if (code === "nb" || code === "nn") return "no";
  if (code === "he") return "iw";
  return code;
}

/** The language pages are translated into: the person's first. */
const target = () => googleCode(navigator.language || "en");

function languageName(code: string): string {
  try {
    return new Intl.DisplayNames([navigator.language || "en"], { type: "language" }).of(code.split("-")[0]!) ?? "another language";
  } catch {
    return "another language";
  }
}

/** Segments grouped into requests of at most 60 segments or about 6,000 characters, keeping each segment's index. */
function batches(segments: string[]): [number, string][][] {
  const out: [number, string][][] = [];
  let current: [number, string][] = [];
  let size = 0;
  segments.forEach((s, i) => {
    if (current.length && (current.length >= 60 || size + s.length > 6000)) {
      out.push(current);
      current = [];
      size = 0;
    }
    current.push([i, s]);
    size += s.length;
  });
  if (current.length) out.push(current);
  return out;
}

// The page scripts, as PageTranslator.swift has them.
const SAMPLE_JS = String.raw`(function(){
  var t = (document.body && document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 3000);
  return {text: t, lang: document.documentElement.lang || ''};
})()`;

// Collects the page's untranslated text as segments: the text nodes of one block (a paragraph, heading, list item…)
// joined as <a i=N>text</a>. Installs the apply helper and a watcher that marks the page dirty when it adds text.
const COLLECT_JS = String.raw`(function(){
  var SKIP = {SCRIPT:1, STYLE:1, NOSCRIPT:1, CODE:1, PRE:1, TEXTAREA:1, INPUT:1, SELECT:1, OPTION:1, SVG:1, MATH:1,
              KBD:1, SAMP:1, VAR:1, TEMPLATE:1, IFRAME:1};
  var INLINE = {A:1, SPAN:1, B:1, I:1, EM:1, STRONG:1, SMALL:1, SUB:1, SUP:1, U:1, S:1, MARK:1, ABBR:1, CITE:1, Q:1,
                TIME:1, LABEL:1, FONT:1, DFN:1, BDI:1, BDO:1, DEL:1, INS:1, DATA:1};
  if (!document.body) return {segments: [], base: 0};
  var st = window.__melonTr;
  if (!st) {
    st = window.__melonTr = {nodes: [], orig: [], segs: [], dirty: false};
    function set(i, text) {
      var n = st.nodes[i]; if (!n) return;
      var o = st.orig[i], lead = o.match(/^\s*/)[0], tail = o.match(/\s*$/)[0];
      n.__melonTrSet = true; n.nodeValue = lead + text.trim() + tail;
    }
    // pairs: [segment, translated HTML]. Text Google moved outside the tags joins the node before it.
    window.__melonTrApply = function(pairs){
      var parser = new DOMParser();
      pairs.forEach(function(p){
        var ids = st.segs[p[0]]; if (!ids) return;
        var body = parser.parseFromString('<body>' + p[1] + '</body>', 'text/html').body;
        var got = {}, last = -1, stray = '';
        body.childNodes.forEach(function(c){
          var i = c.nodeType === 1 && c.hasAttribute('i') ? +c.getAttribute('i') : -1;
          if (i >= 0 && ids.indexOf(i) >= 0) {
            got[i] = (got[i] || '') + (last < 0 ? stray : '') + c.textContent; last = i;
          } else if (c.textContent.trim()) {
            if (last >= 0) got[last] += ' ' + c.textContent.trim(); else stray += c.textContent.trim() + ' ';
          }
        });
        ids.forEach(function(i){ if (got[i] !== undefined) set(i, got[i]); });
      });
    };
    st.observer = new MutationObserver(function(ms){
      for (var i = 0; i < ms.length; i++) {
        var m = ms[i];
        if (m.type === 'characterData' && m.target.__melonTrSet) { m.target.__melonTrSet = false; continue; }
        if (m.addedNodes.length || m.type === 'characterData') { st.dirty = true; return; }
      }
    });
    st.observer.observe(document.body, {childList: true, subtree: true, characterData: true});
  }
  st.dirty = false;
  function esc(t){ return t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  function block(n){ var e = n.parentElement; while (e && INLINE[e.tagName] && e.parentElement) e = e.parentElement; return e; }
  var out = [], cur = null, curBlock = null, curLen = 0, count = 0;
  function flush(){ if (cur && cur.ids.length) { st.segs.push(cur.ids); out.push(cur.html); } cur = null; curLen = 0; }
  var w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {acceptNode: function(n){
    if (n.__melonTrIdx !== undefined) return NodeFilter.FILTER_REJECT;
    var t = n.nodeValue; if (!t || !/\p{L}/u.test(t)) return NodeFilter.FILTER_REJECT;
    for (var e = n.parentElement; e; e = e.parentElement) {
      if (SKIP[e.tagName] || e.isContentEditable || e.getAttribute('translate') === 'no' || e.classList.contains('notranslate'))
        return NodeFilter.FILTER_REJECT;
    }
    return NodeFilter.FILTER_ACCEPT;
  }});
  for (var n; (n = w.nextNode()) && count < 4000; count++) {
    var b = block(n), text = n.nodeValue.trim();
    if (b !== curBlock || curLen + text.length > 1500) { flush(); curBlock = b; }
    if (!cur) cur = {ids: [], html: ''};
    var i = st.nodes.length; n.__melonTrIdx = i; st.nodes.push(n); st.orig.push(n.nodeValue);
    cur.ids.push(i); cur.html += (cur.html ? ' ' : '') + '<a i=' + i + '>' + esc(text) + '</a>'; curLen += text.length;
  }
  flush();
  // Segment indexes in this pass's list: the last out.length entries of st.segs.
  return {segments: out, base: st.segs.length - out.length};
})()`;

// Puts the page's own text back and stops watching it.
const RESTORE_JS = String.raw`(function(){
  var st = window.__melonTr; if (!st) return {};
  if (st.observer) st.observer.disconnect();
  st.nodes.forEach(function(n, i){ n.nodeValue = st.orig[i]; delete n.__melonTrIdx; });
  window.__melonTr = null; window.__melonTrApply = null;
  return {};
})()`;

export function useTranslator(
  host: Host,
  settings: Settings,
  change: (patch: Partial<Settings>) => void,
  activePage: string | undefined,
  /** The tabs there are: a closed one's translation is forgotten. */
  pageIds: readonly string[],
): Translator {
  const [offer, setOffer] = useState<Offer | null>(null);
  const [consent, setConsent] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // What the event listeners read: the settings and tab in front as they are now.
  const live = useRef({ settings, activePage });
  live.current = { settings, activePage };
  const pages = useRef(new Map<string, { url?: string; loading?: boolean }>());
  const translated = useRef(new Map<string, string>());
  const offeredURL = useRef(new Map<string, string>());
  const running = useRef(new Set<string>());
  const waiting = useRef(new Map<string, (reply: Reply | undefined) => void>());

  const ask = useCallback(
    <R extends Reply>(command: Unnumbered<Ask>) =>
      new Promise<R | undefined>((resolve) => {
        const id = crypto.randomUUID();
        waiting.current.set(id, resolve as (reply: Reply | undefined) => void);
        host.send({ ...command, id } as Ask);
        setTimeout(() => waiting.current.delete(id) && resolve(undefined), 30_000);
      }),
    [host],
  );
  const run = useCallback(
    async (page: string, code: string) => (await ask<Extract<Reply, { type: "translate.result" }>>({ type: "translate.eval", page, code }))?.result,
    [ask],
  );

  const showOriginal = useCallback(
    (page: string) => {
      translated.current.delete(page);
      void run(page, RESTORE_JS);
    },
    [run],
  );

  /** Translate the tab's text that isn't translated yet, top of the page first. */
  const translate = useCallback(
    async (page: string) => {
      if (!translated.current.has(page) || running.current.has(page)) return;
      running.current.add(page);
      try {
        const found = (await run(page, COLLECT_JS)) as { segments?: string[]; base?: number } | undefined;
        const segments = found?.segments ?? [];
        const base = found?.base ?? 0;
        let sent = 0;
        let failures = 0;
        for (const batch of batches(segments)) {
          if (!translated.current.has(page)) return;
          sent += 1;
          const reply = await ask<Extract<Reply, { type: "translate.translated" }>>({ type: "translate.request", segments: batch.map(([, s]) => s), target: target() });
          const out = reply?.segments;
          if (!out || out.length !== batch.length) {
            failures += 1;
            continue;
          }
          const pairs = batch.map(([i], n) => [base + i, out[n]]);
          await run(page, `window.__melonTrApply&&window.__melonTrApply(${JSON.stringify(pairs)});({})`);
        }
        if (sent > 0 && failures === sent) {
          // Nothing came back (offline, or Google refused): put the page back as it was.
          showOriginal(page);
          setNotice(t("Google Translate couldn't be reached"));
        }
      } finally {
        running.current.delete(page);
      }
    },
    [ask, run, showOriginal],
  );

  /** The page's language when it differs from the one pages are translated into. */
  const detect = useCallback(
    async (page: string) => {
      const sample = (await run(page, SAMPLE_JS)) as { text?: string } | undefined;
      if (!sample?.text || sample.text.length <= 40) return undefined;
      const found = await ask<Extract<Reply, { type: "translate.language" }>>({ type: "translate.detect", text: sample.text });
      if (!found || found.probability <= 0.7 || found.language === "und") return undefined;
      const source = googleCode(found.language);
      return source.slice(0, 2) === target().slice(0, 2) ? undefined : source;
    },
    [ask, run],
  );

  const start = useCallback(
    (page: string, source: string) => {
      translated.current.set(page, source);
      const url = pages.current.get(page)?.url;
      if (url) offeredURL.current.set(page, url);
      void translate(page);
      track("page_translate", { source });
    },
    [translate],
  );

  /** A web tab navigated or finished loading. */
  const pageFinished = useCallback(
    async (page: string, url: string) => {
      if (translated.current.has(page)) {
        // Still translated: keep translating the pages this tab goes on to.
        if (offeredURL.current.get(page) !== url) {
          offeredURL.current.set(page, url);
          void translate(page);
        }
        return;
      }
      const now = live.current;
      if (!now.settings.googleTranslate || !now.settings.offerTranslation || now.activePage !== page || offeredURL.current.get(page) === url) return;
      offeredURL.current.set(page, url);
      const source = await detect(page);
      if (source && live.current.activePage === page && pages.current.get(page)?.url === url) setOffer({ page, source });
    },
    [detect, translate],
  );

  useEffect(
    () =>
      host.listen((e) => {
        if (e.type === "translate.result" || e.type === "translate.language" || e.type === "translate.translated") {
          waiting.current.get(e.id)?.(e);
          waiting.current.delete(e.id);
        } else if (e.type === "page.state") {
          const before = pages.current.get(e.page) ?? {};
          const after = { url: e.url ?? before.url, loading: e.loading ?? before.loading };
          pages.current.set(e.page, after);
          const finished = after.loading === false && (before.loading !== false || before.url !== after.url);
          if (finished && isWeb(after.url)) void pageFinished(e.page, after.url);
        }
      }),
    [host, pageFinished],
  );

  const open = pageIds.join();
  useEffect(() => {
    const ids = new Set(open.split(","));
    for (const map of [pages.current, translated.current, offeredURL.current]) for (const id of [...map.keys()]) if (!ids.has(id)) map.delete(id);
  }, [open]);

  // While a translated tab is in front, pick up the text it adds later.
  useEffect(() => {
    const timer = setInterval(async () => {
      const page = live.current.activePage;
      if (!page || !translated.current.has(page) || running.current.has(page)) return;
      const state = (await run(page, "({dirty: !!(window.__melonTr && window.__melonTr.dirty)})")) as { dirty?: boolean } | undefined;
      if (state?.dirty) void translate(page);
    }, 2500);
    return () => clearInterval(timer);
  }, [run, translate]);

  // The offer goes away by itself, and with the tab it was about.
  useEffect(() => {
    if (!offer) return;
    if (offer.page !== activePage) {
      setOffer(null);
      return;
    }
    const timer = setTimeout(() => setOffer(null), 20_000);
    return () => clearTimeout(timer);
  }, [offer, activePage]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [notice]);

  const translateNow = useCallback(
    async (page: string) => {
      const source = await detect(page);
      if (source) start(page, source);
      else setNotice(t("This page is already in {value}", { value: languageName(target()) }));
    },
    [detect, start],
  );

  const toggle = useCallback(() => {
    const page = live.current.activePage;
    if (!page || !isWeb(pages.current.get(page)?.url)) return;
    setOffer(null);
    if (translated.current.has(page)) showOriginal(page);
    // The first Translate Page while Google Translate is off: say where the text goes before sending any.
    else if (!live.current.settings.googleTranslate) setConsent(page);
    else void translateNow(page);
  }, [showOriginal, translateNow]);

  return {
    active: !!(consent || offer || notice),
    toggle,
    render(ref, style) {
      if (consent)
        return (
          <AlertDialog
            ref={ref}
            title={t("Translate pages with Google Translate?")}
            message={t("To translate a page, Melon sends its text to Google Translate. Nothing is sent until you translate a page. You can turn this off in Settings ▸ Privacy.")}
            buttons={[
              {
                label: t("Turn On and Translate"),
                run: () => {
                  setConsent(null);
                  change({ googleTranslate: true });
                  void translateNow(consent);
                },
              },
              { label: t("Cancel"), run: () => setConsent(null) },
            ]}
          />
        );
      if (notice)
        return (
          <div ref={ref} className="prompt-card card-glass" role="status" style={style} onPointerDown={() => setNotice(null)}>
            <div className="head">
              <Icon name="character.bubble" size={15} weight="semibold" />
              <span className="title">{notice}</span>
            </div>
          </div>
        );
      if (offer)
        return (
          <>
            <div className="scrim" onPointerDown={() => setOffer(null)} />
            <div ref={ref} className="prompt-card card-glass" role="dialog" aria-label={t("Translate this page?")} tabIndex={-1} style={style} onKeyDown={(e) => e.key === "Escape" && setOffer(null)}>
              <div className="head">
                <Icon name="character.bubble" size={15} weight="semibold" />
                <span className="title">{t("Translate this page?")}</span>
              </div>
              <p className="sub wrap">{t("This page is in {value}. Translate it to {value2} with Google Translate.", { value: languageName(offer.source), value2: languageName(target()) })}</p>
              <div className="buttons">
                <button
                  className="primary"
                  autoFocus
                  onClick={() => {
                    setOffer(null);
                    start(offer.page, offer.source);
                  }}
                >{t("Translate")}</button>
                <button onClick={() => setOffer(null)}>{t("Not Now")}</button>
              </div>
            </div>
          </>
        );
      return null;
    },
  };
}
