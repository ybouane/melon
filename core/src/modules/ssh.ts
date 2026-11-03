/**
 * SSH module — discovers remote hosts from `~/.ssh/config` so a Space can be backed by a remote host
 * (PLAN.md §1.1, mirroring Codex's remote-connections model). We rely entirely on the user's existing
 * OpenSSH config (Host aliases, HostName, User, IdentityFile, ProxyJump) — Melon never stores
 * credentials; terminals/agents just `ssh <alias>` and OpenSSH handles auth. Concrete aliases only;
 * pattern entries (containing `*` or `?`) are skipped.
 */
import { spawn } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { SshHost } from "@melon/types";
import type { CoreContext } from "../ctx.js";
import type { CoreModule, ModuleFactory } from "./module.js";
import { logUnlessMissing } from "../log.js";
import { isSafeSshHost } from "../remote/ssh.js";

/// Preflight a host: `ssh -o BatchMode=yes <host> true`. BatchMode means no interactive prompts — it
/// fails fast (rather than hanging) if keys/agent aren't set up, which is exactly the signal we want.
function checkHost(host: string): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    if (!isSafeSshHost(host)) return resolve({ ok: false, error: "invalid ssh host" });
    let done = false;
    const finish = (r: { ok: boolean; error?: string }) => {
      if (done) return;
      done = true;
      resolve(r);
    };
    const p = spawn("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", host, "true"], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let err = "";
    p.stderr?.on("data", (d) => (err += d.toString()));
    p.on("exit", (code) =>
      finish(code === 0 ? { ok: true } : { ok: false, error: err.trim().split("\n").pop() || `ssh exit ${code}` }),
    );
    p.on("error", (e) => finish({ ok: false, error: String(e) }));
    setTimeout(() => {
      try {
        p.kill();
      } catch {
        /* ignore */
      }
      finish({ ok: false, error: "Connection timed out" });
    }, 13_000);
  });
}

const MAX_INCLUDE_DEPTH = 8;

function expandHome(p: string): string {
  return p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

/** Files an `Include` line names: relative to ~/.ssh, `~` expanded, `*`/`?` matched in the last path segment only. */
async function resolveInclude(pattern: string): Promise<string[]> {
  const full = isAbsolute(expandHome(pattern)) ? expandHome(pattern) : join(homedir(), ".ssh", pattern);
  const dir = dirname(full);
  const base = basename(full);
  if (!/[*?]/.test(base)) return [full];
  const re = new RegExp(`^${base.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
  try {
    return (await readdir(dir)).filter((n) => re.test(n)).sort().map((n) => join(dir, n));
  } catch {
    return [];
  }
}

/**
 * Hosts from an ssh config, following `Include` (a very common way to split ~/.ssh/config) and listing every
 * concrete alias on a `Host` line (no wildcards or `!negations`) — the way T3 Code reads it.
 */
export async function parseSshConfig(file = join(homedir(), ".ssh", "config"), depth = 0, seen = new Set<string>()): Promise<SshHost[]> {
  if (depth > MAX_INCLUDE_DEPTH || seen.has(file)) return [];
  seen.add(file);
  let text: string;
  try {
    if ((await stat(file)).isDirectory()) return []; // an Include glob can match a directory
    text = await readFile(file, "utf8");
  } catch (e) {
    if (depth === 0) logUnlessMissing("ssh", "cannot read ~/.ssh/config", e);
    return [];
  }
  const hosts: SshHost[] = [];
  let current: SshHost[] = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(\S+?)(?:\s*=\s*|\s+)(.+)$/.exec(line);
    if (!m || !m[1] || !m[2]) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (key === "include") {
      for (const pattern of value.split(/\s+/)) {
        for (const f of await resolveInclude(pattern.replace(/^"|"$/g, ""))) hosts.push(...(await parseSshConfig(f, depth + 1, seen)));
      }
    } else if (key === "host") {
      current = [];
      for (const alias of value.split(/\s+/)) {
        if (/[*?]/.test(alias) || alias.startsWith("!")) continue;
        const entry: SshHost = { host: alias };
        current.push(entry);
        hosts.push(entry);
      }
    } else if (key === "match") {
      current = [];
    } else if (current.length) {
      for (const h of current) {
        if (key === "hostname") h.hostName = value;
        else if (key === "user") h.user = value;
      }
    }
  }
  return hosts.filter((h, i) => hosts.findIndex((x) => x.host === h.host) === i);
}

export const sshModule: ModuleFactory = (_ctx: CoreContext): CoreModule => ({
  name: "ssh",
  handlers: {
    "ssh.hosts": () => parseSshConfig(),
    "ssh.check": ({ host }) => checkHost(host),
  },
});
