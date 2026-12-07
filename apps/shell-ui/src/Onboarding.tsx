import type { Command, Event, ImportItem, ImportSource } from "@melon/bridge";
import { forwardRef, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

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

// Filled glyphs standing in for the SF Symbols the macOS guide uses, on a 16-unit grid.
const GLYPHS = {
  stack: "M8 1.5 15 5 8 8.5 1 5Z M2.6 7.3 8 10l5.4-2.7L15 8 8 11.5 1 8Z M2.6 10.3 8 13l5.4-2.7L15 11 8 14.5 1 11Z",
  terminal:
    "M3 2.5h10A1.5 1.5 0 0 1 14.5 4v8a1.5 1.5 0 0 1-1.5 1.5H3A1.5 1.5 0 0 1 1.5 12V4A1.5 1.5 0 0 1 3 2.5Zm1.2 3.2-.7.7L5.6 8.5 3.5 10.6l.7.7L7 8.5Zm3.3 4.8v1h4v-1Z",
  sparkles:
    "M7 1.5 8.4 5.6 12.5 7 8.4 8.4 7 12.5 5.6 8.4 1.5 7 5.6 5.6Z M12.5 10.5l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6Z",
  split: "M2.5 2.5h4.8v11H2.5A1 1 0 0 1 1.5 12.5V3.5a1 1 0 0 1 1-1Zm6.2 0h4.8a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H8.7Z",
  drive:
    "M3.6 3.5h8.8l2.1 5v3a1.5 1.5 0 0 1-1.5 1.5H3A1.5 1.5 0 0 1 1.5 11.5v-3Zm-.1 6.3v1.4h1.2V9.8Zm2 0v1.4h1.2V9.8Zm2 0v1.4h1.2V9.8Zm2 0v1.4h1.2V9.8Z",
  sync: "M8 2.5a5.5 5.5 0 0 1 5 3.2V3.5h1.2v4.4H9.8V6.7h2.2A4.3 4.3 0 0 0 3.7 7.4l-1.2-.2A5.5 5.5 0 0 1 8 2.5Zm-6.2 5.6h4.4v1.2H4a4.3 4.3 0 0 0 8.3-.7l1.2.2A5.5 5.5 0 0 1 3 10.3v2.2H1.8Z",
  hand: "M5.2 3a.9.9 0 0 1 1.8 0v4h.5V2a.9.9 0 0 1 1.8 0v5h.5V3a.9.9 0 0 1 1.8 0v4.6h.4V5.2a.9.9 0 0 1 1.8 0V10a5 5 0 0 1-5 5h-.4a4.6 4.6 0 0 1-3.8-2L2.3 9.6a.95.95 0 0 1 1.5-1.2L5.2 10Z",
  check: "M8 1a7 7 0 1 1 0 14A7 7 0 0 1 8 1Zm3.1 4.4L7 9.5 4.9 7.4l-.9.9 3 3 5-5Z",
  bookmark: "M4 1.5h8a1 1 0 0 1 1 1v12L8 11.3 3 14.5v-12a1 1 0 0 1 1-1Z",
  clock: "M8 1a7 7 0 1 1 0 14A7 7 0 0 1 8 1Zm-.6 3v4.6l3.4 2 .6-1-2.8-1.7V4Z",
  key: "M10.5 1.5a4 4 0 1 1-1.6 7.7L7.6 10.5H6v1.6H4.4v1.6l-.8.8H1.5v-2.1l5.3-5.3a4 4 0 0 1 3.7-5.6Zm1 2a1 1 0 1 0 0 2 1 1 0 0 0 0-2Z",
  search: "M7 1.5a5.5 5.5 0 0 1 4.4 8.8l3.4 3.4-1 1-3.4-3.4A5.5 5.5 0 1 1 7 1.5Zm0 1.6a3.9 3.9 0 1 0 0 7.8 3.9 3.9 0 0 0 0-7.8Z",
  form: "M3 2h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Zm1.5 3v1.3h7V5Zm0 3v1.3h7V8Zm0 3v1.3h4V11Z",
  globe:
    "M8 1a7 7 0 1 1 0 14A7 7 0 0 1 8 1Zm-1.1 1.3A5.8 5.8 0 0 0 2.3 7.3h2.4c.1-1.9.8-3.7 2.2-5Zm2.2 0c1.4 1.3 2.1 3.1 2.2 5h2.4a5.8 5.8 0 0 0-4.6-5ZM8 2.6C6.8 3.8 6 5.4 5.9 7.3h4.2C10 5.4 9.2 3.8 8 2.6ZM2.3 8.7a5.8 5.8 0 0 0 4.6 5c-1.4-1.3-2.1-3.1-2.2-5Zm3.6 0c.1 1.9.9 3.5 2.1 4.7 1.2-1.2 2-2.8 2.1-4.7Zm5.4 0c-.1 1.9-.8 3.7-2.2 5a5.8 5.8 0 0 0 4.6-5Z",
  link: "M6.6 9.4 9.4 6.6M7.2 4.4l1-1a2.8 2.8 0 0 1 4 4l-1 1M8.8 11.6l-1 1a2.8 2.8 0 0 1-4-4l1-1",
} as const;
type GlyphName = keyof typeof GLYPHS;

function Glyph({ name, size = 16, color }: { name: GlyphName; size?: number; color?: string }) {
  const stroke = name === "link";
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" style={{ color, flex: "none" }}>
      <path
        d={GLYPHS[name]}
        fill={stroke ? "none" : "currentColor"}
        fillRule="evenodd"
        stroke={stroke ? "currentColor" : "none"}
        strokeWidth={1.6}
        strokeLinecap="round"
      />
    </svg>
  );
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
            ["stack", "Spaces"],
            ["terminal", "Tools"],
            ["sparkles", "Agents"],
            ["split", "Split view"],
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
  ["stack", FLESH, "Spaces", "Every project gets its own Space: tabs, color, background and profile, a swipe apart."],
  ["terminal", RIND, "Tools beside your tabs", "Terminal, editor, git and files open as tabs, right in the project's folder, local or over SSH."],
  ["sparkles", CREAM, "Agents that know your project", "Claude and Codex work in the Space's folder, with every change shown as it happens."],
  ["split", RIND_LIGHT, "Split view, your way", "Put pages and tools side by side in any grid. Melon remembers each layout."],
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
        {point("drive", "Your browsing stays here", "History, tabs, passwords and cookies are kept on this device, encrypted for your Windows account.")}
        {point("sync", "Sync only if you sign in", "Signing in keeps Spaces and tabs in sync across your devices. You can use Melon without an account.")}
        {point("hand", "You choose what's shared", "Melon checks melon.surf for updates and announcements. Statistics and crash reports are off unless you turn them on.")}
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
  favorites: { icon: "bookmark", title: "Bookmarks", text: "Into your bookmarks, with all of their folders." },
  history: { icon: "clock", title: "History", text: "So the address bar suggests the sites you visit." },
  passwords: { icon: "key", title: "Passwords", text: "Saved sign-ins, kept encrypted on this device." },
  search: { icon: "search", title: "Search engines", text: "The search engines you added to it." },
  autofill: { icon: "form", title: "Autofill", text: "Addresses and the entries you typed into forms." },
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
                    <Glyph name="check" size={18} />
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
                    <Glyph name="check" size={22} />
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
            <Glyph name="check" size={15} color={RIND_LIGHT} />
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
