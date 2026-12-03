/**
 * Shared UI for the Screenshot + Video studios: the persisted-style hook, the top annotation bar, the inspector
 * sections (Background, Frame, Text, Watermark, Export) and the CSS. Both editors render the same pieces so they
 * look and behave as one product; only the media-specific parts (crop, timeline, camera) live in each pane.
 *
 * Inspector rule (owner): few visible controls with good defaults; secondary ones sit behind a "More" disclosure,
 * and each background category only shows the adjustments that mean something for it.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Icon, Segmented, Slider } from "@melon/ui";
import { Ico } from "./filesIcons.js";
import { FontPicker, EDITOR_FONTS } from "./editorControls.js";
import { invalidatePlates } from "./editorCompose.js";
import {
  BG_CATEGORIES,
  bgPreset,
  bgThumb,
  normHex,
  presetsIn,
  type BgCategory,
  type BgSpec,
} from "./studioBackgrounds.js";
import {
  ASPECTS,
  aspectById,
  loadStyle,
  saveStyle,
  type MarkPos,
  type ShadowLevel,
  type StudioStyle,
  type TextAlign,
  type TextInk,
  type TextPos,
} from "./studioStyle.js";

// ── Hooks ───────────────────────────────────────────────────────────────────────────────────────────

/** The remembered style: loaded once, saved (debounced) whenever it changes. */
export function useStudioStyle(): [StudioStyle, (patch: Partial<StudioStyle>) => void] {
  const [style, setStyle] = useState<StudioStyle>(loadStyle);
  const update = useCallback((patch: Partial<StudioStyle>) => setStyle((s) => ({ ...s, ...patch })), []);
  useEffect(() => {
    const t = window.setTimeout(() => saveStyle(style), 250);
    return () => window.clearTimeout(t);
  }, [style]);
  return [style, update];
}

/** Canvas can only draw a LOADED font: load the faces the studios use, then drop cached plates and repaint. */
export function useFontsReady(onReady: () => void): void {
  useEffect(() => {
    let alive = true;
    const done = () => {
      if (!alive) return;
      invalidatePlates();
      onReady();
    };
    const want = EDITOR_FONTS.flatMap((f) => [`400 24px "${f}"`, `700 24px "${f}"`]).concat(`600 24px "Inter"`);
    void Promise.all(
      want.map((s) => (document.fonts ? document.fonts.load(s).catch(() => {}) : Promise.resolve())),
    ).then(done);
    document.fonts?.ready.then(done);
    return () => {
      alive = false;
    };
  }, [onReady]);
}

/** Transient confirmation ("Copied", "Saved …"). */
export function useToast(): [ToastMsg | null, (text: string, kind?: ToastMsg["kind"]) => void] {
  const [toast, setToast] = useState<ToastMsg | null>(null);
  const timer = useRef(0);
  const show = useCallback((text: string, kind: ToastMsg["kind"] = "ok") => {
    window.clearTimeout(timer.current);
    setToast({ text, kind, id: Date.now() });
    timer.current = window.setTimeout(() => setToast(null), kind === "error" ? 3200 : 2000);
  }, []);
  return [toast, show];
}
export interface ToastMsg {
  text: string;
  kind: "ok" | "error" | "info";
  id: number;
}
export function Toast({ toast }: { toast: ToastMsg | null }): ReactNode {
  if (!toast) return null;
  return (
    <div key={toast.id} className={`sx-toast sx-toast--${toast.kind}`} role="status">
      <span className="sx-toast__icon">
        <Ico name={toast.kind === "error" ? "warning" : "check"} size={14} />
      </span>
      {toast.text}
    </div>
  );
}

/** Close a popover on Escape / outside click. */
function useDismiss(open: boolean, close: () => void, ref: React.RefObject<HTMLElement | null>): void {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onDown, true);
    };
  }, [open, close, ref]);
}

// ── Top bar ─────────────────────────────────────────────────────────────────────────────────────────

export const ANN_COLORS = ["#ff3b30", "#ff9500", "#ffd60a", "#34c759", "#0a84ff", "#5e5ce6", "#ffffff", "#1c1c1e"];

export interface ToolDef<T extends string> {
  id: T;
  icon: string;
  label: string;
  key?: string;
}

export function StudioBar<T extends string>(props: {
  tools: ToolDef<T>[];
  tool: T;
  onTool: (t: T) => void;
  color: string;
  width: number;
  onColor: (c: string) => void;
  onWidth: (w: number) => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  disabled?: boolean;
  children?: ReactNode; // right-side actions
}): ReactNode {
  return (
    <div className="sx-bar" aria-disabled={props.disabled || undefined}>
      <div className="sx-tools" role="toolbar" aria-label="Annotation tools">
        {props.tools.map((t) => (
          <button
            key={t.id}
            className={`sx-tool${props.tool === t.id ? " is-on" : ""}`}
            title={t.key ? `${t.label} (${t.key})` : t.label}
            aria-label={t.label}
            aria-pressed={props.tool === t.id}
            disabled={props.disabled}
            onClick={() => props.onTool(t.id)}
          >
            <Icon name={t.icon} size={16} />
          </button>
        ))}
      </div>
      <InkPicker
        color={props.color}
        width={props.width}
        onColor={props.onColor}
        onWidth={props.onWidth}
        disabled={props.disabled}
      />
      <div className="sx-bar__sep" />
      <button
        className="sx-iconbtn"
        title="Undo (⌘Z)"
        aria-label="Undo"
        disabled={props.disabled || !props.canUndo}
        onClick={props.onUndo}
      >
        <Icon name="undo" size={16} />
      </button>
      <button
        className="sx-iconbtn"
        title="Redo (⇧⌘Z)"
        aria-label="Redo"
        disabled={props.disabled || !props.canRedo}
        onClick={props.onRedo}
      >
        <Icon name="redo" size={16} />
      </button>
      <div className="sx-bar__spacer" />
      {props.children}
    </div>
  );
}

/** Colour + stroke size in one compact popover (keeps the bar short enough for a 900px peek window). */
function InkPicker(props: {
  color: string;
  width: number;
  onColor: (c: string) => void;
  onWidth: (w: number) => void;
  disabled?: boolean;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, close, ref);
  return (
    <div className="sx-ink" ref={ref}>
      <button
        className={`sx-ink__btn${open ? " is-open" : ""}`}
        title="Colour and size"
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={props.disabled}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="sx-ink__dot" style={{ background: props.color }} />
        <Ico name="chevronDown" size={12} />
      </button>
      {open && (
        <div className="mln-pop sx-ink__pop" role="dialog" aria-label="Colour and size">
          <div className="sx-ink__swatches">
            {ANN_COLORS.map((c) => (
              <button
                key={c}
                className={`sx-ink__sw${c === props.color ? " is-on" : ""}`}
                style={{ background: c }}
                aria-label={c}
                onClick={() => props.onColor(c)}
              />
            ))}
          </div>
          <div className="sx-ink__size">
            <span className="sx-ink__preview">
              <span style={{ width: 4 + props.width * 1.6, height: 4 + props.width * 1.6, background: props.color }} />
            </span>
            <Slider value={props.width} min={1} max={20} onChange={props.onWidth} />
          </div>
        </div>
      )}
    </div>
  );
}

// ── Inspector building blocks ───────────────────────────────────────────────────────────────────────

export function Section(props: { title: string; children: ReactNode; more?: ReactNode; aside?: ReactNode }): ReactNode {
  const [open, setOpen] = useState(false);
  return (
    <section className="sx-sec">
      <header className="sx-sec__head">
        <h3>{props.title}</h3>
        {props.aside}
      </header>
      {props.children}
      {props.more && (
        <>
          <button
            className={`sx-more${open ? " is-open" : ""}`}
            aria-expanded={open}
            onClick={() => setOpen((o) => !o)}
          >
            <Ico name="chevronDown" size={12} />
            {open ? "Fewer options" : "More options"}
          </button>
          {open && <div className="sx-sec__more">{props.more}</div>}
        </>
      )}
    </section>
  );
}

export function Row(props: { label: string; children: ReactNode; value?: string; stacked?: boolean }): ReactNode {
  return (
    <div className={`sx-row${props.stacked ? " sx-row--stacked" : ""}`}>
      <span className="sx-row__label">{props.label}</span>
      <div className="sx-row__ctl">{props.children}</div>
      {props.value != null && <span className="sx-row__val">{props.value}</span>}
    </div>
  );
}

function SliderRow(props: {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (v: number) => void;
  fmt?: (v: number) => string;
  hue?: boolean;
}): ReactNode {
  return (
    <Row label={props.label} value={props.fmt ? props.fmt(props.value) : String(Math.round(props.value))}>
      <div className={props.hue ? "sx-hue" : undefined}>
        <Slider value={props.value} min={props.min} max={props.max} onChange={props.onChange} />
      </div>
    </Row>
  );
}

// ── Background ──────────────────────────────────────────────────────────────────────────────────────

function BgSwatch(props: { spec: BgSpec; on: boolean; name: string; onClick: () => void }): ReactNode {
  const ref = useRef<HTMLCanvasElement>(null);
  const transparent = bgPreset(props.spec.id).kind === "transparent";
  const { id, hue, grain, soften, custom } = props.spec;
  useLayoutEffect(() => {
    const cv = ref.current;
    if (!cv || transparent) return;
    const dpr = window.devicePixelRatio || 1;
    const w = cv.clientWidth || 56,
      h = cv.clientHeight || 38;
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(h * dpr);
    const ctx = cv.getContext("2d");
    const src = bgThumb({ id, hue, grain, soften, custom });
    if (!ctx || !src.canvas) return;
    ctx.imageSmoothingEnabled = !src.pixelated || src.canvas.width > cv.width;
    // Cover-fit the 3:2 thumbnail source.
    const s = Math.max(cv.width / src.canvas.width, cv.height / src.canvas.height);
    const dw = src.canvas.width * s,
      dh = src.canvas.height * s;
    ctx.drawImage(src.canvas, (cv.width - dw) / 2, (cv.height - dh) / 2, dw, dh);
  }, [id, hue, grain, soften, custom, transparent]);
  return (
    <button
      className={`sx-bgsw${props.on ? " is-on" : ""}${transparent ? " is-clear" : ""}`}
      title={props.name}
      aria-label={props.name}
      aria-pressed={props.on}
      onClick={props.onClick}
    >
      {!transparent && <canvas ref={ref} />}
    </button>
  );
}

export function BackgroundSection(props: { spec: BgSpec; onChange: (s: BgSpec) => void }): ReactNode {
  const { spec, onChange } = props;
  const cur = bgPreset(spec.id);
  const [cat, setCat] = useState<BgCategory>(cur.category);
  const set = (patch: Partial<BgSpec>) => onChange({ ...spec, ...patch });
  const pick = (id: string) => {
    if (id === spec.id) return;
    // A hue shift belongs to the palette it was made for: a new preset starts from its own colours.
    onChange({ ...spec, id, hue: 0 });
  };
  const presets = presetsIn(cat);
  const inCat = cur.category === cat;
  const k = cur.kind;
  const smooth = k === "waves" || k === "mesh" || k === "sunset";

  // Per-category controls: what's visible vs tucked behind "More".
  const hue = (
    <SliderRow
      label="Hue"
      value={spec.hue}
      min={-180}
      max={180}
      onChange={(v) => set({ hue: v })}
      fmt={(v) => `${Math.round(v)}°`}
      hue
    />
  );
  const grain = <SliderRow label="Grain" value={spec.grain} min={0} max={100} onChange={(v) => set({ grain: v })} />;
  let visible: ReactNode = null;
  let more: ReactNode = null;
  if (inCat && smooth) {
    visible = hue;
    more = (
      <>
        {grain}
        <SliderRow label="Blur" value={spec.soften} min={0} max={100} onChange={(v) => set({ soften: v })} />
      </>
    );
  } else if (inCat && k === "dither") {
    visible = (
      <>
        {hue}
        <SliderRow label="Scale" value={spec.soften} min={0} max={100} onChange={(v) => set({ soften: v })} />
      </>
    );
    more = grain;
  } else if (inCat && k === "pixel") {
    visible = <SliderRow label="Pixels" value={spec.soften} min={0} max={100} onChange={(v) => set({ soften: v })} />;
    more = (
      <>
        {hue}
        {grain}
      </>
    );
  } else if (inCat && k === "custom") {
    visible = (
      <Row label="Colour">
        <label className="sx-color">
          <input
            type="color"
            value={normHex(spec.custom) ?? "#3b5bdb"}
            onChange={(e) => set({ custom: e.target.value })}
          />
          <span className="sx-color__chip" style={{ background: spec.custom }} />
          <span className="sx-color__hex">{spec.custom.toUpperCase()}</span>
        </label>
      </Row>
    );
    more = grain;
  } else if (inCat && (k === "linear" || k === "solid")) {
    more = (
      <>
        {k === "linear" && hue}
        {grain}
      </>
    );
  }

  return (
    <Section title="Background" more={more}>
      <div className="sx-cats" role="tablist" aria-label="Background style">
        {BG_CATEGORIES.map((c) => (
          <button
            key={c.id}
            role="tab"
            aria-selected={cat === c.id}
            className={`sx-cat${cat === c.id ? " is-on" : ""}${cur.category === c.id ? " has-sel" : ""}`}
            onClick={() => setCat(c.id)}
          >
            {c.label}
          </button>
        ))}
      </div>
      <div className="sx-bggrid">
        {presets.map((pr) => {
          const on = pr.id === spec.id;
          const thumbSpec: BgSpec = on
            ? spec
            : { id: pr.id, hue: 0, grain: spec.grain, soften: spec.soften, custom: spec.custom };
          return <BgSwatch key={pr.id} spec={thumbSpec} name={pr.name} on={on} onClick={() => pick(pr.id)} />;
        })}
      </div>
      {inCat && <div className="sx-caption">{cur.name}</div>}
      {visible && <div className="sx-stack">{visible}</div>}
    </Section>
  );
}

// ── Frame ───────────────────────────────────────────────────────────────────────────────────────────

const SHADOW_OPTS: { value: ShadowLevel; label: string }[] = [
  { value: "none", label: "None" },
  { value: "soft", label: "Soft" },
  { value: "medium", label: "Medium" },
  { value: "strong", label: "Strong" },
];

function RatioGlyph({ ratio }: { ratio: number | null }): ReactNode {
  if (ratio == null)
    return (
      <span className="sx-ratio__glyph sx-ratio__glyph--auto">
        <span />
      </span>
    );
  const max = 16;
  const w = ratio >= 1 ? max : max * ratio;
  const h = ratio >= 1 ? max / ratio : max;
  return (
    <span className="sx-ratio__glyph">
      <span style={{ width: w, height: h }} />
    </span>
  );
}

export function FrameSection(props: {
  style: StudioStyle;
  update: (p: Partial<StudioStyle>) => void;
  /** The media keeps its own corners (window capture): the radius control is replaced by a note. */
  ownCorners?: boolean;
  outputLabel?: string;
}): ReactNode {
  const { style, update } = props;
  const active = aspectById(style.aspect);
  const [group, setGroup] = useState<"ratio" | "social">(active.group);
  return (
    <Section
      title="Frame"
      aside={props.outputLabel ? <span className="sx-sec__aside">{props.outputLabel}</span> : undefined}
    >
      <div className="sx-stack">
        <Segmented
          options={[
            { value: "ratio", label: "Aspect ratio" },
            { value: "social", label: "Social" },
          ]}
          value={group}
          onChange={setGroup}
        />
        {group === "ratio" ? (
          <div className="sx-ratios">
            {ASPECTS.filter((a) => a.group === "ratio").map((a) => (
              <button
                key={a.id}
                className={`sx-ratio${style.aspect === a.id ? " is-on" : ""}`}
                onClick={() => update({ aspect: a.id })}
                aria-pressed={style.aspect === a.id}
              >
                <RatioGlyph ratio={a.ratio} />
                {a.label}
              </button>
            ))}
          </div>
        ) : (
          <div className="sx-socials">
            {ASPECTS.filter((a) => a.group === "social").map((a) => (
              <button
                key={a.id}
                className={`sx-social${style.aspect === a.id ? " is-on" : ""}`}
                onClick={() => update({ aspect: a.id })}
                aria-pressed={style.aspect === a.id}
              >
                <RatioGlyph ratio={a.ratio} />
                <span className="sx-social__txt">
                  <span>{a.label}</span>
                  <small>{a.hint}</small>
                </span>
              </button>
            ))}
          </div>
        )}
        <SliderRow label="Padding" value={style.padding} min={0} max={240} onChange={(v) => update({ padding: v })} />
        {props.ownCorners ? (
          <Row label="Corners">
            <span className="sx-note">Window corners kept</span>
          </Row>
        ) : (
          <SliderRow label="Corners" value={style.radius} min={0} max={60} onChange={(v) => update({ radius: v })} />
        )}
        <Row label="Shadow" stacked>
          <Segmented options={SHADOW_OPTS} value={style.shadow} onChange={(v) => update({ shadow: v })} />
        </Row>
      </div>
    </Section>
  );
}

// ── Text ────────────────────────────────────────────────────────────────────────────────────────────

export function TextSection(props: {
  title: string;
  caption: string;
  setTitle: (v: string) => void;
  setCaption: (v: string) => void;
  style: StudioStyle;
  update: (p: Partial<StudioStyle>) => void;
}): ReactNode {
  const { style, update } = props;
  return (
    <Section
      title="Text"
      more={
        <div className="sx-stack">
          <Row label="Title font">
            <FontPicker value={style.titleFont} onChange={(f) => update({ titleFont: f })} />
          </Row>
          <SliderRow
            label="Title size"
            value={style.titleSize}
            min={16}
            max={140}
            onChange={(v) => update({ titleSize: v })}
          />
          <Row label="Subtitle font">
            <FontPicker value={style.captionFont} onChange={(f) => update({ captionFont: f })} />
          </Row>
          <SliderRow
            label="Subtitle size"
            value={style.captionSize}
            min={10}
            max={80}
            onChange={(v) => update({ captionSize: v })}
          />
          <Row label="Position">
            <Segmented<TextPos>
              options={[
                { value: "top", label: "Above" },
                { value: "bottom", label: "Below" },
              ]}
              value={style.textPos}
              onChange={(v) => update({ textPos: v })}
            />
          </Row>
          <Row label="Align">
            <Segmented<TextAlign>
              options={[
                { value: "center", label: "Centre" },
                { value: "left", label: "Left" },
              ]}
              value={style.textAlign}
              onChange={(v) => update({ textAlign: v })}
            />
          </Row>
          <Row label="Colour">
            <Segmented<TextInk>
              options={[
                { value: "auto", label: "Auto" },
                { value: "light", label: "Light" },
                { value: "dark", label: "Dark" },
              ]}
              value={style.textInk}
              onChange={(v) => update({ textInk: v })}
            />
          </Row>
        </div>
      }
    >
      <div className="sx-stack">
        <input
          className="mln-input sx-input-title"
          value={props.title}
          placeholder="Title"
          onChange={(e) => props.setTitle(e.target.value)}
        />
        <textarea
          className="mln-input sx-input-sub"
          rows={1}
          value={props.caption}
          placeholder="Subtitle"
          onChange={(e) => props.setCaption(e.target.value)}
        />
        <div className="sx-mark">
          <input
            className="mln-input"
            value={style.watermark}
            placeholder="Watermark, e.g. @handle"
            onChange={(e) => update({ watermark: e.target.value })}
          />
          {style.watermark.trim() !== "" && (
            <Segmented<MarkPos>
              options={[
                { value: "bl", label: "Left" },
                { value: "bc", label: "Centre" },
                { value: "br", label: "Right" },
              ]}
              value={style.markPos}
              onChange={(v) => update({ markPos: v })}
            />
          )}
        </div>
      </div>
    </Section>
  );
}

// ── Export ──────────────────────────────────────────────────────────────────────────────────────────

export function SaveOptions(props: { ask: boolean; onAsk: (v: boolean) => void; children?: ReactNode }): ReactNode {
  return (
    <Section title="Export">
      <div className="sx-stack">
        {props.children}
        <label className="sx-check">
          <input type="checkbox" checked={props.ask} onChange={(e) => props.onAsk(e.target.checked)} />
          <span>
            Ask where to save
            <small>{props.ask ? "A Save dialog opens, starting in Downloads." : "Saves straight to Downloads."}</small>
          </span>
        </label>
      </div>
    </Section>
  );
}

/** The quick "start over" for a style: the raw capture, no frame. */
export function rawStyle(s: StudioStyle): StudioStyle {
  return { ...s, bg: { ...s.bg, id: "standard-none" }, padding: 0, aspect: "auto", watermark: "" };
}

// ── CSS (both editors) ──────────────────────────────────────────────────────────────────────────────

export const STUDIO_CSS = `
.sx-root{--sx-check-a:white;--sx-check-b:color-mix(in srgb,var(--text-faint) 26%,white);position:absolute;inset:0;display:flex;flex-direction:column;background:var(--bg);color:var(--text);font:13px/1.4 var(--font-ui);overflow:hidden}
.sx-root button{font-family:inherit}

/* Top bar */
.sx-bar{display:flex;align-items:center;gap:6px;height:48px;flex:0 0 48px;padding:0 10px 0 12px;background:var(--bg-panel);border-bottom:1px solid var(--border-subtle);min-width:0}
.sx-bar[aria-disabled]{opacity:.55;pointer-events:none}
.sx-bar__sep{width:1px;height:20px;background:var(--border-subtle);margin:0 4px}
.sx-bar__spacer{flex:1;min-width:8px}
.sx-tools{display:flex;gap:2px;padding:3px;background:var(--bg-sunken);border:1px solid var(--border-subtle);border-radius:10px}
.sx-tool,.sx-iconbtn{display:grid;place-items:center;width:30px;height:28px;border:0;border-radius:7px;background:transparent;color:var(--text-muted);cursor:pointer;transition:background var(--dur) var(--ease),color var(--dur) var(--ease),transform var(--dur) var(--ease)}
.sx-iconbtn{width:30px;height:30px;border-radius:8px}
.sx-tool:hover,.sx-iconbtn:hover{background:var(--bg-hover);color:var(--text)}
.sx-tool:active,.sx-iconbtn:active{transform:scale(.94)}
.sx-tool:focus-visible,.sx-iconbtn:focus-visible,.sx-ink__btn:focus-visible{outline:none;box-shadow:var(--ring)}
.sx-tool.is-on{background:var(--bg-raised);color:var(--accent-text);box-shadow:var(--shadow-sm),inset 0 0 0 1px var(--border-subtle)}
.sx-iconbtn:disabled,.sx-tool:disabled{opacity:.38;pointer-events:none}
.sx-ink{position:relative;margin-left:2px}
.sx-ink__btn{display:flex;align-items:center;gap:4px;height:30px;padding:0 6px 0 7px;border:1px solid var(--border-subtle);border-radius:9px;background:var(--bg-raised);color:var(--text-muted);cursor:pointer;transition:border-color var(--dur) var(--ease),background var(--dur) var(--ease)}
.sx-ink__btn:hover,.sx-ink__btn.is-open{border-color:var(--border-strong);color:var(--text)}
.sx-ink__dot{width:16px;height:16px;border-radius:50%;box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--text) 22%,transparent)}
.sx-ink__pop{position:absolute;top:calc(100% + 6px);left:0;z-index:30;width:212px;padding:10px}
.sx-ink__swatches{display:grid;grid-template-columns:repeat(4,1fr);gap:8px}
.sx-ink__sw{height:30px;border-radius:8px;border:0;cursor:pointer;box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--text) 18%,transparent);transition:transform var(--dur) var(--ease),box-shadow var(--dur) var(--ease)}
.sx-ink__sw:hover{transform:scale(1.06)}
.sx-ink__sw.is-on{box-shadow:0 0 0 2px var(--bg-raised),0 0 0 4px var(--accent)}
.sx-ink__sw:focus-visible{outline:none;box-shadow:var(--ring)}
.sx-ink__size{display:flex;align-items:center;gap:10px;margin-top:12px}
.sx-ink__preview{flex:none;width:36px;height:36px;display:grid;place-items:center;border-radius:8px;background:var(--bg-sunken)}
.sx-ink__preview span{border-radius:50%;max-width:32px;max-height:32px}
.sx-act{height:30px;padding:0 12px;gap:6px}

/* Body */
.sx-body{flex:1;display:flex;min-height:0}
.sx-stage{flex:1;min-width:0;position:relative;display:flex;align-items:center;justify-content:center;overflow:hidden;
  background:var(--bg-sunken);
  background-image:radial-gradient(color-mix(in srgb,var(--text) 7%,transparent) 1px,transparent 1.2px);background-size:18px 18px}
.sx-frame{position:relative;flex:none;border-radius:3px;box-shadow:0 1px 2px rgba(0,0,0,.12),0 12px 40px -8px rgba(0,0,0,.35);transition:box-shadow var(--dur) var(--ease)}
/* Transparency is shown as a light checkerboard in both themes (as design tools do): it's what the PNG will sit on
   in most places, and "auto" text ink on a transparent image is dark. */
.sx-frame.is-clear{box-shadow:none;background-color:var(--sx-check-a);
  background-image:linear-gradient(45deg,var(--sx-check-b) 25%,transparent 25%,transparent 75%,var(--sx-check-b) 75%),linear-gradient(45deg,var(--sx-check-b) 25%,transparent 25%,transparent 75%,var(--sx-check-b) 75%);
  background-size:16px 16px;background-position:0 0,8px 8px;outline:1px solid var(--border-subtle)}
.sx-canvas{display:block;border-radius:inherit}
.sx-croprect{position:absolute;border:1.5px dashed var(--on-accent);background:color-mix(in srgb,var(--accent) 16%,transparent);pointer-events:none;border-radius:3px;box-shadow:0 0 0 1px rgba(0,0,0,.35)}
.sx-skel{position:absolute;inset:0;display:grid;place-items:center}
.sx-skel .mln-skeleton{width:min(62%,720px);height:min(56%,420px);border-radius:12px}
.sx-stage .mln-empty{position:absolute;inset:0}

/* Inspector */
.sx-insp{width:clamp(272px,26vw,312px);flex:none;background:var(--bg-panel);border-left:1px solid var(--border-subtle);overflow-y:auto;overscroll-behavior:contain}
.sx-insp[aria-disabled]{opacity:.5;pointer-events:none}
.sx-sec{padding:14px 16px 16px;border-bottom:1px solid var(--border-subtle)}
.sx-sec:last-child{border-bottom:0}
.sx-sec__head{display:flex;align-items:baseline;justify-content:space-between;margin-bottom:10px}
.sx-sec__head h3{margin:0;font:600 13px/1.2 var(--font-ui);color:var(--text);letter-spacing:-.005em}
.sx-sec__aside{font:500 11.5px/1 var(--font-ui);color:var(--text-faint);font-variant-numeric:tabular-nums}
.sx-sec__more{margin-top:10px;display:flex;flex-direction:column;gap:10px}
.sx-more{display:inline-flex;align-items:center;gap:4px;margin-top:10px;padding:4px 6px 4px 4px;border:0;border-radius:6px;background:transparent;color:var(--text-muted);font:500 12px/1 var(--font-ui);cursor:pointer;transition:background var(--dur) var(--ease),color var(--dur) var(--ease)}
.sx-more:hover{background:var(--bg-hover);color:var(--text)}
.sx-more:focus-visible{outline:none;box-shadow:var(--ring)}
.sx-more svg{transition:transform var(--dur) var(--ease);transform:rotate(-90deg)}
.sx-more.is-open svg{transform:none}
.sx-stack{display:flex;flex-direction:column;gap:10px}
.sx-row{display:grid;grid-template-columns:80px 1fr auto;align-items:center;gap:10px;min-height:28px}
.sx-row__label{font-size:12px;color:var(--text-muted);white-space:nowrap}
.sx-row--stacked{grid-template-columns:1fr;gap:7px}
.sx-row__ctl{min-width:0;display:flex}
.sx-row__ctl>*{flex:1;min-width:0}
.sx-insp .mln-segmented{display:flex;width:100%}
.sx-insp .mln-segmented button{flex:1 1 0;min-width:0;padding:0 6px}
.sx-row__val{min-width:30px;text-align:right;font:500 11.5px/1 var(--font-ui);color:var(--text-faint);font-variant-numeric:tabular-nums}
.sx-note{font-size:12px;color:var(--text-faint)}
.sx-caption{margin-top:8px;font-size:12px;color:var(--text-muted)}
.sx-stack:not(:first-child){margin-top:10px}
.sx-hue .mln-slider::-webkit-slider-runnable-track{background:linear-gradient(90deg,hsl(0 80% 60%),hsl(60 80% 55%),hsl(120 60% 50%),hsl(180 70% 50%),hsl(240 70% 62%),hsl(300 70% 60%),hsl(360 80% 60%))!important}

/* Background picker */
.sx-cats{display:grid;grid-template-columns:repeat(3,1fr);gap:2px;padding:3px;background:var(--bg-sunken);border:1px solid var(--border-subtle);border-radius:10px;margin-bottom:10px}
.sx-cat{position:relative;height:26px;border:0;border-radius:7px;background:transparent;color:var(--text-muted);font:600 11.5px/1 var(--font-ui);cursor:pointer;white-space:nowrap;transition:background var(--dur) var(--ease),color var(--dur) var(--ease)}
.sx-cat:hover{color:var(--text)}
.sx-cat.is-on{background:var(--bg-raised);color:var(--text);box-shadow:var(--shadow-sm)}
.sx-cat.has-sel::after{content:"";position:absolute;top:5px;right:6px;width:4px;height:4px;border-radius:50%;background:var(--accent)}
.sx-cat:focus-visible{outline:none;box-shadow:var(--ring)}
.sx-bggrid{display:grid;grid-template-columns:repeat(4,1fr);gap:8px}
.sx-bgsw{position:relative;aspect-ratio:3/2;padding:0;border:0;border-radius:9px;overflow:hidden;cursor:pointer;background:var(--bg-sunken);
  box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--text) 10%,transparent);transition:transform var(--dur) var(--ease),box-shadow var(--dur) var(--ease)}
.sx-bgsw canvas{position:absolute;inset:0;width:100%;height:100%;display:block}
.sx-bgsw::after{content:"";position:absolute;inset:0;border-radius:inherit;box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--text) 10%,transparent);pointer-events:none}
.sx-bgsw:hover{transform:translateY(-1px);box-shadow:var(--shadow-md)}
.sx-bgsw.is-on{box-shadow:0 0 0 2px var(--bg-panel),0 0 0 4px var(--accent)}
.sx-bgsw:focus-visible{outline:none;box-shadow:var(--ring)}
.sx-bgsw.is-clear{background-color:var(--sx-check-a);background-image:linear-gradient(45deg,var(--sx-check-b) 25%,transparent 25%,transparent 75%,var(--sx-check-b) 75%),linear-gradient(45deg,var(--sx-check-b) 25%,transparent 25%,transparent 75%,var(--sx-check-b) 75%);background-size:10px 10px;background-position:0 0,5px 5px}
.sx-color{position:relative;display:flex;align-items:center;gap:8px;height:28px;padding:0 8px 0 4px;border:1px solid var(--border);border-radius:8px;background:var(--bg-raised);cursor:pointer}
.sx-color:hover{border-color:var(--border-strong)}
.sx-color input{position:absolute;inset:0;opacity:0;cursor:pointer}
.sx-color__chip{width:20px;height:20px;border-radius:6px;box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--text) 18%,transparent)}
.sx-color__hex{font:500 12px/1 var(--font-mono);color:var(--text-muted)}

/* Frame */
.sx-ratios{display:grid;grid-template-columns:repeat(4,1fr);gap:6px}
.sx-ratio,.sx-social{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:5px;height:50px;border:1px solid var(--border-subtle);border-radius:9px;background:var(--bg-raised);color:var(--text-muted);font:600 11px/1 var(--font-ui);cursor:pointer;transition:background var(--dur) var(--ease),border-color var(--dur) var(--ease),color var(--dur) var(--ease)}
.sx-ratio:hover,.sx-social:hover{background:var(--bg-hover);color:var(--text)}
.sx-ratio.is-on,.sx-social.is-on{border-color:var(--accent);background:var(--accent-soft);color:var(--text)}
.sx-ratio:focus-visible,.sx-social:focus-visible{outline:none;box-shadow:var(--ring)}
.sx-ratio__glyph{width:18px;height:18px;display:grid;place-items:center}
.sx-ratio__glyph span{display:block;border:1.5px solid currentColor;border-radius:3px}
.sx-ratio__glyph--auto span{width:16px;height:12px;border-style:dashed}
.sx-socials{display:grid;grid-template-columns:1fr 1fr;gap:6px}
.sx-social{flex-direction:row;justify-content:flex-start;gap:8px;height:44px;padding:0 8px;text-align:left}
.sx-social__txt{flex:1;display:flex;flex-direction:column;gap:3px;min-width:0;white-space:nowrap}
.sx-social .sx-ratio__glyph{flex:none}
.sx-social__txt span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:11.5px}
.sx-social small{font:500 10.5px/1 var(--font-ui);color:var(--text-faint);font-variant-numeric:tabular-nums}

/* Text */
.sx-input-title{font-weight:600}
.sx-input-sub{resize:none;min-height:32px;line-height:1.35;padding-top:7px;field-sizing:content;max-height:96px}
.sx-mark{display:flex;flex-direction:column;gap:8px}
.edfont{width:100%}
.edfont-btn{height:28px;padding:0 8px}

/* Export */
.sx-check{display:flex;align-items:flex-start;gap:9px;font-size:12.5px;color:var(--text);cursor:pointer;user-select:none}
.sx-check input{accent-color:var(--accent);width:14px;height:14px;margin:2px 0 0}
.sx-check small{display:block;margin-top:3px;font-size:11.5px;color:var(--text-faint)}

/* Toast */
.sx-toast{position:absolute;left:50%;bottom:22px;transform:translateX(-50%);z-index:60;display:flex;align-items:center;gap:8px;padding:9px 14px 9px 10px;border-radius:12px;
  background:var(--bg-raised);color:var(--text);font:600 12.5px/1 var(--font-ui);box-shadow:0 0 0 .5px var(--border-strong),var(--shadow-lg);animation:sx-rise .18s var(--ease);white-space:nowrap;max-width:80%;overflow:hidden;text-overflow:ellipsis}
.sx-toast__icon{display:grid;place-items:center;width:20px;height:20px;border-radius:50%;background:var(--success);color:var(--on-accent);flex:none}
.sx-toast--error .sx-toast__icon{background:var(--danger)}
.sx-toast--info .sx-toast__icon{background:var(--accent)}
@keyframes sx-rise{from{opacity:0;transform:translate(-50%,8px)}}

@media (max-width:980px){
  .sx-insp{width:268px}
  .sx-sec{padding:12px 14px 14px}
}
`;
