/**
 * What the Core asks the person while Melon works in the background (macOS RemoteApprovals.swift, SshPasswordPrompt.swift,
 * AgentsSettings.swift McpPairingApprovals):
 *
 * - an SSH host wants a password (`ssh.passwordRequest`): the sign-in alert, answered with `ssh.answerPassword`; closed
 *   when the request is settled elsewhere (`ssh.passwordSettled`: the Space editor's field, a timeout);
 * - a new device asks to pair with this computer's Melon Server (`pairing.request`): a card with the words to compare and
 *   the Terminal / Agents scopes; closed on `pairing.resolved` or when it expires;
 * - an MCP client asks to manage Melon's agents (`agentMcp.pairing`): a card with the access level;
 * - another device of the account asks to open a Space this computer owns (`cloud.shares.status`): a card naming both.
 *
 * Requests that arrived before this window listened are asked for at start (`ssh.pendingPasswords`, `pairing.pending`,
 * `agentMcp.pairings`). The cards stack in the window's top-right corner, as macOS's do in the screen's; ✕ means "decide
 * later" (the request stays in Settings ▸ Connections or Agents).
 */
import type { Host } from "@melon/bridge";
import { forwardRef, useEffect, useRef, useState, type ReactNode } from "react";
import { callCore } from "./core.js";
import { onLinux } from "./os.js";
import { displayHost } from "./RemoteHostSetup.js";
import { Line, type LineName } from "./settingsKit.js";
import "./remote-approvals.css";
import { WINDOW_ROLE } from "./windowRole.js";
import { t as tr } from "@melon/i18n";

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
  requestedAt?: number;
  expiresAt?: number;
  unsigned?: boolean;
}
/** A device asking again is a new request: closing one card doesn't silence the next (CloudVault `requestKey`). */
const vaultKey = (r: VaultRequest) => `${r.deviceId}@${Math.floor((r.requestedAt ?? 0) / 1000)}`;
/** A device of the account asking to open a Space (core/src/cloud/shares.ts). */
interface GrantRequest {
  grantId: string;
  spaceId: string;
  spaceName: string;
  deviceName: string;
  platform?: string;
  edPub: string;
  encPub: string;
}
interface McpPairing {
  pairingId: string;
  label: string;
  cwd?: string;
  expiresAt: number;
}

/** The access levels, lowest first (AgentsSettings.swift McpAccessLevel). */
const ACCESS = [
  { id: "read-only", title: tr("Read only"), detail: tr("Lists, reads and waits on sessions. Changes nothing.") },
  { id: "approval-required", title: tr("Ask first"), detail: tr("Also starts and messages sessions that ask you before they act.") },
  { id: "auto-accept-edits", title: tr("Accept edits"), detail: tr("Also sessions that edit files without asking.") },
  { id: "auto", title: tr("Auto"), detail: tr("Also sessions in Auto mode.") },
  { id: "full-access", title: tr("Full access"), detail: tr("Any session, including Full access ones.") },
] as const;

function deviceGlyph(platform?: string): LineName {
  switch (platform?.toLowerCase()) {
    case "ios":
    case "iphone":
    case "android":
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
    case "android":
      return "Android";
    case "linux":
      return "Linux";
    case "win32":
    case "windows":
      return "Windows";
    case undefined:
    case "":
      return tr("Unknown device");
    default:
      return platform!;
  }
}

export interface RemoteAsks {
  password?: PasswordRequest;
  pairings: PairingRequest[];
  mcp: McpPairing[];
  vault: VaultRequest[];
  grants: GrantRequest[];
  /** This computer waits to be let into the account's encrypted sync: the words the approving device should show. */
  waiting?: string;
  closeWaiting(): void;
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
  const [waiting, setWaiting] = useState<string>();
  const [grants, setGrants] = useState<GrantRequest[]>([]);
  // Shown once for each time this computer starts waiting (CloudVault `showWaiting`).
  const waitingClosed = useRef(false);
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
    /** Join requests already told about with a system notification. */
    const told = new Set<string>();
    const vaultLoad = () =>
      void callCore<{ vault?: { requests?: VaultRequest[]; phase?: string; myWords?: string | null } | null }>(host, "cloud.status" as never, {}, 6000).then(
        (st) => {
          if (!alive) return;
          setVault(st?.vault?.requests ?? []);
          // Melon in the background, minimized or the screen locked: a notification too (CloudVault.prompt).
          for (const r of WINDOW_ROLE === "primary" ? (st?.vault?.requests ?? []) : []) {
            const key = vaultKey(r);
            if (!r.words || told.has(key)) continue;
            told.add(key);
            const words = Array.isArray(r.words) ? r.words.join(" ") : r.words;
            host.send({ type: "app.notify", title: tr("Approve {name}?", { name: r.name }), body: tr("It wants to sync with your Melon account. Open Melon to compare the codes: {words}", { words }), inactiveOnly: true });
          }
          const words = st?.vault?.phase === "waiting" ? (st.vault.myWords ?? undefined) : undefined;
          if (!words) waitingClosed.current = false;
          setWaiting(waitingClosed.current ? undefined : words);
        },
        () => undefined,
      );
    const grantLoad = () =>
      void callCore<{ grants?: GrantRequest[] }>(host, "cloud.shares.status" as never, {}, 6000).then(
        (st) => alive && setGrants(st?.grants ?? []),
        () => undefined,
      );
    vaultLoad();
    grantLoad();
    const vaultTimer = setInterval(() => {
      vaultLoad();
      grantLoad();
    }, 5000);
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
  const shownVault = vault.filter((r) => (!r.expiresAt || r.expiresAt - now > 1000) && !deferred.has(vaultKey(r)));
  const shownGrants = grants.filter((r) => !deferred.has(r.grantId));
  const password = passwords[0];
  const any = !!password || shownPairings.length > 0 || shownMcp.length > 0 || shownVault.length > 0 || shownGrants.length > 0 || !!waiting;
  const key = `${password?.requestId}|${shownPairings.map((r) => r.requestId).join()}|${shownMcp.map((r) => r.pairingId).join()}|${shownVault.map(vaultKey).join()}|${waiting ?? ""}|${shownGrants.map((r) => r.grantId).join()}`;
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
    grants: shownGrants,
    any,
    answerPassword: (id, pw) => {
      setPasswords((l) => l.filter((x) => x.requestId !== id));
      void callCore(host, "ssh.answerPassword" as never, { requestId: id, password: pw }, 10_000).catch(() => {});
    },
    later: (id) => setDeferred((d) => new Set(d).add(id)),
    waiting,
    closeWaiting: () => {
      waitingClosed.current = true;
      setWaiting(undefined);
    },
    done: (id) => {
      setPairings((l) => l.filter((x) => x.requestId !== id));
      setMcp((l) => l.filter((x) => x.pairingId !== id));
      setVault((l) => l.filter((x) => x.deviceId !== id));
      setGrants((l) => l.filter((x) => x.grantId !== id));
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
        aria-label={again ? tr("That password wasn't accepted") : tr("Sign in to {name}", { name })}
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
        <strong>{again ? tr("That password wasn't accepted") : tr("Sign in to {name}", { name })}</strong>
        {request.reason && <p>{request.reason}</p>}
        <p>
          {again ? tr("Try the password for {value} again.", { value: dest ?? name }) : tr("Enter the password or verification code for {value}.", { value: dest ?? name })}{" "}{tr("Melon keeps it only until you quit.")}</p>
        <input
          type="password"
          autoFocus
          placeholder={tr("Password")}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            submit();
          }}
        />
        <div className="ssh-alert-buttons">
          <button type="button" onClick={() => answer(null)}>{tr("Cancel")}</button>
          <button type="button" className="default" onClick={submit}>{tr("Sign In")}</button>
        </div>
      </div>
    );
  },
);

/** The stacked cards (ApprovalPanels: 380 wide, 12 from the corner, 10 apart). */
export const ApprovalStack = forwardRef<HTMLDivElement, { host: Host; asks: RemoteAsks; useRecoveryKey(): void }>(function ApprovalStack({ host, asks, useRecoveryKey }, ref) {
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
      {asks.waiting && (
        <WaitingCard
          words={asks.waiting}
          recover={() => {
            asks.closeWaiting();
            useRecoveryKey();
          }}
          close={asks.closeWaiting}
        />
      )}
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
          close={() => asks.later(vaultKey(r))}
        />
      ))}
      {asks.grants.map((r) => (
        <ApprovalCard
          key={r.grantId}
          glyph={deviceGlyph(r.platform)}
          title={tr("Let {deviceName} open “{spaceName}”?", { deviceName: r.deviceName, spaceName: r.spaceName })}
          subtitle={tr("{value} · signed in to your Melon account", { value: platformName(r.platform) })}
          approveTitle={tr("Approve")}
          approve={async () => {
            // The server running the Space lets the device's key in; the grant sealed to it travels through the account.
            const request = { edPub: r.edPub, encPub: r.encPub, name: r.deviceName, ...(r.platform ? { platform: r.platform } : {}) };
            const { sealed } = (await callCore(host, "remote.issueGrant" as never, { spaceId: r.spaceId, request }, 90_000)) as { sealed: string };
            await call("cloud.shares.issue", { grantId: r.grantId, sealed });
            asks.done(r.grantId);
          }}
          decline={async () => {
            await call("cloud.shares.decline", { grantId: r.grantId });
            asks.done(r.grantId);
          }}
          close={() => asks.later(r.grantId)}
        >
          <div className="ac-body">
            <small className="ac-note">{tr("It can use this Space’s files, terminals and agents on the computer that runs it, and nothing else. You can revoke it any time by turning off the Space’s sync with “Remove from all devices”.")}</small>
          </div>
        </ApprovalCard>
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
        <button type="button" className="ac-close" title={tr("Decide later")} aria-label={tr("Decide later")} onClick={p.close}>
          <Line name="xmark" size={9} weight="bold" />
        </button>
      </div>
      {p.children}
      {error && <p className="ac-error">{error}</p>}
      <div className="ac-buttons">
        {busy && <span className="ac-spinner" />}
        <span className="ac-grow" />
        <button type="button" className="ac-button destructive" disabled={busy} onClick={() => act(p.decline)}>{tr("Decline")}</button>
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
      title={tr("{name} wants to use this PC", { name: r.name })}
      subtitle={tr("{value} · a new device pairing with Melon Server here", { value: platformName(r.platform) })}
      approveTitle={tr("Approve")}
      approve={() => approve(scopes)}
      decline={decline}
      close={close}
    >
      <div className="ac-body">
        <div className="ac-words">
          <b>{r.words}</b>
          <small>{tr("Approve only if {name} shows these same words. If you didn't just try to pair a device, decline.", { name: r.name })}</small>
        </div>
        {(r.scopes.includes("pty") || r.scopes.includes("agents")) && (
          <div className="ac-scopes">
            <span>{tr("Allow")}</span>
            {r.scopes.includes("pty") && (
              <label>
                <input type="checkbox" checked={terminal} onChange={(e) => setTerminal(e.target.checked)} />{tr("Terminal")}</label>
            )}
            {r.scopes.includes("agents") && (
              <label>
                <input type="checkbox" checked={agents} onChange={(e) => setAgents(e.target.checked)} />{tr("Agents")}</label>
            )}
          </div>
        )}
        {r.spaces && r.spaces.length > 0 && <small className="ac-note">{r.spaces.length === 1 ? tr("Limited to 1 Space.") : tr("Limited to {count} Spaces.", { count: r.spaces.length })}</small>}
      </div>
    </ApprovalCard>
  );
}

/** This computer waiting to be approved (macOS VaultViews.swift `VaultWaitingCard`). */
function WaitingCard({ words, recover, close }: { words: string; recover(): void; close(): void }) {
  return (
    <div className="approval-card" role="dialog" aria-label={tr("Approve this computer on another device")} tabIndex={-1} onKeyDown={(e) => e.key === "Escape" && close()}>
      <div className="ac-head">
        <span className="ac-icon">
          <Line name="lock.shield" size={15} />
        </span>
        <span className="ac-titles">
          <strong>{onLinux ? tr("Approve this computer on another device") : tr("Approve this PC on another device")}</strong>
          <small>{onLinux ? tr("Your sync is end-to-end encrypted. Open Melon on a device signed in to your account and approve this computer.") : tr("Your sync is end-to-end encrypted. Open Melon on a device signed in to your account and approve this PC.")}</small>
        </span>
      </div>
      <div className="ac-body">
        <div className="ac-words">
          <b>{words}</b>
          <small>{tr("The other device shows these words. Approve only if they match.")}</small>
        </div>
      </div>
      <div className="ac-buttons">
        <button type="button" className="ac-button" onClick={recover}>{tr("Use Recovery Key…")}</button>
        <span className="ac-grow" />
        <button type="button" className="ac-button" onClick={close}>{tr("Later")}</button>
      </div>
    </div>
  );
}

function VaultCard({ request: r, approve, decline, close }: { request: VaultRequest; approve(): Promise<void>; decline(): Promise<void>; close(): void }) {
  const words = Array.isArray(r.words) ? r.words.join(" ") : String(r.words ?? "");
  return (
    <ApprovalCard
      glyph={deviceGlyph(r.platform)}
      title={tr("{name} wants to sync", { name: r.name })}
      subtitle={tr("{value} · signed in to your Melon account", { value: platformName(r.platform) })}
      approveTitle={tr("Approve")}
      approve={approve}
      decline={decline}
      close={close}
    >
      <div className="ac-body">
        <div className="ac-words">
          <b>{words}</b>
          <small>{tr("Approve only if {name} shows these same words. Approving lets it read your synced Spaces and tabs.", { name: r.name })}</small>
          {r.unsigned && <small>{tr("It runs an older Melon that doesn't sign its key: update it first if you can.")}</small>}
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
      title={tr("{label} wants to manage Melon's agents", { label: r.label })}
      subtitle={[tr("An MCP client on this PC"), r.cwd].filter(Boolean).join(" · ")}
      approveTitle={tr("Allow")}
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
        <small className="ac-detail">{tr("{detail} Approvals always wait for you.", { detail: level.detail })}</small>
        <small className="ac-note">{tr("If you didn't just start an agent that uses Melon, decline.")}</small>
      </div>
    </ApprovalCard>
  );
}
