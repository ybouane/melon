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
import { join } from "node:path";
import { createRequire } from "node:module";
import type { ModelInfo, ProviderHealth } from "@melon/types";
import { CodexRpcClient } from "./codexRpc.js";
import { executableName, which } from "./util.js";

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

/** `@openai/codex` ships a native binary per platform next to the SDK; the last-resort copy. */
async function vendoredCodex(): Promise<string | null> {
  try {
    const req = createRequire(import.meta.url);
    const sdkDir = join(req.resolve("@openai/codex-sdk"), "..", "..");
    const pnpmRoot = join(sdkDir, "..", "..", "..");
    const dirs = await readdir(pnpmRoot).catch(() => [] as string[]);
    const triple = process.arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin";
    for (const d of dirs.filter((x) => x.startsWith("@openai+codex@") && x.includes(process.platform))) {
      const p = join(pnpmRoot, d, "node_modules/@openai/codex/vendor", triple, "bin/codex");
      if (await executable(p)) return p;
    }
  } catch {
    // not resolvable from here
  }
  return null;
}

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
  for (const p of CODEX_FALLBACKS) if (await executable(p)) return p;
  return vendoredCodex();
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
    options: { abortController: abort, pathToClaudeCodeExecutable: binary, env: { ...process.env, ...env }, settingSources: [] },
  });
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    return (await q.initializationResult()) as ClaudeInit;
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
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
    const signedIn = Boolean(acct.email || acct.subscriptionType || hasKey || external);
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
        authMethod: external ? "external" : acct.subscriptionType || acct.email ? "subscription" : hasKey ? "apikey" : undefined,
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

// ---- Cursor + OpenCode ----------------------------------------------------------------------------------
// Simpler CLIs: find the binary, ask its version, and read its own sign-in report. Unknown output never blocks use
// (both can also run from API keys in the environment), so only an explicit "not logged in" warns.

const CURSOR_FALLBACKS = [join(HOME, ".local/bin/cursor-agent"), join(HOME, ".cursor/bin/cursor-agent"), "/opt/homebrew/bin/cursor-agent", "/usr/local/bin/cursor-agent"];
const OPENCODE_FALLBACKS = [join(HOME, ".opencode/bin/opencode"), join(HOME, ".local/bin/opencode"), "/opt/homebrew/bin/opencode", "/usr/local/bin/opencode"];

async function findBinary(name: string, fallbacks: string[], env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const hit = await which(name, env.PATH ?? "");
  if (hit) return hit;
  for (const p of fallbacks) if (await executable(p)) return p;
  return null;
}

export const findCursorBinary = (env?: NodeJS.ProcessEnv): Promise<string | null> => findBinary("cursor-agent", CURSOR_FALLBACKS, env);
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

export async function probeCursor(env: NodeJS.ProcessEnv = process.env): Promise<ProbeResult> {
  return probeSimpleCli({
    label: "Cursor (`cursor-agent`)",
    binary: await findCursorBinary(env),
    env,
    authArgs: ["status"],
    readAuth: (out, e) => {
      if (e.CURSOR_API_KEY) return true;
      if (/not (logged|signed) in|unauthenticated|login required/i.test(out)) return false;
      return /logged in|signed in/i.test(out) ? true : undefined;
    },
    notSignedInMessage: "Cursor isn't signed in. Run `cursor-agent login`.",
  });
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
  const bin = platform === "cursor" ? await findCursorBinary(env) : platform === "opencode" ? await findOpenCodeBinary(env) : null;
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
  const fn = { claude: probeClaude, codex: probeCodex, cursor: probeCursor, opencode: probeOpenCode }[platform];
  if (!fn) return Promise.resolve(null);
  const value = fn(opts.env ?? process.env);
  cache.set(key, { at: now(), value });
  return value;
}
