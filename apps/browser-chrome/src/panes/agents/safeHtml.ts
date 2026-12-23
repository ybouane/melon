/**
 * What an agent's reply may put in the page. A reply can be steered by whatever the agent read, and an image address
 * carries data to whoever serves it: nothing remote loads by itself. A remote picture is a button that loads it.
 */
import DOMPurify from "dompurify";

/** Whether `src` would fetch from somewhere else (a relative path is a file the pane reads through the Core). */
export function isRemoteSrc(src: string): boolean {
  try {
    const u = new URL(src, "melon://agents/");
    return !["data:", "blob:", "file:"].includes(u.protocol) && !(u.protocol === "melon:" && u.host === "agents");
  } catch {
    return false;
  }
}

const hostOf = (src: string): string => {
  try {
    return new URL(src, "https://unknown/").host || "another site";
  } catch {
    return "another site";
  }
};

/** Tags and attributes that fetch (or post) by themselves. */
const FETCHING_TAGS = ["style", "form", "textarea", "select", "video", "audio", "source", "picture", "track", "image", "feimage", "use", "link"];
const FETCHING_ATTRS = ["style", "action", "formaction", "srcset", "background", "poster"];

export function sanitizeReply(html: string): string {
  const frag = DOMPurify.sanitize(html, {
    ADD_ATTR: ["target"],
    FORBID_TAGS: FETCHING_TAGS,
    FORBID_ATTR: FETCHING_ATTRS,
    RETURN_DOM_FRAGMENT: true,
  });
  // The fragment belongs to DOMPurify's inert document: nothing in it loads while it is rewritten.
  const doc = frag.ownerDocument!;
  const box = doc.createElement("div");
  box.appendChild(frag);
  // Again over what is left, so a fetch doesn't depend on the sanitizer's walk alone.
  for (const el of Array.from(box.querySelectorAll("*"))) {
    if (FETCHING_TAGS.includes(el.localName.toLowerCase())) el.remove();
    else for (const attr of FETCHING_ATTRS) el.removeAttribute(attr);
  }
  // Only Melon's own button loads a picture.
  for (const el of Array.from(box.querySelectorAll(".ag-loadimg"))) el.classList.remove("ag-loadimg");
  for (const el of Array.from(box.querySelectorAll("input"))) if (el.getAttribute("type") !== "checkbox") el.remove();
  for (const img of Array.from(box.querySelectorAll("img"))) {
    const src = img.getAttribute("src") ?? "";
    if (!isRemoteSrc(src)) continue;
    const button = doc.createElement("button");
    button.setAttribute("type", "button");
    button.setAttribute("class", "ag-loadimg");
    button.setAttribute("data-src", src);
    button.setAttribute("title", src);
    if (img.getAttribute("alt")) button.setAttribute("data-alt", img.getAttribute("alt")!);
    button.textContent = `Load image from ${hostOf(src)}`;
    img.replaceWith(button);
  }
  return box.innerHTML;
}

/** The picture a "Load image" button stands for, put in its place. */
export function loadImage(button: Element): void {
  const img = document.createElement("img");
  img.alt = button.getAttribute("data-alt") ?? "";
  img.referrerPolicy = "no-referrer";
  img.src = button.getAttribute("data-src") ?? "";
  button.replaceWith(img);
}

/** A diagram's source that would make Mermaid fetch something while drawing it. */
export const drawsRemote = (source: string): boolean => /url\s*\(|@import|\bimg\s*:|<img\b/i.test(source);
