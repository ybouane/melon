/**
 * ONE authorization layer for every transport. The local unix-socket/loopback transport and the remote
 * HTTP/WebSocket transport both call `authorize(principal, method)` before dispatching to the Router:
 *   - `local`  principals are the native shell / first-party UI (trusted) or a workspace tool whose
 *     UNFORGEABLE engine-relayed origin restricts it to its capability allowlist (capabilities.ts);
 *   - `device` principals are paired remote clients: they hold explicit scopes granted at pairing.
 * Caller-supplied origin headers are never trusted on the remote transport (only on the engine-relayed local one).
 */
import { RpcError, type Scope } from "@melon/rpc-protocol";
import { isAllowed } from "../capabilities.js";

export type Principal =
  | { kind: "local"; tool: string | null }
  | {
      kind: "device";
      deviceId: string;
      sessionId: string;
      scopes: Scope[];
      /** Space-restricted device (Melon Mobile grant): only these Spaces. Absent = unrestricted. */
      spaces?: string[];
    };

/** Methods only the local shell may call: they mint/revoke trust for OTHER devices or hand over cloud credentials. */
/** (A desktop that enrolled a server over SSH holds `*` there, so it may manage that server's tunnel, publishing and
 *  per-Space revocation remotely; phones never hold `admin`.) */
export const LOCAL_ONLY_METHODS: ReadonlySet<string> = new Set([
  "remote.cloudSession",
  "remote.issueGrant",
  "remote.revokeGrant",
  "remote.pendingRevocations",
  "remote.accountServers",
  "local.listDir",
  "browser.next",
  "browser.respond",
  "vault.openEnvelope",
  "vault.openJoinProfile",
  "vault.signEnvelope",
  "vault.signDeviceKey",
]);

/** Reading another browser on this computer (its passwords, cookies, history) or removing this computer's notes is for
 *  the person sitting at it. No Melon client asks another machine for these (`spaces.*` is never forwarded). */
const LOCAL_ONLY_FAMILY = /^(spaces\.(import[A-Z]\w*|noteTree|removeNotes)|notes\.removeSpace)$/;

const PREFIX_SCOPE: Record<string, Scope> = {
  spaces: "spaces",
  profiles: "spaces",
  activity: "spaces",
  fs: "fs",
  git: "git",
  pty: "pty",
  agents: "agents",
  search: "search",
  lsp: "lsp",
  notes: "notes",
  tasks: "tasks",
  mcp: "mcp",
  secrets: "secrets",
  ssh: "admin",
  remote: "admin",
  devices: "devices",
  pairing: "devices",
};

export function scopeForMethod(method: string): Scope {
  // Harmless facts every paired device needs: where it is and where it can be reached next time.
  if (method === "remote.info" || method === "remote.endpoint") return "spaces";
  // Account access (docs/ACCOUNT-ACCESS.md): every device may read it; the handler decides who may change what
  // (credential holders anything, everyone else only narrowing).
  if (method === "account.access.get" || method === "account.access.set" || method === "account.access.remove" || method === "account.access.clear") return "spaces";
  const prefix = method.split(".")[0] ?? "";
  return PREFIX_SCOPE[prefix] ?? "admin";
}

/** Methods a REMOTE device may never call on the environment, regardless of scope (they would let one paired
 *  device reconfigure trust for all others or pivot to other hosts). `admin` is required for them. */
export function authorize(p: Principal, method: string): void {
  if (p.kind === "local") {
    if (!isAllowed(p.tool, method))
      throw new RpcError("permission_denied", `capability denied: ${p.tool} may not call ${method}`);
    return;
  }
  if (LOCAL_ONLY_METHODS.has(method) || LOCAL_ONLY_FAMILY.test(method))
    throw new RpcError("permission_denied", `${method} is only available to this machine's Melon`);
  const need = scopeForMethod(method);
  if (p.spaces && (need === "admin" || need === "secrets" || need === "ports"))
    throw new RpcError("permission_denied", `${method} is not available to a Space-restricted device`, { scope: need });
  if (p.scopes.includes("*") || p.scopes.includes(need)) return;
  throw new RpcError("permission_denied", `scope '${need}' required for ${method}`, { scope: need });
}

/** Methods worth an audit record (mutating / execution / secrets). */
const SENSITIVE =
  /^(pty\.create|pty\.kill|secrets\.|fs\.(write|delete|rename|upload|copy|mkdir)|git\.(commit|push|pull|checkout|discard|worktree\w+|prCreate)|agents\.(start|sendMessage|permission|interrupt)|remote\.|spaces\.(create|delete|update))/;
export const isSensitive = (method: string): boolean => SENSITIVE.test(method);
