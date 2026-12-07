import type { Host } from "@melon/bridge";
import { useCallback, useEffect, useState } from "react";
import { callCore } from "./core.js";
import { Card, Field, Line, Row, Section, SoftButton, Toggle, type LineName } from "./settingsKit.js";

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

/** Settings ▸ Account & Sync, laid out as on macOS: sign in by emailed code, then the account, the end-to-end vault and devices. */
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

  if (!status) return <p className="sd-lead">Connecting to the Core…</p>;
  if (!status.configured)
    return (
      <Card>
        <Row icon="icloud.slash" title="Melon Cloud isn't part of this build" detail="Sync and accounts come with the official Melon from melon.surf." />
      </Card>
    );

  const sync = status.sync;
  const paused = sync?.state === "paused";
  const waiting = sync ? sync.outbox + sync.pending : 0;
  const statusLine =
    (label[sync?.state ?? "off"] ?? sync?.state ?? "") + (sync?.message ? ` · ${sync.message}` : "") + (waiting > 0 ? ` · ${waiting} waiting` : "");
  const errorLine = error && (
    <p className="sd-error">
      <Line name="exclamationmark.triangle.fill" size={12} /> {error}
    </p>
  );

  if (!signedIn)
    return (
      <div className="sd-stack">
        <Section title="Sync">
          <div className="sd-card sd-pad">
            <div className="sd-hero">
              <span className="sd-hero-icon">
                <Line name="arrow.triangle.2.circlepath" size={22} />
              </span>
              <div>
                <strong>Your Spaces on every device</strong>
                <p>Spaces, folders, pinned and open tabs follow you. Close a tab here and it closes everywhere. Works offline and catches up when you're back.</p>
              </div>
            </div>
            {!status.pendingEmail ? (
              <form
                className="sd-inline"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (email.includes("@")) void run("cloud.signIn.start", { email: email.trim() });
                }}
              >
                <Field value={email} set={setEmail} placeholder="you@example.com" icon="envelope" type="email" autoFocus />
                <SoftButton type="submit" prominent disabled={busy || !email.includes("@")}>
                  {busy ? "Sending…" : "Email Me a Code"}
                </SoftButton>
              </form>
            ) : (
              <>
                <p className="sd-lead">Enter the code sent to {status.pendingEmail}.</p>
                <form
                  className="sd-inline"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void run("cloud.signIn.verify", { code }, () => setCode(""));
                  }}
                >
                  <Field value={code} set={setCode} placeholder="123456" icon="number" mono width={170} autoFocus />
                  <SoftButton type="submit" prominent disabled={busy || code.trim().length < 4}>
                    Sign In
                  </SoftButton>
                  <span className="sd-grow" />
                  <button type="button" className="sd-textlink" onClick={() => void run("cloud.signIn.cancel")}>
                    Use another email
                  </button>
                </form>
              </>
            )}
            {errorLine}
          </div>
        </Section>
      </div>
    );

  const deviceIcon = (platform?: string): LineName => (/ios|iphone|android|phone/i.test(platform ?? "") ? "iphone" : "laptopcomputer");
  return (
    <div className="sd-stack">
      {errorLine}
      <Section title="Account">
        <Card>
          <div className="sd-account">
            <span className="sd-avatar">{(status.email ?? "?").slice(0, 1).toUpperCase()}</span>
            <span className="sd-titles">
              <strong>{status.email}</strong>
              <span className="sd-detail">{statusLine}</span>
            </span>
            <SoftButton disabled={busy || paused} onClick={() => void run("cloud.sync.now")}>
              Sync Now
            </SoftButton>
          </div>
          <Row icon="arrow.triangle.2.circlepath" title="Sync Spaces, tabs, history, extensions and passwords">
            <Toggle on={!paused} label="Sync" disabled={busy} set={(on) => void run("cloud.sync.pause", { paused: !on })} />
          </Row>
          {vault?.phase === "setup" &&
            (words ? (
              <Row icon="key" title="Your recovery words" detail={<span className="sd-words">{words}</span>}>
                <SoftButton prominent disabled={busy} onClick={() => void run("cloud.vault.setup", { saved: true }, () => setWords(null))}>
                  I've Saved Them
                </SoftButton>
              </Row>
            ) : (
              <Row icon="lock.open" title="Set up encryption" detail="Your data is encrypted with a key only your devices hold. Create it, and keep the recovery words somewhere safe.">
                <SoftButton prominent disabled={busy} onClick={() => void run<{ words: unknown }>("cloud.vault.setup.prepare", {}, (r) => setWords(spaced(r.words)))}>
                  Create the Key
                </SoftButton>
              </Row>
            ))}
          {vault?.phase === "waiting" && (
            <Row icon="lock.shield" title="Approve this computer on one of your devices" detail={<>They should show these words: <span className="sd-words">{spaced(vault.myWords)}</span></>}>
              <SoftButton disabled={busy} onClick={() => void run("cloud.vault.askAgain")}>
                Ask Again
              </SoftButton>
            </Row>
          )}
          {(vault?.phase === "waiting" || vault?.phase === "declined" || vault?.phase === "failed") && (
            <form
              className="sd-row"
              onSubmit={(e) => {
                e.preventDefault();
                void run("cloud.vault.recover", { words: recover });
              }}
            >
              <Field value={recover} set={setRecover} placeholder="Or type your recovery words" icon="key" />
              <SoftButton type="submit" disabled={busy || !recover.trim()}>
                Recover
              </SoftButton>
            </form>
          )}
          {vault?.phase === "ready" && <Row icon="lock.fill" title="End-to-end encrypted" detail={`This device has the key.${vault.notice ? ` ${vault.notice}` : ""}`} />}
          {vault?.failure && <Row icon="exclamationmark.triangle.fill" iconColor="#FFB86B" title="Encryption" detail={vault.failure} />}
          {vault?.requests?.map((r) => (
            <Row key={r.deviceId} icon="key" title={`${r.name} wants the key`} detail={`Only approve it if it shows these words: ${spaced(r.words)}`}>
              <span className="sd-buttons">
                <SoftButton disabled={busy} onClick={() => void run("cloud.vault.decline", { deviceId: r.deviceId })}>
                  Decline
                </SoftButton>
                <SoftButton prominent disabled={busy} onClick={() => void run("cloud.vault.approve", { deviceId: r.deviceId })}>
                  Approve
                </SoftButton>
              </span>
            </Row>
          ))}
        </Card>
      </Section>
      {devices.length > 0 && (
        <Section title="Devices">
          <Card>
            {devices.map((d) => (
              <Row key={d.id} icon={deviceIcon(d.platform)} title={d.name + (d.current ? " (this device)" : "")} detail={d.platform}>
                {!d.current && (
                  <SoftButton disabled={busy} onClick={() => void run("cloud.removeDevice", { id: d.id })}>
                    Sign Out
                  </SoftButton>
                )}
              </Row>
            ))}
          </Card>
        </Section>
      )}
      <div className="sd-actions">
        <SoftButton disabled={busy} onClick={() => void run("cloud.signOut")}>
          Sign Out of Melon
        </SoftButton>
        <span className="sd-grow" />
        <SoftButton
          destructive
          disabled={busy}
          onClick={() => {
            if (confirm("Delete your Melon account? Synced Spaces and tabs are removed from Melon Cloud and every device is signed out. What's open on this device stays."))
              void run("cloud.deleteAccount", { confirm: true });
          }}
        >
          Delete Account…
        </SoftButton>
      </div>
    </div>
  );
}
