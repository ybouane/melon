/**
 * Saving for the studios (screenshot · recording). Two modes, remembered in localStorage:
 *   • Ask (default): a real native Save dialog via the File System Access API — the OS remembers the
 *     last folder and defaults to Downloads, so nothing lands in a hidden /private/tmp engine dir.
 *   • Auto-save: skip the dialog and download straight to the engine's download folder (Downloads).
 * Falls back to a plain download if showSaveFilePicker is unavailable.
 */
const AUTOSAVE_KEY = "melon.studio.autosave";

export function getAutosave(): boolean {
  try {
    return localStorage.getItem(AUTOSAVE_KEY) === "1";
  } catch {
    return false;
  }
}
export function setAutosave(on: boolean): void {
  try {
    localStorage.setItem(AUTOSAVE_KEY, on ? "1" : "0");
  } catch {
    /* ignore */
  }
}

type PickerWindow = Window & {
  showSaveFilePicker?: (opts: {
    suggestedName?: string;
    types?: { description: string; accept: Record<string, string[]> }[];
  }) => Promise<{ createWritable: () => Promise<{ write: (d: Blob) => Promise<void>; close: () => Promise<void> }> }>;
};

/** Save `blob` as `filename`. Returns false only if the user explicitly cancels the dialog. */
export async function saveBlob(blob: Blob, filename: string): Promise<boolean> {
  const ext = (filename.split(".").pop() || "").toLowerCase();
  const w = window as PickerWindow;
  if (!getAutosave() && typeof w.showSaveFilePicker === "function") {
    try {
      const handle = await w.showSaveFilePicker({ suggestedName: filename, types: pickTypes(ext) });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return true;
    } catch (e) {
      if ((e as DOMException)?.name === "AbortError") return false; // user canceled
      // Any other failure → fall through to a plain download.
    }
  }
  triggerDownload(blob, filename);
  return true;
}

/** Where an export will be written, chosen BEFORE a long export: the Save dialog needs the click's user activation,
 *  which has long expired once a real-time video export finishes. Returns null if the user cancels the dialog. */
export type SaveTarget = (blob: Blob) => Promise<void>;
export async function chooseSaveTarget(filename: string): Promise<SaveTarget | null> {
  const ext = (filename.split(".").pop() || "").toLowerCase();
  const w = window as PickerWindow;
  if (!getAutosave() && typeof w.showSaveFilePicker === "function") {
    try {
      const handle = await w.showSaveFilePicker({ suggestedName: filename, types: pickTypes(ext) });
      return async (blob) => {
        const writable = await handle.createWritable();
        await writable.write(blob);
        await writable.close();
      };
    } catch (e) {
      if ((e as DOMException)?.name === "AbortError") return null;
    }
  }
  return async (blob) => triggerDownload(blob, filename);
}

function triggerDownload(blob: Blob, filename: string): void {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

function pickTypes(ext: string): { description: string; accept: Record<string, string[]> }[] {
  switch (ext) {
    case "png":
      return [{ description: "PNG image", accept: { "image/png": [".png"] } }];
    case "mp4":
      return [{ description: "MP4 video", accept: { "video/mp4": [".mp4"] } }];
    case "webm":
      return [{ description: "WebM video", accept: { "video/webm": [".webm"] } }];
    default:
      return [];
  }
}
