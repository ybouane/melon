/**
 * Terminal module — node-pty in the Core, xterm.js in the view. I/O flows as
 * raw streams (streamId = terminal id) bypassing fine-grained sync. Sessions are Core-owned
 * resources that survive a view reload. node-pty is loaded lazily so the Core still boots if
 * the native addon isn't built.
 */
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { env as processEnv } from "node:process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TerminalSession } from "@melon/types";
import type { CoreContext } from "../ctx.js";
import { logDebug, logWarn } from "../log.js";
import { defaultShell, shellName, userHome } from "../platform.js";
import { openText, sealText } from "../secrets-store.js";
import { isSafeSshHost, sshBin } from "../remote/ssh.js";
import { sshEnv } from "../remote/sshAuth.js";

/**
 * A shell's environment with a UTF-8 locale. An app opened from the Finder or the Dock gets no LANG (Terminal.app sets
 * its own), and without one zsh treats every non-ASCII byte as unprintable: typed accents, emoji and pasted text break.
 */
export function withUtf8Locale(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env.LC_ALL || env.LC_CTYPE || env.LANG) return env;
  return { ...env, LANG: "en_US.UTF-8" };
}
import type { CoreModule, ModuleFactory } from "./module.js";
import { createReconnectingPty, remoteShellCommand, type IPtyLike, type PtyConnStatus } from "./remote-pty.js";

const SCROLLBACK_CAP = 256 * 1024; // keep the last ~256KB of each terminal's output
/** A busy terminal's output goes to its views at most this often. */
const OUTPUT_GAP_MS = 8;
/** `buf` with `data` added. Cut back only once it holds twice the cap: cutting on every chunk copied all of it each time. */
const grow = (buf: string, data: string): string => {
  const next = buf + data;
  return next.length > 2 * SCROLLBACK_CAP ? next.slice(-SCROLLBACK_CAP) : next;
};
/** What to show or save of a buffer kept with `grow`. */
const recent = (buf: string): string => (buf.length > SCROLLBACK_CAP ? buf.slice(-SCROLLBACK_CAP) : buf);

interface NodePty {
  spawn(
    file: string,
    args: string[] | string,
    opts: { name?: string; cols: number; rows: number; cwd: string; env: NodeJS.ProcessEnv },
  ): IPtyLike;
}

export const ptyModule: ModuleFactory = (ctx: CoreContext): CoreModule => {
  const terms = new Map<
    string,
    // `send`: hand the views the output still waiting in its batch.
    { pty: IPtyLike; session: TerminalSession; spaceId: string; sid?: string; ring: string; send: () => void }
  >();

  /** Kill every live terminal of a Space (ssh disconnect, or the Space was deleted). */
  function killSpace(spaceId: string): number {
    let killed = 0;
    for (const [id, t] of terms) {
      if (t.spaceId !== spaceId) continue;
      try {
        t.pty.kill();
      } catch {
        /* already gone */
      }
      t.send();
      ctx.streamOut({ t: "stream.close", streamId: id });
      terms.delete(id);
      ctx.runtime.ptySpaces.delete(id);
      killed++;
    }
    return killed;
  }
  let unsubscribe: (() => void) | null = null;
  let nodePty: NodePty | null = null;
  let loadError: string | null = null;
  let loadAttempted = false;

  // ── Scrollback persistence: the Core's PTY dies with the app, so we persist each
  // terminal's output to disk keyed by its STABLE session id (`sid`, from the tab URL) and replay it on
  // reopen. Writing from the Core (Node fs) is reliable across an app quit — unlike the renderer's
  // localStorage, whose melon://app origin storage may not survive a restart. Works for remote ssh too.
  const scrollDir = join(ctx.config.home, "terminals");
  const sbPath = (sid: string) => join(scrollDir, sid.replace(/[^A-Za-z0-9_-]/g, "") + ".log");
  const rings = new Map<string, { buf: string; dirty: boolean; timer: ReturnType<typeof setTimeout> | null }>();
  const flush = (sid: string) => {
    const r = rings.get(sid);
    if (!r || !r.dirty) return;
    r.dirty = false;
    if (r.timer) {
      clearTimeout(r.timer);
      r.timer = null;
    }
    try {
      mkdirSync(scrollDir, { recursive: true });
      // Replaced in one step: a crash mid-write leaves the previous history, not half of one.
      writeFileSync(`${sbPath(sid)}.tmp`, sealText(ctx.config.home, recent(r.buf)), { mode: 0o600 });
      renameSync(`${sbPath(sid)}.tmp`, sbPath(sid));
    } catch (e) {
      r.dirty = true; // tried again with the next output, and when the Core exits
      logWarn("pty", `could not persist scrollback for ${sid}`, e);
    }
  };
  /** A terminal ended: once its output is on disk it needn't stay in memory (unless another one took over its sid). */
  const forget = (sid: string) => {
    flush(sid);
    const r = rings.get(sid);
    if (r && !r.dirty && ![...terms.values()].some((t) => t.sid === sid)) rings.delete(sid);
  };
  const appendScroll = (sid: string, data: string) => {
    const r = rings.get(sid) ?? { buf: "", dirty: false, timer: null };
    r.buf = grow(r.buf, data);
    r.dirty = true;
    if (!r.timer) r.timer = setTimeout(() => flush(sid), 600);
    rings.set(sid, r);
  };
  const loadScroll = (sid: string): string => {
    let raw: string;
    try {
      raw = readFileSync(sbPath(sid), "utf8");
    } catch {
      return "";
    } // no prior scrollback
    return openText(ctx.config.home, raw); // legacy plaintext passes through; re-sealed on next flush
  };

  async function ptyLib(): Promise<NodePty> {
    if (!loadAttempted) {
      loadAttempted = true;
      try {
        // Bun (the single-binary Melon Server) opens terminals itself; node-pty's addon doesn't work there.
        // node-pty is CommonJS: `require` it. An ESM `import` can get an empty, never-run copy when the same file was
        // already loaded through its real path (pnpm symlinks) — "lib.spawn is not a function".
        nodePty = (process.versions.bun ? await import("./bun-pty.js") : createRequire(import.meta.url)("node-pty")) as unknown as NodePty;
      } catch (e) {
        nodePty = null;
        loadError = e instanceof Error ? e.message : String(e);
        loadAttempted = false; // a later "Try again" loads it afresh instead of repeating this failure
        console.error(`[melon-service:pty] ${process.versions.bun ? "Bun.Terminal" : "node-pty"} failed to load: ${loadError}`);
      }
    }
    if (!nodePty) throw new Error(`node-pty is not available (${loadError ?? "native addon not built"})`);
    return nodePty;
  }

  // Every client sizes the shared PTY to itself while it's the one in use (the latest client wins, like tmux's
  // `window-size latest`); the others hear about it and take the size back when they're used again.
  const resizeTerm = (
    id: string,
    t: { pty: IPtyLike; session: TerminalSession; spaceId: string; sid?: string },
    cols: number,
    rows: number,
  ) => {
    if (!(cols > 0 && rows > 0)) return;
    const changed = t.session.cols !== cols || t.session.rows !== rows;
    t.pty.resize(cols, rows);
    t.session.cols = cols;
    t.session.rows = rows;
    if (changed) ctx.bus.emit("pty.resized", { spaceId: t.spaceId, id, ...(t.sid ? { sid: t.sid } : {}), cols, rows });
  };

  // ── Warm shells: a terminal shows its prompt as soon as it opens ─────────────────────────────────────────────
  // A login shell's rc files (nvm, pyenv, …) often take a second or more before the first prompt. One spare shell per
  // local Space waits, already started in its folder; the next terminal there takes it over (with what it printed),
  // and another one starts behind it. At most a few, and each goes after a while unused.
  interface Spare {
    pty: IPtyLike;
    spaceId: string;
    cwd: string;
    shell: string;
    buf: string;
    sink: ((d: string) => void) | null;
    exit: ((e: { exitCode: number }) => void) | null;
    timer: ReturnType<typeof setTimeout> | null;
  }
  const spares = new Map<string, Spare>();
  const SPARE_TTL_MS = Number(processEnv.MELON_PTY_WARM_TTL_MS) || 10 * 60_000;
  const MAX_SPARES = 3;
  let disposed = false;
  const warmEnabled = () => processEnv.MELON_PTY_WARM !== "0" && !disposed;
  const dropSpare = (spaceId: string): void => {
    const s = spares.get(spaceId);
    if (!s) return;
    spares.delete(spaceId);
    if (s.timer) clearTimeout(s.timer);
    try {
      s.pty.kill();
    } catch {
      /* already gone */
    }
  };
  const warm = async (spaceId: string): Promise<boolean> => {
    if (!warmEnabled() || spares.has(spaceId)) return false;
    const space = await ctx.requireSpace(spaceId as Parameters<typeof ctx.requireSpace>[0]).catch(() => null);
    // Local folders only: an SSH Space's shell is a connection, and a Space on a server runs its terminals there.
    if (!space || space.folder?.ssh || space.folder?.environmentId) return false;
    const lib = await ptyLib().catch(() => null);
    if (!lib || spares.has(spaceId) || !warmEnabled()) return false;
    const cwd = space.folder?.path ?? userHome();
    const shell = defaultShell(process.platform, processEnv, existsSync);
    let pty: IPtyLike;
    try {
      pty = lib.spawn(shell, [], { name: "xterm-color", cols: 80, rows: 24, cwd, env: withUtf8Locale(processEnv) });
    } catch (e) {
      logDebug("pty", `couldn't start a warm shell for ${spaceId}`, e);
      return false;
    }
    const s: Spare = { pty, spaceId, cwd, shell, buf: "", sink: null, exit: null, timer: null };
    pty.onData((d) => {
      if (s.sink) s.sink(d);
      else s.buf = (s.buf + d).slice(-SCROLLBACK_CAP);
    });
    pty.onExit((e) => {
      if (s.exit) s.exit(e);
      else if (spares.get(spaceId) === s) {
        spares.delete(spaceId);
        if (s.timer) clearTimeout(s.timer);
      }
    });
    s.timer = setTimeout(() => {
      if (spares.get(spaceId) === s) dropSpare(spaceId);
    }, SPARE_TTL_MS);
    s.timer.unref?.();
    spares.set(spaceId, s);
    // The oldest goes when there are too many.
    while (spares.size > MAX_SPARES) dropSpare(spares.keys().next().value!);
    return true;
  };
  /** The waiting shell for a new terminal in `cwd` with `shell`, taken out of the pool (null when there's none). */
  const takeSpare = (spaceId: string, cwd: string, shell: string): Spare | null => {
    const s = spares.get(spaceId);
    if (!s || s.cwd !== cwd || s.shell !== shell) return null;
    spares.delete(spaceId);
    if (s.timer) clearTimeout(s.timer);
    return s;
  };
  // The next one starts right away (a timer here could wait: macOS throttles a background app's timers).
  const warmSoon = (spaceId: string): void => {
    setImmediate(() => void warm(spaceId));
  };

  // Commands waiting for the terminal that was opened to run them (see pty.stageCommand).
  const staged = new Map<string, { command: string; until: number }>();

  // Expose live terminals to the activity module.
  ctx.runtime.listTerminals = () => [...terms.values()].map((t) => t.session);

  return {
    name: "pty",
    handlers: {
      "pty.stageCommand": async ({ command }) => {
        if (typeof command !== "string" || !command || command.length > 8192) throw new Error("No command to run.");
        for (const [ticket, s] of staged) if (s.until < Date.now() || staged.size >= 64) staged.delete(ticket);
        const ticket = randomUUID();
        staged.set(ticket, { command, until: Date.now() + 60_000 });
        return { ticket };
      },
      "pty.takeCommand": async ({ ticket }) => {
        const s = staged.get(ticket);
        staged.delete(ticket);
        return { command: s && s.until >= Date.now() ? s.command : null };
      },
      "pty.create": async ({ spaceId, cwd, cols, rows, shell, sid, warm: acceptsWarm }) => {
        const space = await ctx.requireSpace(spaceId);
        // A terminal is owned by the Core, not by whichever client opened it. If a live one already exists for
        // this stable sid (a client reconnected / reopened the tab), re-attach to it instead of spawning a
        // duplicate shell: the running process, its cwd and its scrollback all survive client disconnects.
        if (sid) {
          for (const [tid, t] of terms) {
            if (t.sid === sid && t.spaceId === spaceId && t.session.alive) {
              resizeTerm(tid, t, cols, rows);
              t.send(); // it is in the scrollback: sent later, it would show twice
              return { ...t.session, scrollback: recent(t.ring) };
            }
          }
        }
        const lib = await ptyLib();
        const id = randomUUID();
        // Seed the ring from any prior scrollback for this stable sid, so new output continues it.
        if (sid) flush(sid); // the last output of one just closed may not be on disk yet
        const priorScrollback = sid ? loadScroll(sid) : "";
        if (sid) rings.set(sid, { buf: priorScrollback, dirty: false, timer: null });
        const remote = space.folder?.ssh;
        if (remote && !isSafeSshHost(remote)) throw new Error("invalid ssh host");
        let p: IPtyLike;
        let warmed = "";
        let sessionCwd: string;
        let sessionShell: string;
        if (remote) {
          // Remote space: the PTY runs an ssh session into the host (Codex model — OpenSSH handles auth
          // from ~/.ssh/config). Force a TTY (-tt). The remote command cds into the project and attaches to a
          // persistent tmux/screen session (when available) so an auto-reconnect resumes the SAME shell.
          const rp = space.folder?.path ?? "";
          const remoteCmd = remoteShellCommand(rp, sid, processEnv.MELON_REMOTE_PERSIST !== "0");
          const emitStatus = (st: PtyConnStatus) => ctx.bus.emit("pty.status", { spaceId, id, sid, ...st });
          p = createReconnectingPty({
            cols,
            rows,
            onStatus: emitStatus,
            maxAttempts: Number(processEnv.MELON_PTY_RECONNECT_ATTEMPTS) || undefined,
            baseMs: Number(processEnv.MELON_PTY_RECONNECT_BASE_MS) || undefined,
            establishedMs: Number(processEnv.MELON_PTY_ESTABLISHED_MS) || undefined,
            spawn: (c, r) =>
              lib.spawn(
                sshBin(),
                [
                  "-tt",
                  "-o",
                  "ConnectTimeout=12",
                  "-o",
                  "ServerAliveInterval=15",
                  "-o",
                  "ServerAliveCountMax=3",
                  remote,
                  remoteCmd,
                ],
                // A signed-in host's password prompt is answered by the askpass helper instead of shown in the terminal.
                {
                  name: "xterm-256color",
                  cols: c,
                  rows: r,
                  cwd: userHome(),
                  env: withUtf8Locale(sshEnv(remote, processEnv)),
                },
              ),
          });
          sessionCwd = rp || "~";
          sessionShell = `ssh ${remote}`;
        } else {
          const dir = cwd ? ctx.resolveInSpace(space, cwd) : (space.folder?.path ?? userHome());
          const sh = shell ?? defaultShell(process.platform, processEnv, existsSync);
          // Only a client that shows `warmOutput` takes a waiting shell (it printed its prompt before the client came).
          const spare = acceptsWarm ? takeSpare(spaceId, dir, sh) : null;
          if (spare) {
            // Already started: its prompt (and whatever its rc printed) comes with it.
            warmed = spare.buf;
            spare.pty.resize(cols, rows);
            p = {
              onData: (cb) => {
                spare.sink = cb;
              },
              onExit: (cb) => {
                spare.exit = cb;
              },
              write: (d) => spare.pty.write(d),
              resize: (c, r) => spare.pty.resize(c, r),
              kill: () => spare.pty.kill(),
            };
          } else {
            p = lib.spawn(sh, [], { name: "xterm-color", cols, rows, cwd: dir, env: withUtf8Locale(processEnv) });
          }
          sessionCwd = dir;
          sessionShell = sh;
          warmSoon(spaceId);
        }
        const session: TerminalSession = {
          id: id as TerminalSession["id"],
          cwd: sessionCwd,
          shell: sessionShell,
          cols,
          rows,
          title: remote ? remote : shellName(sessionShell),
          alive: true,
          createdAt: Date.now(),
        };
        // A busy shell prints thousands of small pieces a second: they go out together, every few milliseconds. After a
        // quiet moment the first goes at once, so a key's echo isn't held back.
        let pending = "";
        let sentAt = 0;
        let sendTimer: ReturnType<typeof setTimeout> | null = null;
        const send = () => {
          if (sendTimer) clearTimeout(sendTimer);
          sendTimer = null;
          if (!pending) return;
          sentAt = performance.now();
          const data = pending;
          pending = "";
          ctx.streamOut({ t: "stream.data", streamId: id, data });
        };
        terms.set(id, { pty: p, session, spaceId, sid, ring: warmed, send });
        if (warmed && sid) appendScroll(sid, warmed);
        ctx.runtime.ptySpaces.set(id, spaceId);
        p.onData((data) => {
          const t = terms.get(id);
          if (t) t.ring = grow(t.ring, data);
          pending += data;
          if (pending.length >= SCROLLBACK_CAP || performance.now() - sentAt >= OUTPUT_GAP_MS) send();
          else sendTimer ??= setTimeout(send, OUTPUT_GAP_MS);
          if (sid) appendScroll(sid, data);
        });
        p.onExit(({ exitCode }) => {
          session.alive = false;
          send();
          ctx.bus.emit("pty.exited", { spaceId, id, sid, exitCode });
          ctx.streamOut({ t: "stream.close", streamId: id });
          terms.delete(id);
          ctx.runtime.ptySpaces.delete(id);
          if (sid) forget(sid);
        });
        ctx.streamOut({ t: "stream.open", streamId: id, kind: "pty", meta: { cwd: sessionCwd } });
        // Hand back the prior scrollback so the view can paint history before the fresh shell runs (and a warm shell's
        // prompt, which it printed before this terminal opened).
        return { ...session, ...(priorScrollback ? { scrollback: priorScrollback } : {}), ...(warmed ? { warmOutput: warmed } : {}) };
      },
      // A Space was opened: have a shell ready in its folder for its first terminal.
      "pty.prewarm": async ({ spaceId }) => ({ warming: await warm(spaceId) }),
      "pty.prewarmDrop": ({ spaceId }) => {
        dropSpare(spaceId);
        return {};
      },
      "pty.attach": ({ id, cols, rows }) => {
        const t = terms.get(id);
        if (!t || !t.session.alive) throw new Error(`terminal not found: ${id}`);
        if (cols && rows) resizeTerm(id, t, cols, rows);
        t.send(); // as in pty.create
        return { ...t.session, scrollback: recent(t.ring) };
      },
      "pty.resize": ({ id, cols, rows }) => {
        const t = terms.get(id);
        if (t) resizeTerm(id, t, cols, rows);
      },
      "pty.kill": ({ id }) => {
        const t = terms.get(id);
        t?.pty.kill();
        t?.send();
        terms.delete(id);
      },
      // Disconnect a REMOTE space without closing it: kill its live ssh terminal sessions (the persistent
      // logins). One-shot ssh ops (fs/git) re-auth on demand, so there's nothing else to drop.
      "ssh.disconnect": ({ spaceId }) => ({ killed: killSpace(spaceId) }),
      "pty.list": async ({ spaceId }) => {
        await ctx.requireSpace(spaceId);
        // The Space's terminals, with the stable `sid` a tab (or another device) attaches by.
        return [...terms.values()]
          .filter((t) => t.spaceId === spaceId)
          .map((t) => (t.sid ? { ...t.session, sid: t.sid } : t.session));
      },
    },
    init() {
      // A deleted Space's shells would otherwise keep running with nothing left to show them.
      unsubscribe = ctx.bus.subscribe((event, payload) => {
        if (event === "space.removed") {
          killSpace((payload as { id: string }).id);
          dropSpare((payload as { id: string }).id);
        }
      });
    },
    onStreamData(streamId, data) {
      terms.get(streamId)?.pty.write(data);
    },
    dispose() {
      unsubscribe?.();
      disposed = true;
      for (const id of [...spares.keys()]) dropSpare(id);
      for (const sid of rings.keys()) flush(sid); // persist scrollback before the Core exits
      for (const t of terms.values()) {
        try {
          t.pty.kill();
        } catch {
          /* already gone */
        }
      }
      terms.clear();
    },
  };
};
