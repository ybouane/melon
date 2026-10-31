/**
 * SSH module — discovers remote hosts from `~/.ssh/config` so a Space can be backed by a remote host
 * (PLAN.md §1.1, mirroring Codex's remote-connections model). We rely entirely on the user's existing
 * OpenSSH config (Host aliases, HostName, User, IdentityFile, ProxyJump) — Melon never stores
 * credentials; terminals/agents just `ssh <alias>` and OpenSSH handles auth. Concrete aliases only;
 * pattern entries (containing `*` or `?`) are skipped.
 */
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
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

async function parseSshConfig(): Promise<SshHost[]> {
  let text: string;
  try {
    text = await readFile(join(homedir(), ".ssh", "config"), "utf8");
  } catch (e) {
    logUnlessMissing("ssh", "cannot read ~/.ssh/config", e);
    return [];
  }
  const hosts: SshHost[] = [];
  let current: SshHost | null = null;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(\S+)[\s=]+(.+)$/.exec(line);
    if (!m || !m[1] || !m[2]) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (key === "host") {
      // A Host line may list several aliases; record the first CONCRETE one (no wildcards).
      current = null;
      for (const alias of value.split(/\s+/)) {
        if (alias.includes("*") || alias.includes("?")) continue;
        current = { host: alias };
        hosts.push(current);
        break;
      }
    } else if (current) {
      if (key === "hostname") current.hostName = value;
      else if (key === "user") current.user = value;
    }
  }
  return hosts;
}

export const sshModule: ModuleFactory = (_ctx: CoreContext): CoreModule => ({
  name: "ssh",
  handlers: {
    "ssh.hosts": () => parseSshConfig(),
    "ssh.check": ({ host }) => checkHost(host),
  },
});
