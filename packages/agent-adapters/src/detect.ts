/**
 * Provider detection (installed? which version? signed in as whom? which models?), modelled on how T3 Code
 * probes its providers: ask the harness itself rather than guessing from files.
 *   - Claude: `claude --version`, then a never-yielding SDK `query()` whose `initializationResult()` returns the
 *     account, slash commands and model list locally, without sending a request to Anthropic.
 *   - Codex:  `codex app-server` → initialize, account/read, model/list.
 * Binaries are searched on PATH first, then in the places GUI apps put them (a GUI-launched Core often has no
 * shell PATH, and Codex ships inside the ChatGPT app).
 */
import { execFile } from "node:child_process";
import { access, constants, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentEvent, ModelInfo, ProviderHealth } from "@melon/types";
import { claudePlanLimits, claudeStreamWindows } from "./claude.js";
import { CodexRpcClient } from "./codexRpc.js";
import { findNpmShim } from "./npmShim.js";
import { envPath, executableName, which } from "./util.js";
import { codexInNodeModules, codexInPackage } from "./codexBinary.js";

const HOME = homedir();
const CLAUDE_FALLBACKS = [
  join(HOME, ".local/bin", executableName("claude")), // the native installer, on every OS
  join(HOME, ".claude/local", executableName("claude")),
  "/opt/homebrew/bin/claude",
  "/usr/local/bin/claude",
];
const CODEX_FALLBACKS = [
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
  "/Applications/Codex.app/Contents/Resources/codex",
  join(HOME, ".codex/bin", executableName("codex")),
  join(HOME, ".local/bin", executableName("codex")),
  "/opt/homebrew/bin/codex",
  "/usr/local/bin/codex",
];

async function executable(p: string): Promise<boolean> {
  try {
    await access(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

import { probeAntigravity } from "./antigravity/account.js";
import { grokApiKey, probeGrok } from "./grok/account.js";
/**
 * The `claude` to run, found the way the person's own shell would: the one on this process's PATH, else the one their
 * login shell finds (a GUI-launched app has no shell PATH, so an nvm/npm/bun install was missed and the SDK fell back to
 * its own, older bundled Claude Code: "version 2.1.280 or newer is required"), else the newest copy in the version
 * managers' bin folders and the usual install places. Cached for a minute (sessions start often).
 */
let claudeFound: { at: number; path: string | null; pathEnv: string | undefined } | null = null;
export async function findClaudeBinary(): Promise<string | null> {
  if (claudeFound && claudeFound.pathEnv === process.env.PATH && Date.now() - claudeFound.at < 60_000) return claudeFound.path;
  const path = (await which("claude")) ?? (await loginShellWhich("claude")) ?? (await newestInstalled("claude"));
  claudeFound = { at: Date.now(), path, pathEnv: process.env.PATH };
  return path;
}

const TOKEN_VAR = "CLAUDE_CODE_OAUTH_TOKEN";
let shellToken: { at: number; home: string | undefined; value: Promise<string | null> } | null = null;

/** `CLAUDE_CODE_OAUTH_TOKEN` as the person's shell exports it, or null. */
async function readShellToken(env: NodeJS.ProcessEnv): Promise<string | null> {
  if (process.platform === "win32") return null;
  const own = env.SHELL && env.SHELL.startsWith("/") ? env.SHELL : "/bin/zsh";
  // Their login shell first (~/.zshrc, ~/.bash_profile…), then an interactive bash, which is what reads ~/.bashrc.
  const tries: Array<[string, string]> = [
    [own, "-ilc"],
    ["/bin/bash", "-ic"],
  ];
  for (const [shell, flags] of tries) {
    if (!(await executable(shell))) continue;
    const { out } = await run(shell, [flags, "env"], 5000, env);
    const value = new RegExp(`^${TOKEN_VAR}=(\\S+)$`, "m").exec(out)?.[1];
    if (value) return value;
  }
  return null;
}

/**
 * `env` with `CLAUDE_CODE_OAUTH_TOKEN` filled in from the person's shell startup files when it isn't set already. An app
 * opened from the Dock and a Melon Server run by systemd or launchd never read those files, so a token exported there
 * reached a terminal and not Melon's agents. Only this variable: picking up an ANTHROPIC_API_KEY the same way would move
 * someone from their subscription to API billing without asking. Cached for a minute.
 */
export async function withClaudeToken<T extends Record<string, string | undefined>>(env: T): Promise<T> {
  if (env[TOKEN_VAR]?.trim()) return env;
  const home = env["HOME"];
  if (!shellToken || shellToken.home !== home || Date.now() - shellToken.at > 60_000) {
    shellToken = { at: Date.now(), home, value: readShellToken(env as NodeJS.ProcessEnv).catch(() => null) };
  }
  const value = await shellToken.value;
  return value ? { ...env, [TOKEN_VAR]: value } : env;
}

/** The newest working copy of `name` among the usual install places and version managers' bin folders. */
async function newestInstalled(name: string): Promise<string | null> {
  const found = new Set<string>();
  for (const p of [...CLAUDE_FALLBACKS, ...(await versionManagerBins(name))]) if (await executable(p)) found.add(p);
  let best: string | null = null;
  let bestVersion: string | undefined;
  for (const p of found) {
    const { code, out } = await run(p, ["--version"], 8000);
    const v = code === 0 ? parseVersion(out) : undefined;
    if (v && (!bestVersion || compareVersions(v, bestVersion) > 0)) {
      best = p;
      bestVersion = v;
    }
  }
  return best ?? [...found][0] ?? null;
}

/** Where the person's login shell finds `name` (their real PATH), or null. */
async function loginShellWhich(name: string): Promise<string | null> {
  if (process.platform === "win32") return null; // programs get the user's PATH from Windows itself
  const shell = process.env.SHELL && process.env.SHELL.startsWith("/") ? process.env.SHELL : "/bin/zsh";
  const { code, out } = await run(shell, ["-lic", `command -v ${name}`], 5000);
  if (code !== 0) return null;
  const line = out.split("\n").map((l) => l.trim()).reverse().find((l) => l.startsWith("/") && l.endsWith("/" + name));
  return line && (await executable(line)) ? line : null;
}

/** `name` in the bin folders of Node version managers and package managers (nvm, volta, fnm, bun, npm/pnpm globals). */
async function versionManagerBins(command: string): Promise<string[]> {
  const name = executableName(command);
  const out = [
    join(HOME, ".bun/bin", name),
    join(HOME, ".volta/bin", name),
    join(HOME, ".npm-global/bin", name),
    join(HOME, "Library/pnpm", name),
    join(HOME, ".local/share/pnpm", name),
  ];
  for (const root of [join(HOME, ".nvm/versions/node"), join(HOME, "Library/Application Support/fnm/node-versions")]) {
    try {
      for (const v of await readdir(root)) {
        out.push(join(root, v, "bin", name), join(root, v, "installation/bin", name));
      }
    } catch {
      // not installed
    }
  }
  return out;
}

/** Compares dotted versions numerically (2.1.330 > 2.1.277); a pre-release suffix sorts by its text. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/), pb = b.split(/[.-]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? "0", y = pb[i] ?? "0";
    const nx = Number(x), ny = Number(y);
    const d = Number.isFinite(nx) && Number.isFinite(ny) ? nx - ny : x.localeCompare(y);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

export async function findCodexBinary(): Promise<string | null> {
  const hit = await which("codex");
  if (hit) return hit;
  // Windows: npm's `codex.cmd` starts a script that starts the package's native program; run that one.
  if (process.platform === "win32") {
    const shim = findNpmShim("codex", envPath(process.env));
    const native = shim?.script ? codexInPackage(dirname(dirname(shim.path))) : null;
    if (native) return native;
  }
  for (const p of CODEX_FALLBACKS) if (await executable(p)) return p;
  // The last resort: the copy next to the bundled SDK.
  return codexInNodeModules(dirname(fileURLToPath(import.meta.url)));
}

function run(bin: string, args: string[], timeoutMs: number, env?: NodeJS.ProcessEnv): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, env: { ...process.env, ...env } }, (err, stdout, stderr) => {
      const code = err ? ((err as { code?: number }).code ?? 1) : 0;
      resolve({ code: typeof code === "number" ? code : 1, out: `${stdout}\n${stderr}`.trim() });
    });
  });
}

const VERSION_RE = /(\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.]+)?)/;
export function parseVersion(text: string): string | undefined {
  return VERSION_RE.exec(text)?.[1];
}

export interface ProbeResult {
  health: ProviderHealth;
  models: ModelInfo[];
  /** A sign-in command only known at run time (Antigravity's script). */
  signInCommand?: string;
}

const now = () => Date.now();

// ---- Claude ---------------------------------------------------------------------------------------------

interface ClaudeInit {
  account?: { email?: string; subscriptionType?: string; organization?: string; tokenSource?: string; apiKeySource?: string; apiProvider?: string };
  commands?: Array<{ name: string; description?: string }>;
  models?: Array<{ value: string; displayName?: string; description?: string; supportedEffortLevels?: string[] }>;
}

async function claudeInit(binary: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<ClaudeInit> {
  const abort = new AbortController();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mod: any = await import("@anthropic-ai/claude-agent-sdk");
  // A prompt that never yields means no request reaches the API: we only want the local init handshake.
  // eslint-disable-next-line require-yield
  const prompt = (async function* () {
    await new Promise<void>((r) => abort.signal.addEventListener("abort", () => r(), { once: true }));
  })();
  const q = mod.query({
    prompt,
    options: {
      abortController: abort,
      pathToClaudeCodeExecutable: binary,
      env: await withClaudeToken({ ...process.env, ...env }),
      // The person's own settings.json counts (its `env` block is one place a token is configured), without its hooks,
      // which a status check has no business running.
      settingSources: ["user"],
      settings: { disableAllHooks: true },
    },
  });
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    return (await q.initializationResult()) as ClaudeInit;
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
}

/**
 * Asks Claude Code for the subscription's usage windows right now, with no session and no prompt: the same local
 * handshake the status check does, then the SDK's `/usage` call (what T3 does for its meters). For a manual refresh
 * and for a session that has not had a reply yet. Empty when Claude is missing, signed out or on an API key.
 */
export async function readClaudeLimits(env: NodeJS.ProcessEnv = process.env, timeoutMs = 25_000): Promise<AgentEvent[]> {
  const binary = await findClaudeBinary();
  if (!binary) return [];
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const mod: any = await import("@anthropic-ai/claude-agent-sdk");
    // eslint-disable-next-line require-yield
    const prompt = (async function* () {
      await new Promise<void>((r) => abort.signal.addEventListener("abort", () => r(), { once: true }));
    })();
    const q = mod.query({
      prompt,
      options: {
        abortController: abort,
        pathToClaudeCodeExecutable: binary,
        env: await withClaudeToken({ ...process.env, ...env }),
        settingSources: ["user"],
        settings: { disableAllHooks: true },
        mcpServers: {},
        allowedTools: [],
        persistSession: false,
      },
    });
    await q.initializationResult();
    const read = q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
    if (typeof read === "function") {
      const events = claudePlanLimits(await read.call(q, { skipBehaviors: true }).catch(() => null));
      if (events.length) return events;
    }
    return [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
}

/**
 * The plan's windows from one tiny real request. Claude Code only answers `/usage` for a full login: with a
 * `CLAUDE_CODE_OAUTH_TOKEN` (a `claude setup-token`) it says the limits are unavailable. Every reply still carries them
 * as a `rate_limit_event`, so the fallback asks the cheapest model for one word and reads that. A few tokens, a fresh
 * session each time and nothing kept on disk.
 */
export async function readClaudeLimitsFromReply(env: NodeJS.ProcessEnv = process.env, timeoutMs = 40_000): Promise<AgentEvent[]> {
  const binary = await findClaudeBinary();
  if (!binary) return [];
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  const out: AgentEvent[] = [];
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const mod: any = await import("@anthropic-ai/claude-agent-sdk");
    const q = mod.query({
      prompt: "Reply with the single word ok.",
      options: {
        abortController: abort,
        pathToClaudeCodeExecutable: binary,
        env: await withClaudeToken({ ...process.env, ...env }),
        settingSources: ["user"],
        settings: { disableAllHooks: true },
        model: "haiku",
        maxTurns: 1,
        mcpServers: {},
        allowedTools: [],
        persistSession: false,
      },
    });
    for await (const m of q) {
      if (m?.type === "rate_limit_event") {
        for (const w of claudeStreamWindows(m.rate_limit_info))
          out.push({ t: "rate_limit", status: w.status, window: w.window, utilization: w.used, ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}) });
      }
      if (m?.type === "result") break;
    }
  } catch {
    // signed out, offline, a model the plan lacks: nothing to show
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
  return out;
}

export async function probeClaude(env: NodeJS.ProcessEnv = process.env): Promise<ProbeResult> {
  const checkedAt = now();
  const binaryPath = await findClaudeBinary();
  if (!binaryPath) {
    return {
      models: [],
      health: { status: "missing", installed: false, auth: "unknown", message: "Claude Code (`claude`) was not found.", checkedAt },
    };
  }
  const v = await run(binaryPath, ["--version"], 8000, env);
  const version = parseVersion(v.out);
  if (v.code !== 0 || !version) {
    return {
      models: [],
      health: { status: "error", installed: true, binaryPath, auth: "unknown", message: "Claude Code is installed but failed to run.", checkedAt },
    };
  }
  try {
    const init = await claudeInit(binaryPath, env, 20_000);
    const acct = init.account ?? {};
    const hasKey = Boolean(env.ANTHROPIC_API_KEY) || Boolean(acct.apiKeySource && acct.apiKeySource !== "none");
    const external = acct.apiProvider && acct.apiProvider !== "firstParty";
    // A token from the environment or settings.json comes with no email or plan: only "none" means there isn't one.
    const hasToken = Boolean(acct.tokenSource && acct.tokenSource !== "none");
    const signedIn = Boolean(acct.email || acct.subscriptionType || hasToken || hasKey || external);
    const models: ModelInfo[] = (init.models ?? []).map((m) => ({
      id: m.value,
      label: m.displayName ?? m.value,
      harness: "claude",
      available: true,
      description: m.description,
      // The SDK lists the short aliases first, then every pinned id: keep the aliases up front, the rest under "More".
      hidden: m.value.startsWith("claude-"),
      ...(m.supportedEffortLevels?.length ? { efforts: m.supportedEffortLevels } : {}),
    }));
    return {
      models,
      health: {
        status: signedIn ? "ready" : "warning",
        installed: true,
        version,
        binaryPath,
        auth: signedIn ? "authenticated" : "unauthenticated",
        authMethod: external ? "external" : acct.subscriptionType || acct.email || acct.tokenSource === TOKEN_VAR ? "subscription" : hasKey ? "apikey" : undefined,
        account: { email: acct.email, plan: acct.subscriptionType, organization: acct.organization },
        message: signedIn ? undefined : "Claude Code isn't signed in. Run `claude auth login`.",
        slashCommands: (init.commands ?? []).map((c) => ({ name: c.name, description: c.description })),
        checkedAt,
      },
    };
  } catch (e) {
    return {
      models: [],
      health: {
        status: "warning",
        installed: true,
        version,
        binaryPath,
        auth: "unknown",
        message: `Couldn't verify Claude sign-in (${String((e as Error).message ?? e).slice(0, 120)}).`,
        checkedAt,
      },
    };
  }
}

// ---- Codex ----------------------------------------------------------------------------------------------

interface CodexModelRow {
  id: string;
  model?: string;
  displayName?: string;
  description?: string;
  hidden?: boolean;
  isDefault?: boolean;
  defaultReasoningEffort?: string;
  supportedReasoningEfforts?: Array<{ reasoningEffort: string }>;
}

export async function probeCodex(env: NodeJS.ProcessEnv = process.env): Promise<ProbeResult> {
  const checkedAt = now();
  const binaryPath = await findCodexBinary();
  if (!binaryPath) {
    return {
      models: [],
      health: { status: "missing", installed: false, auth: "unknown", message: "Codex (`codex`) was not found.", checkedAt },
    };
  }
  const client = new CodexRpcClient(binaryPath, { env });
  const guard = setTimeout(() => client.kill(), 25_000);
  try {
    const init = await client.initialize();
    const version = parseVersion(init.userAgent ?? "") ?? parseVersion((await run(binaryPath, ["--version"], 5000)).out);
    const acct = await client.request<{
      account?: { type?: string; email?: string; planType?: string } | null;
      requiresOpenaiAuth?: boolean;
    }>("account/read", {}, 10_000);
    const account = acct.account ?? undefined;
    const hasKey = Boolean(env.OPENAI_API_KEY);
    if (!account && !hasKey) {
      return {
        models: [],
        health: {
          status: "warning",
          installed: true,
          version,
          binaryPath,
          auth: "unauthenticated",
          message: "Codex isn't signed in. Run `codex login`.",
          checkedAt,
        },
      };
    }
    const rows: CodexModelRow[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      const res = await client.request<{ data?: CodexModelRow[]; nextCursor?: string | null }>(
        "model/list",
        cursor ? { cursor } : {},
        10_000,
      );
      rows.push(...(res.data ?? []));
      if (!res.nextCursor) break;
      cursor = res.nextCursor;
    }
    const models: ModelInfo[] = rows.map((m) => ({
      id: m.model ?? m.id,
      label: m.displayName ?? m.model ?? m.id,
      harness: "codex",
      available: true,
      hidden: m.hidden,
      description: m.description,
      efforts: m.supportedReasoningEfforts?.map((e) => e.reasoningEffort),
      defaultEffort: m.defaultReasoningEffort,
    }));
    return {
      models,
      health: {
        status: "ready",
        installed: true,
        version,
        binaryPath,
        auth: "authenticated",
        authMethod: account?.type === "apiKey" ? "apikey" : account ? "subscription" : "apikey",
        account: { email: account?.email, plan: account?.planType },
        checkedAt,
      },
    };
  } catch (e) {
    return {
      models: [],
      health: {
        status: "error",
        installed: true,
        binaryPath,
        auth: "unknown",
        message: `Codex app-server failed: ${String((e as Error).message ?? e).slice(0, 160)}`,
        checkedAt,
      },
    };
  } finally {
    clearTimeout(guard);
    client.kill();
  }
}

// ---- OpenCode -------------------------------------------------------------------------------------------
// A simple CLI: find the binary, ask its version, and read its own sign-in report. Unknown output never blocks use
// (it can also run from API keys in the environment), so only an explicit "not logged in" warns.

const OPENCODE_FALLBACKS = [join(HOME, ".opencode/bin", executableName("opencode")), join(HOME, ".local/bin", executableName("opencode")), "/opt/homebrew/bin/opencode", "/usr/local/bin/opencode"];

async function findBinary(name: string, fallbacks: string[], env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const hit = await which(name, envPath(env));
  if (hit) return hit;
  for (const p of fallbacks) if (await executable(p)) return p;
  return null;
}

export const findOpenCodeBinary = (env?: NodeJS.ProcessEnv): Promise<string | null> => findBinary("opencode", OPENCODE_FALLBACKS, env);

async function probeSimpleCli(opts: {
  label: string;
  binary: string | null;
  env: NodeJS.ProcessEnv;
  authArgs: string[];
  /** Read the CLI's own report: true = signed in, false = explicitly not, undefined = can't tell. */
  readAuth: (out: string, env: NodeJS.ProcessEnv) => boolean | undefined;
  notSignedInMessage: string;
}): Promise<ProbeResult> {
  const checkedAt = now();
  const { binary, env } = opts;
  if (!binary) {
    return { models: [], health: { status: "missing", installed: false, auth: "unknown", message: `${opts.label} was not found.`, checkedAt } };
  }
  const v = await run(binary, ["--version"], 8000, env);
  const version = parseVersion(v.out);
  if (v.code !== 0 && !version) {
    return { models: [], health: { status: "error", installed: true, binaryPath: binary, auth: "unknown", message: `${opts.label} is installed but failed to run.`, checkedAt } };
  }
  const a = await run(binary, opts.authArgs, 10_000, env);
  const signedIn = opts.readAuth(a.out, env);
  return {
    models: [],
    health: {
      status: signedIn === false ? "warning" : "ready",
      installed: true,
      version,
      binaryPath: binary,
      auth: signedIn === true ? "authenticated" : signedIn === false ? "unauthenticated" : "unknown",
      message: signedIn === false ? opts.notSignedInMessage : undefined,
      checkedAt,
    },
  };
}

export async function probeOpenCode(env: NodeJS.ProcessEnv = process.env): Promise<ProbeResult> {
  return probeSimpleCli({
    label: "OpenCode (`opencode`)",
    binary: await findOpenCodeBinary(env),
    env,
    authArgs: ["auth", "list"],
    readAuth: (out) => {
      const n = /(\d+)\s+credentials?/i.exec(out)?.[1];
      // Provider keys can also come from the environment, so "0 credentials" is a hint, not a verdict.
      return n === undefined ? undefined : Number(n) > 0 ? true : undefined;
    },
    notSignedInMessage: "",
  });
}

// ---- Quick sign-in check ----------------------------------------------------------------------------------

export interface QuickAuth {
  installed: boolean;
  /** null when the platform has no cheap way to tell. */
  signedIn: boolean | null;
}

/**
 * A fast look at whether a platform is installed and signed in, cheap enough to poll while the setup card waits for the
 * user to finish signing in a terminal (`claude auth status` answers in well under a second; the full probe starts a
 * whole session). A change here is the cue to run the full probe.
 */
export async function quickAuth(platform: string, env: NodeJS.ProcessEnv = process.env): Promise<QuickAuth> {
  if (platform === "claude") {
    const bin = await findClaudeBinary();
    if (!bin) return { installed: false, signedIn: null };
    if (env.ANTHROPIC_API_KEY) return { installed: true, signedIn: true };
    const r = await run(bin, ["auth", "status", "--json"], 5000, env);
    try {
      const j = JSON.parse(r.out.slice(r.out.indexOf("{"), r.out.lastIndexOf("}") + 1)) as { loggedIn?: boolean };
      return { installed: true, signedIn: typeof j.loggedIn === "boolean" ? j.loggedIn : null };
    } catch {
      return { installed: true, signedIn: null };
    }
  }
  if (platform === "codex") {
    const bin = await findCodexBinary();
    if (!bin) return { installed: false, signedIn: null };
    if (env.OPENAI_API_KEY) return { installed: true, signedIn: true };
    const r = await run(bin, ["login", "status"], 5000, env);
    return { installed: true, signedIn: r.code === 0 };
  }
  if (platform === "cursor") return { installed: true, signedIn: Boolean(grokApiKey(env)) };
  if (platform === "antigravity") return { installed: Boolean((await probeProvider(platform, { env }))?.health.installed), signedIn: null };
  const bin = platform === "opencode" ? await findOpenCodeBinary(env) : null;
  return { installed: Boolean(bin), signedIn: null };
}

// ---- Cache ----------------------------------------------------------------------------------------------

const TTL_MS = 60_000;
const cache = new Map<string, { at: number; value: Promise<ProbeResult> }>();

/** Probe one platform, sharing in-flight work and caching for a minute. `force` bypasses the cache (Re-check). */
export function probeProvider(platform: string, opts: { force?: boolean; env?: NodeJS.ProcessEnv } = {}): Promise<ProbeResult | null> {
  const key = platform;
  const hit = cache.get(key);
  if (!opts.force && hit && now() - hit.at < TTL_MS) return hit.value;
  const fn = { claude: probeClaude, codex: probeCodex, cursor: probeGrok, antigravity: probeAntigravity, opencode: probeOpenCode }[platform];
  if (!fn) return Promise.resolve(null);
  const value = fn(opts.env ?? process.env);
  cache.set(key, { at: now(), value });
  return value;
}
