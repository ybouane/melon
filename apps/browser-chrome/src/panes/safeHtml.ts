/**
 * HTML and SVG that Melon didn't write (a README, an agent's reply, a diagram), made safe to show in a tool page.
 *
 * Removing scripts is not enough there. The page's origin is `melon://<tool>`, so a link to `//terminal/` leads to
 * another tool; a `<style>` sheet restyles the whole tool, its approval buttons included; a form can post. Style sheets
 * and forms are removed, and the only links the browser itself may follow are web, mail, phone and in-page ones. Any
 * other link (a project file) keeps its address in `data-href`, which only the page's own click handler reads
 * (`linkHref`), so a middle-click can't follow it. Inline styles stay: the containers that show this HTML clip it to
 * their own box (`clip-path`), so it can't be drawn over the tool's controls.
 */
import DOMPurify, { type Config } from "dompurify";

const BROWSER_LINK = /^(?:https?:\/\/|mailto:|tel:|#)/i;
const FORBID_TAGS = ["form", "map", "area", "select", "textarea", "dialog"];
const FORBID_ATTR = ["action", "formaction", "form", "usemap", "ping"];

/** Moves the address of a link the browser must not follow out of its reach. */
export function guardLink(el: Element): void {
  el.removeAttribute("data-href"); // only set here
  if (el.nodeName.toLowerCase() !== "a") return;
  const raw = el.getAttribute("href") ?? el.getAttribute("xlink:href");
  el.removeAttribute("xlink:href");
  if (raw == null) return;
  // Tabs and newlines are dropped from an address when it is followed, so they are dropped before it is judged.
  const href = raw.replace(/[\t\n\r]/g, "").trim();
  if (!href || BROWSER_LINK.test(href)) el.setAttribute("href", href);
  else {
    el.setAttribute("href", "#");
    el.setAttribute("data-href", href);
  }
}

/** Where a sanitized link leads, as it was written. */
export function linkHref(a: Element): string {
  return a.getAttribute("data-href") ?? a.getAttribute("href") ?? "";
}

let instance: ReturnType<typeof DOMPurify> | null = null;
/** Our own DOMPurify, so the link rule applies only here. Made on first use: the module loads without a page too. */
function purify(): ReturnType<typeof DOMPurify> {
  if (!instance) {
    instance = DOMPurify(window);
    instance.addHook("afterSanitizeAttributes", guardLink);
  }
  return instance;
}

/** Rendered Markdown or highlighted code. */
export function sanitizeHtml(html: string, extra: Config = {}): string {
  return purify().sanitize(html, { ...extra, FORBID_TAGS: [...FORBID_TAGS, "style"], FORBID_ATTR }) as string;
}

/** A drawn diagram: SVG with its own style sheet, which mermaid scopes to the diagram's id. */
export function sanitizeDiagram(svg: string): string {
  return purify().sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true, html: true },
    ADD_TAGS: ["foreignObject", "style"],
    FORBID_TAGS,
    FORBID_ATTR,
  }) as string;
}

/**
 * An SVG file as an image address. As an image it is only a picture: its style sheet stays inside it, and it has no
 * script and no links to click. It is cleaned first so that a file written as loosely as HTML allows still draws.
 * `color` is what `currentColor` draws in, as an image doesn't take the page's.
 */
export function svgImageUrl(text: string, color?: string): string | null {
  const body = purify().sanitize(text, {
    USE_PROFILES: { svg: true, svgFilters: true },
    ADD_TAGS: ["style"],
    RETURN_DOM: true,
  }) as HTMLElement;
  const svg = body.querySelector("svg");
  if (!svg) return null;
  if (color && !svg.hasAttribute("color") && !svg.style.color) svg.setAttribute("color", color);
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(svg))}`;
}
