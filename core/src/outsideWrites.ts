/**
 * A tool page changing files outside its Space asks the person first, per file, in a dialog the Core itself shows — so
 * a script injected into the page can neither skip the question nor answer it. The shell and the terminal are not
 * affected (a terminal writes anywhere by nature).
 */
import { execFile } from "node:child_process";
import { RpcError } from "@melon/rpc-protocol";
import type { SpaceId } from "@melon/types";
import type { CoreContext } from "./ctx.js";
import { programPath } from "./programs.js";
import { confinePath } from "./remote/spaceScope.js";

/** The paths each method changes. A copy only reads `from`. */
const CHANGES: Record<string, string[]> = {
  "fs.write": ["path"],
  "fs.mkdir": ["path"],
  "fs.delete": ["path"],
  "fs.rename": ["from", "to"],
  "fs.copy": ["to"],
  "fs.upload": ["path"],
  "fs.uploadChunk": ["path"],
};
/** What removes or moves something asks every time; writing a file that was allowed doesn't ask again. */
const EVERY_TIME = new Set(["fs.delete", "fs.rename"]);

const VERB: Record<string, string> = {
  "fs.delete": "delete",
  "fs.rename": "move or rename",
  "fs.mkdir": "create a folder at",
};

export type Confirm = (message: string) => Promise<boolean>;

let confirm: Confirm = systemConfirm;
/** Tests: answer instead of the system dialog; no argument puts the dialog back. */
export const setConfirm = (f?: Confirm): void => {
  confirm = f ?? systemConfirm;
  allowed.clear();
  asking.clear();
  refused.clear();
};

const allowed = new Set<string>();
const asking = new Map<string, Promise<boolean>>();
/** A "no" holds for a moment, so a page can't stack the same question up. */
const refused = new Map<string, number>();
const REFUSED_MS = 30_000;

export async function authorizeOutsideWrite(ctx: CoreContext, tool: string | null, method: string, params: unknown): Promise<void> {
  const keys = Object.hasOwn(CHANGES, method) ? CHANGES[method]! : null;
  if (!tool || tool === "terminal" || !keys) return;
  const p = (params && typeof params === "object" ? params : {}) as Record<string, unknown>;
  if (typeof p.spaceId !== "string") return; // the handler refuses it
  const space = await ctx.store.getSpace(p.spaceId as SpaceId);
  if (!space) return;
  const root = ctx.spaceRoot(space);
  const outside = keys
    .map((k) => p[k])
    .filter((v): v is string => typeof v === "string" && v !== "")
    .filter((path) => {
      if (!space.folder?.path) return true; // no folder: nothing is "inside"
      try {
        confinePath(space, root, path, method);
        return false;
      } catch {
        return true;
      }
    });
  if (!outside.length) return;

  const where = space.folder?.ssh ? ` on ${space.folder.ssh}` : "";
  const key = `${p.spaceId}\0${method === "fs.delete" || method === "fs.rename" ? method : "write"}\0${outside.join("\0")}`;
  const deny = (): RpcError => new RpcError("permission_denied", "Not allowed: that file is outside this Space.", { reason: "outside_space" });
  if (allowed.has(key)) return;
  if (Date.now() - (refused.get(key) ?? 0) < REFUSED_MS) throw deny();
  let answer = asking.get(key);
  if (!answer) {
    const message = `Melon's ${tool} tool wants to ${VERB[method] ?? "change"} a file outside this Space${where}:\n\n${outside.join("\n")}`;
    answer = confirm(message).catch(() => false);
    asking.set(key, answer);
  }
  const yes = await answer;
  asking.delete(key);
  if (!yes) {
    refused.set(key, Date.now());
    throw deny();
  }
  if (!EVERY_TIME.has(method)) allowed.add(key);
}

function run(command: string, args: string[], env?: Record<string, string>): Promise<{ ok: boolean; out: string; missing: boolean }> {
  return new Promise((resolve) => {
    execFile(programPath(command), args, { timeout: 120_000, windowsHide: true, env: { ...process.env, ...env } }, (err, stdout) =>
      resolve({ ok: !err, out: String(stdout ?? "").trim(), missing: (err as NodeJS.ErrnoException | null)?.code === "ENOENT" }),
    );
  });
}

/** The system's own yes/no dialog, "no" preselected. No dialog to show = no. */
async function systemConfirm(message: string): Promise<boolean> {
  if (process.platform === "darwin") {
    // The words travel as an argument, never as script text.
    const r = await run("osascript", [
      "-e", "on run argv",
      "-e", "tell current application to activate",
      "-e", 'display dialog (item 1 of argv) with title "Melon" buttons {"Allow", "Don’t Allow"} default button "Don’t Allow" with icon caution giving up after 110',
      "-e", "return button returned of result",
      "-e", "end run",
      message,
    ]);
    return r.ok && r.out === "Allow";
  }
  if (process.platform === "win32") {
    const script = [
      "Add-Type -AssemblyName System.Windows.Forms",
      "$f = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false; Opacity = 0; StartPosition = 'CenterScreen' }",
      "$f.Show()",
      "[Console]::Out.Write([System.Windows.Forms.MessageBox]::Show($f, $env:MELON_CONFIRM, 'Melon', 'YesNo', 'Warning', 'Button2'))",
      "$f.Dispose()",
    ].join("; ");
    const r = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", script], { MELON_CONFIRM: message });
    return r.ok && r.out === "Yes";
  }
  const zenity = await run("zenity", ["--question", "--no-markup", "--default-cancel", "--icon-name=dialog-warning", "--title=Melon", `--text=${message}`, "--ok-label=Allow", "--cancel-label=Don’t Allow"]);
  if (!zenity.missing) return zenity.ok;
  return (await run("kdialog", ["--title", "Melon", "--warningyesno", message])).ok;
}
