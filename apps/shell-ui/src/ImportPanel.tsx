/**
 * Bringing things over from another browser, laid out as macOS's ImportPanel (ImportSheet.swift): the browsers found as
 * tiles, the profile menu ("All N Profiles" or one), the kinds as rows with a check circle, then the progress rows. It
 * shows in Settings ▸ Import (the dialog's dark look) and in the first-run guide (melon.surf's light look). Windows
 * reads other browsers with Chrome's importer: one run per browser profile, so "All Profiles" imports them in turn.
 */
import type { Host, ImportItem, ImportSource } from "@melon/bridge";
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
};
const ORDER: ImportItem[] = ["favorites", "history", "passwords", "search", "autofill"];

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
  canImport: boolean;
  pick(name: string): void;
  setProfile(p: ImportSource | "all"): void;
  toggle(k: ImportItem): void;
  run(): void;
  startOver(): void;
}

/** The import's state and actions, shared by the panel and the button that starts it (Settings' Import, the guide's footer). */
export function useImport(host: Pick<Host, "send" | "listen">, profile: string, context = "settings"): ImportModel {
  const [sources, setSources] = useState<ImportSource[] | null>(null);
  const [name, setName] = useState<string>();
  const [chosen, setChosen] = useState<number | "all">("all");
  const [kinds, setKinds] = useState<Set<ImportItem>>(new Set());
  const [phase, setPhase] = useState<"choosing" | "running" | "done">("choosing");
  const [steps, setSteps] = useState<Partial<Record<ImportItem, Step>>>({});
  const [status, setStatus] = useState("");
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
  }, [sources]);
  const browser = browsers.find((b) => b.name === name) ?? browsers[0];
  const profiles = !browser ? [] : chosen === "all" ? browser.profiles : browser.profiles.filter((p) => p.index === chosen);
  const available = ORDER.filter((k) => profiles.some((p) => p.items.includes(k)));

  const next = () => {
    const job = queue.current.shift();
    if (!job) {
      track("import_complete", { source: browser?.kind ?? "", context, profiles: total.current, failed: Object.values(stepsRef.current).filter((v) => v === "failed").length });
      setPhase("done");
      setStatus("");
      return;
    }
    const n = total.current - queue.current.length;
    setStatus(total.current > 1 ? `Profile ${n} of ${total.current}` : "Working…");
    host.send({ type: "import.run", index: job.index, items: job.items, profile });
  };
  const live = useRef({ next });
  live.current = { next };

  useEffect(() => {
    const stop = host.listen((e) => {
      if (e.type === "import.sources") {
        setSources(e.sources);
        const first = e.sources[0];
        setName(first?.name);
        setChosen("all");
        setKinds(new Set(ORDER.filter((k) => e.sources.some((s) => s.name === first?.name && s.items.includes(k)))));
      } else if (e.type === "import.progress") {
        if (e.item && e.phase === "item") setSteps((s) => ({ ...s, [e.item!]: "running" }));
        if (e.item && e.phase === "itemDone") setSteps((s) => ({ ...s, [e.item!]: "done" }));
      } else if (e.type === "import.done") {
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
    canImport: phase === "choosing" && available.some((k) => kinds.has(k)),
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
      setPhase("running");
      next();
    },
    startOver() {
      setPhase("choosing");
      setSteps({});
    },
  };
}

const glyphOf = (b: Browser): IconName => (b.kind === "file" ? "doc.text" : "globe");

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
              <small>{x.kind === "file" ? "A file" : `${x.profiles.length} profile${x.profiles.length === 1 ? "" : "s"}`}</small>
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
                  <small>{IMPORT_KINDS[k].detail}</small>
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
          <small>{done ? "Everything below is in Melon now." : m.status || "Working…"}</small>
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
