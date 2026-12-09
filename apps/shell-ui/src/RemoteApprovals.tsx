/**
 * What the Core asks the person while Melon works in the background (macOS RemoteApprovals.swift, SshPasswordPrompt.swift,
 * AgentsSettings.swift McpPairingApprovals):
 *
 * - an SSH host wants a password (`ssh.passwordRequest`): the sign-in alert, answered with `ssh.answerPassword`; closed
 *   when the request is settled elsewhere (`ssh.passwordSettled`: the Space editor's field, a timeout);
 * - a new device asks to pair with this computer's Melon Server (`pairing.request`): a card with the words to compare and
 *   the Terminal / Agents scopes; closed on `pairing.resolved` or when it expires;
 * - an MCP client asks to manage Melon's agents (`agentMcp.pairing`): a card with the access level.
 *
 * Requests that arrived before this window listened are asked for at start (`ssh.pendingPasswords`, `pairing.pending`,
 * `agentMcp.pairings`). The cards stack in the window's top-right corner, as macOS's do in the screen's; ✕ means "decide
 * later" (the request stays in Settings ▸ Connections or Agents).
 */
import type { Host } from "@melon/bridge";
import { forwardRef, useEffect, useRef, useState, type ReactNode } from "react";
import { callCore } from "./core.js";
import { displayHost } from "./RemoteHostSetup.js";
import { Line, type LineName } from "./settingsKit.js";
import "./remote-approvals.css";

interface PasswordRequest {
  requestId: string;
  host: string;
  attempt: number;
  reason?: string;
}
interface PairingRequest {
  requestId: string;
  name: string;
  platform?: string;
  words: string;
  scopes: string[];
  spaces?: string[];
  expiresAt: number;
}
/** Another of the account's devices asking to be let into the encrypted sync (Settings ▸ Account & Sync lists it too). */
interface VaultRequest {
  deviceId: string;
  name: string;
  platform?: string;
  words?: string | string[];
  expiresAt?: number;
}
interface McpPairing {
  pairingId: string;
  label: string;
  cwd?: string;
  expiresAt: number;
}

/** The access levels, lowest first (AgentsSettings.swift McpAccessLevel). */
const ACCESS = [
  { id: "read-only", title: "Read only", detail: "Lists, reads and waits on sessions. Changes nothing." },
  { id: "approval-required", title: "Ask first", detail: "Also starts and messages sessions that ask you before they act." },
  { id: "auto-accept-edits", title: "Accept edits", detail: "Also sessions that edit files without asking." },
  { id: "auto", title: "Auto", detail: "Also sessions in Auto mode." },
  { id: "full-access", title: "Full access", detail: "Any session, including Full access ones." },
] as const;

function deviceGlyph(platform?: string): LineName {
  switch (platform?.toLowerCase()) {
    case "ios":
    case "iphone":
      return "iphone";
    case "ipados":
    case "ipad":
      return "ipad";
    case "linux":
      return "server.rack";
    case "win32":
    case "windows":
      return "pc";
    default:
      return "laptopcomputer";
  }
}
function platformName(platform?: string): string {
  switch (platform?.toLowerCase()) {
    case "darwin":
    case "macos":
    case "mac":
      return "Mac";
    case "ios":
    case "iphone":
      return "iPhone";
    case "ipados":
    case "ipad":
      return "iPad";
    case "linux":
      return "Linux";
    case "win32":
    case "windows":
      return "Windows";
    case undefined:
    case "":
      return "Unknown device";
    default:
      return platform!;
  }
}

export interface RemoteAsks {
  password?: PasswordRequest;
  pairings: PairingRequest[];
  mcp: McpPairing[];
  vault: VaultRequest[];
  /** Something to show. */
  any: boolean;
  answerPassword(id: string, password: string | null): void;
  /** Close a card without deciding (it stays pending). */
  later(id: string): void;
  done(id: string): void;
}

/** Follows the Core's requests for this window. */
export function useRemoteAsks(host: Host): RemoteAsks {
  const [passwords, setPasswords] = useState<PasswordRequest[]>([]);
  const [pairings, setPairings] = useState<PairingRequest[]>([]);
  const [mcp, setMcp] = useState<McpPairing[]>([]);
  const [vault, setVault] = useState<VaultRequest[]>([]);
  const [deferred, setDeferred] = useState<Set<string>>(new Set());
  const [, setTick] = useState(0);

  useEffect(() => {
    let alive = true;
    const quiet = <T,>(m: string) => callCore<T>(host, m as never, {}, 6000).catch(() => undefined);
    const load = (wait = 1000) =>
      void Promise.all([quiet<PasswordRequest[]>("ssh.pendingPasswords"), quiet<PairingRequest[]>("pairing.pending"), quiet<McpPairing[]>("agentMcp.pairings")]).then(
        ([pw, pr, mc]) => {
          if (!alive) return;
          if (pw) setPasswords(pw);
          if (pr) setPairings(pr);
          if (mc) setMcp(mc);
          // The Core may still be starting.
          if (!pw && !pr && !mc) setTimeout(() => alive && load(Math.min(wait * 2, 15_000)), wait);
        },
      );
    load();
    const stop = host.listen((e) => {
      if (e.type !== "core.event") return;
      const p = (e.payload ?? {}) as Record<string, unknown>;
      switch (e.event) {
        case "ssh.passwordRequest":
          setPasswords((l) => [...l.filter((x) => x.requestId !== p.requestId), p as unknown as PasswordRequest]);
          break;
        case "ssh.passwordSettled":
          setPasswords((l) => l.filter((x) => x.requestId !== p.requestId));
          break;
        case "pairing.request":
          setPairings((l) => [...l.filter((x) => x.requestId !== p.requestId), p as unknown as PairingRequest]);
          break;
        case "pairing.resolved":
          setPairings((l) => l.filter((x) => x.requestId !== p.requestId));
          break;
        case "agentMcp.pairing":
          setMcp((l) => [...l.filter((x) => x.pairingId !== p.pairingId), p as unknown as McpPairing]);
          break;
        case "agentMcp.pairingResolved":
          setMcp((l) => l.filter((x) => x.pairingId !== p.pairingId));
          break;
      }
    });
    // A device waiting to join the account's encrypted sync is found in the Core's cloud status (no event carries it).
    const vaultLoad = () =>
      void callCore<{ vault?: { requests?: VaultRequest[] } | null }>(host, "cloud.status" as never, {}, 6000).then(
        (st) => alive && setVault(st?.vault?.requests ?? []),
        () => undefined,
      );
    vaultLoad();
    const vaultTimer = setInterval(vaultLoad, 5000);
    // Expired requests leave by themselves.
    const t = setInterval(() => setTick((n) => n + 1), 1000);
    // A request made before this window's event stream was up (the Core connects remote Spaces as it starts) is never
    // pushed again: the Core's pending list is asked for now and then, so it still shows.
    const again = setInterval(() => load(), 10_000);
    return () => {
      alive = false;
      stop();
      clearInterval(t);
      clearInterval(again);
      clearInterval(vaultTimer);
    };
  }, [host]);

  const now = Date.now();
  const shownPairings = pairings.filter((r) => r.expiresAt - now > 1000 && !deferred.has(r.requestId));
  const shownMcp = mcp.filter((r) => r.expiresAt - now > 1000 && !deferred.has(r.pairingId));
  const shownVault = vault.filter((r) => (!r.expiresAt || r.expiresAt - now > 1000) && !deferred.has(r.deviceId));
  const password = passwords[0];
  const any = !!password || shownPairings.length > 0 || shownMcp.length > 0 || shownVault.length > 0;
  const key = `${password?.requestId}|${shownPairings.map((r) => r.requestId).join()}|${shownMcp.map((r) => r.pairingId).join()}|${shownVault.map((r) => r.deviceId).join()}`;
  const shown = useRef(key);
  useEffect(() => {
    if (shown.current === key) return;
    shown.current = key;
    window.dispatchEvent(new CustomEvent("melon-overlay-changed"));
  }, [key]);
  return {
    password,
    pairings: shownPairings,
    mcp: shownMcp,
    vault: shownVault,
    any,
    answerPassword: (id, pw) => {
      setPasswords((l) => l.filter((x) => x.requestId !== id));
      void callCore(host, "ssh.answerPassword" as never, { requestId: id, password: pw }, 10_000).catch(() => {});
    },
    later: (id) => setDeferred((d) => new Set(d).add(id)),
    done: (id) => {
      setPairings((l) => l.filter((x) => x.requestId !== id));
      setMcp((l) => l.filter((x) => x.pairingId !== id));
      setVault((l) => l.filter((x) => x.deviceId !== id));
    },
  };
}

/** The sign-in alert (SshPasswordPrompt: an NSAlert sheet, 292 wide, lock icon, Sign In / Cancel). */
export const SshPasswordDialog = forwardRef<HTMLDivElement, { host: Host; request: PasswordRequest; answer(pw: string | null): void }>(
  function SshPasswordDialog({ host, request, answer }, ref) {
    const [password, setPassword] = useState("");
    const [dest, setDest] = useState<string | null>(null);
    const name = displayHost(request.host);
    useEffect(() => {
      setPassword("");
      void callCore<{ hostName: string; user: string } | null>(host, "ssh.resolve" as never, { host: request.host }, 10_000).then(
        (r) => setDest(r ? (r.user ? `${r.user}@${r.hostName}` : r.hostName) : name),
        () => setDest(name),
      );
    }, [host, request.requestId, request.host, name]);
    const again = request.attempt > 1;
    const submit = () => answer(password ? password : null);
    return (
      <div
        ref={ref}
        className="ssh-alert"
        role="alertdialog"
        aria-label={again ? "That password wasn't accepted" : `Sign in to ${name}`}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            answer(null);
          }
        }}
      >
        <span className="ssh-alert-icon">
          <Line name="lock.fill" size={56} weight="regular" />
        </span>
        <strong>{again ? "That password wasn't accepted" : `Sign in to ${name}`}</strong>
        {request.reason && <p>{request.reason}</p>}
        <p>
          {again ? `Try the password for ${dest ?? name} again.` : `Enter the password or verification code for ${dest ?? name}.`} Melon keeps it only until
          you quit.
        </p>
        <input
          type="password"
          autoFocus
          placeholder="Password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            submit();
          }}
        />
        <div className="ssh-alert-buttons">
          <button type="button" onClick={() => answer(null)}>
            Cancel
          </button>
          <button type="button" className="default" onClick={submit}>
            Sign In
          </button>
        </div>
      </div>
    );
  },
);

/** The stacked cards (ApprovalPanels: 380 wide, 12 from the corner, 10 apart). */
export const ApprovalStack = forwardRef<HTMLDivElement, { host: Host; asks: RemoteAsks }>(function ApprovalStack({ host, asks }, ref) {
  const call = (method: string, params: object) => callCore(host, method as never, params, 30_000);
  return (
    <div ref={ref} className="approval-stack">
      {asks.pairings.map((r) => (
        <PairingCard
          key={r.requestId}
          request={r}
          approve={async (scopes) => {
            await call("pairing.approve", { requestId: r.requestId, scopes });
            asks.done(r.requestId);
          }}
          decline={async () => {
            await call("pairing.deny", { requestId: r.requestId });
            asks.done(r.requestId);
          }}
          close={() => asks.later(r.requestId)}
        />
      ))}
      {asks.vault.map((r) => (
        <VaultCard
          key={r.deviceId}
          request={r}
          approve={async () => {
            await call("cloud.vault.approve", { deviceId: r.deviceId });
            asks.done(r.deviceId);
          }}
          decline={async () => {
            await call("cloud.vault.decline", { deviceId: r.deviceId });
            asks.done(r.deviceId);
          }}
          close={() => asks.later(r.deviceId)}
        />
      ))}
      {asks.mcp.map((r) => (
        <McpCard
          key={r.pairingId}
          request={r}
          approve={async (access) => {
            await call("agentMcp.answerPairing", { pairingId: r.pairingId, approve: true, access });
            asks.done(r.pairingId);
          }}
          decline={async () => {
            await call("agentMcp.answerPairing", { pairingId: r.pairingId, approve: false });
            asks.done(r.pairingId);
          }}
          close={() => asks.later(r.pairingId)}
        />
      ))}
    </div>
  );
});

/** One approval card: icon, title, detail, a body, and Decline / Approve. A failure stays on the card. */
function ApprovalCard(p: {
  glyph: LineName;
  title: string;
  subtitle: string;
  approveTitle: string;
  approve(): Promise<void>;
  decline(): Promise<void>;
  close(): void;
  children: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const act = (f: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    f()
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(false));
  };
  return (
    <div
      className="approval-card"
      role="dialog"
      aria-label={p.title}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key === "Escape") p.close();
        else if (e.key === "Enter" && !(e.target instanceof HTMLButtonElement) && !busy) act(p.approve);
      }}
    >
      <div className="ac-head">
        <span className="ac-icon">
          <Line name={p.glyph} size={15} />
        </span>
        <span className="ac-titles">
          <strong>{p.title}</strong>
          <small>{p.subtitle}</small>
        </span>
        <button type="button" className="ac-close" title="Decide later" aria-label="Decide later" onClick={p.close}>
          <Line name="xmark" size={9} weight="bold" />
        </button>
      </div>
      {p.children}
      {error && <p className="ac-error">{error}</p>}
      <div className="ac-buttons">
        {busy && <span className="ac-spinner" />}
        <span className="ac-grow" />
        <button type="button" className="ac-button destructive" disabled={busy} onClick={() => act(p.decline)}>
          Decline
        </button>
        <button type="button" className="ac-button prominent" disabled={busy} onClick={() => act(p.approve)}>
          {p.approveTitle}
        </button>
      </div>
    </div>
  );
}

function PairingCard({ request: r, approve, decline, close }: { request: PairingRequest; approve(scopes: string[]): Promise<void>; decline(): Promise<void>; close(): void }) {
  const [terminal, setTerminal] = useState(true);
  const [agents, setAgents] = useState(true);
  const scopes = r.scopes.filter((s) => (s === "pty" ? terminal : s === "agents" ? agents : true));
  return (
    <ApprovalCard
      glyph={deviceGlyph(r.platform)}
      title={`${r.name} wants to use this PC`}
      subtitle={`${platformName(r.platform)} · a new device pairing with Melon Server here`}
      approveTitle="Approve"
      approve={() => approve(scopes)}
      decline={decline}
      close={close}
    >
      <div className="ac-body">
        <div className="ac-words">
          <b>{r.words}</b>
          <small>Approve only if {r.name} shows these same words. If you didn't just try to pair a device, decline.</small>
        </div>
        {(r.scopes.includes("pty") || r.scopes.includes("agents")) && (
          <div className="ac-scopes">
            <span>Allow</span>
            {r.scopes.includes("pty") && (
              <label>
                <input type="checkbox" checked={terminal} onChange={(e) => setTerminal(e.target.checked)} />
                Terminal
              </label>
            )}
            {r.scopes.includes("agents") && (
              <label>
                <input type="checkbox" checked={agents} onChange={(e) => setAgents(e.target.checked)} />
                Agents
              </label>
            )}
          </div>
        )}
        {r.spaces && r.spaces.length > 0 && <small className="ac-note">{r.spaces.length === 1 ? "Limited to 1 Space." : `Limited to ${r.spaces.length} Spaces.`}</small>}
      </div>
    </ApprovalCard>
  );
}

function VaultCard({ request: r, approve, decline, close }: { request: VaultRequest; approve(): Promise<void>; decline(): Promise<void>; close(): void }) {
  const words = Array.isArray(r.words) ? r.words.join(" ") : String(r.words ?? "");
  return (
    <ApprovalCard
      glyph={deviceGlyph(r.platform)}
      title={`${r.name} wants to sync`}
      subtitle={`${platformName(r.platform)} · signed in to your Melon account`}
      approveTitle="Approve"
      approve={approve}
      decline={decline}
      close={close}
    >
      <div className="ac-body">
        <div className="ac-words">
          <b>{words}</b>
          <small>Approve only if {r.name} shows these same words. Approving lets it read your synced Spaces and tabs.</small>
        </div>
      </div>
    </ApprovalCard>
  );
}

function McpCard({ request: r, approve, decline, close }: { request: McpPairing; approve(access: string): Promise<void>; decline(): Promise<void>; close(): void }) {
  const [access, setAccess] = useState<(typeof ACCESS)[number]["id"]>("approval-required");
  const level = ACCESS.find((a) => a.id === access)!;
  return (
    <ApprovalCard
      glyph="sparkles"
      title={`${r.label} wants to manage Melon's agents`}
      subtitle={`An MCP client on this PC${r.cwd ? ` · ${r.cwd}` : ""}`}
      approveTitle="Allow"
      approve={() => approve(access)}
      decline={decline}
      close={close}
    >
      <div className="ac-body tight">
        <select className="ac-menu" value={access} onChange={(e) => setAccess(e.target.value as typeof access)}>
          {ACCESS.map((a) => (
            <option key={a.id} value={a.id}>
              {a.title}
            </option>
          ))}
        </select>
        <small className="ac-detail">{level.detail} Approvals always wait for you.</small>
        <small className="ac-note">If you didn't just start an agent that uses Melon, decline.</small>
      </div>
    </ApprovalCard>
  );
}
