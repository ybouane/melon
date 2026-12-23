/**
 * HTML and SVG that Melon didn't write (a README, an agent's reply, a diagram), made safe to show inside a tool page.
 *
 * A tool page's origin is `melon://<tool>`, so more than script matters: a link to `//terminal/?command=…` there means
 * `melon://terminal/?command=…`, and a form can post to the Core. Forms, image maps and style sheets go, inline
 * styles keep what can't draw outside the text (`keptStyle`), and the only
 * links the browser itself may follow are web, mail and in-page ones. Any other link (a project file) keeps its address
 * in `data-href`, which only the page's own click handler reads (`linkHref`), so a middle-click can't follow it.
 */
import DOMPurify, { type Config } from "dompurify";

const NATIVE_LINK = /^(?:https?:\/\/|mailto:|#)/i;
/** A link with a scheme that isn't a file's, or `//host`: neither the web, mail, the page nor a project file. */
const FOREIGN = /^(?:[/\\]{2}|(?!file:|[a-z]:[\\/])[a-z][a-z0-9+.-]*:)/i;

/** Leaves a link the browser may follow, or moves its address out of the browser's reach (see the top of the file). */
export function guardLink(el: Element): void {
  el.removeAttribute("data-href"); // ours to set, below
  if (el.nodeName.toLowerCase() !== "a") return;
  // Tabs and newlines inside an address are dropped when it is followed, so they are dropped before it is judged.
  const raw = (el.getAttribute("href") ?? el.getAttribute("xlink:href") ?? "").replace(/[\t\n\r]/g, "").trim();
  el.removeAttribute("xlink:href");
  if (!raw || NATIVE_LINK.test(raw)) {
    if (raw) el.setAttribute("href", raw);
    return;
  }
  if (FOREIGN.test(raw)) {
    el.removeAttribute("href");
    return;
  }
  el.setAttribute("href", "#");
  el.setAttribute("data-href", raw);
}

/** A length that can't pull or push content over its neighbours: never negative, and no more than `px` (or `em`). */
const length =
  (px: number, em: number) =>
  (v: string): boolean => {
    const m = /^(\d+(?:\.\d+)?|\.\d+)(px|pt|em|rem|%)?$/.exec(v);
    if (!m) return v === "auto" || v === "normal";
    const n = Number(m[1]);
    return (
      n === 0 || (m[2] === "%" ? n <= 100 : m[2] === "em" || m[2] === "rem" ? n <= em : m[2] !== undefined && n <= px)
    );
  };
/** A keyword, a color or a list of names: nothing that loads (`url()`) or is worked out later (`var()`, `calc()`). */
const word = (v: string): boolean => /^(?:[\w\s,.#%"'-]+|(?:rgb|hsl)a?\([\d\s,.%/]+\))$/.test(v);

/**
 * What a README's or a reply's own inline styles may set, by longhand property. Left out is what could draw over the
 * tool's own controls around the text (position, transforms, shadows, negative margins, heights and line heights text
 * spills out of), hide text, or load something.
 */
const STYLES: Array<[RegExp, (v: string) => boolean]> = [
  [/^(?:color|background-color|border-(?:top|right|bottom|left)-(?:color|style)|border-collapse)$/, word],
  [
    /^(?:font-(?:family|style|weight|variant-caps)|text-(?:align|transform)|text-decoration-(?:line|style|color))$/,
    word,
  ],
  [
    /^(?:white-space-collapse|text-wrap-mode|list-style-type|(?:justify|align)-(?:content|items)|flex-(?:wrap|direction))$/,
    word,
  ],
  [/^display$/, (v) => /^(?:block|inline|inline-block|flex|inline-flex)$/.test(v)],
  [/^vertical-align$/, (v) => /^[a-z-]+$/.test(v)],
  [/^font-size$/, (v) => length(48, 3)(v) || /^(?:x{0,2}-?(?:small|large)|medium|smaller|larger)$/.test(v)],
  [/^(?:max-|min-)?width$/, length(4000, 250)],
  [/^margin-(?:top|right|bottom|left)$/, length(200, 12)],
  [/^padding-(?:top|right|bottom|left)$/, length(24, 1.5)],
  [/^(?:row|column)-gap$/, length(64, 4)],
  [/^border-(?:top|right|bottom|left)-width$/, (v) => length(8, 0.5)(v) || /^(?:thin|medium|thick)$/.test(v)],
  [/^border-(?:top|bottom)-(?:left|right)-radius$/, length(999, 60)],
];

/** Keeps the part of an element's inline style in STYLES. */
export function keptStyle(el: Element): void {
  if (!el.hasAttribute("style")) return;
  const style = (el as HTMLElement).style as CSSStyleDeclaration | undefined;
  const kept: string[] = [];
  for (const name of style ? Array.from(style) : []) {
    const value = style!.getPropertyValue(name).trim();
    // An image's height only sizes the image.
    const ok =
      name === "height" && el.nodeName === "IMG" ? length(4000, 250) : STYLES.find(([re]) => re.test(name))?.[1];
    if (value && value !== "initial" && ok?.(value)) kept.push(`${name}:${value}`);
  }
  if (kept.length) el.setAttribute("style", kept.join(";"));
  else el.removeAttribute("style");
}

type Purifier = ReturnType<typeof DOMPurify>;
const made: { text?: Purifier; drawing?: Purifier } = {};
/** Our own DOMPurify, made on first use (the module also loads where there is no page): `text` limits inline styles. */
function purify(kind: "text" | "drawing"): Purifier {
  let p = made[kind];
  if (!p) {
    p = made[kind] = DOMPurify(window);
    p.addHook("afterSanitizeAttributes", guardLink);
    if (kind === "text") p.addHook("afterSanitizeAttributes", keptStyle);
  }
  return p;
}

const FORBID_TAGS = ["form", "map", "area", "select", "textarea", "dialog"];
const FORBID_ATTR = ["action", "formaction", "form", "usemap", "ping"];

/** Rendered Markdown (or highlighted code), with the harmless part of its inline styles. */
export function sanitizeHtml(html: string, extra: Config = {}): string {
  return purify("text").sanitize(html, {
    ...extra,
    FORBID_TAGS: [...FORBID_TAGS, "style"],
    FORBID_ATTR,
  }) as string;
}

/** A drawn diagram: SVG with its own styles, which mermaid scopes to the diagram's id. */
export function sanitizeDiagram(svg: string): string {
  return purify("drawing").sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true, html: true },
    ADD_TAGS: ["foreignObject", "style"],
    FORBID_TAGS,
    FORBID_ATTR,
  }) as string;
}

/**
 * An SVG file as an image address. As an image it is only a picture: no script, no links to click and nothing loaded
 * from outside. It is cleaned first so a file written as loosely as HTML allows still draws. `color` is what
 * `currentColor` draws in, as an image doesn't take the page's.
 */
export function svgImageUrl(text: string, color?: string): string | null {
  const body = purify("drawing").sanitize(text, {
    USE_PROFILES: { svg: true, svgFilters: true },
    ADD_TAGS: ["style"],
    RETURN_DOM: true,
  }) as HTMLElement;
  const svg = body.querySelector("svg");
  if (svg && color && !svg.style.color && !svg.hasAttribute("color")) svg.setAttribute("color", color);
  return svg
    ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(svg))}`
    : null;
}

/** Where a sanitized link leads, as it was written. */
export function linkHref(a: Element): string {
  return a.getAttribute("data-href") ?? a.getAttribute("href") ?? "";
}
