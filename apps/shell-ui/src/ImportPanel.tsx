/**
 * Bringing things over from another browser, laid out as macOS's ImportPanel (ImportSheet.swift): the browsers found as
 * tiles, the profile menu ("All N Profiles" or one), the kinds as rows with a check circle, then the progress rows. It
 * shows in Settings ▸ Import (the dialog's dark look) and in the first-run guide (melon.surf's light look). Windows
 * reads other browsers with Chrome's importer: one run per browser profile, so "All Profiles" imports them in turn.
 */
import type { Host, ImportItem, ImportSource } from "@melon/bridge";
import { arcTabCount, loadArc, type ArcSidebar } from "./arcImport.js";
import { callCore } from "./core.js";
import { useEffect, useMemo, useRef, useState } from "react";
import { Icon, type IconName } from "./icons.js";
import "./import-panel.css";
import { track } from "./telemetry.js";

/** The kinds in the macOS order, with its titles and glyphs (ImportKind) and what each one does here. */
export const IMPORT_KINDS: Record<ImportItem, { icon: IconName; title: string; detail: string }> = {
  favorites: { icon: "bookmark.fill", title: "Bookmarks", detail: "Into your bookmarks, with all of their folders." },
  history: { icon: "clock.fill", title: "History", detail: "So the address bar suggests the sites you visit." },
  passwords: { icon: "key.fill", title: "Passwords", detail: "Saved sign-ins, kept encrypted on this device." },
  search: { icon: "magnifyingglass", title: "Search engines", detail: "The search engines you added to it." },
  autofill: { icon: "list.bullet.rectangle.fill", title: "Autofill", detail: "Addresses and the entries you typed into forms." },
  spaces: { icon: "square.stack.3d.up.fill", title: "Arc Spaces", detail: "Each Space with its pinned tabs and folders, open tabs and Favorites." },
};
const ORDER: ImportItem[] = ["favorites", "history", "passwords", "search", "autofill", "spaces"];

/** Arc, found by the Core (its sidebar file): one entry that brings its Spaces. */
const ARC_SOURCE: ImportSource = { index: -1, name: "Arc", profile: "", kind: "arc", items: ["spaces"] };

/** Chrome, Edge, Brave and the other Chromium browsers: the Core reads their folders, the engine writes (Chrome's importer has no reader for them). */
const CHROMIUM_BASE = 1000;
interface ChromiumFound {
  browsers: { id: string; name: string; profiles: { id: string; name: string }[] }[];
}
interface ChromiumRead {
  bookmarks?: unknown[];
  history?: unknown[];
  passwords?: unknown[];
  passwordsSkipped?: { count: number; reason: string };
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
  const [chromium, setChromium] = useState<{ sources: ImportSource[]; ids: Map<number, { browser: string; profile: string; name: string }> }>({ sources: [], ids: new Map() });
  useEffect(() => {
    void callCore<ChromiumFound>(host, "spaces.importChromiumList", {}, 8000)
      .then((r) => {
        const sources: ImportSource[] = [];
        const ids = new Map<number, { browser: string; profile: string; name: string }>();
        for (const b of r.browsers ?? [])
          for (const p of b.profiles) {
            const index = CHROMIUM_BASE + sources.length;
            sources.push({ index, name: b.name, profile: p.name, kind: "chromium", items: ["favorites", "history", "passwords"] });
            ids.set(index, { browser: b.id, profile: p.id, name: b.name });
          }
        setChromium({ sources, ids });
      })
      .catch(() => undefined);
  }, [host]);
  // Chrome's importer reads the old (EdgeHTML) Edge under the same name: the new one replaces it.
  const listed = found && [...found.filter((f) => !chromium.sources.some((c) => c.name === f.name && f.kind === "edge")), ...chromium.sources];
  const sources = listed && (arc ? [ARC_SOURCE, ...listed] : listed);
  const chromiumJob = useRef<{ items: ImportItem[] } | null>(null);
  const [name, setName] = useState<string>();
  const [chosen, setChosen] = useState<number | "all">("all");
  const [kinds, setKinds] = useState<Set<ImportItem>>(new Set());
  const [phase, setPhase] = useState<"choosing" | "running" | "done">("choosing");
  const [steps, setSteps] = useState<Partial<Record<ImportItem, Step>>>({});
  const [status, setStatus] = useState("");
  // Why a run did not come over, when the engine said (Firefox open and holding its profile).
  const [note, setNote] = useState("");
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

  const next = () => {
    const job = queue.current.shift();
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
    setStatus(total.current > 1 ? `Profile ${n} of ${total.current}` : "Working…");
    const from = chromium.ids.get(job.index);
    if (from) {
      chromiumJob.current = { items: job.items };
      setSteps((s) => ({ ...s, ...Object.fromEntries(job.items.map((k) => [k, "running"])) }));
      callCore<ChromiumRead>(host, "spaces.importChromiumRead", { browser: from.browser, profile: from.profile, kinds: job.items }, 120000)
        .then((r) => {
          if (r.passwordsSkipped?.reason === "app-bound") setNote(`${r.passwordsSkipped.count} passwords are protected by ${from.name} itself and can't be read from outside it. Export them from ${from.name} (Password manager ▸ Export) and import the file instead.`);
          else if (r.passwordsSkipped) setNote(`${r.passwordsSkipped.count} passwords couldn't be decrypted (${r.passwordsSkipped.reason}).`);
          host.send({ type: "import.write", profile, data: { name: from.name, bookmarks: r.bookmarks as never, history: r.history as never, passwords: r.passwords as never } });
        })
        .catch(() => {
          chromiumJob.current = null;
          setNote(`${from.name} could not be read.`);
          setSteps((s) => ({ ...s, ...Object.fromEntries(job.items.map((k) => [k, "failed"])) }));
          live.current.next();
        });
      return;
    }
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
        setSources(e.sources);
        const first = arcRef.current ? ARC_SOURCE : e.sources[0];
        setName(first?.name);
        setChosen("all");
        setKinds(new Set(first?.items ?? []));
      } else if (e.type === "import.progress") {
        if (e.item && e.phase === "item") setSteps((s) => ({ ...s, [e.item!]: "running" }));
        if (e.item && e.phase === "itemDone") setSteps((s) => ({ ...s, [e.item!]: "done" }));
      } else if (e.type === "import.done") {
        if (e.reason === "locked") setNote("Firefox is open. Close it, then import again.");
        else if (e.reason === "timeout") setNote("The import took too long and was stopped. Try again.");
        const mine = chromiumJob.current;
        chromiumJob.current = null;
        if (mine && e.ok) setSteps((s) => ({ ...s, ...Object.fromEntries(mine.items.map((k) => [k, "done"])) }));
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
    detail(k) {
      if (k === "spaces" && arc) {
        const n = arc.spaces.length;
        return `${n} Space${n === 1 ? "" : "s"} and ${arcTabCount(arc)} tabs: pinned tabs and folders, open tabs and Favorites.`;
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
      setPhase("running");
      next();
    },
    startOver() {
      setPhase("choosing");
      setSteps({});
    },
  };
}

const glyphOf = (b: Browser): IconName => (b.kind === "file" ? "doc.text" : b.kind === "arc" ? "square.stack.3d.up.fill" : "globe");

/** The panel itself. `look` is the dialog's dark palette, or the guide's light one (DialogPalette.brandLight). */
export function ImportPanel({ model: m, look = "dark", onGlass }: { model: ImportModel; look?: "dark" | "light"; onGlass?: boolean }) {
  const cls = `ip ip-${look}${onGlass ? " ip-glass" : ""}`;
  if (m.phase === "loading")
    return (
      <div className={cls}>
        <div className="ip-empty">
          <span className="ip-spinner" />
          <span>Looking for browsers…</span>
        </div>
      </div>
    );
  if (m.phase === "choosing" && m.browsers.length === 0)
    return (
      <div className={cls}>
        <div className="ip-empty">
          <Icon name="globe" size={30} weight="light" className="ip-empty-icon" />
          <span>No other browsers were found.</span>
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
              <small>{x.kind === "file" ? "A file" : x.kind === "arc" ? "Spaces" : `${x.profiles.length} profile${x.profiles.length === 1 ? "" : "s"}`}</small>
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
          <span>Profile</span>
          <span className="ip-menu">
            <Icon name={m.profile === "all" ? "square.stack.3d.up.fill" : "person.crop.circle"} size={12} />
            <span>{m.profile === "all" ? `All ${b.profiles.length} Profiles` : (m.profile?.profile ?? "Choose")}</span>
            <Icon name="chevron.up.chevron.down" size={10} weight="semibold" />
            <select
              aria-label="Profile"
              value={m.profile === "all" ? "all" : String(m.profile?.index ?? "")}
              onChange={(e) => m.setProfile(e.target.value === "all" ? "all" : b.profiles.find((p) => String(p.index) === e.target.value)!)}
            >
              <option value="all">All {b.profiles.length} Profiles</option>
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
          <b>{done ? `Brought over from ${m.browser?.name ?? ""}` : `Importing from ${m.browser?.name ?? ""}…`}</b>
          <small>{done ? m.note || (Object.values(m.steps).includes("failed") ? "Some of it didn't come over." : "Everything below is in Melon now.") : m.status || "Working…"}</small>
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
                {s === "failed" && <small className="ip-fail">It didn't come over.</small>}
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
      {done && (
        <button className="ip-again" onClick={m.startOver}>
          <Icon name="arrow.uturn.backward" size={12} weight="semibold" />
          Import from another browser
        </button>
      )}
    </div>
  );
}
