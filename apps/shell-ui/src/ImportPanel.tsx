/**
 * Bringing things over from another browser, laid out as macOS's ImportPanel (ImportSheet.swift): the browsers found as
 * tiles, the profile menu ("All N Profiles" or one), the kinds as rows with a check circle, then the progress rows. It
 * shows in Settings ▸ Import (the dialog's dark look) and in the first-run guide (melon.surf's light look). Windows
 * reads other browsers with Chrome's importer: one run per browser profile, so "All Profiles" imports them in turn.
 */
import type { Host, ImportItem, ImportSource } from "@melon/bridge";
import { arcTabCount, loadArc, type ArcSidebar } from "./arcImport.js";
import type { BookmarkImport } from "./bookmarkImport.js";
import { callCore } from "./core.js";
import { useEffect, useMemo, useRef, useState } from "react";
import { Icon, type IconName } from "./icons.js";
import "./import-panel.css";
import { track } from "./telemetry.js";
import { locale, t, tn } from "@melon/i18n";

/** The kinds in the macOS order, with its titles and glyphs (ImportKind) and what each one does here. */
export const IMPORT_KINDS: Record<ImportItem, { icon: IconName; title: string; detail: string }> = {
  favorites: { icon: "bookmark.fill", title: t("Bookmarks"), detail: t("Into a pinned Bookmarks folder in this Space, with all of their folders.") },
  history: { icon: "clock.fill", title: t("History"), detail: t("So the address bar suggests the sites you visit.") },
  passwords: { icon: "key.fill", title: t("Passwords"), detail: t("Saved sign-ins, kept encrypted on this device.") },
  cookies: { icon: "lock.fill", title: t("Cookies"), detail: t("Stay signed in to your sites.") },
  extensions: { icon: "puzzlepiece.extension.fill", title: t("Extensions"), detail: t("Installed again from the Chrome Web Store.") },
  search: { icon: "magnifyingglass", title: t("Search engines"), detail: t("The search engines you added to it.") },
  autofill: { icon: "list.bullet.rectangle.fill", title: t("Autofill"), detail: t("Addresses and the entries you typed into forms.") },
  spaces: { icon: "square.stack.3d.up.fill", title: t("Arc Spaces"), detail: t("Each Space with its pinned tabs and folders, open tabs and Favorites.") },
};
const ORDER: ImportItem[] = ["favorites", "history", "passwords", "cookies", "extensions", "search", "autofill", "spaces"];

/** Arc, found by the Core (its sidebar file): one entry that brings its Spaces. */
const ARC_SOURCE: ImportSource = { index: -1, name: "Arc", profile: "", kind: "arc", items: ["spaces"] };

/**
 * A passwords file a browser exported (Chrome and Edge keep their own passwords from other programs on Windows, but write them to
 * a file when asked; so do Firefox, Safari and the password managers). Windows and Linux only: the Mac reads those browsers itself.
 */
const FILE_SOURCE: ImportSource = { index: -2, name: t("Passwords file"), profile: "", kind: "passwords", items: ["passwords"] };
const isMac = /Mac/.test(navigator.platform);

/**
 * A bookmarks file a browser exported (or Chrome's own `Bookmarks` file), picked here and read by the Core. It replaces
 * Chrome's importer's "Bookmarks HTML File" entry, which has no way to be told which file.
 */
const BOOKMARKS_SOURCE: ImportSource = { index: -3, name: t("Bookmarks file"), profile: "", kind: "file", items: ["favorites"] };
/** The most the Core reads (bookmarksFile.ts), checked before the file is read into memory. */
const BOOKMARKS_MAX_BYTES = 32 * 1024 * 1024;

/** Chrome, Edge, Brave and the other Chromium browsers: the Core reads their folders, the engine writes (Chrome's importer has no reader for them). */
const CHROMIUM_BASE = 1000;
interface ChromiumFound {
  browsers: { id: string; name: string; profiles: { id: string; name: string; extensions?: string[] }[] }[];
}
interface ChromiumRead {
  bookmarks?: unknown[];
  history?: unknown[];
  passwords?: unknown[];
  passwordsSkipped?: { count: number; reason: string };
  cookies?: unknown[];
  cookiesSkipped?: { count: number; reason: string };
  extensions?: { id: string }[];
}

/** One browser: every profile Chrome's importer found for it. */
interface Browser {
  name: string;
  kind: ImportSource["kind"];
  profiles: ImportSource[];
}

type Step = "waiting" | "running" | "done" | "failed";

export interface ImportModel {
  phase: "loading" | "choosing" | "running" | "done";
  browsers: Browser[];
  browser?: Browser;
  /** The profile chosen, or every profile ("All N Profiles"). */
  profile: ImportSource | "all" | undefined;
  kinds: Set<ImportItem>;
  /** What the chosen profiles can bring, in order. */
  available: ImportItem[];
  steps: Partial<Record<ImportItem, Step>>;
  status: string;
  note: string;
  canImport: boolean;
  /** Passwords the browser keeps from other programs (Chrome's app-bound ones): what to do instead, once the import is over. */
  exportHelp: { browser: string; name: string; count: number; why?: "store" } | null;
  /** Opens the browser's passwords page, where Export is. */
  openExport(): void;
  /** Reads a passwords file the person exports and brings its logins over. */
  chooseFile(): void;
  /** A kind's line with what the chosen browser holds ("3 Spaces, 24 tabs"), when it is known. */
  detail(k: ImportItem): string;
  pick(name: string): void;
  setProfile(p: ImportSource | "all"): void;
  toggle(k: ImportItem): void;
  run(): void;
  startOver(): void;
}

/** The import's state and actions, shared by the panel and the button that starts it (Settings' Import, the guide's footer). */
export function useImport(host: Host, profile: string, context = "settings"): ImportModel {
  const [found, setSources] = useState<ImportSource[] | null>(null);
  const [arc, setArc] = useState<ArcSidebar | null>(null);
  useEffect(() => void loadArc(host).then(setArc), [host]);
  const [chromium, setChromium] = useState<{ sources: ImportSource[]; ids: Map<number, { browser: string; profile: string; name: string; profileName: string; extensions: string[] }> }>({ sources: [], ids: new Map() });
  useEffect(() => {
    void callCore<ChromiumFound>(host, "spaces.importChromiumList", {}, 8000)
      .then((r) => {
        const sources: ImportSource[] = [];
        const ids = new Map<number, { browser: string; profile: string; name: string; profileName: string; extensions: string[] }>();
        for (const b of r.browsers ?? [])
          for (const p of b.profiles) {
            const index = CHROMIUM_BASE + sources.length;
            const extensions = p.extensions ?? [];
            const items: ImportItem[] = ["favorites", "history", "passwords", "cookies", ...(extensions.length ? (["extensions"] as const) : [])];
            sources.push({ index, name: b.name, profile: p.name, kind: "chromium", items });
            ids.set(index, { browser: b.id, profile: p.id, name: b.name, profileName: p.name, extensions });
          }
        setChromium({ sources, ids });
      })
      .catch(() => undefined);
  }, [host]);
  // Chrome's importer reads the old (EdgeHTML) Edge under the same name: the new one replaces it.
  const listed = found && [...found.filter((f) => f.kind !== "file" && !chromium.sources.some((c) => c.name === f.name && f.kind === "edge")), ...chromium.sources];
  const withArc = listed && (arc ? [ARC_SOURCE, ...listed] : listed);
  const sources = withArc && (isMac ? withArc : [...withArc, BOOKMARKS_SOURCE, FILE_SOURCE]);
  /** The Firefox profile whose passwords were asked for: afterwards the Core says whether Chrome's importer could read them. */
  const firefoxCheck = useRef<string | null>(null);
  const chromiumJob = useRef<{ items: ImportItem[]; file?: boolean } | null>(null);
  const [name, setName] = useState<string>();
  const [chosen, setChosen] = useState<number | "all">("all");
  const [kinds, setKinds] = useState<Set<ImportItem>>(new Set());
  const [phase, setPhase] = useState<"choosing" | "running" | "done">("choosing");
  const [steps, setSteps] = useState<Partial<Record<ImportItem, Step>>>({});
  const [status, setStatus] = useState("");
  // Why a run did not come over, when the engine said (Firefox open and holding its profile).
  const [note, setNoteNow] = useState("");
  /** Adds to what is said at the end ("" clears it): one run can have several things to say. */
  const setNote = (text: string) => setNoteNow((was) => (text && was && !was.includes(text) ? `${was} ${text}` : text));
  const [exportHelp, setExportHelp] = useState<{ browser: string; name: string; count: number; why?: "store" } | null>(null);
  const stepsRef = useRef(steps);
  stepsRef.current = steps;
  // The profiles still to import, one run at a time.
  const queue = useRef<{ index: number; items: ImportItem[] }[]>([]);
  const total = useRef(0);

  const browsers = useMemo(() => {
    const out: Browser[] = [];
    for (const s of sources ?? []) {
      const b = out.find((x) => x.name === s.name);
      if (b) b.profiles.push(s);
      else out.push({ name: s.name, kind: s.kind, profiles: [s] });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [found, arc, chromium]);
  const browser = browsers.find((b) => b.name === name) ?? browsers[0];
  const profiles = !browser ? [] : chosen === "all" ? browser.profiles : browser.profiles.filter((p) => p.index === chosen);
  const available = ORDER.filter((k) => profiles.some((p) => p.items.includes(k)));

  // The profile being read, which its bookmarks are filed under: App adds them (it owns the tabs).
  const reading = useRef<Omit<BookmarkImport, "items">>({ browser: t("Browser") });
  const bookmarks = (items: readonly unknown[]) =>
    window.dispatchEvent(new CustomEvent<BookmarkImport>("melon:import-bookmarks", { detail: { ...reading.current, items: items as BookmarkImport["items"] } }));

  /** The person's passwords file: read here, parsed by the Core, written by the engine. `cancelled` says they closed the picker. */
  const chooseFile = (label: string, cancelled: () => void) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".csv,text/csv,text/plain";
    input.addEventListener("cancel", cancelled);
    input.addEventListener("change", () => {
      const file = input.files?.[0];
      if (!file) return cancelled();
      setSteps((s) => ({ ...s, passwords: "running" }));
      setStatus(t("Working…"));
      file
        .text()
        .then((text) => callCore<{ logins: unknown[]; skipped: number }>(host, "spaces.importPasswordsCsv", { text }, 60000))
        .then((r) => {
          setNote("");
          if (r.skipped) setNote(t("{skipped} entries were left out (apps, logins without a password, sign-in prompts of a site).", { skipped: r.skipped }));
          chromiumJob.current = { items: ["passwords"], file: true };
          host.send({ type: "import.write", profile, data: { name: label, passwords: r.logins as never } });
        })
        .catch((e: unknown) => {
          chromiumJob.current = null;
          setNote(e instanceof Error ? e.message : t("That file could not be read."));
          setSteps((s) => ({ ...s, passwords: "failed" }));
          live.current.next();
        });
    });
    input.click();
  };

  /** The person's bookmarks file, from the system's file picker: read here, parsed by the Core, added by App. */
  const chooseBookmarks = () => {
    const input = document.createElement("input");
    input.type = "file";
    input.addEventListener("cancel", () => {
      setPhase("choosing");
      setSteps({});
    });
    input.addEventListener("change", () => {
      const file = input.files?.[0];
      if (!file) return;
      setSteps({ favorites: "running" });
      setStatus(t("Working…"));
      (file.size > BOOKMARKS_MAX_BYTES ? Promise.reject(new Error("That file is too big to be a bookmarks file.")) : file.text())
        .then((text) => callCore<{ bookmarks: unknown[]; skipped: number; truncated: boolean }>(host, "spaces.importBookmarksFile", { text }, 60000))
        .then((r) => {
          if (r.skipped) setNote(r.skipped === 1 ? t("1 entry that isn't a web page was left out.") : t("{skipped} entries that aren't web pages were left out.", { skipped: r.skipped }));
          if (r.truncated) setNote(t("Only the first {value} bookmarks came over.", { value: r.bookmarks.length.toLocaleString(locale()) }));
          reading.current = { browser: "Bookmarks HTML File" };
          bookmarks(r.bookmarks);
          setSteps({ favorites: "done" });
          live.current.next();
        })
        .catch((e: unknown) => {
          setNote(e instanceof Error ? e.message : t("That file could not be read."));
          setSteps({ favorites: "failed" });
          live.current.next();
        });
    });
    input.click();
  };

  const next = () => {
    const job = queue.current.shift();
    if (job && job.index === BOOKMARKS_SOURCE.index) {
      setSteps({ favorites: "waiting" });
      chooseBookmarks();
      return;
    }
    // A passwords file: the picker opens now (this runs in the click that started the import).
    if (job && job.index === FILE_SOURCE.index) {
      setSteps((s) => ({ ...s, passwords: "waiting" }));
      chooseFile(t("Passwords file"), () => {
        setPhase("choosing");
        setSteps({});
      });
      return;
    }
    // Arc's Spaces: App makes them (it owns the tabs), then says how it went.
    if (job && job.index === ARC_SOURCE.index && arc) {
      setSteps((s) => ({ ...s, spaces: "running" }));
      window.dispatchEvent(
        new CustomEvent("melon:import-arc", {
          detail: {
            arc,
            done: (ok: boolean) => {
              setSteps((s) => ({ ...s, spaces: ok ? "done" : "failed" }));
              live.current.next();
            },
          },
        }),
      );
      return;
    }
    if (!job) {
      track("import_complete", { source: browser?.kind ?? "", context, profiles: total.current, failed: Object.values(stepsRef.current).filter((v) => v === "failed").length });
      setPhase("done");
      setStatus("");
      return;
    }
    const n = total.current - queue.current.length;
    setStatus(total.current > 1 ? t("Profile {n} of {current}", { n, current: total.current }) : t("Working…"));
    const from = chromium.ids.get(job.index);
    const own = browser?.profiles.find((p) => p.index === job.index);
    reading.current = { browser: from?.name ?? browser?.name ?? t("Browser"), profile: total.current > 1 ? (from?.profileName ?? own?.profile) || undefined : undefined };
    if (from) {
      chromiumJob.current = { items: job.items };
      setSteps((s) => ({ ...s, ...Object.fromEntries(job.items.map((k) => [k, "running"])) }));
      callCore<ChromiumRead>(host, "spaces.importChromiumRead", { browser: from.browser, profile: from.profile, kinds: job.items }, 120000)
        .then((r) => {
          if (r.passwordsSkipped?.reason === "app-bound") {
            setNote(tn(r.passwordsSkipped.count, "{count} password is protected by {name} itself and can't be read from outside it.", "{count} passwords are protected by {name} itself and can't be read from outside it.", { name: from.name }));
            setExportHelp({ browser: from.browser, name: from.name, count: r.passwordsSkipped.count });
          }
          else if (r.passwordsSkipped) setNote(t("{count} passwords couldn't be decrypted ({reason}).", { count: r.passwordsSkipped.count, reason: r.passwordsSkipped.reason }));
          if (r.cookiesSkipped) setNote(r.cookiesSkipped.reason === "app-bound" ? tn(r.cookiesSkipped.count, "{count} cookie is protected by {name} itself: sign in to those sites again in Melon.", "{count} cookies are protected by {name} itself: sign in to those sites again in Melon.", { name: from.name }) : t("{count} cookies couldn't be decrypted ({reason}).", { count: r.cookiesSkipped.count, reason: r.cookiesSkipped.reason }));
          if (r.bookmarks?.length) bookmarks(r.bookmarks);
          for (const x of r.extensions ?? []) host.send({ type: "sync.extension.install", profile, id: x.id, quiet: true });
          host.send({ type: "import.write", profile, data: { name: from.name, history: r.history as never, passwords: r.passwords as never, cookies: r.cookies as never } });
        })
        .catch(() => {
          chromiumJob.current = null;
          setNote(t("{name} could not be read.", { name: from.name }));
          setSteps((s) => ({ ...s, ...Object.fromEntries(job.items.map((k) => [k, "failed"])) }));
          live.current.next();
        });
      return;
    }
    // Chrome's importer has no reader for Firefox's cookies: the Core reads them, as a step of their own first.
    if (job.items.includes("cookies")) {
      const rest = job.items.filter((k) => k !== "cookies");
      if (rest.length) queue.current.unshift({ ...job, items: rest });
      chromiumJob.current = { items: ["cookies"] };
      setSteps((s) => ({ ...s, cookies: "running" }));
      callCore<{ cookies: unknown[] }>(host, "spaces.importFirefoxCookies", { profile: own?.profile ?? "" }, 60000)
        .then((r) => host.send({ type: "import.write", profile, data: { name: "Firefox", cookies: r.cookies as never } }))
        .catch(() => {
          chromiumJob.current = null;
          setNote(t("Firefox's cookies could not be read."));
          setSteps((s) => ({ ...s, cookies: "failed" }));
          live.current.next();
        });
      return;
    }
    firefoxCheck.current = own?.kind === "firefox" && job.items.includes("passwords") ? own.profile : null;
    host.send({ type: "import.run", index: job.index, items: job.items, profile });
  };
  const live = useRef({ next });
  live.current = { next };
  const arcRef = useRef(arc);
  arcRef.current = arc;
  // Arc found after the browsers were listed: it comes first, as the Mac's list has it.
  useEffect(() => {
    if (!arc || phase !== "choosing") return;
    setName("Arc");
    setChosen("all");
    setKinds(new Set(ARC_SOURCE.items));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [arc]);

  useEffect(() => {
    const stop = host.listen((e) => {
      if (e.type === "import.sources") {
        // Firefox's cookies come through the Core, beside what Chrome's importer reads.
        const listed = e.sources.map((s) => (s.kind === "firefox" ? { ...s, items: [...s.items, "cookies" as const] } : s));
        setSources(listed);
        const first = arcRef.current ? ARC_SOURCE : listed[0];
        setName(first?.name);
        setChosen("all");
        // With no browser found, the bookmarks file is what's chosen.
        setKinds(new Set(first?.items ?? BOOKMARKS_SOURCE.items));
      } else if (e.type === "import.progress") {
        if (e.item && e.phase === "item") setSteps((s) => ({ ...s, [e.item!]: "running" }));
        if (e.item && e.phase === "itemDone") setSteps((s) => ({ ...s, [e.item!]: "done" }));
      } else if (e.type === "import.bookmarks") {
        bookmarks(e.items);
      } else if (e.type === "import.done") {
        if (e.reason === "locked") setNote(t("Firefox is open. Close it, then import again."));
        else if (e.reason === "timeout") setNote(t("The import took too long and was stopped. Try again."));
        const mine = chromiumJob.current;
        chromiumJob.current = null;
        if (mine && e.ok) setSteps((s) => ({ ...s, ...Object.fromEntries(mine.items.map((k) => [k, "done"])) }));
        if (mine?.file && e.ok) setExportHelp(null);
        const check = firefoxCheck.current;
        firefoxCheck.current = null;
        if (check !== null && e.ok)
          void callCore<{ store: string; count: number }>(host, "spaces.importFirefoxLogins", { profile: check })
            .then((r) => {
              if (r.store !== "db" || !r.count) return;
              setNote(tn(r.count, "{count} password can't be read from outside Firefox.", "{count} passwords can't be read from outside Firefox."));
              setExportHelp({ browser: "firefox", name: "Firefox", count: r.count, why: "store" });
            })
            .catch(() => undefined);
        if (!e.ok) setSteps((s) => Object.fromEntries(Object.entries(s).map(([k, v]) => [k, v === "done" ? v : "failed"])));
        live.current.next();
      }
    });
    host.send({ type: "import.list" });
    return stop;
  }, [host]);

  return {
    phase: sources === null ? "loading" : phase,
    browsers,
    browser,
    profile: chosen === "all" ? "all" : browser?.profiles.find((p) => p.index === chosen),
    kinds,
    available,
    steps,
    status,
    note,
    canImport: phase === "choosing" && available.some((k) => kinds.has(k)),
    exportHelp,
    openExport() {
      if (!exportHelp) return;
      callCore<{ opened: boolean }>(host, "spaces.importOpenPasswords", { browser: exportHelp.browser })
        .then((r) => !r.opened && setNote(t("{name} could not be opened: open its Passwords page yourself and choose Export.", { name: exportHelp.name })))
        .catch(() => setNote(t("{name} could not be opened.", { name: exportHelp.name })));
    },
    chooseFile() {
      setPhase("running");
      setStatus(t("Choose the file…"));
      chooseFile(exportHelp?.name ?? t("Passwords file"), () => setPhase("done"));
    },
    detail(k) {
      if (k === "spaces" && arc) {
        const n = arc.spaces.length;
        return t("{spaces} and {tabs}: pinned tabs and folders, open tabs and Favorites.", { spaces: tn(n, "{count} Space", "{count} Spaces"), tabs: tn(arcTabCount(arc), "{count} tab", "{count} tabs") });
      }
      if (k === "favorites" && browser?.kind === "file") return t("An HTML export, or a Chrome Bookmarks file. Into a pinned Imported Bookmarks folder in this Space.");
      if (k === "extensions") {
        const names = [...new Set(profiles.flatMap((p) => chromium.ids.get(p.index)?.extensions ?? []))];
        if (names.length) return `${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""}, from the Chrome Web Store.`;
      }
      return IMPORT_KINDS[k].detail;
    },
    pick(n) {
      if (phase === "running") return;
      setName(n);
      setChosen("all");
      const b = browsers.find((x) => x.name === n);
      setKinds(new Set(ORDER.filter((k) => b?.profiles.some((p) => p.items.includes(k)))));
    },
    setProfile(p) {
      setChosen(p === "all" ? "all" : p.index);
    },
    toggle(k) {
      setKinds((now) => {
        const out = new Set(now);
        if (out.has(k)) out.delete(k);
        else out.add(k);
        return out;
      });
    },
    run() {
      const want = available.filter((k) => kinds.has(k));
      if (!want.length) return;
      queue.current = profiles.map((p) => ({ index: p.index, items: want.filter((k) => p.items.includes(k)) })).filter((j) => j.items.length);
      total.current = queue.current.length;
      setSteps(Object.fromEntries(want.map((k) => [k, "waiting"])));
      setNote("");
      setExportHelp(null);
      setPhase("running");
      next();
    },
    startOver() {
      setPhase("choosing");
      setSteps({});
      setExportHelp(null);
    },
  };
}

const glyphOf = (b: Browser): IconName => (b.kind === "passwords" ? "key.fill" : b.kind === "file" ? "doc.text" : b.kind === "arc" ? "square.stack.3d.up.fill" : "globe");

/** The panel itself. `look` is the dialog's dark palette, or the guide's light one (DialogPalette.brandLight). */
export function ImportPanel({ model: m, look = "dark", onGlass }: { model: ImportModel; look?: "dark" | "light"; onGlass?: boolean }) {
  const cls = `ip ip-${look}${onGlass ? " ip-glass" : ""}`;
  if (m.phase === "loading")
    return (
      <div className={cls}>
        <div className="ip-empty">
          <span className="ip-spinner" />
          <span>{t("Looking for browsers…")}</span>
        </div>
      </div>
    );
  if (m.phase === "choosing" && m.browsers.length === 0)
    return (
      <div className={cls}>
        <div className="ip-empty">
          <Icon name="globe" size={30} weight="light" className="ip-empty-icon" />
          <span>{t("No other browsers were found.")}</span>
        </div>
      </div>
    );
  if (m.phase === "running" || m.phase === "done") return <Progress m={m} cls={cls} />;
  const b = m.browser;
  return (
    <div className={cls}>
      <div className="ip-tiles">
        {m.browsers.map((x) => {
          const on = x === b;
          return (
            <button key={x.name} className={on ? "ip-tile on" : "ip-tile"} aria-pressed={on} onClick={() => m.pick(x.name)}>
              <span className="ip-app">
                <Icon name={glyphOf(x)} size={28} weight="light" />
              </span>
              <b>{x.name}</b>
              <small>{x.kind === "passwords" ? t("A CSV file") : x.kind === "file" ? t("HTML export") : x.kind === "arc" ? t("Spaces") : tn(x.profiles.length, "{count} profile", "{count} profiles")}</small>
              {on && (
                <span className="ip-badge">
                  <Icon name="checkmark.circle.fill" size={14} />
                </span>
              )}
            </button>
          );
        })}
      </div>
      {b && b.profiles.length > 1 && (
        <div className="ip-profile">
          <span>{t("Profile")}</span>
          <span className="ip-menu">
            <Icon name={m.profile === "all" ? "square.stack.3d.up.fill" : "person.crop.circle"} size={12} />
            <span>{m.profile === "all" ? t("All {count} Profiles", { count: b.profiles.length }) : (m.profile?.profile ?? t("Choose"))}</span>
            <Icon name="chevron.up.chevron.down" size={10} weight="semibold" />
            <select
              aria-label={t("Profile")}
              value={m.profile === "all" ? "all" : String(m.profile?.index ?? "")}
              onChange={(e) => m.setProfile(e.target.value === "all" ? "all" : b.profiles.find((p) => String(p.index) === e.target.value)!)}
            >
              <option value="all">{t("All {count} Profiles", { count: b.profiles.length })}</option>
              {b.profiles.map((p) => (
                <option key={p.index} value={p.index}>
                  {p.profile || p.name}
                </option>
              ))}
            </select>
          </span>
          {m.profile === "all" && <small>{b.profiles.map((p) => p.profile || p.name).join(", ")}</small>}
        </div>
      )}
      {m.available.length > 0 && (
        <div className="ip-card">
          {m.available.map((k) => {
            const on = m.kinds.has(k);
            return (
              <button key={k} className={on ? "ip-kind on" : "ip-kind"} aria-pressed={on} onClick={() => m.toggle(k)}>
                <span className="ip-kindicon">
                  <Icon name={IMPORT_KINDS[k].icon} size={14} weight="semibold" />
                </span>
                <span className="ip-kindtext">
                  <b>{IMPORT_KINDS[k].title}</b>
                  <small>{m.detail(k)}</small>
                </span>
                <span className="ip-check">{on ? <Icon name="checkmark.circle.fill" size={19} /> : <i />}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function Progress({ m, cls }: { m: ImportModel; cls: string }) {
  const done = m.phase === "done";
  const kinds = ORDER.filter((k) => m.steps[k]);
  return (
    <div className={cls}>
      <div className="ip-head">
        <span className="ip-app small">
          <Icon name={m.browser ? glyphOf(m.browser) : "globe"} size={22} weight="light" />
        </span>
        <span>
          <b>{m.browser?.kind === "passwords" ? (done ? t("Passwords brought over") : t("Importing passwords…")) : done ? t("Brought over from {value}", { value: m.browser?.name ?? "" }) : t("Importing from {value}…", { value: m.browser?.name ?? "" })}</b>
          <small>{done ? m.note || (Object.values(m.steps).includes("failed") ? t("Some of it didn't come over.") : t("Everything below is in Melon now.")) : m.status || t("Working…")}</small>
        </span>
      </div>
      <div className="ip-card">
        {kinds.map((k) => {
          const s = m.steps[k];
          return (
            <div key={k} className="ip-kind step">
              <span className="ip-kindicon">
                <Icon name={IMPORT_KINDS[k].icon} size={14} weight="semibold" />
              </span>
              <span className="ip-kindtext">
                <b>{IMPORT_KINDS[k].title}</b>
                {s === "failed" && <small className="ip-fail">{t("It didn't come over.")}</small>}
              </span>
              <span className={`ip-check ${s}`}>
                {s === "done" ? (
                  <Icon name="checkmark.circle.fill" size={19} />
                ) : s === "failed" ? (
                  <Icon name="exclamationmark.triangle.fill" size={17} />
                ) : (
                  <span className="ip-spinner" />
                )}
              </span>
            </div>
          );
        })}
      </div>
      {done && m.exportHelp && (
        <div className="ip-help">
          <b>
            {tn(m.exportHelp.count, "{count} password stays with {name}", "{count} passwords stay with {name}", { name: m.exportHelp.name })}
          </b>
          <small>
            {m.exportHelp.why === "store" ? t("Firefox keeps them in a store only it can open. In Firefox's Passwords page choose the ⋯ menu ▸ Export logins, save the file, then choose it here.") : t("Windows locks them to {name} itself. On its Passwords page choose Export passwords, save the file, then choose it here.", { name: m.exportHelp.name })}{" "}{t("Delete the file after: it holds your passwords as plain text.")}</small>
          <span className="ip-help-buttons">
            <button onClick={m.openExport}>
              <Icon name="key.fill" size={12} weight="semibold" />{t("Open {name}'s Passwords", { name: m.exportHelp.name })}</button>
            <button onClick={m.chooseFile}>
              <Icon name="doc.text" size={12} weight="semibold" />{t("Choose the exported file…")}</button>
          </span>
        </div>
      )}
      {done && (
        <button className="ip-again" onClick={m.startOver}>
          <Icon name="arrow.uturn.backward" size={12} weight="semibold" />{t("Import from another browser")}</button>
      )}
    </div>
  );
}
