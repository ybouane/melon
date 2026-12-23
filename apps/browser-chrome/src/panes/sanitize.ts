/**
 * HTML and SVG that Melon didn't write (a README, an agent's reply, a diagram), made safe to show inside a tool page.
 *
 * A tool page's origin is `melon://<tool>`, so more than script matters: a link to `//terminal/?command=…` there means
 * `melon://terminal/?command=…`, and a form can post to the Core. Forms, image maps and page styles go, and the only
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

let instance: ReturnType<typeof DOMPurify> | null = null;
/** Our own DOMPurify, made on first use (the module also loads where there is no page). */
function purify(): ReturnType<typeof DOMPurify> {
  if (!instance) {
    instance = DOMPurify(window);
    instance.addHook("afterSanitizeAttributes", guardLink);
  }
  return instance;
}

const FORBID_TAGS = ["form", "map", "area", "select", "textarea", "dialog"];
const FORBID_ATTR = ["action", "formaction", "form", "usemap", "ping"];

/** Rendered Markdown (or highlighted code). No `style` at all: it could draw over the tool's own controls. */
export function sanitizeHtml(html: string, extra: Config = {}): string {
  return purify().sanitize(html, {
    ...extra,
    FORBID_TAGS: [...FORBID_TAGS, "style"],
    FORBID_ATTR: [...FORBID_ATTR, "style"],
  }) as string;
}

/** A drawn diagram: SVG with its own styles, which mermaid scopes to the diagram's id. */
export function sanitizeDiagram(svg: string): string {
  return purify().sanitize(svg, {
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
  const body = purify().sanitize(text, {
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
