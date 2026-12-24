/**
 * Melon Cloud module (docs/CLOUD-CORE.md): account, devices, the end-to-end vault and sync, as RPC for the shell and the
 * settings origin. Event `cloud.remote` carries remote changes for the shell to apply; `cloud.status` says something changed.
 * Capability gating (capabilities.ts): only the trusted shell and the `settings` origin may call `cloud.*`; its events go to
 * the shell only (they carry tab addresses).
 */
import { RpcError, type RpcMethods } from "@melon/rpc-protocol";
import type { CoreContext } from "../ctx.js";
import type { RemoteChange, SyncSnapshot } from "../cloud/host.js";
import { CloudService, type CloudServiceOptions } from "../cloud/service.js";
import { CloudFeedback, lastCrashInfo } from "../cloud/feedback.js";
import { CloudMessages } from "../cloud/messages.js";
import { CloudTelemetry } from "../cloud/telemetry.js";
import { readFeedConfig } from "../appupdate/updater.js";
import { arch, release } from "node:os";
import { VaultFailure, type VaultIdentity } from "../cloud/vault.js";
import { accountAccessKey, accountAccessSeed, notesKey } from "../secure/vault.js";
import { RecoveryWordsError } from "../cloud/bip39.js";
import { loadOrCreateDevice } from "../remote/device.js";
import type { CoreModule, Handlers } from "./module.js";

export interface CloudModuleOptions {
  /** This device's keys: the remote runtime's device identity, else the Core creates its own on first use. */
  identity?: () => VaultIdentity | undefined;
  /** Overrides for tests: HTTP client configuration, timers. */
  service?: Partial<Pick<CloudServiceOptions, "client" | "sync" | "profile">>;
  /** Revoke a removed device's access on the servers of the account. */
  deviceRemoved?: (edPub: string) => Promise<void> | void;
  /** Where `cloud.shareSession` hands the session: this Core's own `remote.cloudSession`. */
  shareSession?: (p: CloudSessionParams | { signedOut: true }) => Promise<unknown>;
  /** The announcements' pinned key, base64 (tests; default MELON_CLOUD_PUBKEY). */
  publicKey?: () => string | undefined;
  /** Statistics timing (tests). */
  telemetry?: { flushAfterMs?: number };
  /** The log attached to reports (tests; default MELON_LOG_FILE). */
  logFile?: () => string | undefined;
    /** Called with the service once built (tests). */
  onService?: (s: CloudService) => void;
}

type P = Record<string, unknown>;
type CloudSessionParams = Exclude<RpcMethods["remote.cloudSession"]["params"], { signedOut: true }>;

/** Maps the failures the shell should show as such to typed RPC errors. */
function wrap<T>(f: () => Promise<T> | T): Promise<T> {
  return Promise.resolve()
    .then(f)
    .catch((e: unknown) => {
      if (e instanceof RecoveryWordsError) throw new RpcError("invalid_params", e.message, { reason: e.kind });
      if (e instanceof VaultFailure) throw new RpcError("conflict", e.message);
      throw e;
    });
}

const str = (v: unknown, what: string): string => {
  if (typeof v !== "string" || !v) throw new RpcError("invalid_params", `${what} required`);
  return v;
};

export function cloudModule(ctx: CoreContext, opts: CloudModuleOptions = {}): CoreModule & { service: CloudService } {
  let deviceKeys: VaultIdentity | undefined;
  const identity = (): VaultIdentity => {
    const given = opts.identity?.();
    if (given) return given;
    // No remote runtime identity (a Core without Melon Server): this Core's own device keys, created on first use.
    deviceKeys ??= lazyDevice(ctx.config.home);
    return deviceKeys;
  };
  const service = new CloudService({
    home: ctx.config.home,
    identity,
    host: {
      applyRemote: (changes: RemoteChange[]) => ctx.bus.emit("cloud.remote" as never, { changes } as never),
      statusChanged: () => ctx.bus.emit("cloud.status" as never, service.status() as never),
    },
    deviceRemoved: opts.deviceRemoved,
    ...opts.service,
  });
  opts.onService?.(service);
  const on = <T>(f: () => Promise<T> | T) => wrap(() => (service.need(), f()));
  // Announcements and reports for a shell that doesn't talk to Melon Cloud itself (Windows; the Mac does it in Swift).
  const messages = new CloudMessages(service.client, { home: ctx.config.home, ...(opts.publicKey ? { publicKey: opts.publicKey } : {}) });
  const feedback = new CloudFeedback(service.client, { signedIn: () => !!service.account.session, ...(opts.logFile ? { logFile: opts.logFile } : {}) });
  // Usage statistics and the crash reports' switch, for the same shell (the Mac keeps both in Swift).
  const telemetry = new CloudTelemetry(service.client, { home: ctx.config.home, ...opts.telemetry });
  let launched = false;
  /** The session last shared with `remote.cloudSession` (`cloud.shareSession`). */
  let shared: string | null = null;

  const handlers = {
    "cloud.status": () => service.status(),

    // ── announcements and reports ──
    /** The signed announcements to show (`{messages}`); none without the pinned key or the service. */
    "cloud.messages": (p: P) =>
      messages.list({ app: typeof p?.app === "string" ? p.app : undefined, locale: typeof p?.locale === "string" ? p.locale : undefined }),
    "cloud.messages.event": (p: P) => messages.event(str(p.id, "id"), str(p.event, "event")),
    /** Report a Problem / Request a Feature / feedback (`source: "user"`), or a crash (`source: "auto"`): `{id}`. */
    "cloud.feedback": (p: P) => feedback.submit(p ?? {}),
    /** `{time, dumpBytes?}` of the last crash the shell noted in the last day, `{}` when none: the report dialog's crash-dump switch. */
    "cloud.lastCrash": () => lastCrashInfo() ?? {},
    /** `{available, enabled, autoSend}`: whether statistics are shared and crash reports sent automatically. */
    "cloud.telemetry.state": () => telemetry.state(),
    /** Change `enabled` (statistics) and/or `autoSend` (crash reports); answers the new state. */
    "cloud.telemetry.set": (p: P) => telemetry.set(p ?? {}),
    /** Count one event `{name, params?}` (snake_case; short strings, numbers, booleans); nothing unless statistics are on. */
    "cloud.telemetry.track": (p: P) => (telemetry.track(str(p?.name, "name"), p?.params), {}),
    /** The launch event (`app_open`), once per run, with the coarse facts the counts are grouped by. */
    "cloud.telemetry.launch": (p: P) => {
      if (launched) return {};
      launched = true;
      const parts = release().split(".");
      const appDir = process.env.MELON_APP_DIR;
      telemetry.track("app_open", {
        os_version: parts.slice(0, process.platform === "win32" ? 3 : 2).join("."),
        arch: arch() === "arm64" ? "arm64" : "x64",
        locale: (typeof p?.locale === "string" ? p.locale : "").split(/[-_]/)[0] ?? "",
        channel: (appDir && readFeedConfig(appDir).channel) || "stable",
      });
      return {};
    },

    // ── account ──
    "cloud.signIn.start": (p: P) => on(() => service.account.start(str(p.email, "email"))),
    "cloud.signIn.verify": (p: P) => on(async () => (await service.account.verify(str(p.code, "code")), service.status())),
    "cloud.signIn.cancel": () => (service.account.cancelSignIn(), service.status()),
    "cloud.signOut": () => on(async () => (await service.account.signOut(), service.status())),
    "cloud.devices": () => on(async () => ({ devices: await service.devices() })),
    "cloud.removeDevice": (p: P) => on(async () => (await service.removeDevice(str(p.id, "id")), { devices: await service.devices() })),
    "cloud.deleteAccount": (p: P) => on(async () => (await service.deleteAccount(typeof p.confirm === "string" ? p.confirm : undefined), service.status())),
    "cloud.approveDevice": (p: P) => on(async () => (await service.account.approveDevice(str(p.userCode, "userCode")), {})),

    /**
     * For a shell without its own cloud code (Windows, Linux): share the account's session with the servers and notes sync
     * (`remote.cloudSession`; the Mac does it from Swift). The page says what is synced, and never sees a token or a key:
     * `publishLocal` (a synced Space runs here), `serverIds` (the servers, `ms2_…`, that need an account access key) and
     * `notesSpaces`. Does nothing when nothing changed; signed out, it takes the session back.
     */
    "cloud.shareSession": (p: P) =>
      wrap(async () => {
        const cfg = service.client.config;
        if (!cfg || !service.account.session) {
          if (shared !== null) await opts.shareSession?.({ signedOut: true });
          shared = null;
          return { signedIn: false };
        }
        const ids = (v: unknown): string[] => (Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === "string"))].sort() : []);
        const params: CloudSessionParams = {
          url: cfg.baseUrl,
          accessToken: await service.account.accessToken(false),
          version: cfg.build?.version ?? "",
          publishLocal: p?.publishLocal === true,
          notesSpaces: ids(p?.notesSpaces),
          deviceId: service.account.session.deviceId,
          ...(cfg.build ? { buildKey: cfg.build.key } : {}),
        };
        const k = service.vault.keyring;
        if (k) {
          params.discoveryKey = k.discoveryKey;
          const nk: Record<string, string> = {};
          for (const e of Object.keys(k.keys)) {
            const key = notesKey(k, Number(e));
            if (key) nk[e] = key.toString("base64url");
          }
          if (Object.keys(nk).length) params.notesKeys = nk;
          const keys: Record<string, string> = {};
          for (const id of ids(p?.serverIds).filter((x) => x.startsWith("ms2_"))) {
            const raw = k.keys[String(k.epoch)];
            if (accountAccessKey(k, id) && raw) keys[id] = accountAccessSeed(Buffer.from(raw, "base64url"), id).toString("base64url");
          }
          if (Object.keys(keys).length) params.accountAccess = { epoch: k.epoch, keys };
        }
        const stamp = JSON.stringify(params);
        if (stamp !== shared) {
          await opts.shareSession?.(params);
          shared = stamp;
        }
        return { signedIn: true };
      }),

    // ── vault ──
    "cloud.vault.state": () => service.vaultState(),
    /** The recovery words of the vault about to be created (shown to the person before `cloud.vault.setup`). */
    "cloud.vault.setup.prepare": () => on(async () => (service.vault.phase === "setup" || (await service.sync.syncNow()), service.vault.prepareSetup())),
    "cloud.vault.setup": (p: P) => on(async () => ({ ...(await service.vault.createVault(p.saved === true)), state: service.vaultState() })),
    "cloud.vault.recover": (p: P) => on(async () => (await service.vault.recover(str(p.words, "words")), service.vaultState())),
    "cloud.vault.approve": (p: P) => on(async () => (await service.vault.approve(str(p.deviceId, "deviceId"), str(p.words, "words")), service.vaultState())),
    "cloud.vault.decline": (p: P) => on(async () => (await service.vault.decline(str(p.deviceId, "deviceId")), service.vaultState())),
    "cloud.vault.askAgain": () => on(() => (service.vault.askAgain(), service.vaultState())),
    "cloud.vault.reset": (p: P) => on(async () => (await service.vault.resetSync(str(p.email, "email")), service.vaultState())),
    "cloud.vault.recoveryKey": () => on(() => ({ words: service.vault.pendingRecoveryWords() })),
    "cloud.vault.confirmRecovery": () => on(() => (service.vault.confirmRecoverySaved(), service.vaultState())),
    "cloud.vault.newRecoveryKey.prepare": () => on(() => service.vault.prepareNewRecoveryKey()),
    "cloud.vault.newRecoveryKey.commit": () => on(async () => (await service.vault.commitNewRecoveryKey(), service.vaultState())),

    // ── sync ──
    /** The shell's current state (spaces, folders, tabs, tool tabs, splits): see docs/CLOUD-CORE.md. */
    "cloud.snapshot": (p: P) => on(() => service.sync.setSnapshot(p as unknown as SyncSnapshot)),
    "cloud.sync.snapshot": (p: P) => on(() => service.sync.setSnapshot(p as unknown as SyncSnapshot)),
    "cloud.sync.status": () => service.sync.getStatus(),
    /** The account's device directory (the `prefs` records): "a folder on another of my devices". */
    "cloud.sync.directory": () => ({ devices: service.sync.directory() }),
    "cloud.sync.pause": (p: P) => on(() => (service.sync.setPaused(p.paused !== false), service.sync.getStatus())),
    "cloud.sync.now": () => on(async () => (await service.sync.syncNow(), service.sync.getStatus())),
    /** Remote changes the shell hasn't acknowledged (read after a restart; also re-sent as `cloud.remote` events). */
    "cloud.sync.pending": () => {
      const changes = service.sync.pendingChanges();
      return { changes, ...(changes.length ? service.sync.context(changes) : {}) };
    },
    "cloud.sync.records": (p: P) => ({ records: service.sync.records(String(p.collection ?? "")) }),
    // Space access (shares.ts): requests to answer, and what the shell has to do about copies.
    "cloud.shares.status": () => service.shares.status(),
    "cloud.shares.issue": (p: P) => on(async () => (await service.shares.issue(String(p.grantId ?? ""), String(p.sealed ?? "")), { ok: true })),
    "cloud.shares.decline": (p: P) => on(async () => (await service.shares.decline(String(p.grantId ?? "")), { ok: true })),
    "cloud.shares.done": (p: P) => on(async () => (await service.shares.done(String(p.spaceId ?? "")), { ok: true })),
    "cloud.sync.resumeSpace": (p: P) => (service.sync.resumeSpace(String(p.spaceId ?? "")), service.sync.getStatus()),
    "cloud.sync.stopSpace": (p: P) =>
      on(async () => {
        const mode = p.mode === "removeEverywhere" || p.mode === "detachHere" ? p.mode : "keepCopies";
        await service.sync.stopSpace(String(p.spaceId ?? ""), mode);
        return service.sync.getStatus();
      }),
    "cloud.sync.redeliver": () => ({ count: service.sync.redeliver() }),
    "cloud.sync.ack": (p: P) => {
      const items = Array.isArray(p.changes) ? (p.changes as { collection: string; id: string; hlc: string }[]) : [];
      return { acked: service.sync.ack(items.filter((i) => i && typeof i.collection === "string" && typeof i.id === "string" && typeof i.hlc === "string")) };
    },
  };

  return {
    name: "cloud",
    service,
    handlers: handlers as unknown as Handlers,
    init: () => service.start(),
    dispose: () => (telemetry.dispose(), service.dispose()),
  };
}

function lazyDevice(home: string): VaultIdentity {
  return loadOrCreateDevice(home);
}
