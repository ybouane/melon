import type { Command, Event, Host } from "@melon/bridge";
import { forwardRef, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AccountSignInForm, useCloudStatus, type CloudStatus } from "./Account.js";
import { Icon, type IconName } from "./icons.js";
import { ImportPanel, useImport, type ImportModel } from "./ImportPanel.js";
import { track, useTelemetry, type TelemetryState } from "./telemetry.js";
import { onLinux } from "./os";
import { t as tr } from "@melon/i18n";
import { rich } from "./rich.js";

/**
 * The first-run guide, as on macOS (Onboarding.swift): a 920×640 light glass card in melon.surf's look — Instrument
 * Serif titles, Inter text, the dithered glows behind — that walks through what Melon is, the terms, bringing things
 * over from another browser, and the default-browser choice.
 */

const KEY = "melon.onboarded";

declare global {
  interface Window {
    /** The --melon-* launch flags, as the shell last received them (App.tsx). */
    melonLaunch?: readonly string[];
  }
}

/** The step `--melon-onboarding-step <step>` asks for, if any. */
function launchStep(args: readonly string[] | undefined): Step | null {
  const i = args?.indexOf("--melon-onboarding-step") ?? -1;
  const asked = i >= 0 ? (args?.[i + 1] as Step | undefined) : undefined;
  return asked && ALL_STEPS.includes(asked) ? asked : null;
}

export const needsOnboarding = () => localStorage.getItem(KEY) === null || location.hash === "#onboarding";

type Step = "welcome" | "tour" | "terms" | "privacy" | "importing" | "account" | "ready";
const ALL_STEPS: Step[] = ["welcome", "tour", "terms", "privacy", "importing", "account", "ready"];
/** How long a step takes to slide out (the spring(0.5, 0.86) settles in about 0.7 s). */
const SLIDE_MS = 701;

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
  <svg width={13} height={13} viewBox="0 0 16 16" aria-hidden="true" className={dir === "up-right" ? undefined : "dir-icon"}>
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
        <h1 className="rise" style={{ animationDelay: "150ms" }}>{rich("Welcome to {melon}", { melon: <em>Melon</em> })}
        </h1>
        <p className="rise" style={{ animationDelay: "250ms" }}>{tr("The browser built around your projects, on real Chromium.")}</p>
      </div>
      <div className="ob-chips rise" style={{ animationDelay: "350ms" }}>
        {(
          [
            ["square.stack.3d.up.fill", tr("Spaces")],
            ["terminal.fill", tr("Tools")],
            ["sparkles", tr("Agents")],
            ["rectangle.split.2x1.fill", tr("Split view")],
          ] as const
        ).map(([icon, title]) => (
          <span key={title} className="ob-chip">
            <Glyph name={icon} size={12} color={RIND} />
            {title}
          </span>
        ))}
      </div>
      <div className="ob-spacer" />
      <small className="ob-note rise" style={{ animationDelay: "450ms" }}>{tr("Setup takes about a minute.")}</small>
    </div>
  );
}

function Tile({ icon, tint, size, glow }: { icon: GlyphName; tint: string; size: number; glow?: boolean }) {
  return (
    <span className={glow ? "ob-tile glow" : "ob-tile"} style={{ width: size, height: size, borderRadius: size * 0.28, color: tint, ["--tint" as string]: tint }}>
      <Glyph name={icon} size={size * 0.46} />
    </span>
  );
}

const FEATURES: [GlyphName, string, string, string][] = [
  ["square.stack.3d.up.fill", FLESH, tr("Spaces"), tr("Every project gets its own Space: tabs, color, background and profile, a swipe apart.")],
  ["terminal.fill", RIND, tr("Tools beside your tabs"), tr("Terminal, editor, git and files open as tabs, right in the project's folder, local or over SSH.")],
  ["sparkles", CREAM, tr("Agents that know your project"), tr("Claude and Codex work in the Space's folder, with every change shown as it happens.")],
  ["rectangle.split.2x1.fill", RIND_LIGHT, tr("Split view, your way"), tr("Put pages and tools side by side in any grid. Melon remembers each layout.")],
];

function Tour() {
  return (
    <div className="ob-step">
      <Title title={tr("Everything in its place")} subtitle={tr("Melon keeps each project's pages and tools together, so switching work is one click.")} />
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
      <Title title={tr("Before we begin")} subtitle={tr("Melon is free and open source. A few things to know about your data.")} />
      <div className="ob-card ob-points rise" style={{ animationDelay: "120ms" }}>
        {point("internaldrive.fill", tr("Your browsing stays here"), onLinux ? tr("History, tabs, passwords and cookies are kept on this device, encrypted for your user account.") : tr("History, tabs, passwords and cookies are kept on this device, encrypted for your Windows account."))}
        {point("hand.raised.fill", tr("You choose what's shared"), tr("Melon checks melon.surf for updates and announcements. Statistics and crash reports are off unless you turn them on."))}
      </div>
      <div className="ob-agree rise" style={{ animationDelay: "200ms" }}>
        <label>
          <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />{tr("I agree to the Terms of Service and the Privacy Policy")}</label>
        <div className="ob-links">
          <button onClick={() => open("https://melon.surf/terms")}>{tr("Terms of Service")}{" "}<Arrow dir="up-right" />
          </button>
          <button onClick={() => open("https://melon.surf/privacy")}>{tr("Privacy Policy")}{" "}<Arrow dir="up-right" />
          </button>
        </div>
      </div>
    </div>
  );
}

/** "Help make Melon better" (PrivacyStep): the two opt-ins, both off until turned on. */
function Privacy({ state, set }: { state: TelemetryState | null; set(patch: Partial<Pick<TelemetryState, "enabled" | "autoSend">>): void }) {
  const choice = (icon: GlyphName, tint: string, title: string, text: string, never: string | null, on: boolean, change: (on: boolean) => void, delay: number) => (
    <div className={on ? "ob-card ob-choice on rise" : "ob-card ob-choice rise"} style={{ animationDelay: `${delay}ms`, ["--tint" as string]: tint }}>
      <Tile icon={icon} tint={tint} size={40} glow={on} />
      <div className="ob-choicetext">
        <b>{title}</b>
        <span>{text}</span>
        {never && (
          <span className="ob-never">
            <Glyph name="eye.slash" size={14} color={RIND_LIGHT} />
            {never}
          </span>
        )}
      </div>
      <button className={on ? "ob-switch on" : "ob-switch"} role="switch" aria-checked={on} aria-label={title} onClick={() => change(!on)}>
        <i />
      </button>
    </div>
  );
  return (
    <div className="ob-step ob-privacy">
      <Title title={tr("Help make Melon better")} subtitle={tr("Both are off unless you turn them on, and you can change them anytime in Settings ▸ Privacy.")} />
      <div className="ob-choices">
        {state?.available &&
          choice(
            "chart.bar.xaxis",
            RIND_LIGHT,
            tr("Share anonymous usage statistics"),
            tr("Which features are used, which settings change, how many things were imported, and the app and system versions. Tied to a random id, not your account."),
            tr("Never the pages you visit, what you search, your tabs, files or passwords."),
            state.enabled,
            (on) => set({ enabled: on }),
            120,
          )}
        {state?.available &&
          choice(
            "ladybug.fill",
            CREAM,
            tr("Send crash reports automatically"),
            tr("When Melon crashes, a report says what crashed, in which part of Melon, and your Melon and system versions."),
            null,
            state.autoSend,
            (on) => set({ autoSend: on }),
            200,
          )}
      </div>
    </div>
  );
}

function Importing({ model }: { model: ImportModel }) {
  const done = model.phase === "done";
  const none = model.phase === "choosing" && model.browsers.length === 0;
  return (
    <div className="ob-step">
      <Title
        title={done ? tr("Welcome home") : tr("Bring your things over")}
        subtitle={
          done ? tr("Your tabs, history and the rest are in Melon now.") : none ? tr("Melon didn't find another browser on this computer. You can import later from Settings.") : tr("Melon found these browsers. Choose one and what to bring; it all stays on this device.")
        }
      />
      <div className="ob-importscroll rise" style={{ animationDelay: "120ms" }}>
        <div className="ob-card ob-importcard">
          <ImportPanel model={model} look="light" onGlass />
        </div>
      </div>
    </div>
  );
}

type Device = "laptop" | "desktop" | "notebook";
const DEVICES: Device[] = ["laptop", "desktop", "notebook"];

/** A rounded rectangle path (x, y, width, height, radius). */
const box = (x: number, y: number, w: number, h: number, r: number) =>
  `M${x + r} ${y}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}h${-(w - 2 * r)}a${r} ${r} 0 0 1 ${-r} ${-r}v${-(h - 2 * r)}a${r} ${r} 0 0 1 ${r} ${-r}z`;

/**
 * The three computers around the sync arrows (AccountStep), our own drawings in points at the size the guide shows
 * them: a solid frame and a tinted screen the backdrop shows through, as the Mac's symbols read there.
 */
function DeviceGlyph({ kind }: { kind: Device }) {
  const [w, h] = kind === "desktop" ? [34, 29] : [40, 24];
  let frame: string;
  let screen: string;
  let solid = "";
  if (kind === "desktop") {
    screen = box(2.4, 2.4, 29.2, 15.2, 1);
    frame = box(0, 0, 34, 23, 3) + screen;
    solid = "M13 23h8l.7 3.6h-9.4zM10.4 26.2h13.2a1.4 1.4 0 0 1 0 2.8H10.4a1.4 1.4 0 0 1 0-2.8z";
  } else {
    const t = kind === "laptop" ? 2.4 : 2.1;
    screen = box(5 + t, t, 30 - 2 * t, 21 - t, 1);
    frame = box(5, 0, 30, 21.4, 3) + screen;
    solid = "M1.4 20.6h37.2a1.4 1.4 0 0 1 0 2.8H1.4a1.4 1.4 0 0 1 0-2.8z";
    if (kind === "notebook") solid += "M16.6 1.6h6.8v1.2a.9.9 0 0 1-.9.9h-5a.9.9 0 0 1-.9-.9z";
  }
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
      <path d={screen} fill="currentColor" opacity={0.18} />
      <path d={frame} fill="currentColor" fillRule="evenodd" />
      <path d={solid} fill="currentColor" />
    </svg>
  );
}

/** Signing in to sync (AccountStep): three devices around the sync arrows, which turn once signed in. */
function Account({ host, status, refresh }: { host: Host; status: CloudStatus | null; refresh(): Promise<void> }) {
  const signedIn = !!status?.signedIn;
  return (
    <div className="ob-step ob-account">
      <div className="ob-devices" aria-hidden="true">
        {DEVICES.map((d, i) => (
          <span key={d} className="ob-device" style={{ ["--x" as string]: `${(i - 1) * 64}px`, ["--y" as string]: `${i === 1 ? -8 : 6}px`, animationDelay: `${i * 80}ms` }}>
            <DeviceGlyph kind={d} />
          </span>
        ))}
        <span className={signedIn ? "ob-syncarrows turned" : "ob-syncarrows"}>
          <Icon name="arrow.triangle.2.circlepath" size={17} weight="bold" />
        </span>
      </div>
      <Title
        title={signedIn ? tr("You're signed in") : tr("Your Spaces, everywhere")}
        subtitle={
          signedIn ? tr("Spaces and tabs now sync with your other devices.") : tr("Sign in to keep Spaces, folders, pinned and open tabs in sync across your devices. No password: we email you a code.")
        }
      />
      <div className="rise" style={{ animationDelay: "150ms" }}>
        {signedIn ? (
          <div key="in" className="ob-card ob-signedin">
            <Glyph name="checkmark.circle.fill" size={22} color={RIND} />
            <b>{status?.email}</b>
          </div>
        ) : (
          status && (
            <div key="out" className="ob-card ob-signin">
              <AccountSignInForm host={host} status={status} refresh={refresh} light />
            </div>
          )
        )}
      </div>
      <div className="ob-spacer" />
    </div>
  );
}

function Ready({ isDefault, makeDefault, imported, synced }: { isDefault: boolean; makeDefault(): void; imported: string | null; synced: boolean }) {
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
        title={tr("You're all set")}
        subtitle={[imported && tr("Your things from {imported} are here.", { imported }), synced && tr("Sync is on."), tr("Right-click a Space in the sidebar to give it a name, color and folder.")]
          .filter(Boolean)
          .join(" ")}
      />
      <div className="rise" style={{ animationDelay: "250ms" }}>
        {isDefault ? (
          <span className="ob-card ob-pill">
            <Glyph name="checkmark.circle.fill" size={15} color={RIND_LIGHT} />{tr("Melon is your default browser")}</span>
        ) : (
          <button className="ob-card ob-pill button" onClick={makeDefault}>
            <Glyph name="link" size={15} />{tr("Make Melon my default browser")}</button>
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
  const { send, listen } = props;
  const host = useMemo(() => ({ send, listen }) as unknown as Host, [send, listen]);
  const { status, refresh } = useCloudStatus(host);
  const telemetry = useTelemetry(host);
  // The account step only when this build has Melon Cloud (CloudAccount.available); the privacy step only when
  // statistics or crash reports can go somewhere (Telemetry.available || Diagnostics.canSend: the same official build).
  const steps = useMemo(
    () => ALL_STEPS.filter((s) => (s !== "account" || status?.configured) && (s !== "privacy" || telemetry.state?.available)),
    [status?.configured, telemetry.state?.available],
  );
  const [step, setStep] = useState<Step>(() => launchStep(window.melonLaunch) ?? launchStep(["--melon-onboarding-step", new URLSearchParams(location.search).get("onboarding-step") ?? ""]) ?? "welcome");
  // --melon-onboarding-step <step> (the macOS test hook) while the guide is already open.
  useEffect(() => {
    const launch = (e: globalThis.Event) => {
      const asked = launchStep((e as CustomEvent<readonly string[]>).detail);
      if (asked) setStep(asked);
    };
    window.addEventListener("melon:launch", launch);
    return () => window.removeEventListener("melon:launch", launch);
  }, []);
  const [forward, setForward] = useState(true);
  /** The step sliding out while the next slides in (the asymmetric transition: both move at once). */
  const [leaving, setLeaving] = useState<{ step: Step; forward: boolean; n: number } | null>(null);
  const [closing, setClosing] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const [isDefault, setIsDefault] = useState(false);
  const importer = useImport(host, props.profile, "onboarding");
  const index = Math.max(0, steps.indexOf(step));
  const leaveTimer = useRef<number | undefined>(undefined);

  useEffect(
    () =>
      listen((event) => {
        if (event.type === "browser.default") setIsDefault(event.isDefault);
      }),
    [listen],
  );
  useEffect(() => {
    send({ type: "browser.default" });
    // Back from Windows' default-apps settings: look again.
    const again = () => send({ type: "browser.default" });
    window.addEventListener("focus", again);
    return () => window.removeEventListener("focus", again);
  }, [send]);

  const go = (to: number) => {
    const next = steps[to];
    if (!next || next === step) return;
    const fwd = to > index;
    setForward(fwd);
    setLeaving({ step, forward: fwd, n: Date.now() });
    window.clearTimeout(leaveTimer.current);
    leaveTimer.current = window.setTimeout(() => setLeaving(null), SLIDE_MS);
    setStep(next);
    if (fwd) track("onboarding_step", { step: next });
  };
  const finish = () => {
    if (closing) return;
    localStorage.setItem(KEY, "1");
    // The guide's window fades out (0.35 s) before the browser window comes back.
    setClosing(true);
    window.setTimeout(props.finish, 350);
  };
  const next = () => (index + 1 < steps.length ? go(index + 1) : finish());
  const imported = importer.phase === "done" ? (importer.browser?.name ?? null) : null;

  let actions: ReactNode;
  const primary = (title: string, run: () => void, arrow = false, disabled = false) => (
    <button key={title} className="ob-solid" onClick={run} disabled={disabled} autoFocus>
      {title}
      {arrow && <Arrow />}
    </button>
  );
  const secondary = (title: string, run: () => void) => (
    <button key={title} className="ob-ghost" onClick={run}>
      {title}
    </button>
  );
  switch (step) {
    case "welcome":
      actions = primary(tr("Get Started"), next, true);
      break;
    case "tour":
    case "privacy":
      actions = primary(tr("Continue"), next);
      break;
    case "terms":
      actions = primary(tr("Agree and Continue"), next, false, !agreed);
      break;
    case "importing":
      actions =
        importer.phase === "done" ? (
          primary(tr("Continue"), next)
        ) : importer.phase === "running" ? (
          primary(tr("Importing…"), () => {}, false, true)
        ) : (
          <>
            {secondary(tr("Skip"), () => {
              track("onboarding_import_skipped");
              next();
            })}
            {importer.browsers.length > 0 && primary(tr("Import"), importer.run, false, !importer.canImport)}
          </>
        );
      break;
    case "account":
      actions = status?.signedIn ? primary(tr("Continue"), next) : secondary(tr("Continue without syncing"), next);
      break;
    case "ready":
      actions = primary(tr("Start Browsing"), finish, true);
      break;
  }

  const render = (s: Step) => {
    switch (s) {
      case "welcome":
        return <Welcome />;
      case "tour":
        return <Tour />;
      case "terms":
        return <Terms agreed={agreed} setAgreed={setAgreed} open={props.open} />;
      case "privacy":
        return <Privacy state={telemetry.state} set={telemetry.set} />;
      case "importing":
        return <Importing model={importer} />;
      case "account":
        return <Account host={host} status={status} refresh={refresh} />;
      case "ready":
        return <Ready isDefault={isDefault} makeDefault={() => send({ type: "browser.makeDefault" })} imported={imported} synced={!!status?.signedIn} />;
    }
  };
  // The step that left keeps what it showed while it slides out.
  const outgoing = useMemo(() => (leaving ? render(leaving.step) : null), [leaving?.n]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className={closing ? "ob-scrim closing" : "ob-scrim"}>
      <div ref={ref} className="ob-window" role="dialog" aria-label={tr("Welcome to Melon")}>
        <Backdrop step={index} />
        <header className="ob-header">
          <span className={step === "welcome" ? "ob-brand hidden" : "ob-brand"}>
            <img src="appicon.png" alt="" />
            Melon
          </span>
          <span className="ob-dots" aria-label={tr("Step {value} of {count}", { value: index + 1, count: steps.length })}>
            {steps.map((_, i) => (
              <span key={i} className={i === index ? "on" : i < index ? "past" : undefined} />
            ))}
          </span>
          <span className="ob-count">
            {index + 1} / {steps.length}
          </span>
        </header>
        <div className="ob-body">
          {leaving && (
            <div key={`out-${leaving.n}`} className={leaving.forward ? "ob-slide out forward" : "ob-slide out back"} aria-hidden="true">
              {outgoing}
            </div>
          )}
          <div key={step} className={forward ? "ob-slide forward" : "ob-slide back"}>
            {render(step)}
          </div>
        </div>
        <footer className="ob-footer">
          {index > 0 && step !== "ready" && (
            <button className="ob-back" onClick={() => go(index - 1)} disabled={importer.phase === "running"}>
              <Arrow dir="left" />{tr("Back")}</button>
          )}
          <span className="ob-spacer" />
          {actions}
        </footer>
      </div>
    </div>
  );
});
