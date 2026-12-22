/**
 * Saving Space files into a folder on this machine ("Download to Folder…"): the Core shows the system's folder dialog
 * once, and then writes every chosen file and folder there itself (reading from an SSH Space when it is one), so nothing
 * asks again per file and the web page needs no file-system permission of its own.
 */
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { mkdir, open, rename, rm, stat } from "node:fs/promises";

export interface DialogCommand {
  command: string;
  args: string[];
}

/** The commands that show a "choose a folder" dialog on `platform`, best first; each prints the chosen path. */
export function folderDialogCommands(platform: NodeJS.Platform, title: string, start: string): DialogCommand[] {
  if (platform === "darwin") {
    const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return [
      {
        command: "osascript",
        args: [
          "-e",
          `tell current application to activate`,
          "-e",
          `POSIX path of (choose folder with prompt "${esc(title)}" default location (POSIX file "${esc(start)}"))`,
        ],
      },
    ];
  }
  if (platform === "win32") {
    const q = (s: string) => s.replace(/'/g, "''");
    const script = [
      "Add-Type -AssemblyName System.Windows.Forms",
      "$f = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false; Opacity = 0; StartPosition = 'CenterScreen' }",
      "$f.Show()",
      `$d = New-Object System.Windows.Forms.FolderBrowserDialog -Property @{ Description = '${q(title)}'; SelectedPath = '${q(start)}'; ShowNewFolderButton = $true }`,
      "if ($d.ShowDialog($f) -eq 'OK') { [Console]::Out.Write($d.SelectedPath) }",
      "$f.Dispose()",
    ].join("; ");
    return [{ command: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-Command", script] }];
  }
  return [
    { command: "zenity", args: ["--file-selection", "--directory", `--title=${title}`, `--filename=${start.replace(/\/?$/, "/")}`] },
    { command: "kdialog", args: ["--getexistingdirectory", start, "--title", title] },
  ];
}

/** Ask the user for a folder. Resolves to its path, null when they cancel; rejects when no dialog can be shown. */
export async function pickFolder(title: string): Promise<string | null> {
  const downloads = join(homedir(), "Downloads");
  const start = await stat(downloads).then(() => downloads, () => homedir());
  let lastError: unknown = null;
  for (const c of folderDialogCommands(process.platform, title, start)) {
    const r = await new Promise<{ out: string; code: number | null; missing: boolean }>((resolve) => {
      execFile(c.command, c.args, { timeout: 30 * 60 * 1000, windowsHide: true }, (err, stdout) => {
        const e = err as (NodeJS.ErrnoException & { code?: number | string }) | null;
        resolve({ out: String(stdout ?? ""), code: e ? (typeof e.code === "number" ? e.code : -1) : 0, missing: e?.code === "ENOENT" });
      });
    });
    if (r.missing) {
      lastError = new Error(`${c.command} isn't installed`);
      continue;
    }
    const path = r.out.trim().replace(/[\r\n]+$/, "");
    if (r.code === 0 && path) return path.length > 1 ? path.replace(/[\\/]+$/, "") || path : path;
    return null; // cancelled (osascript exits 1, zenity 1, an empty answer from the others)
  }
  throw lastError ?? new Error("No folder dialog is available on this system.");
}

/** A name not taken yet by `exists`: "report.pdf" → "report (1).pdf" → "report (2).pdf". */
export async function freeName(name: string, exists: (n: string) => Promise<boolean>): Promise<string> {
  if (!(await exists(name))) return name;
  const dot = name.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  for (let n = 1; ; n++) {
    const candidate = `${stem} (${n})${ext}`;
    if (!(await exists(candidate))) return candidate;
  }
}

/** Offer a file as a browser download: a link only this Core serves (`GET /__melon/dl/<token>`, half an hour), read in
 *  pieces by `read` (a local file, an SSH host, or another server's Core). */
export function registerDownloadLink(
  ctx: { runtime: { fileDownload?: unknown; fileDownloads?: Map<string, { name: string; size: number; at: number; read: (o: number, l: number) => Promise<Buffer> }> } },
  file: { name: string; size: number; read: (offset: number, length: number) => Promise<Buffer> },
): string {
  const links = (ctx.runtime.fileDownloads ??= new Map());
  ctx.runtime.fileDownload ??= (token: string) => links.get(token);
  for (const [k, v] of links) if (Date.now() - v.at > 30 * 60_000) links.delete(k);
  const token = randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "");
  links.set(token, { ...file, at: Date.now() });
  return `/__melon/dl/${token}`;
}

/** Folders the user chose in the system dialog (fs.pickFolder), the only places fs.saveToFolder writes to. */
const pickedFolders = new Map<string, number>();
const PICK_TTL_MS = 60 * 60 * 1000;
export const notePicked = (path: string): void => void pickedFolders.set(path, Date.now());

/** Where fs.saveToFolder writes: "downloads" is the user's Downloads folder; anything else must be a picked folder. */
export async function destinationFor(dest: string): Promise<string> {
  if (dest === "downloads") {
    const downloads = join(homedir(), "Downloads");
    await mkdir(downloads, { recursive: true });
    return downloads;
  }
  const at = pickedFolders.get(dest);
  if (!at || Date.now() - at > PICK_TTL_MS) throw new Error("Choose the folder again.");
  return dest;
}

/** Where saved files come from: this machine, an SSH host or another server's Core. `rel` is a path in the Space. */
export interface SaveSource {
  kind(rel: string): Promise<"file" | "dir" | null>;
  list(rel: string): Promise<string[]>;
  copyFile(rel: string, out: string): Promise<void>;
}

/** Copy `rel` (a file, or a folder whole) into `into`, under a free name so nothing is overwritten. Returns that name. */
export async function saveInto(source: SaveSource, rel: string, into: string, name: string): Promise<string> {
  const kind = await source.kind(rel);
  if (!kind) throw new Error(`${rel} isn't there anymore.`);
  // A name from a server or a path's last part stays a plain file name.
  const plain = basename(name) === name && name !== ".." && name !== "." ? name : "download";
  const target = await freeName(plain, (n) => stat(join(into, n)).then(() => true, () => false));
  const out = join(into, target);
  if (kind === "dir") {
    await mkdir(out, { recursive: true });
    for (const k of await source.list(rel)) await saveInto(source, rel === "." ? k : `${rel.replace(/\/+$/, "")}/${k}`, out, k);
  } else await source.copyFile(rel, out);
  return target;
}

/** A file read in pieces (from another machine) written to `out`, which only appears once it is whole. */
export async function writeRanged(
  read: (offset: number, length: number) => Promise<{ dataBase64: string; size: number }>,
  out: string,
): Promise<void> {
  const part = `${out}.melon-part`;
  const fh = await open(part, "w");
  try {
    for (let off = 0; ; ) {
      const r = await read(off, 4 * 1024 * 1024);
      const buf = Buffer.from(r.dataBase64, "base64");
      if (!buf.length) {
        if (off < r.size) throw new Error("The download stopped early.");
        break;
      }
      await fh.write(buf, 0, buf.length, off);
      off += buf.length;
      if (off >= r.size) break;
    }
  } catch (e) {
    await rm(part, { force: true });
    throw e;
  } finally {
    await fh.close();
  }
  await rename(part, out);
}
