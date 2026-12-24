/** Words that differ between computers: key hints (written the Mac way here) and the file manager's name. */
export const APPLE = typeof navigator !== "undefined" && /Mac|iP(hone|ad|od)/.test(navigator.platform);

/** `⇧⌘Z` → `Ctrl+Shift+Z`, `⌘↩` → `Ctrl+Return` (unchanged on a Mac, iPhone or iPad). */
export function keys(hint: string, apple: boolean = APPLE): string {
  if (apple) return hint;
  return hint
    .replace(/(⇧?)⌘(⇧?)/g, (_, before, after) => (before || after ? "Ctrl+Shift+" : "Ctrl+"))
    .replace(/↩/g, "Return")
    .replace(/\+(?=$|[ )])/g, "");
}

const system = typeof navigator === "undefined" ? "" : navigator.platform;

/** The menu item that shows a file in the system's file manager. */
export const REVEAL_LABEL = APPLE ? "Reveal in Finder" : system.startsWith("Win") ? "Show in File Explorer" : "Show in File Manager";
export const FILE_MANAGER = APPLE ? "Finder" : system.startsWith("Win") ? "File Explorer" : "your file manager";
