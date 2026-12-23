#!/usr/bin/env node
// Checks the sanitizer for untrusted Markdown, diagrams and SVG files (apps/browser-chrome/src/panes/sanitize.ts) in a
// real browser: the unit tests' DOM can't run DOMPurify. Needs Chrome (or CHROME=/path/to/a/chromium).
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const app = fileURLToPath(new URL("../apps/browser-chrome/", import.meta.url));
const need = createRequire(join(app, "package.json"));
const { build } = createRequire(need.resolve("vite"))("esbuild");
const chrome = [
  process.env.CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].find((p) => p && existsSync(p));
if (!chrome) {
  console.error("No Chrome found: set CHROME to a Chromium browser.");
  process.exit(2);
}

/** Runs in the page. */
const PAGE = String.raw`
import { linkHref, sanitizeDiagram, sanitizeHtml, svgImageUrl } from "./src/panes/sanitize.ts";
import { marked } from "marked";
const out = [];
const check = (name, ok) => out.push((ok ? "ok   " : "FAIL ") + name);
const dom = (html) => new DOMParser().parseFromString("<body>" + html, "text/html").body;
const md = (text) => dom(sanitizeHtml(marked.parse(text)));

const hostile = ["//terminal/?command=x", "\\\\terminal/?command=x", "/\\terminal/", "/&#9;/terminal/", "&#1;//terminal/", "melon://terminal/", "?command=x", "javascript:alert(1)"];
for (const h of hostile)
  for (const wrap of [(x) => x, (x) => "<svg>" + x + "</svg>"])
    for (const attr of ["href", "xlink:href"]) {
      const d = dom(sanitizeHtml(wrap('<a ' + attr + '="' + h + '"><text>go</text></a>')));
      check("link " + attr + " " + h, [...d.querySelectorAll("*")].every((e) => [...e.attributes].every((a) => a.name === "data-href" || !/href$/.test(a.name) || a.value === "#")));
    }
let d = md('<form action="//app/__melon/rpc" method="post" enctype="text/plain"><input name="a"><button formaction="//app/">Go</button></form>\n\n<map name="m"><area href="//terminal/"></map><img usemap="#m" src="https://e.example/a.png"><style>*{}</style><p style="position:fixed">t</p><iframe src="//app/"></iframe><base href="//app/"><meta http-equiv="refresh" content="0;url=//app/"><object data="//app/"></object><script>1</script>');
check("forms, maps, styles, frames", !d.querySelector("form,map,area,style,iframe,base,meta,object,embed,script,[formaction],[usemap],[style]"));
d = dom(sanitizeHtml('<input type="submit" form="f" formaction="//app/"><img src=x onerror="1">'));
check("no form attributes or handlers", !d.querySelector("[form],[formaction],[onerror]"));
// Inline styles: the harmless part stays, computed by the real CSS parser.
const styled = (css, tag = "p") => dom(sanitizeHtml("<" + tag + ' style="' + css + '">x</' + tag + ">")).querySelector(tag);
const live = (el) => (document.body.append(el), getComputedStyle(el));
{
  const c = live(styled("color:#ff0000;background:#eee;padding:8px 12px;border:1px solid rgb(0,0,255);border-radius:6px;text-align:center;font-size:20px;font-weight:bold;margin:0 auto;display:inline-block;width:50%"));
  check("a styled README box keeps its look", [c.color, c.backgroundColor, c.paddingLeft, c.borderTopWidth, c.borderTopColor, c.borderTopLeftRadius, c.textAlign, c.fontSize, c.fontWeight, c.display].join() === "rgb(255, 0, 0),rgb(238, 238, 238),12px,1px,rgb(0, 0, 255),6px,center,20px,700,inline-block");
}
check("a border stays thin", parseFloat(live(styled("border:500px solid red")).borderTopWidth) <= 8);
check("an image keeps its size", styled("width:120px;height:40px", "img").style.height === "40px");
const plain = getComputedStyle(document.body.appendChild(document.createElement("p")));
for (const css of ["position:fixed;inset:0;z-index:9", "position:absolute;top:-50px", "transform:translateY(-90px)", "translate:0 -90px", "margin-top:-90px", "margin:-90px", "height:0", "max-height:0", "line-height:0", "float:left", "background:url(https://e.example/x)", "background-image:url(//app/)", "box-shadow:0 0 0 999px red", "outline:999px solid red", "padding:900px", "font-size:900px", "display:none", "opacity:0", "visibility:hidden", "--x:-90px;margin-top:var(--x)", "margin-top:calc(0px - 90px)", "all:unset", "animation:x 1s", "position:fix\\65 d", "content:url(//app/)", "cursor:url(//app/),auto", "clip-path:inset(0)", "text-indent:-90px", "letter-spacing:-9px", "font-size:900em", "inset:0;position:sticky"]) {
  const c = live(styled(css));
  const off = ["position", "top", "transform", "translate", "marginTop", "maxHeight", "lineHeight", "float", "backgroundImage", "boxShadow", "outlineStyle", "paddingTop", "fontSize", "borderTopWidth", "display", "opacity", "visibility", "animationName", "content", "cursor", "clipPath", "textIndent", "letterSpacing", "zIndex"].filter((k) => c[k] !== plain[k]);
  check("style refused: " + css + " " + off, !off.length);
}
d = md("- [x] done\n\n[a](https://e.example/) [f](docs/a.md#L3) [h](#top)\n\n| a |\n|---|\n| b |\n\n<b>hi</b>");
check("ordinary Markdown", d.querySelector("input[type=checkbox]") && d.querySelector("table td") && d.querySelector("b"));
check("link targets", [...d.querySelectorAll("a")].map((a) => a.getAttribute("href") + "|" + linkHref(a)).join() === "https://e.example/|https://e.example/,#|docs/a.md#L3,#top|#top");
check("copy button", !!dom(sanitizeHtml('<button class="ag-codecopy" type="button">Copy</button>')).querySelector("button.ag-codecopy"));

const dg = dom(sanitizeDiagram('<svg id="m1" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><style>#m1 .a{fill:red}</style><a xlink:href="//terminal/?command=x"><animate attributeName="href" to="//terminal/"/><set attributeName="href" to="//terminal/"/><rect class="a" style="stroke:blue" width="9" height="9"/></a></svg>'));
check("diagram keeps its look", dg.innerHTML.includes("#m1 .a{fill:red}") && !!dg.querySelector("rect[style]"));
check("diagram has no way into a tool", !dg.innerHTML.includes("terminal"));

const drawn = async (svg, color) => {
  const url = svgImageUrl(svg, color);
  if (!url) return null;
  const img = new Image();
  img.src = url;
  await img.decode();
  const c = document.createElement("canvas");
  c.width = c.height = 4;
  const g = c.getContext("2d");
  g.drawImage(img, 0, 0, 4, 4);
  return [...g.getImageData(2, 2, 1, 1).data].join();
};
const file = '<svg WIDTH="8" height="8" viewBox="0 0 8 8">';
check("SVG file without a namespace draws", (await drawn(file + '<rect width=8 height=8 fill="#f00"></svg>')) === "255,0,0,255");
check("SVG file's own style sheet applies", (await drawn(file + '<style>.a{fill:#0f0}</style><rect class="a" width="8" height="8"/></svg>')) === "0,255,0,255");
check("currentColor takes the page's color", (await drawn(file + '<rect fill="currentColor" width="8" height="8"/></svg>', "rgb(1, 2, 3)")) === "1,2,3,255");
check("not an SVG", svgImageUrl("hello") === null);
document.title = "done";
document.body.textContent = out.join("\n");
`;

const dir = mkdtempSync(join(tmpdir(), "melon-sanitize-"));
try {
  const { outputFiles } = await build({
    stdin: { contents: PAGE, resolveDir: app, loader: "js" },
    bundle: true,
    format: "esm",
    write: false,
    logLevel: "error",
  });
  const page = join(dir, "page.html");
  writeFileSync(
    page,
    `<!doctype html><meta charset="utf-8"><body>did not finish</body><script type="module">${outputFiles[0].text.replaceAll("</script", "<\\/script")}</script>`,
  );
  const html = execFileSync(
    chrome,
    [
      "--headless=new",
      "--disable-gpu",
      `--user-data-dir=${join(dir, "profile")}`,
      "--virtual-time-budget=10000",
      "--dump-dom",
      pathToFileURL(page).href,
    ],
    { encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 },
  );
  const body = html.slice(html.indexOf("<body>") + 6).split("<")[0];
  const lines = body.split("\n");
  const failed = lines.filter((l) => !l.startsWith("ok "));
  console.log(failed.length ? failed.join("\n") : `sanitizer: ${lines.length} checks ok`);
  process.exitCode = failed.length ? 1 : 0;
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
