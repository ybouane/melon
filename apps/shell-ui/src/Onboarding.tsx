import type { Command, Event, ImportItem, ImportSource } from "@melon/bridge";
import { forwardRef, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Icon, type IconName } from "./icons.js";

/**
 * The first-run guide, as on macOS (Onboarding.swift): a 920×640 light glass card in melon.surf's look — Instrument
 * Serif titles, Inter text, the dithered glows behind — that walks through what Melon is, the terms, bringing things
 * over from another browser, and the default-browser choice.
 */

const KEY = "melon.onboarded";

export const needsOnboarding = () => localStorage.getItem(KEY) === null || location.hash === "#onboarding";

type Step = "welcome" | "tour" | "terms" | "importing" | "ready";
const STEPS: Step[] = ["welcome", "tour", "terms", "importing", "ready"];

const FLESH = "#C9583F";
const RIND = "#5F6863";
const RIND_LIGHT = "#3F4744";
const CREAM = "#A8743F";

// The guide's glyphs are the shell's SF-Symbol-named ones (icons.tsx), as Onboarding.swift draws them.
type GlyphName = IconName;

function Glyph({ name, size = 16, color }: { name: GlyphName; size?: number; color?: string }) {
  return <Icon name={name} size={size} weight="medium" style={{ color, flex: "none" }} />;
}

const Arrow = ({ dir = "right" }: { dir?: "right" | "left" | "up-right" }) => (
  <svg width={13} height={13} viewBox="0 0 16 16" aria-hidden="true">
    <path
      d={dir === "right" ? "M2.5 8h11M9 3.5 13.5 8 9 12.5" : dir === "left" ? "M10 3 5 8l5 5" : "M4.5 11.5l7-7M5.5 4.5h6v6"}
      fill="none"
      stroke="currentColor"
      strokeWidth={dir === "left" ? 1.8 : 2}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

// MARK: The dithered glows (Brand.swift DitherField): soft blobs, Bayer-dithered at one image pixel per 3px cell.

const BAYER = [
  0, 32, 8, 40, 2, 34, 10, 42, 48, 16, 56, 24, 50, 18, 58, 26, 12, 44, 4, 36, 14, 46, 6, 38, 60, 28, 52, 20, 62, 30, 54, 22, 3,
  35, 11, 43, 1, 33, 9, 41, 51, 19, 59, 27, 49, 17, 57, 25, 15, 47, 7, 39, 13, 45, 5, 37, 63, 31, 55, 23, 61, 29, 53, 21,
].map((v) => (v + 0.5) / 64);

type Blob = { x: number; y: number; r: number; color: number; strength: number };

function blobs(i: number): Blob[] {
  return [
    { x: 0.12 + 0.05 * Math.sin(i * 1.3), y: 0.05 + 0.04 * Math.cos(i), r: 0.85, color: 0xd6d8d9, strength: 0.8 },
    { x: 0.95 - 0.04 * Math.cos(i * 0.9), y: 1.02 - 0.05 * Math.sin(i * 1.1), r: 0.8, color: 0xc9583f, strength: 0.32 },
    { x: 0.62 + 0.08 * Math.sin(i * 0.7), y: -0.12, r: 0.42, color: 0x5f6863, strength: 0.18 },
  ];
}

const fields = new Map<number, string>();

function dither(step: number, width = 920, height = 640, cell = 3): string {
  const hit = fields.get(step);
  if (hit) return hit;
  const w = Math.round(width / cell);
  const h = Math.round(height / cell);
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d")!;
  const img = ctx.createImageData(w, h);
  const list = blobs(step);
  const aspect = w / h;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let best = 0;
      let bi = -1;
      let sum = 0;
      list.forEach((b, i) => {
        const dx = (x / w - b.x) * aspect;
        const dy = y / h - b.y;
        const v = Math.pow(Math.max(0, 1 - Math.hypot(dx, dy) / b.r), 1.8) * b.strength;
        sum += v;
        if (v > best) {
          best = v;
          bi = i;
        }
      });
      if (bi < 0 || Math.min(sum, 1) <= BAYER[(y % 8) * 8 + (x % 8)]!) continue;
      const c = list[bi]!.color;
      const o = (y * w + x) * 4;
      img.data[o] = (c >> 16) & 0xff;
      img.data[o + 1] = (c >> 8) & 0xff;
      img.data[o + 2] = c & 0xff;
      img.data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const url = canvas.toDataURL();
  fields.set(step, url);
  return url;
}

/** Behind the glass: each step's field cross-fades into the next. */
function Backdrop({ step }: { step: number }) {
  const [layers, setLayers] = useState([{ step, on: true }]);
  useEffect(() => {
    setLayers((old) => [...old.filter((l) => l.step !== step).map((l) => ({ ...l, on: false })).slice(-1), { step, on: false }]);
    const t = requestAnimationFrame(() => setLayers((old) => old.map((l) => (l.step === step ? { ...l, on: true } : l))));
    return () => cancelAnimationFrame(t);
  }, [step]);
  return (
    <div className="ob-backdrop" aria-hidden="true">
      {layers.map((l) => (
        <div key={l.step} className="ob-field" style={{ backgroundImage: `url(${dither(l.step)})`, opacity: l.on ? 0.55 : 0 }} />
      ))}
    </div>
  );
}

// MARK: Steps

const Title = ({ title, subtitle }: { title: string; subtitle: string }) => (
  <div className="ob-title">
    <h1 className="rise">{title}</h1>
    <p className="rise" style={{ animationDelay: "60ms" }}>
      {subtitle}
    </p>
  </div>
);

function Welcome() {
  return (
    <div className="ob-step ob-welcome">
      <div className="ob-spacer" />
      <div className="ob-hero">
        <div className="ob-glow" style={{ background: FLESH, opacity: 0.32 }} />
        <img className="ob-logo float" src="appicon.png" alt="" />
      </div>
      <div className="ob-welcome-text">
        <h1 className="rise" style={{ animationDelay: "150ms" }}>
          Welcome to <em>Melon</em>
        </h1>
        <p className="rise" style={{ animationDelay: "250ms" }}>
          The browser built around your projects, on real Chromium.
        </p>
      </div>
      <div className="ob-chips rise" style={{ animationDelay: "350ms" }}>
        {(
          [
            ["square.stack.3d.up.fill", "Spaces"],
            ["terminal.fill", "Tools"],
            ["sparkles", "Agents"],
            ["rectangle.split.2x1.fill", "Split view"],
          ] as const
        ).map(([icon, title]) => (
          <span key={title} className="ob-chip">
            <Glyph name={icon} size={12} color={RIND} />
            {title}
          </span>
        ))}
      </div>
      <div className="ob-spacer" />
      <small className="ob-note rise" style={{ animationDelay: "450ms" }}>
        Setup takes about a minute.
      </small>
    </div>
  );
}

function Tile({ icon, tint, size }: { icon: GlyphName; tint: string; size: number }) {
  return (
    <span className="ob-tile" style={{ width: size, height: size, borderRadius: size * 0.28, color: tint, ["--tint" as string]: tint }}>
      <Glyph name={icon} size={size * 0.46} />
    </span>
  );
}

const FEATURES: [GlyphName, string, string, string][] = [
  ["square.stack.3d.up.fill", FLESH, "Spaces", "Every project gets its own Space: tabs, color, background and profile, a swipe apart."],
  ["terminal.fill", RIND, "Tools beside your tabs", "Terminal, editor, git and files open as tabs, right in the project's folder, local or over SSH."],
  ["sparkles", CREAM, "Agents that know your project", "Claude and Codex work in the Space's folder, with every change shown as it happens."],
  ["rectangle.split.2x1.fill", RIND_LIGHT, "Split view, your way", "Put pages and tools side by side in any grid. Melon remembers each layout."],
];

function Tour() {
  return (
    <div className="ob-step">
      <Title title="Everything in its place" subtitle="Melon keeps each project's pages and tools together, so switching work is one click." />
      <div className="ob-features">
        {FEATURES.map(([icon, tint, title, text], i) => (
          <div key={title} className="ob-card ob-feature rise" style={{ animationDelay: `${120 + i * 80}ms`, ["--tint" as string]: tint }}>
            <Tile icon={icon} tint={tint} size={42} />
            <div>
              <b>{title}</b>
              <span>{text}</span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function Terms({ agreed, setAgreed, open }: { agreed: boolean; setAgreed(v: boolean): void; open(url: string): void }) {
  const point = (icon: GlyphName, title: string, text: string) => (
    <div className="ob-point">
      <span className="ob-dot">
        <Glyph name={icon} size={14} color={RIND} />
      </span>
      <div>
        <b>{title}</b>
        <span>{text}</span>
      </div>
    </div>
  );
  return (
    <div className="ob-step">
      <Title title="Before we begin" subtitle="Melon is free and open source. A few things to know about your data." />
      <div className="ob-card ob-points rise" style={{ animationDelay: "120ms" }}>
        {point("internaldrive.fill", "Your browsing stays here", "History, tabs, passwords and cookies are kept on this device, encrypted for your Windows account.")}
        {point("arrow.triangle.2.circlepath", "Sync only if you sign in", "Signing in keeps Spaces and tabs in sync across your devices. You can use Melon without an account.")}
        {point("hand.raised.fill", "You choose what's shared", "Melon checks melon.surf for updates and announcements. Statistics and crash reports are off unless you turn them on.")}
      </div>
      <div className="ob-agree rise" style={{ animationDelay: "200ms" }}>
        <label>
          <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />I agree to the Terms of Service and the
          Privacy Policy
        </label>
        <div className="ob-links">
          <button onClick={() => open("https://melon.surf/terms")}>
            Terms of Service <Arrow dir="up-right" />
          </button>
          <button onClick={() => open("https://melon.surf/privacy")}>
            Privacy Policy <Arrow dir="up-right" />
          </button>
        </div>
      </div>
    </div>
  );
}

const ITEMS: Record<ImportItem, { icon: GlyphName; title: string; text: string }> = {
  favorites: { icon: "bookmark.fill", title: "Bookmarks", text: "Into your bookmarks, with all of their folders." },
  history: { icon: "clock.fill", title: "History", text: "So the address bar suggests the sites you visit." },
  passwords: { icon: "key.fill", title: "Passwords", text: "Saved sign-ins, kept encrypted on this device." },
  search: { icon: "magnifyingglass", title: "Search engines", text: "The search engines you added to it." },
  autofill: { icon: "list.bullet.rectangle.fill", title: "Autofill", text: "Addresses and the entries you typed into forms." },
};

export type ImportState = {
  sources: ImportSource[] | null;
  phase: "idle" | "running" | "done";
  source: number;
  items: Set<ImportItem>;
};

function Importing({ state, pick, toggle }: { state: ImportState; pick(i: number): void; toggle(item: ImportItem): void }) {
  const done = state.phase === "done";
  const sources = state.sources;
  const chosen = sources?.find((s) => s.index === state.source);
  const subtitle = done
    ? "Your bookmarks, history and the rest are in Melon now."
    : sources && sources.length === 0
      ? "Melon didn't find another browser on this computer. You can import later from Settings."
      : "Melon found these browsers. Choose one and what to bring; it all stays on this device.";
  return (
    <div className="ob-step">
      <Title title={done ? "Welcome home" : "Bring your things over"} subtitle={subtitle} />
      {sources && sources.length > 0 && (
        <div className="ob-card ob-import rise" style={{ animationDelay: "120ms" }}>
          <div className="ob-browsers">
            {sources.map((s) => (
              <button key={s.index} className={s.index === state.source ? "ob-browser chosen" : "ob-browser"} onClick={() => pick(s.index)}>
                {s.index === state.source && (
                  <span className="ob-badge">
                    <Glyph name="checkmark.circle.fill" size={18} />
                  </span>
                )}
                <span className={`ob-app ${s.kind}`}>
                  <Glyph name="globe" size={30} />
                </span>
                <b>{s.name}</b>
                <small>{s.profile || `${s.items.length} ${s.items.length === 1 ? "kind" : "kinds"} of data`}</small>
              </button>
            ))}
          </div>
          {chosen && (
            <div className="ob-items">
              {chosen.items.map((item) => (
                <button key={item} className="ob-item" onClick={() => toggle(item)} disabled={state.phase !== "idle"}>
                  <span className="ob-itemicon">
                    <Glyph name={ITEMS[item].icon} size={15} />
                  </span>
                  <span>
                    <b>{ITEMS[item].title}</b>
                    <small>{ITEMS[item].text}</small>
                  </span>
                  <span className={state.items.has(item) ? "ob-tick on" : "ob-tick"}>
                    <Glyph name="checkmark.circle.fill" size={22} />
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function Ready({ isDefault, makeDefault, imported }: { isDefault: boolean; makeDefault(): void; imported: string | null }) {
  return (
    <div className="ob-step ob-ready">
      <div className="ob-spacer" />
      <div className="ob-hero small">
        {Array.from({ length: 10 }, (_, i) => (
          <span
            key={i}
            className="ob-confetti"
            style={{
              background: [RIND, FLESH, CREAM][i % 3],
              ["--dx" as string]: `${Math.cos((i / 10) * 2 * Math.PI) * 92}px`,
              ["--dy" as string]: `${Math.sin((i / 10) * 2 * Math.PI) * 92}px`,
            }}
          />
        ))}
        <div className="ob-glow small" style={{ background: RIND, opacity: 0.35 }} />
        <img className="ob-logo pop" src="appicon.png" alt="" />
      </div>
      <Title
        title="You're all set"
        subtitle={[imported && `Your things from ${imported} are here.`, "Right-click a Space in the sidebar to give it a name, color and folder."]
          .filter(Boolean)
          .join(" ")}
      />
      <div className="rise" style={{ animationDelay: "250ms" }}>
        {isDefault ? (
          <span className="ob-card ob-pill">
            <Glyph name="checkmark.circle.fill" size={15} color={RIND_LIGHT} />
            Melon is your default browser
          </span>
        ) : (
          <button className="ob-card ob-pill button" onClick={makeDefault}>
            <Glyph name="link" size={15} />
            Make Melon my default browser
          </button>
        )}
      </div>
      <div className="ob-spacer" />
    </div>
  );
}

// MARK: The guide

interface Props {
  send(command: Command): void;
  listen(listener: (event: Event) => void): () => void;
  /** The Space profile imports land in. */
  profile: string;
  open(url: string): void;
  finish(): void;
}

export const Onboarding = forwardRef<HTMLDivElement, Props>(function Onboarding(props, ref) {
  const initial = Math.max(0, STEPS.indexOf((new URLSearchParams(location.search).get("onboarding-step") ?? "") as Step));
  const [index, setIndex] = useState(initial);
  const [forward, setForward] = useState(true);
  const [agreed, setAgreed] = useState(false);
  const [isDefault, setIsDefault] = useState(false);
  const [imp, setImp] = useState<ImportState>({ sources: null, phase: "idle", source: -1, items: new Set() });
  const step = STEPS[index]!;
  const { send, listen } = props;
  const sources = useRef<ImportSource[]>([]);

  useEffect(
    () =>
      listen((event) => {
        if (event.type === "import.sources") {
          sources.current = event.sources;
          const first = event.sources[0];
          setImp((s) => ({ ...s, sources: event.sources, source: first?.index ?? -1, items: new Set(first?.items ?? []) }));
        } else if (event.type === "import.progress") {
          setImp((s) => ({ ...s, phase: "running" }));
        } else if (event.type === "import.done") {
          setImp((s) => ({ ...s, phase: event.ok ? "done" : "idle" }));
        } else if (event.type === "browser.default") {
          setIsDefault(event.isDefault);
        }
      }),
    [listen],
  );
  useEffect(() => {
    send({ type: "import.list" });
    send({ type: "browser.default" });
    // Back from Windows' default-apps settings: look again.
    const again = () => send({ type: "browser.default" });
    window.addEventListener("focus", again);
    return () => window.removeEventListener("focus", again);
  }, [send]);

  const go = (to: number) => {
    setForward(to > index);
    setIndex(to);
  };
  const finish = () => {
    localStorage.setItem(KEY, "1");
    props.finish();
  };
  const next = () => (index + 1 < STEPS.length ? go(index + 1) : finish());
  const imported = imp.phase === "done" ? (imp.sources?.find((s) => s.index === imp.source)?.name ?? null) : null;

  let actions: ReactNode;
  const primary = (title: string, run: () => void, arrow = false, disabled = false) => (
    <button className="ob-solid" onClick={run} disabled={disabled} autoFocus>
      {title}
      {arrow && <Arrow />}
    </button>
  );
  switch (step) {
    case "welcome":
      actions = primary("Get Started", next, true);
      break;
    case "tour":
      actions = primary("Continue", next);
      break;
    case "terms":
      actions = primary("Agree and Continue", next, false, !agreed);
      break;
    case "importing":
      actions =
        imp.phase === "done" ? (
          primary("Continue", next)
        ) : imp.phase === "running" ? (
          primary("Importing…", () => {}, false, true)
        ) : (
          <>
            <button className="ob-ghost" onClick={next}>
              Skip
            </button>
            {imp.sources && imp.sources.length > 0 &&
              primary(
                "Import",
                () => {
                  setImp((s) => ({ ...s, phase: "running" }));
                  send({ type: "import.run", index: imp.source, items: [...imp.items], profile: props.profile });
                },
                false,
                imp.items.size === 0,
              )}
          </>
        );
      break;
    case "ready":
      actions = primary("Start Browsing", finish, true);
      break;
  }

  const view = useMemo(() => {
    switch (step) {
      case "welcome":
        return <Welcome />;
      case "tour":
        return <Tour />;
      case "terms":
        return <Terms agreed={agreed} setAgreed={setAgreed} open={props.open} />;
      case "importing":
        return (
          <Importing
            state={imp}
            pick={(i) => {
              const s = sources.current.find((x) => x.index === i);
              setImp((old) => ({ ...old, source: i, items: new Set(s?.items ?? []) }));
            }}
            toggle={(item) =>
              setImp((old) => {
                const items = new Set(old.items);
                if (items.has(item)) items.delete(item);
                else items.add(item);
                return { ...old, items };
              })
            }
          />
        );
      case "ready":
        return <Ready isDefault={isDefault} makeDefault={() => send({ type: "browser.makeDefault" })} imported={imported} />;
    }
  }, [step, agreed, imp, isDefault, imported, props.open, send]);

  return (
    <div className="ob-scrim">
      <div ref={ref} className="ob-window" role="dialog" aria-label="Welcome to Melon">
        <Backdrop step={index} />
        <header className="ob-header">
          <span className={step === "welcome" ? "ob-brand hidden" : "ob-brand"}>
            <img src="appicon.png" alt="" />
            Melon
          </span>
          <span className="ob-dots" aria-label={`Step ${index + 1} of ${STEPS.length}`}>
            {STEPS.map((_, i) => (
              <span key={i} className={i === index ? "on" : i < index ? "past" : undefined} />
            ))}
          </span>
          <span className="ob-count">
            {index + 1} / {STEPS.length}
          </span>
        </header>
        <div className="ob-body">
          <div key={step} className={forward ? "ob-slide forward" : "ob-slide back"}>
            {view}
          </div>
        </div>
        <footer className="ob-footer">
          {index > 0 && step !== "ready" && (
            <button className="ob-back" onClick={() => go(index - 1)} disabled={imp.phase === "running"}>
              <Arrow dir="left" />
              Back
            </button>
          )}
          <span className="ob-spacer" />
          {actions}
        </footer>
      </div>
    </div>
  );
});
