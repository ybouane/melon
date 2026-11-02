/**
 * Melon's Monaco theme, built from the design tokens so the editor surface IS the tool surface and the cursor and
 * selection wear the Space's accent. Monaco wants plain hex, so each token is resolved through a probe element and
 * converted. Only the syntax palette is written out here: it stays the same in every Space so code keeps reading
 * the same, and it's deliberately low-chroma.
 */
import type * as Monaco from "monaco-editor";
import { parseCssColor, toMonacoHex } from "./editorModel.js";

export const MELON_THEME = "melon";

const SYNTAX = {
  dark: {
    keyword: "b9a7e0",
    string: "a3c99a",
    number: "d8b48a",
    type: "8fc0d4",
    tag: "8fb6dc",
    attr: "d8b48a",
    regexp: "d49a9a",
  },
  light: {
    keyword: "7a4fa8",
    string: "3d7a4e",
    number: "96600f",
    type: "1e6b85",
    tag: "2b5f96",
    attr: "96600f",
    regexp: "a64b4b",
  },
};

function tokenReader(): { color: (expr: string, fallback: string) => string; done: () => void } {
  const probe = document.createElement("span");
  probe.style.display = "none";
  document.body.append(probe);
  return {
    color(expr, fallback) {
      probe.style.color = "";
      probe.style.color = expr;
      const parsed = parseCssColor(getComputedStyle(probe).color);
      return parsed ? toMonacoHex(parsed) : fallback;
    },
    done: () => probe.remove(),
  };
}

export function buildMelonTheme(): Monaco.editor.IStandaloneThemeData {
  const dark = document.documentElement.dataset.theme !== "light";
  const syntax = dark ? SYNTAX.dark : SYNTAX.light;
  const read = tokenReader();
  const base = dark ? "#1a1b1e" : "#f6f6f7";
  const ink = dark ? "#e6e7ea" : "#1c1d21";
  const tok = (name: string) => read.color(`var(--${name})`, ink);
  const mix = (name: string, pct: number) =>
    read.color(`color-mix(in srgb, var(--${name}) ${pct}%, transparent)`, `${ink}20`);

  const bg = read.color("var(--bg)", base);
  const text = tok("text");
  const muted = tok("text-muted");
  const faint = tok("text-faint");
  const raised = read.color("var(--bg-raised)", base);
  const sunken = read.color("var(--bg-sunken)", base);
  const border = tok("border");
  const accent = tok("accent");
  const accentText = tok("accent-text");
  const danger = tok("danger");
  const warning = tok("warning");
  const success = tok("success");
  const clear = "#00000000";
  const solid = (hex: string) => hex.slice(1, 7); // token rules take rrggbb with no alpha

  const colors: Record<string, string> = {
    // Surface
    "editor.background": bg,
    "editor.foreground": text,
    "editorGutter.background": bg,
    "minimap.background": bg,
    focusBorder: mix("accent", 48),
    foreground: text,
    "widget.shadow": mix("text", 6),
    // Cursor and selection carry the Space accent
    "editorCursor.foreground": accent,
    "editor.selectionBackground": mix("accent", 30),
    "editor.inactiveSelectionBackground": mix("accent", 15),
    "editor.selectionHighlightBackground": mix("accent", 13),
    "editor.wordHighlightBackground": mix("text", 8),
    "editor.wordHighlightStrongBackground": mix("text", 12),
    "editorBracketMatch.background": mix("accent", 18),
    "editorBracketMatch.border": clear,
    "editor.findMatchBackground": mix("warning", 42),
    "editor.findMatchHighlightBackground": mix("warning", 20),
    // Quiet furniture
    "editor.lineHighlightBackground": mix("text", 4),
    "editor.lineHighlightBorder": clear,
    "editorLineNumber.foreground": faint,
    "editorLineNumber.activeForeground": muted,
    "editorIndentGuide.background": mix("text", 7),
    "editorIndentGuide.background1": mix("text", 7),
    "editorIndentGuide.activeBackground": mix("text", 16),
    "editorIndentGuide.activeBackground1": mix("text", 16),
    "editorWhitespace.foreground": mix("text", 16),
    "editorRuler.foreground": mix("text", 8),
    "scrollbar.shadow": clear,
    "scrollbarSlider.background": mix("text", 14),
    "scrollbarSlider.hoverBackground": mix("text", 26),
    "scrollbarSlider.activeBackground": mix("text", 34),
    "editorOverviewRuler.border": clear,
    // Diagnostics
    "editorError.foreground": danger,
    "editorWarning.foreground": warning,
    "editorInfo.foreground": accentText,
    "editorHint.foreground": faint,
    "diffEditor.insertedTextBackground": mix("success", 14),
    "diffEditor.removedTextBackground": mix("danger", 14),
    "editorGutter.addedBackground": success,
    "editorGutter.modifiedBackground": warning,
    "editorGutter.deletedBackground": danger,
    // Widgets: suggestions, hovers, find, go to line, context menu
    "editorWidget.background": raised,
    "editorWidget.foreground": text,
    "editorWidget.border": border,
    "editorSuggestWidget.background": raised,
    "editorSuggestWidget.foreground": text,
    "editorSuggestWidget.border": border,
    "editorSuggestWidget.selectedBackground": mix("accent", 22),
    "editorSuggestWidget.highlightForeground": accentText,
    "editorHoverWidget.background": raised,
    "editorHoverWidget.foreground": text,
    "editorHoverWidget.border": border,
    "quickInput.background": raised,
    "quickInput.foreground": text,
    "quickInputList.focusBackground": mix("accent", 22),
    "input.background": sunken,
    "input.foreground": text,
    "input.border": border,
    "input.placeholderForeground": faint,
    "list.hoverBackground": mix("text", 7),
    "list.activeSelectionBackground": mix("accent", 22),
    "list.activeSelectionForeground": text,
    "list.focusBackground": mix("accent", 22),
    "list.focusForeground": text,
    "list.highlightForeground": accentText,
    "menu.background": raised,
    "menu.foreground": text,
    "menu.border": border,
    "menu.selectionBackground": mix("accent", 22),
    "menu.selectionForeground": text,
    "menu.separatorBackground": border,
  };
  read.done();

  const c = (token: string, foreground: string, fontStyle?: string) => ({
    token,
    foreground,
    ...(fontStyle ? { fontStyle } : {}),
  });
  return {
    base: dark ? "vs-dark" : "vs",
    inherit: true,
    rules: [
      c("", solid(text)),
      c("comment", solid(faint), "italic"),
      c("comment.doc", solid(faint), "italic"),
      c("keyword", syntax.keyword),
      c("keyword.flow", syntax.keyword),
      c("storage", syntax.keyword),
      c("string", syntax.string),
      c("string.escape", syntax.regexp),
      c("regexp", syntax.regexp),
      c("number", syntax.number),
      c("constant", syntax.number),
      c("type", syntax.type),
      c("type.identifier", syntax.type),
      c("class", syntax.type),
      c("namespace", syntax.type),
      c("identifier", solid(text)),
      c("variable", solid(text)),
      c("delimiter", solid(muted)),
      c("operator", solid(muted)),
      c("tag", syntax.tag),
      c("metatag", syntax.tag),
      c("attribute.name", syntax.attr),
      c("attribute.value", syntax.string),
      c("key", syntax.tag),
      c("string.key.json", syntax.tag),
      c("string.value.json", syntax.string),
      c("emphasis", solid(text), "italic"),
      c("strong", solid(text), "bold"),
      c("markup.heading", syntax.tag, "bold"),
    ],
    colors,
  };
}

let lastSignature = "";

/** Define and apply the theme from the current tokens. Safe to call repeatedly; a no-op if nothing changed. */
export function applyMelonTheme(monaco: typeof Monaco): void {
  const theme = buildMelonTheme();
  const signature = JSON.stringify(theme);
  if (signature === lastSignature) return;
  lastSignature = signature;
  monaco.editor.defineTheme(MELON_THEME, theme);
  monaco.editor.setTheme(MELON_THEME);
}

/** Rebuild on a theme switch or when `--accent` changes. SinglePane sets the accent on <html> only once the Space
 *  list arrives, usually after Monaco has mounted, so the attribute has to be watched as well as the event. */
export function watchMelonTheme(monaco: typeof Monaco): () => void {
  let frame = 0;
  const schedule = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => applyMelonTheme(monaco));
  };
  window.addEventListener("melon-theme", schedule);
  const mo = new MutationObserver(schedule);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ["style", "data-theme"] });
  return () => {
    cancelAnimationFrame(frame);
    window.removeEventListener("melon-theme", schedule);
    mo.disconnect();
  };
}
