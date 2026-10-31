/** `<home>/environment/instance.json`: how a running Core advertises itself so SSH bootstrap, `status` and
 *  `doctor` can find an existing instance (and its loopback port) without guessing. */
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface InstanceInfo {
  pid: number;
  host: string;
  port: number;
  tls: boolean;
  version: string;
  environmentId: string;
  startedAt: number;
  managedBy: "service" | "ephemeral" | "foreground";
  /** Who launched an ephemeral process (so only that client ever stops it). */
  launchedBy?: string;
}

const file = (home: string): string => join(home, "environment", "instance.json");

export function writeInstance(home: string, info: InstanceInfo): void {
  mkdirSync(join(home, "environment"), { recursive: true, mode: 0o700 });
  writeFileSync(file(home), JSON.stringify(info, null, 2), { mode: 0o600 });
}

export function removeInstance(home: string, pid = process.pid): void {
  const cur = readInstance(home, false);
  if (cur && cur.pid === pid) {
    try {
      unlinkSync(file(home));
    } catch {
      /* gone */
    }
  }
}

export const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** The advertised instance, or null when absent/stale (pid dead). */
export function readInstance(home: string, requireAlive = true): InstanceInfo | null {
  try {
    if (!existsSync(file(home))) return null;
    const i = JSON.parse(readFileSync(file(home), "utf8")) as InstanceInfo;
    return !requireAlive || pidAlive(i.pid) ? i : null;
  } catch {
    return null;
  }
}
