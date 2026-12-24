/**
 * Settings ▸ Account & Sync, after macOS's AccountPane and AccountSignInForm (UI/AccountSettings.swift) and the vault's
 * rows and dialogs (UI/VaultViews.swift): sign in with an emailed code, then the account, the sync switch, where this
 * computer stands with the end-to-end key, the devices, sign out and delete. Everything runs in the Core (`cloud.*`).
 */
import { setSpaceSync } from "./Sync.js";
import type { Host } from "@melon/bridge";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { callCore } from "./core.js";
import { Icon, type IconName } from "./icons.js";
import { Card, Row, Section, SoftButton, Toggle } from "./settingsKit.js";
import { accentOf, type Space, type SpaceSync } from "./spaces.js";
import "./account.css";

/** DialogTheme.accent (DialogStyle.swift:15): the vault rows' main actions. */
const ACCENT = "var(--m-color-dialog-accent)";

export interface CloudStatus {
  configured: boolean;
  signedIn: boolean;
  phase: string;
  email?: string | null;
  pendingEmail?: string | null;
  deviceId?: string | null;
  vault?: VaultState | null;
  sync?: {
    state: string;
    lastSyncedAt: number | null;
    message: string | null;
    outbox: number;
    pending: number;
    live: boolean;
    heldDeletes?: number;
  };
}
interface VaultState {
  phase: "off" | "checking" | "setup" | "waiting" | "declined" | "changed" | "ready" | "failed";
  holdsKey: boolean;
  myWords?: string | string[] | null;
  recoveryReminder?: boolean;
  requests?: { deviceId: string; name: string; platform?: string; words?: string | string[]; unsigned?: boolean }[];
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
const message = (e: unknown) => (e as Error)?.message ?? String(e);

function deviceGlyph(platform?: string): IconName {
  const p = platform?.toLowerCase() ?? "";
  if (p === "ios" || p === "iphone" || p === "android") return "iphone";
  if (p === "ipados" || p === "ipad") return "ipad";
  if (p === "linux") return "server.rack";
  if (p === "win32" || p === "windows") return "pc";
  return "laptopcomputer";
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
      return "Unknown device";
    default:
      return platform!;
  }
}
/** CloudAccount.Device.lastSeenText: whole days, as macOS says it. */
function lastSeen(d: CloudDevice): string {
  if (d.current) return "Active now";
  if (d.lastSeenAt <= 0) return "Not seen yet";
  const days = Math.floor(Date.now() / 86_400_000) - Math.floor(d.lastSeenAt / 86_400_000);
  return days < 1 ? "Active today" : days === 1 ? "Last seen yesterday" : `Last seen ${days} days ago`;
}
const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
function relative(ms: number): string {
  const s = (ms - Date.now()) / 1000;
  const a = Math.abs(s);
  if (a < 60) return rtf.format(Math.round(s), "second");
  if (a < 3600) return rtf.format(Math.round(s / 60), "minute");
  if (a < 86400) return rtf.format(Math.round(s / 3600), "hour");
  return rtf.format(Math.round(s / 86400), "day");
}

// MARK: - Sign in

/**
 * Signing in with an emailed code: the email, then the 6-digit code (digits only, signs in by itself at the sixth).
 * Used by Settings ▸ Account (the dialog's dark look) and the first-run guide (`light`, on its glass).
 */
export function AccountSignInForm({
  host,
  status,
  refresh,
  light,
}: {
  host: Host;
  status: CloudStatus;
  refresh(): Promise<void> | void;
  light?: boolean;
}) {
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState<"send" | "verify" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pending = status.pendingEmail;

  const call = async (
    what: "send" | "verify" | null,
    method: "cloud.signIn.start" | "cloud.signIn.verify" | "cloud.signIn.cancel",
    params: object,
  ) => {
    setBusy(what);
    setError(null);
    try {
      await callCore(host, method, params, 30_000);
      await refresh();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(null);
    }
  };
  const send = () => {
    if (!email.includes("@") || busy) return;
    void call("send", "cloud.signIn.start", { email: email.trim() });
  };
  const verify = (c = code) => {
    if (c.length !== 6 || busy === "verify") return;
    void call("verify", "cloud.signIn.verify", { code: c });
  };

  return (
    <div className={light ? "acct-form acct-light" : "acct-form"}>
      {!pending ? (
        <form
          key="email"
          className="acct-line from-leading"
          onSubmit={(e) => {
            e.preventDefault();
            send();
          }}
        >
          <label className="acct-field">
            <Icon name="envelope" size={13} />
            <input
              type="email"
              value={email}
              placeholder="you@example.com"
              autoComplete="username"
              autoFocus
              spellCheck={false}
              onChange={(e) => setEmail(e.target.value)}
            />
          </label>
          <button type="submit" className="acct-button prominent" disabled={busy === "send" || !email.includes("@")}>
            {busy === "send" && <span className="acct-spinner" />}
            {busy === "send" ? "Sending…" : "Email Me a Code"}
          </button>
        </form>
      ) : (
        <div key="code" className="acct-codestep from-trailing">
          <span className="acct-secondary">Enter the 6-digit code sent to {pending}.</span>
          <form
            className="acct-line"
            onSubmit={(e) => {
              e.preventDefault();
              verify();
            }}
          >
            <label className="acct-field mono" style={{ width: 170, flex: "none" }}>
              <Icon name="number" size={13} />
              <input
                value={code}
                placeholder="123456"
                inputMode="numeric"
                autoComplete="one-time-code"
                autoFocus
                spellCheck={false}
                onChange={(e) => {
                  const digits = e.target.value.replace(/\D/g, "").slice(0, 6);
                  setCode(digits);
                  if (digits.length === 6) verify(digits);
                }}
              />
            </label>
            <button type="submit" className="acct-button prominent" disabled={code.length !== 6 || busy === "verify"}>
              {busy === "verify" && <span className="acct-spinner" />}
              Sign In
            </button>
            <span className="acct-grow" />
            <button
              type="button"
              className="acct-link"
              onClick={() => {
                setCode("");
                void call(null, "cloud.signIn.cancel", {});
              }}
            >
              Use another email
            </button>
          </form>
        </div>
      )}
      {error && (
        <span className="acct-error">
          <Icon name="exclamationmark.triangle.fill" size={11} />
          {error}
        </span>
      )}
    </div>
  );
}

// MARK: - Pane

type Dialog =
  | { kind: "key"; mode: "setup" | "reminder" | "replace"; words: string[] }
  | { kind: "entry" }
  | { kind: "reset" }
  | { kind: "delete" };

/** Settings ▸ Account & Sync. A build without Melon Cloud says so. */
/** Which Spaces sync (AccountSettings.swift SyncedSpacesSection). Every Space syncs unless it was switched off, here or in
 *  its own settings ("Don't sync this Space"); switching one off keeps the copies already on other devices. The switch is the
 *  Space's own `sync` field in the Core, as the Mac stores it, and the Core leaves the Spaces it turns off out of sync. */
function SyncedSpaces({
  host,
  spaces,
  deviceId,
  devices,
  reload,
}: {
  host: Host;
  spaces: readonly Space[];
  deviceId?: string | null;
  devices: readonly CloudDevice[];
  reload?(): Promise<void> | void;
}) {
  // Switched in this run but not yet in the Space list (the call is in flight).
  const [override, setOverride] = useState<Record<string, boolean>>({});
  const synced = (s: Space) => override[s.id] ?? s.sync?.enabled !== false;
  useEffect(() => setOverride({}), [spaces]);
  const set = async (s: Space, on: boolean) => {
    setOverride((o) => ({ ...o, [s.id]: on }));
    const now = Date.now();
    const sync: SpaceSync = on
      ? {
          enabled: true,
          ownerDeviceId: deviceId ?? undefined,
          enabledAt: now,
          origin: "local",
          ...(s.sync?.accountAccess !== undefined ? { accountAccess: s.sync.accountAccess } : {}),
        }
      : { ...(s.sync ?? { enabled: false }), enabled: false, detachedAt: now };
    await setSpaceSync(host, s.id, on ? "on" : s.sync?.origin === "remote" ? "detachHere" : "keepCopies");
    await callCore(host, "spaces.update", { id: s.id, patch: { sync } }, 8000).catch(() =>
      setOverride((o) => ({ ...o, [s.id]: !on })),
    );
    await reload?.();
  };
  const on = spaces.filter(synced).length;
  const footer =
    on === spaces.length
      ? "Every Space syncs to your other devices, including Melon on your phone. Turn one off to keep it on this computer only."
      : on === 0
        ? "No Space syncs: they all stay on this computer. Turn one on to see it, its tabs and its tools on your other devices."
        : `${on} of ${spaces.length} Spaces sync to your other devices; the others stay on this computer. Turning one off keeps the copies they already have.`;
  return (
    <Section title="Spaces" footer={footer}>
      {spaces.length > 0 && (
        <Card>
          {spaces.map((s) => {
            // A Space with no folder belongs to no device: no "Runs on" line (its tools run on each device).
            const copy = s.sync?.origin === "remote" && !!s.folder;
            const owner =
              copy && s.sync?.ownerDeviceId ? devices.find((d) => d.id === s.sync!.ownerDeviceId)?.name : undefined;
            return (
              <div key={s.id} className="sd-row acct-spacerow">
                <span className="acct-spaceicon" style={{ color: accentOf(s) }}>
                  {s.icon || (s.name || "Space").slice(0, 1).toUpperCase()}
                </span>
                <span className="sd-titles">
                  <span className="sd-title">{s.name || "Space"}</span>
                  {copy && (
                    <span className="sd-detail">
                      {owner ? `Runs on ${owner}` : "Synced from another of your devices"}
                    </span>
                  )}
                </span>
                <Toggle on={synced(s)} label={`Sync ${s.name}`} set={(v) => void set(s, v)} />
              </div>
            );
          })}
        </Card>
      )}
    </Section>
  );
}

export function Account({
  host,
  spaces,
  reloadSpaces,
}: {
  host: Host;
  spaces?: readonly Space[];
  reloadSpaces?(): Promise<void> | void;
}) {
  const { status, refresh } = useCloudStatus(host);
  const [devices, setDevices] = useState<readonly CloudDevice[]>([]);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const signedIn = !!status?.signedIn;

  const loadDevices = useCallback(async () => {
    if (!signedIn) return;
    const d = await callCore<{ devices: CloudDevice[] }>(host, "cloud.devices", {}, 8000).catch(() => undefined);
    if (d) setDevices(d.devices);
  }, [host, signedIn]);
  useEffect(() => {
    void loadDevices();
    const timer = setInterval(() => void loadDevices(), 15_000);
    return () => clearInterval(timer);
  }, [loadDevices]);

  /** A Core call; its failure shows under the account (or is thrown to a dialog that shows it itself). */
  const call = async <T,>(method: `cloud.${string}`, params: object = {}, rethrow = false): Promise<T | undefined> => {
    setBusy(true);
    setError(null);
    try {
      const r = await callCore<T>(host, method, params, 30_000);
      await refresh();
      return r;
    } catch (e) {
      if (rethrow) throw e;
      setError(message(e));
      return undefined;
    } finally {
      setBusy(false);
    }
  };

  if (!status) return null;
  if (!status.configured)
    return (
      <Card>
        <Row
          icon="icloud.slash"
          title="Melon Cloud isn't part of this build"
          detail="Sync and accounts come with the official Melon from melon.surf."
        />
      </Card>
    );

  if (!signedIn)
    return (
      <Section title="Sync">
        <div className="sd-card sd-pad">
          <div className="sd-hero">
            <span className="sd-hero-icon">
              <Icon name="arrow.triangle.2.circlepath.icloud.fill" size={24} />
            </span>
            <div>
              <strong>Your Spaces on every device</strong>
              <p>
                Spaces, folders, pinned and open tabs follow you. Close a tab here and it closes everywhere. Works
                offline and catches up when you're back.
              </p>
            </div>
          </div>
          <AccountSignInForm host={host} status={status} refresh={refresh} />
        </div>
      </Section>
    );

  const sync = status.sync;
  const enabled = sync?.state !== "paused";
  const vault = status.vault ?? null;
  const statusText = (() => {
    switch (sync?.state) {
      case "paused":
        return "Sync is off";
      case "syncing":
        return "Syncing…";
      case "synced":
        return sync.lastSyncedAt ? `Synced ${relative(sync.lastSyncedAt)}` : "Synced";
      case "offline":
        return "Offline — changes are saved and will sync when you're back";
      case "failed":
        return `Couldn't sync: ${sync.message ?? "unknown error"}`;
      case "locked":
        switch (vault?.phase) {
          case "setup":
            return "Sync starts once encryption is set up";
          case "waiting":
          case "declined":
            return "Waiting for one of your devices to approve this computer";
          case "changed":
            return "Sync was reset on another device";
          case "failed":
            return "Sync is paused: this computer doesn't have your sync key";
          default:
            return "Checking encryption…";
        }
      default:
        return "Sync is starting";
    }
  })();

  const showKey = (mode: "setup" | "reminder" | "replace", words: unknown) => {
    const list = Array.isArray(words)
      ? (words as string[])
      : String(words ?? "")
          .split(/\s+/)
          .filter(Boolean);
    if (list.length) setDialog({ kind: "key", mode, words: list });
  };

  return (
    <div className="sd-stack">
      {error && (
        <p className="sd-error">
          <Icon name="exclamationmark.triangle.fill" size={12} /> {error}
        </p>
      )}
      <Section title="Account">
        <Card>
          <div className="sd-account">
            <span className="sd-avatar">{(status.email ?? "?").slice(0, 1).toUpperCase()}</span>
            <span className="sd-titles">
              <strong>{status.email}</strong>
              <span className="sd-detail">{statusText}</span>
            </span>
            <SoftButton disabled={!enabled || busy} onClick={() => void call("cloud.sync.now")}>
              Sync Now
            </SoftButton>
          </div>
          <Row icon="arrow.triangle.2.circlepath" title="Sync Spaces, tabs, history, extensions and passwords">
            <Toggle
              on={enabled}
              label="Sync"
              disabled={busy}
              set={(on) => void call("cloud.sync.pause", { paused: !on })}
            />
          </Row>
          {enabled && !!sync?.heldDeletes && (
            <Row
              icon="exclamationmark.triangle.fill"
              iconColor={WARN}
              title={`Another device deleted ${sync.heldDeletes} synced items`}
              detail="Delete them here too, or keep them and put them back everywhere."
            >
              <span className="sd-buttons">
                <SoftButton disabled={busy} onClick={() => void call("cloud.sync.heldDeletes", { apply: false })}>
                  Keep
                </SoftButton>
                <SoftButton destructive disabled={busy} onClick={() => void call("cloud.sync.heldDeletes", { apply: true })}>
                  Delete
                </SoftButton>
              </span>
            </Row>
          )}
          {enabled && vault && (
            <VaultRows
              vault={vault}
              busy={busy}
              call={call}
              setUp={async () =>
                showKey("setup", (await call<{ words: string[] }>("cloud.vault.setup.prepare"))?.words)
              }
              showPending={async () =>
                showKey("reminder", (await call<{ words: string[] | null }>("cloud.vault.recoveryKey"))?.words)
              }
              newKey={async () =>
                showKey("replace", (await call<{ words: string[] }>("cloud.vault.newRecoveryKey.prepare"))?.words)
              }
              entry={() => setDialog({ kind: "entry" })}
              reset={() => setDialog({ kind: "reset" })}
            />
          )}
        </Card>
      </Section>
      {enabled && spaces && (
        <SyncedSpaces host={host} spaces={spaces} deviceId={status.deviceId} devices={devices} reload={reloadSpaces} />
      )}
      {devices.length > 0 && (
        <Section title="Devices">
          <Card>
            {devices.map((d) => (
              <Row
                key={d.id}
                icon={deviceGlyph(d.platform)}
                title={d.name + (d.current ? " (this device)" : "")}
                detail={lastSeen(d)}
              >
                {!d.current && (
                  <SoftButton
                    disabled={busy}
                    onClick={() =>
                      void call<{ devices: CloudDevice[] }>("cloud.removeDevice", { id: d.id }).then(
                        (r) => r && setDevices(r.devices),
                      )
                    }
                  >
                    Sign Out
                  </SoftButton>
                )}
              </Row>
            ))}
          </Card>
        </Section>
      )}
      <div className="sd-actions">
        <SoftButton disabled={busy} onClick={() => void call("cloud.signOut")}>
          Sign Out of Melon
        </SoftButton>
        <span className="sd-grow" />
        <SoftButton destructive disabled={busy} onClick={() => setDialog({ kind: "delete" })}>
          Delete Account…
        </SoftButton>
      </div>

      {dialog?.kind === "key" && (
        <RecoveryKeyDialog
          words={dialog.words}
          mode={dialog.mode}
          cancel={() => setDialog(null)}
          done={async (saved) => {
            if (dialog.mode === "setup") await call("cloud.vault.setup", { saved }, true);
            else if (dialog.mode === "reminder") await call("cloud.vault.confirmRecovery", {}, true);
            else await call("cloud.vault.newRecoveryKey.commit", {}, true);
            setDialog(null);
          }}
        />
      )}
      {dialog?.kind === "entry" && (
        <RecoveryEntryDialog
          close={() => setDialog(null)}
          lost={() => setDialog({ kind: "reset" })}
          submit={async (words) => {
            await call("cloud.vault.recover", { words }, true);
            setDialog(null);
          }}
        />
      )}
      {dialog?.kind === "reset" && (
        <ResetSyncDialog
          email={status.email ?? ""}
          close={() => setDialog(null)}
          submit={async (email) => {
            await call("cloud.vault.reset", { email }, true);
            setDialog(null);
          }}
        />
      )}
      {dialog?.kind === "delete" && (
        <Confirm
          title="Delete your Melon account?"
          message="Synced Spaces and tabs are removed from Melon Cloud and every device is signed out. What's open on this device stays."
          action="Delete Account and Synced Data"
          cancel={() => setDialog(null)}
          run={() => {
            setDialog(null);
            void call("cloud.deleteAccount", { confirm: status.email ?? "" });
          }}
        />
      )}
    </div>
  );
}

// MARK: - Vault rows (VaultAccountRows)

function WordsBox({ words, caption }: { words: string; caption: string }) {
  return (
    <div className="acct-wordsbox">
      <b>{words}</b>
      <span>{caption}</span>
    </div>
  );
}

const WARN = "#FFB86B";

function VaultRows({
  vault,
  busy,
  call,
  setUp,
  showPending,
  newKey,
  entry,
  reset,
}: {
  vault: VaultState;
  busy: boolean;
  call: (method: `cloud.${string}`, params?: object) => Promise<unknown>;
  setUp(): void;
  showPending(): void;
  newKey(): void;
  entry(): void;
  reset(): void;
}) {
  const phase = vault.phase;
  // The notice is the Core's until it changes: Dismiss hides this one here (as macOS clears it in the shell).
  const [dismissed, setDismissed] = useState<string | null>(null);
  let rows: ReactNode = null;
  if (phase === "ready")
    rows = (
      <>
        <Row
          icon="lock.fill"
          iconColor="var(--sd-accent)"
          title="End-to-end encrypted"
          detail="Only your devices can read what syncs. Melon Cloud can't."
        >
          <SoftButton disabled={busy} onClick={newKey}>
            New Recovery Key…
          </SoftButton>
        </Row>
        {vault.recoveryReminder && (
          <Row
            icon="exclamationmark.triangle.fill"
            iconColor={WARN}
            title="Save your recovery key"
            detail="You need it if you ever lose all your devices."
          >
            <SoftButton prominent tint={ACCENT} disabled={busy} onClick={showPending}>
              Show Key…
            </SoftButton>
          </Row>
        )}
        {vault.requests?.map((r) => (
          <Row
            key={r.deviceId}
            icon={deviceGlyph(r.platform)}
            title={`${r.name} wants to sync`}
            detail={r.words ? `Approve only if it shows ${spaced(r.words)}.${r.unsigned ? " It runs an older Melon that doesn't sign its key: update it first if you can." : ""}` : undefined}
          >
            <span className="sd-buttons">
              <SoftButton
                destructive
                disabled={busy}
                onClick={() => void call("cloud.vault.decline", { deviceId: r.deviceId })}
              >
                Decline
              </SoftButton>
              <SoftButton
                prominent
                tint={ACCENT}
                disabled={busy}
                onClick={() => void call("cloud.vault.approve", { deviceId: r.deviceId })}
              >
                Approve
              </SoftButton>
            </span>
          </Row>
        ))}
      </>
    );
  else if (phase === "changed")
    rows = (
      <Row
        icon="exclamationmark.triangle.fill"
        iconColor={WARN}
        title="Sync was reset on another device"
        detail="Your account has a new sync key. Nothing syncs from this computer until you use it. If you didn't reset sync, check your devices and your email first."
      >
        <SoftButton prominent tint={ACCENT} disabled={busy} onClick={() => void call("cloud.vault.acceptNewKey")}>
          Use New Key
        </SoftButton>
      </Row>
    );
  else if (phase === "setup")
    rows = (
      <Row
        icon="lock.open"
        iconColor={WARN}
        title="Set up encrypted sync"
        detail="Sync waits until you've seen your recovery key."
      >
        <SoftButton prominent tint={ACCENT} disabled={busy} onClick={setUp}>
          Set Up…
        </SoftButton>
      </Row>
    );
  else if (phase === "waiting" || phase === "declined" || phase === "failed")
    rows = (
      <>
        <Row
          icon="lock.shield"
          iconColor={WARN}
          title={
            phase === "declined"
              ? "This computer was declined"
              : phase === "failed"
                ? "This computer can't sync yet"
                : "Approve this computer on another device"
          }
          detail={
            phase === "declined"
              ? "One of your devices declined this computer. Ask again, or use your recovery key."
              : phase === "failed"
                ? (vault.failure ?? "")
                : "Your sync is end-to-end encrypted. Open Melon on a device signed in to your account and approve this computer."
          }
        >
          {phase === "declined" && (
            <SoftButton prominent tint={ACCENT} disabled={busy} onClick={() => void call("cloud.vault.askAgain")}>
              Ask Again
            </SoftButton>
          )}
        </Row>
        {phase === "waiting" && vault.myWords && (
          <div className="acct-pad">
            <WordsBox
              words={spaced(vault.myWords)}
              caption="The other device shows these words. Approve only if they match."
            />
          </div>
        )}
        <div className="acct-vaultbar">
          <SoftButton onClick={entry}>Use Recovery Key…</SoftButton>
          <span className="sd-grow" />
          <button type="button" className="sd-textlink" onClick={reset}>
            Reset Sync…
          </button>
        </div>
      </>
    );
  return (
    <>
      {rows}
      {vault.notice && vault.notice !== dismissed && (
        <Row icon="exclamationmark.triangle.fill" iconColor={WARN} title="Sync key" detail={vault.notice}>
          <SoftButton onClick={() => setDismissed(vault.notice ?? null)}>Dismiss</SoftButton>
        </Row>
      )}
    </>
  );
}

// MARK: - Dialogs (VaultDialogs: a 520-wide floating dialog over Settings)

function Floating({
  children,
  height,
  close,
  nudge,
}: {
  children: ReactNode;
  height: number;
  close(): void;
  nudge?: boolean;
}) {
  const [shake, setShake] = useState(false);
  const live = useRef({ close });
  live.current = { close };
  // Esc is the dialog's, wherever the focus is: it never reaches the window's own Esc (which would close Settings).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      // Esc closes it, even the recovery key (FloatingDialog: only a click outside nudges).
      live.current.close();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  return (
    <div
      className="acct-scrim"
      onPointerDown={(e) => {
        if (e.target !== e.currentTarget) return;
        // The recovery key nudges instead of closing on a click outside (FloatingDialog .nudge).
        if (nudge) {
          setShake(true);
          setTimeout(() => setShake(false), 400);
        } else close();
      }}
    >
      <div
        className={shake ? "acct-dialog nudge" : "acct-dialog"}
        role="dialog"
        style={{ minHeight: Math.min(height, 560) }}
      >
        {children}
      </div>
    </div>
  );
}

function recoveryText(words: string[]) {
  const when = new Date().toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
  const list = words.map((w, i) => `${String(i + 1).padStart(2)}. ${w}`).join("\n");
  return `Melon recovery key (${when})\n${list}\nThese 24 words restore your synced Melon data if you lose all your devices.\nKeep them somewhere safe and private: anyone with them can read your synced data.\n`;
}

function RecoveryKeyDialog({
  words,
  mode,
  done,
  cancel,
}: {
  words: string[];
  mode: "setup" | "reminder" | "replace";
  done(saved: boolean): Promise<void>;
  cancel(): void;
}) {
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const act = async (ok: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await done(ok);
    } catch (e) {
      setError(message(e));
    }
    setBusy(false);
  };
  const save = () => {
    const url = URL.createObjectURL(new Blob([recoveryText(words)], { type: "text/plain" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "Melon Recovery Key.txt";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <Floating height={530} close={cancel} nudge>
      <div className="acct-dhead">
        <span className="acct-dicon">
          <Icon name="key.fill" size={17} weight="medium" />
        </span>
        <div>
          <b>{mode === "replace" ? "Your new recovery key" : "Your recovery key"}</b>
          <p>
            {mode === "replace"
              ? "Write these 24 words down. Once you continue, your old recovery key stops working."
              : "Your synced data is encrypted so only your devices can read it. If you ever lose all of them, these 24 words get it back. Write them down and keep them somewhere safe."}
          </p>
        </div>
      </div>
      <div className="acct-wordgrid" aria-label={`Recovery key: ${words.join(" ")}`}>
        {words.map((w, i) => (
          <span key={i}>
            <i>{i + 1}</i>
            {w}
          </span>
        ))}
      </div>
      <div className="acct-line">
        <SoftButton
          onClick={() => {
            void navigator.clipboard?.writeText(recoveryText(words));
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
          }}
        >
          <Icon name={copied ? "checkmark" : "doc.on.doc"} size={13} />
          {copied ? "Copied" : "Copy"}
        </SoftButton>
        <SoftButton onClick={save}>
          <Icon name="square.and.arrow.down" size={13} />
          Save as Text…
        </SoftButton>
      </div>
      <p className="acct-fine">
        Once you confirm, Melon won't show these words again and can't recover them for you. Anyone with them can read
        your synced data.
      </p>
      <label className="acct-check">
        <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
        <span className="acct-checkbox">{saved && <Icon name="checkmark" size={10} weight="bold" />}</span>I saved these
        words
      </label>
      {error && <p className="acct-red">{error}</p>}
      <span className="acct-grow" />
      <div className="acct-line end">
        {busy && <span className="acct-spinner" />}
        <span className="acct-grow" />
        {mode === "setup" ? (
          <SoftButton disabled={busy} onClick={() => void act(false)}>
            Remind Me Later
          </SoftButton>
        ) : (
          <SoftButton disabled={busy} onClick={cancel}>
            {mode === "reminder" ? "Later" : "Cancel"}
          </SoftButton>
        )}
        <button type="button" className="acct-button accent" disabled={!saved || busy} onClick={() => void act(true)}>
          {mode === "replace" ? "Use New Key" : mode === "setup" ? "Continue" : "Done"}
        </button>
      </div>
    </Floating>
  );
}

function RecoveryEntryDialog({
  close,
  lost,
  submit,
}: {
  close(): void;
  lost(): void;
  submit(words: string): Promise<void>;
}) {
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const count = text.split(/\s+/).filter(Boolean).length;
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      await submit(text);
    } catch (e) {
      setError(message(e));
    }
    setBusy(false);
  };
  return (
    <Floating height={400} close={close}>
      <b className="acct-dtitle">Use your recovery key</b>
      <p className="acct-dsub">
        Enter the 24 words you saved when you set up sync. The first four letters of each word are enough.
      </p>
      <textarea
        className={error ? "acct-words bad" : "acct-words"}
        aria-label="Recovery key words"
        value={text}
        autoFocus
        spellCheck={false}
        onChange={(e) => {
          setText(e.target.value);
          setError(null);
        }}
      />
      <span className="acct-fine">{count} of 24 words</span>
      {error && (
        <span className="acct-error">
          <Icon name="exclamationmark.triangle.fill" size={11} />
          {error}
        </span>
      )}
      <span className="acct-grow" />
      <div className="acct-line">
        <button type="button" className="sd-textlink" onClick={lost}>
          Lost your key too?
        </button>
        <span className="acct-grow" />
        {busy && <span className="acct-spinner" />}
        <SoftButton disabled={busy} onClick={close}>
          Cancel
        </SoftButton>
        <button type="button" className="acct-button accent" disabled={count === 0 || busy} onClick={() => void go()}>
          Continue
        </button>
      </div>
    </Floating>
  );
}

function ResetSyncDialog({
  email: account,
  close,
  submit,
}: {
  email: string;
  close(): void;
  submit(email: string): Promise<void>;
}) {
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      await submit(email.trim());
    } catch (e) {
      setError(message(e));
    }
    setBusy(false);
  };
  return (
    <Floating height={330} close={close}>
      <b className="acct-dtitle">Reset sync?</b>
      <p className="acct-dsub">
        Only if you have no other device and no recovery key. Everything synced in Melon Cloud is deleted, your other
        devices are asked to set up sync again, and this computer starts over with what it has. Nothing on this computer
        is removed.
      </p>
      <label className="acct-field">
        <input
          aria-label="Type your account's email to confirm"
          value={email}
          placeholder={account || "Your email"}
          autoFocus
          spellCheck={false}
          onChange={(e) => setEmail(e.target.value)}
        />
      </label>
      <span className="acct-fine">Type your account's email to confirm.</span>
      {error && <p className="acct-red">{error}</p>}
      <span className="acct-grow" />
      <div className="acct-line">
        <span className="acct-grow" />
        {busy && <span className="acct-spinner" />}
        <SoftButton disabled={busy} onClick={close}>
          Cancel
        </SoftButton>
        <button
          type="button"
          className="acct-button danger"
          disabled={busy || email.trim().toLowerCase() !== account.toLowerCase()}
          onClick={() => void go()}
        >
          Reset Sync
        </button>
      </div>
    </Floating>
  );
}

/** A confirmation (`confirmationDialog`): the title, the message, the destructive action, Cancel. */
function Confirm({
  title,
  message: text,
  action,
  run,
  cancel,
}: {
  title: string;
  message: string;
  action: string;
  run(): void;
  cancel(): void;
}) {
  const live = useRef(cancel);
  live.current = cancel;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      live.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  return (
    <div className="acct-scrim" onPointerDown={(e) => e.target === e.currentTarget && cancel()}>
      <div className="acct-alert" role="alertdialog">
        <b>{title}</b>
        <p>{text}</p>
        <button type="button" className="acct-alertbtn danger" onClick={run}>
          {action}
        </button>
        <button type="button" className="acct-alertbtn" autoFocus onClick={cancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
