import type { Host } from "@melon/bridge";
import { useCallback, useEffect, useState } from "react";
import { callCore } from "./core.js";

export interface CloudStatus {
  configured: boolean;
  signedIn: boolean;
  phase: string;
  email?: string | null;
  pendingEmail?: string | null;
  deviceId?: string | null;
  sync?: { state: string; lastSyncedAt: number | null; message: string | null; outbox: number; pending: number; live: boolean };
}
interface VaultState {
  phase: "off" | "checking" | "setup" | "waiting" | "declined" | "ready" | "failed";
  holdsKey: boolean;
  myWords?: string;
  requests?: { deviceId: string; name: string; platform?: string; words: string }[];
  failure?: string | null;
  notice?: string | null;
}
interface CloudDevice {
  id: string;
  name: string;
  platform?: string;
  lastSeenAt: number;
  current?: boolean;
}

/** The account's status, kept fresh while it's wanted (the Core's events don't reach this page, so it asks). */
export function useCloudStatus(host: Host, every = 3000) {
  const [status, setStatus] = useState<CloudStatus | null>(null);
  const refresh = useCallback(async () => {
    try {
      setStatus(await callCore<CloudStatus>(host, "cloud.status", {}, 5000));
    } catch {
      // The Core isn't up yet.
    }
  }, [host]);
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), every);
    return () => clearInterval(timer);
  }, [refresh, every]);
  return { status, refresh };
}

const spaced = (w: unknown) => (Array.isArray(w) ? w.join(" ") : String(w ?? ""));

const label: Record<string, string> = {
  off: "Off",
  syncing: "Syncing…",
  synced: "Up to date",
  offline: "Offline",
  failed: "Failed",
  locked: "Waiting for the key",
  paused: "Paused",
};

/** Settings ▸ Account & Sync: sign in by emailed code, the end-to-end vault, devices, and what syncs. */
export function Account({ host }: { host: Host }) {
  const { status, refresh } = useCloudStatus(host);
  const [vault, setVault] = useState<VaultState | null>(null);
  const [devices, setDevices] = useState<readonly CloudDevice[]>([]);
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [recover, setRecover] = useState("");
  const [words, setWords] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const signedIn = !!status?.signedIn;
  const load = useCallback(async () => {
    if (!signedIn) return;
    const [v, d] = await Promise.all([
      callCore<VaultState>(host, "cloud.vault.state", {}, 6000).catch(() => undefined),
      callCore<{ devices: CloudDevice[] }>(host, "cloud.devices", {}, 8000).catch(() => undefined),
    ]);
    if (v) setVault(v);
    if (d) setDevices(d.devices);
  }, [host, signedIn]);
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 4000);
    return () => clearInterval(timer);
  }, [load]);

  const run = async <T,>(method: string, params: object = {}, then?: (r: T) => void) => {
    setBusy(true);
    setError(null);
    try {
      const r = await callCore<T>(host, method as never, params, 30_000);
      then?.(r);
      await refresh();
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!status) return <p className="note">Connecting to the Core…</p>;
  if (!status.configured) return <p className="note">Melon accounts aren't available in this build.</p>;

  return (
    <div className="connections account">
      {error && <p className="error">{error}</p>}
      {!signedIn && !status.pendingEmail && (
        <>
          <h4>Sign in</h4>
          <p className="note">Sign in to keep your Spaces, folders and tabs in step on every device. They're end-to-end encrypted.</p>
          <form className="row" onSubmit={(e) => { e.preventDefault(); void run("cloud.signIn.start", { email }); }}>
            <input type="email" placeholder="Email" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />
            <button disabled={busy || !email.includes("@")}>Send a code</button>
          </form>
        </>
      )}
      {!signedIn && status.pendingEmail && (
        <>
          <h4>Enter the code</h4>
          <p className="note">We sent a code to {status.pendingEmail}.</p>
          <form className="row" onSubmit={(e) => { e.preventDefault(); void run("cloud.signIn.verify", { code }, () => setCode("")); }}>
            <input placeholder="Code" value={code} onChange={(e) => setCode(e.target.value)} autoFocus />
            <button disabled={busy || code.trim().length < 4}>Verify</button>
            <button type="button" onClick={() => void run("cloud.signIn.cancel")}>Cancel</button>
          </form>
        </>
      )}
      {signedIn && (
        <>
          <h4>Account</h4>
          <ul className="servers">
            <li>
              <span className={`state ${status.sync?.state === "synced" ? "on" : status.sync?.state === "failed" ? "bad" : ""}`} />
              <div className="what">
                <strong>{status.email}</strong>
                <small>
                  {label[status.sync?.state ?? "off"] ?? status.sync?.state}
                  {status.sync?.message ? ` · ${status.sync.message}` : ""}
                  {status.sync && status.sync.outbox + status.sync.pending > 0 ? ` · ${status.sync.outbox + status.sync.pending} waiting` : ""}
                </small>
              </div>
              <button disabled={busy} onClick={() => void run("cloud.sync.pause", { paused: status.sync?.state !== "paused" })}>
                {status.sync?.state === "paused" ? "Resume" : "Pause"}
              </button>
              <button disabled={busy} onClick={() => void run("cloud.sync.now")}>Sync now</button>
              <button disabled={busy} onClick={() => void run("cloud.signOut")}>Sign out</button>
            </li>
          </ul>

          <h4>Encryption key</h4>
          {vault?.phase === "setup" && (
            <>
              <p className="note">Your data is encrypted with a key only your devices hold. Create it, and keep the recovery words somewhere safe.</p>
              {words ? (
                <>
                  <p className="words">{words}</p>
                  <button disabled={busy} onClick={() => void run("cloud.vault.setup", { saved: true }, () => setWords(null))}>I've saved them</button>
                </>
              ) : (
                <button disabled={busy} onClick={() => void run<{ words: unknown }>("cloud.vault.setup.prepare", {}, (r) => setWords(spaced(r.words)))}>Create the key</button>
              )}
            </>
          )}
          {vault?.phase === "waiting" && (
            <>
              <p className="note">Approve this device on one that's signed in. They should show these words:</p>
              <p className="words">{spaced(vault.myWords)}</p>
              <button disabled={busy} onClick={() => void run("cloud.vault.askAgain")}>Ask again</button>
            </>
          )}
          {(vault?.phase === "waiting" || vault?.phase === "declined" || vault?.phase === "failed") && (
            <form className="row" onSubmit={(e) => { e.preventDefault(); void run("cloud.vault.recover", { words: recover }); }}>
              <input placeholder="Or type your recovery words" value={recover} onChange={(e) => setRecover(e.target.value)} />
              <button disabled={busy || !recover.trim()}>Recover</button>
            </form>
          )}
          {vault?.phase === "ready" && <p className="note">This device has the key.{vault.notice ? ` ${vault.notice}` : ""}</p>}
          {vault?.failure && <p className="error">{vault.failure}</p>}
          {vault?.requests?.map((r) => (
            <div key={r.deviceId} className="pending">
              <div className="what">
                <strong>{r.name} wants the key</strong>
                <small>Only approve it if it shows these words: {spaced(r.words)}</small>
              </div>
              <button disabled={busy} onClick={() => void run("cloud.vault.approve", { deviceId: r.deviceId })}>Approve</button>
              <button disabled={busy} onClick={() => void run("cloud.vault.decline", { deviceId: r.deviceId })}>Decline</button>
            </div>
          ))}

          <h4>Devices</h4>
          <ul className="servers">
            {devices.map((d) => (
              <li key={d.id}>
                <span className={`state ${d.current ? "on" : ""}`} />
                <div className="what">
                  <strong>{d.name}{d.current ? " (this computer)" : ""}</strong>
                  <small>{d.platform ?? ""}</small>
                </div>
                {!d.current && (
                  <button disabled={busy} onClick={() => void run("cloud.removeDevice", { id: d.id })}>Remove</button>
                )}
              </li>
            ))}
          </ul>
          <button
            disabled={busy}
            onClick={() => {
              if (confirm("Delete your account and everything synced to it? This can't be undone.")) void run("cloud.deleteAccount", { confirm: true });
            }}
          >
            Delete account…
          </button>
        </>
      )}
    </div>
  );
}
