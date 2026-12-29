/**
 * Printing a file's preview from the editor. A rendered document (Markdown, SVG) is copied to an element that is the
 * only thing on paper. An HTML preview is its own frame: on macOS the engine prints that frame (the shell is asked
 * through `melon://print/`, as `window.print()` does nothing there); on Windows and Linux the frame prints itself.
 */
const ROOT = "ed-print-root";

export const isMacShell = (): boolean => /mac/i.test(navigator.platform);

/** Windows and Linux: the frame needs `allow-modals` to open the print dialog for itself. */
export const previewSandbox = (base: string): string => (isMacShell() ? base : `${base} allow-modals`);

/** The preview found under `pane`: an HTML frame, or a rendered document. */
export function printPreview(pane: HTMLElement): void {
  const frame = pane.querySelector<HTMLIFrameElement>("iframe.ed-preview-frame");
  if (frame) {
    document.getElementById(ROOT)?.remove();
    if (isMacShell()) askShell();
    else frame.contentWindow?.postMessage({ melonPrint: true }, "*");
    return;
  }
  const doc = pane.firstElementChild;
  if (!doc) return;
  let root = document.getElementById(ROOT);
  if (!root) {
    root = document.createElement("div");
    root.id = ROOT;
    document.body.appendChild(root);
  }
  root.replaceChildren(doc.cloneNode(true));
  // After the copy has been laid out.
  setTimeout(() => (isMacShell() ? askShell() : window.print()), 100);
}

const askShell = (): void => void window.open("melon://print/", "_blank");

export const PRINT_CSS = `
#${ROOT}{display:none}
@media print{
html,body,#root{height:auto!important;min-height:0!important;overflow:visible!important;background:#fff!important}
body:has(#${ROOT})>*:not(#${ROOT}){display:none!important}
#${ROOT}{display:block!important}
#${ROOT} *{color:#000!important;background-color:transparent!important;box-shadow:none!important;max-height:none!important;overflow:visible!important}
#${ROOT} pre{white-space:pre-wrap;word-break:break-word}
#${ROOT} .ed-codecopy{display:none!important}
}`;
