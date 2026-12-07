#!/usr/bin/env node
// Generates the platform files from design/tokens.json (the macOS values are the source of truth):
//   apps/shell-ui/src/tokens.css              CSS custom properties --m-<group>-<name> (Windows/Linux shell)
//   macos/Sources/Melon/UI/DesignTokens.swift  the same constants as a Swift enum
//
//   node tooling/design/tokens.mjs                write both files
//   node tooling/design/tokens.mjs --check        exit 1 if either file is stale (CI / pre-commit)
//   node tooling/design/tokens.mjs --verify-mac   check every `mac` pointer still shows the token's value on that line
//
// No dependencies. Output is deterministic, so --check is a plain byte comparison.

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SRC = join(root, "design/tokens.json");
const CSS_OUT = join(root, "apps/shell-ui/src/tokens.css");
const SWIFT_OUT = join(root, "macos/Sources/Melon/UI/DesignTokens.swift");

const tokens = JSON.parse(readFileSync(SRC, "utf8"));

// ---------------------------------------------------------------- helpers

const num = (v) => {
  // Shortest exact decimal (JS already gives 0.095, 12.5, …); trims float noise from arithmetic.
  const r = Math.round(v * 1e6) / 1e6;
  return Object.is(r, -0) ? "0" : String(r);
};
const camel = (s) => s.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());
const swiftName = (s) => {
  const c = camel(s);
  const reserved = new Set(["default", "switch", "repeat", "static", "private", "public", "in", "is", "as"]);
  return reserved.has(c) ? `\`${c}\`` : c;
};

/** sRGB components 0…1 for a color value. */
function rgb01(c) {
  if (c.hex) {
    const v = parseInt(c.hex.slice(1), 16);
    return [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255];
  }
  return c.rgb;
}
function cssColor(c) {
  const a = c.alpha ?? 1;
  if (c.hex && a === 1) return c.hex.toLowerCase();
  const [r, g, b] = c.hex ? rgb01(c).map((x) => Math.round(x * 255)) : c.rgb.map((x) => num(x * 255));
  return a === 1 ? `rgb(${r} ${g} ${b})` : `rgb(${r} ${g} ${b} / ${num(a * 100)}%)`;
}

const CURVES = {
  easeOut: [0, 0, 0.58, 1],
  easeIn: [0.42, 0, 1, 1],
  easeInOut: [0.42, 0, 0.58, 1],
  linear: [0, 0, 1, 1],
};
const WEIGHTS = { ultraLight: 200, light: 300, regular: 400, medium: 500, semibold: 600, bold: 700 };

/**
 * A SwiftUI `.spring(response:dampingFraction:)` (mass 1, stiffness (2π/response)², damping 4π·ζ/response, from rest)
 * sampled into a CSS `linear()` easing. Duration = settling time: the first moment the envelope of the remaining motion
 * stays under 0.1% of the travel, which is when SwiftUI considers the animation done.
 */
function springCurve(response, zeta) {
  const w0 = (2 * Math.PI) / response;
  let x;
  if (zeta < 1) {
    const wd = w0 * Math.sqrt(1 - zeta * zeta);
    x = (t) => 1 - Math.exp(-zeta * w0 * t) * (Math.cos(wd * t) + ((zeta * w0) / wd) * Math.sin(wd * t));
  } else {
    x = (t) => 1 - Math.exp(-w0 * t) * (1 + w0 * t);
  }
  const eps = 0.001;
  let settle;
  if (zeta < 1) settle = Math.log(1 / (eps * Math.sqrt(1 - zeta * zeta))) / (zeta * w0);
  else { settle = 0; while (Math.abs(1 - x(settle)) > eps) settle += 0.001; }
  const n = 40;
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const p = i / n;
    const y = i === n ? 1 : x(p * settle);
    pts.push(Number(y.toFixed(4)));
  }
  return { duration: Math.round(settle * 1000), easing: `linear(${pts.map((p) => num(p)).join(", ")})` };
}

// ---------------------------------------------------------------- CSS

function genCSS() {
  const base = [], light = [], hc = [], hcLight = [];
  const v = (group, name) => `--m-${group}-${name}`;

  for (const [name, t] of Object.entries(tokens.color)) {
    const k = v("color", name);
    if (t.value) {
      base.push(`${k}: ${cssColor(t.value)};`);
      if (t.valueHC) hc.push(`${k}: ${cssColor(t.valueHC)};`);
    } else {
      base.push(`${k}: ${cssColor(t.dark)};`);
      light.push(`${k}: ${cssColor(t.light)};`);
      if (t.darkHC) hc.push(`${k}: ${cssColor(t.darkHC)};`);
      if (t.lightHC) hcLight.push(`${k}: ${cssColor(t.lightHC)};`);
    }
  }
  for (const [name, t] of Object.entries(tokens.metric)) {
    base.push(`${v("metric", name)}: ${num(t.value)}${t.unit === "pt" ? "px" : ""};`);
  }
  for (const [name, t] of Object.entries(tokens.radius)) base.push(`${v("radius", name)}: ${num(t.value)}px;`);
  for (const [name, t] of Object.entries(tokens.font)) {
    const k = v("font", name);
    if (t.family) base.push(`${k}-family: ${t.family.includes(" ") ? `"${t.family}"` : t.family}, var(--m-font-system);`);
    if (t.size != null) base.push(`${k}-size: ${num(t.size)}px;`);
    base.push(`${k}-weight: ${WEIGHTS[t.weight]};`);
    if (t.tracking != null) base.push(`${k}-tracking: ${num(t.tracking)}px;`);
    if (t.trackingEm != null) base.push(`${k}-tracking: ${num(t.trackingEm)}em;`);
  }
  for (const [name, t] of Object.entries(tokens.shadow)) {
    // SwiftUI / CALayer shadow radius r is a Gaussian of σ ≈ r, while a CSS blur-radius b is σ = b/2: so b = 2r.
    base.push(`${v("shadow", name)}: ${num(t.x)}px ${num(t.y)}px ${num(t.radius * 2)}px ${cssColor(t.color)};`);
  }
  for (const [name, t] of Object.entries(tokens.motion)) {
    const k = v("motion", name);
    if (t.type === "spring") {
      const s = springCurve(t.response, t.dampingFraction);
      base.push(`${k}-duration: ${s.duration}ms;`);
      base.push(`${k}-easing: ${s.easing};`);
    } else {
      const p = t.type === "bezier" ? t.points : CURVES[t.curve];
      base.push(`${k}-duration: ${Math.round(t.duration * 1000)}ms;`);
      base.push(`${k}-easing: ${t.curve === "linear" ? "linear" : `cubic-bezier(${p.map(num).join(", ")})`};`);
    }
  }

  const block = (sel, lines) => `${sel} {\n${lines.map((l) => "  " + l).join("\n")}\n}\n`;
  const lightSel = ".shell.light,\n[data-m-tone=\"light\"]";
  let out = `/* GENERATED by tooling/design/tokens.mjs from design/tokens.json. Do not edit; run \`node tooling/design/tokens.mjs\`.
 * macOS is the source of truth. Units: pt → px 1:1. Dark tone is the default; \`.shell.light\` or [data-m-tone="light"]
 * switches the tone-dependent colors; prefers-contrast: more applies the Increase Contrast values.
 * Springs are SwiftUI .spring(response:dampingFraction:) sampled into linear() over their settling time.
 * Shadows: CSS blur = 2 × the Mac's shadow radius. Reduce Motion: wrap transitions in
 * @media (prefers-reduced-motion: no-preference) — the Mac drops all of these animations under Reduce Motion. */\n\n`;
  out += block(":root", ['--m-font-system: system-ui, -apple-system, "Segoe UI Variable", "Segoe UI", sans-serif;', ...base]);
  out += "\n" + block(lightSel, light);
  out += "\n@media (prefers-contrast: more) {\n" + block(":root", hc).replace(/^/gm, "  ").replace(/^  $/gm, "");
  out += "\n" + block(lightSel, hcLight).replace(/^/gm, "  ").replace(/^  $/gm, "") + "}\n";
  return out.replace(/\n+$/, "\n");
}

// ---------------------------------------------------------------- Swift

function genSwift() {
  const L = [];
  const rgba = (c) => {
    const [r, g, b] = rgb01(c);
    if (c.hex) return `RGBA(hex: 0x${c.hex.slice(1).toUpperCase()}${c.alpha != null ? `, alpha: ${num(c.alpha)}` : ""})`;
    return `RGBA(red: ${num(r)}, green: ${num(g)}, blue: ${num(b)}${c.alpha != null ? `, alpha: ${num(c.alpha)}` : ""})`;
  };
  const doc = (t) => `/// ${t.note ? t.note + " — " : ""}\`${t.mac}\``;

  L.push(`// GENERATED by tooling/design/tokens.mjs from design/tokens.json. Do not edit; run \`node tooling/design/tokens.mjs\`.`);
  L.push(`// The same constants the Windows/Linux shell reads from tokens.css. macOS values are the source of truth; adopting`);
  L.push(`// these in the Swift views is a separate step (nothing references this file yet).`);
  L.push(``);
  L.push(`import CoreGraphics`);
  L.push(`import SwiftUI`);
  L.push(``);
  L.push(`enum DesignTokens {`);
  L.push(`    /// An sRGB color.`);
  L.push(`    struct RGBA: Equatable {`);
  L.push(`        let red: Double, green: Double, blue: Double, alpha: Double`);
  L.push(`        init(red: Double, green: Double, blue: Double, alpha: Double = 1) {`);
  L.push(`            self.red = red; self.green = green; self.blue = blue; self.alpha = alpha`);
  L.push(`        }`);
  L.push(`        init(hex: UInt32, alpha: Double = 1) {`);
  L.push(`            self.init(red: Double((hex >> 16) & 0xFF) / 255, green: Double((hex >> 8) & 0xFF) / 255,`);
  L.push(`                      blue: Double(hex & 0xFF) / 255, alpha: alpha)`);
  L.push(`        }`);
  L.push(`        var color: SwiftUI.Color { SwiftUI.Color(.sRGB, red: red, green: green, blue: blue, opacity: alpha) }`);
  L.push(`    }`);
  L.push(`    /// A color that follows the window's background tone, with optional Increase Contrast versions.`);
  L.push(`    struct ToneColor: Equatable {`);
  L.push(`        let dark: RGBA, light: RGBA`);
  L.push(`        var darkHC: RGBA? = nil, lightHC: RGBA? = nil`);
  L.push(`        func resolve(light isLight: Bool, increaseContrast: Bool = false) -> RGBA {`);
  L.push(`            isLight ? (increaseContrast ? lightHC ?? light : light) : (increaseContrast ? darkHC ?? dark : dark)`);
  L.push(`        }`);
  L.push(`    }`);
  L.push(`    /// A fixed color with an optional Increase Contrast version.`);
  L.push(`    struct ContrastColor: Equatable {`);
  L.push(`        let value: RGBA, increased: RGBA`);
  L.push(`        func resolve(increaseContrast: Bool) -> RGBA { increaseContrast ? increased : value }`);
  L.push(`    }`);
  L.push(`    struct FontToken: Equatable {`);
  L.push(`        let size: CGFloat?, weight: SwiftUI.Font.Weight, tracking: CGFloat?, trackingEm: CGFloat?, family: String?`);
  L.push(`    }`);
  L.push(`    struct ShadowToken: Equatable {`);
  L.push(`        let color: RGBA, radius: CGFloat, x: CGFloat, y: CGFloat`);
  L.push(`    }`);
  L.push(`    enum Curve: Equatable { case easeOut, easeIn, easeInOut, linear, bezier(Double, Double, Double, Double) }`);
  L.push(`    enum MotionToken: Equatable {`);
  L.push(`        case ease(Curve, duration: Double)`);
  L.push(`        case spring(response: Double, dampingFraction: Double)`);
  L.push(`        var animation: SwiftUI.Animation {`);
  L.push(`            switch self {`);
  L.push(`            case .spring(let r, let d): return .spring(response: r, dampingFraction: d)`);
  L.push(`            case .ease(let c, let t):`);
  L.push(`                switch c {`);
  L.push(`                case .easeOut: return .easeOut(duration: t)`);
  L.push(`                case .easeIn: return .easeIn(duration: t)`);
  L.push(`                case .easeInOut: return .easeInOut(duration: t)`);
  L.push(`                case .linear: return .linear(duration: t)`);
  L.push(`                case .bezier(let a, let b, let c, let d): return .timingCurve(a, b, c, d, duration: t)`);
  L.push(`                }`);
  L.push(`            }`);
  L.push(`        }`);
  L.push(`    }`);

  L.push(``, `    enum Colors {`);
  for (const [name, t] of Object.entries(tokens.color)) {
    L.push(`        ${doc(t)}`);
    if (t.value && t.valueHC) L.push(`        static let ${swiftName(name)} = ContrastColor(value: ${rgba(t.value)}, increased: ${rgba(t.valueHC)})`);
    else if (t.value) L.push(`        static let ${swiftName(name)} = ${rgba(t.value)}`);
    else {
      const extra = (t.darkHC ? `, darkHC: ${rgba(t.darkHC)}` : "") + (t.lightHC ? `, lightHC: ${rgba(t.lightHC)}` : "");
      L.push(`        static let ${swiftName(name)} = ToneColor(dark: ${rgba(t.dark)}, light: ${rgba(t.light)}${extra})`);
    }
  }
  L.push(`    }`);

  L.push(``, `    enum Metrics {`);
  for (const [name, t] of Object.entries(tokens.metric)) {
    L.push(`        ${doc(t)}`);
    const type = t.unit === "count" ? "Int" : t.unit === "ratio" ? "Double" : "CGFloat";
    L.push(`        static let ${swiftName(name)}: ${type} = ${num(t.value)}`);
  }
  L.push(`    }`);

  L.push(``, `    enum Radii {`);
  for (const [name, t] of Object.entries(tokens.radius)) {
    L.push(`        ${doc(t)}`);
    L.push(`        static let ${swiftName(name)}: CGFloat = ${num(t.value)}`);
  }
  L.push(`    }`);

  L.push(``, `    enum Fonts {`);
  for (const [name, t] of Object.entries(tokens.font)) {
    L.push(`        ${doc(t)}`);
    const o = (x) => (x == null ? "nil" : num(x));
    L.push(`        static let ${swiftName(name)} = FontToken(size: ${o(t.size)}, weight: .${t.weight}, tracking: ${o(t.tracking)}, trackingEm: ${o(t.trackingEm)}, family: ${t.family ? JSON.stringify(t.family) : "nil"})`);
  }
  L.push(`    }`);

  L.push(``, `    enum Shadows {`);
  for (const [name, t] of Object.entries(tokens.shadow)) {
    L.push(`        ${doc(t)}`);
    L.push(`        static let ${swiftName(name)} = ShadowToken(color: ${rgba(t.color)}, radius: ${num(t.radius)}, x: ${num(t.x)}, y: ${num(t.y)})`);
  }
  L.push(`    }`);

  L.push(``, `    enum Motions {`);
  for (const [name, t] of Object.entries(tokens.motion)) {
    L.push(`        ${doc(t)}`);
    let e;
    if (t.type === "spring") e = `.spring(response: ${num(t.response)}, dampingFraction: ${num(t.dampingFraction)})`;
    else if (t.type === "bezier") e = `.ease(.bezier(${t.points.map(num).join(", ")}), duration: ${num(t.duration)})`;
    else e = `.ease(.${t.curve}, duration: ${num(t.duration)})`;
    L.push(`        static let ${swiftName(name)}: MotionToken = ${e}`);
  }
  L.push(`    }`);
  L.push(`}`);
  return L.join("\n") + "\n";
}

// ---------------------------------------------------------------- verify the Mac pointers

function verifyMac() {
  const problems = [];
  const cache = new Map();
  const lines = (f) => {
    if (!cache.has(f)) cache.set(f, existsSync(join(root, f)) ? readFileSync(join(root, f), "utf8").split("\n") : null);
    return cache.get(f);
  };
  const want = (group, t) => {
    if (t.derived) return [];
    if (t.macLiteral) return t.macLiteral.map((l) => ({ literal: l }));
    if (t.color?.macLiteral) return t.color.macLiteral.map((l) => ({ literal: l }));
    const out = [];
    const color = (c) => {
      if (!c) return;
      if (c.hex && !/^#(000000|FFFFFF)$/i.test(c.hex)) out.push(c.hex.slice(1));
      if (c.alpha != null) out.push(num(c.alpha));
      if (c.rgb) out.push(...c.rgb.map(num));
    };
    if (group === "color") [t.value, t.valueHC, t.dark, t.light, t.darkHC, t.lightHC].forEach(color);
    else if (group === "metric" || group === "radius") out.push(num(t.value));
    else if (group === "font") { if (t.size != null) out.push(num(t.size)); }
    else if (group === "shadow") { color(t.color); out.push(num(t.radius)); }
    else if (group === "motion") out.push(num(t.type === "spring" ? t.response : t.duration));
    return out;
  };
  for (const group of ["color", "metric", "radius", "font", "shadow", "motion"]) {
    for (const [name, t] of Object.entries(tokens[group])) {
      const m = /^(.+):(\d+)(?:-(\d+))?$/.exec(t.mac ?? "");
      if (!m) { problems.push(`${group}.${name}: bad mac pointer ${t.mac}`); continue; }
      const src = lines(m[1]);
      if (!src) { problems.push(`${group}.${name}: missing file ${m[1]}`); continue; }
      const text = src.slice(Number(m[2]) - 1, Number(m[3] ?? m[2])).join("\n").toUpperCase();
      const norm = (s) => s.replace(/(\d)\.0+\b/g, "$1");
      const hay = norm(text) + "\n" + text;
      const missing = want(group, t).filter((w) => {
        if (typeof w === "object") return !text.includes(w.literal.toUpperCase());
        const W = w.toUpperCase();
        return !new RegExp(`(?<![0-9])(?<![0-9]\\.)${W.replace(".", "\\.")}0*(?![0-9])`).test(hay);
      });
      if (missing.length) problems.push(`${group}.${name}: ${t.mac} does not show ${missing.map((w) => w.literal ?? w).join(", ")}`);
    }
  }
  return problems;
}

// ---------------------------------------------------------------- main

const args = new Set(process.argv.slice(2));
const outputs = [[CSS_OUT, genCSS()], [SWIFT_OUT, genSwift()]];

if (args.has("--verify-mac")) {
  const p = verifyMac();
  if (p.length) { console.error(p.join("\n")); console.error(`\n${p.length} pointer(s) no longer match the Swift source.`); process.exit(1); }
  console.log("All mac pointers match the Swift source.");
} else if (args.has("--check")) {
  const stale = outputs.filter(([f, s]) => !existsSync(f) || readFileSync(f, "utf8") !== s).map(([f]) => f.slice(root.length + 1));
  if (stale.length) { console.error(`Stale design tokens: ${stale.join(", ")}\nRun: node tooling/design/tokens.mjs`); process.exit(1); }
  console.log("Design tokens are up to date.");
} else {
  for (const [f, s] of outputs) writeFileSync(f, s);
  const counts = ["color", "metric", "radius", "font", "shadow", "motion"].map((g) => `${g} ${Object.keys(tokens[g]).length}`);
  console.log(`Wrote ${outputs.map(([f]) => f.slice(root.length + 1)).join(", ")} (${counts.join(", ")})`);
}
