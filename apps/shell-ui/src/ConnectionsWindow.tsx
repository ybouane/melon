/**
 * The Connections window, after macOS's ConnectionsView (UI/ConnectionsSettings.swift + ConnectionsModel.swift): the
 * servers this computer's Spaces run on (status, route in use, Spaces using it, identity changes, updates, the ways to
 * reach it), adding one over SSH or with a pairing link, this computer as a Melon Server (tunnel, direct access, port
 * mapping, pairing a device and approving it), the devices it authorized, and its background service. Everything runs
 * in the Core (`remote.*`, `pairing.*`, `devices.*`); this only renders state and sends commands. Settings ▸
 * Connections ▸ Open… shows it in place of the dialog.
 */
import type { CoreMethod, Host } from "@melon/bridge";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { callCore } from "./core.js";
import { Icon, type IconName } from "./icons.js";
import { revokeDevice } from "./revokeDevice.js";
import "./connections-window.css";

// MARK: - Wire types (ConnectionsModel.swift)

interface RouteStatus {
  id: string;
  kind: string;
  priority: number;
  enabled: boolean;
  url?: string;
  sshHost?: string;
  source?: string;
  state: string;
  latencyMs?: number;
  error?: string;
  via?: string;
}
interface ActiveRoute {
  kind: string;
  via?: string;
  host?: string;
  latencyMs?: number;
  source?: string;
}
interface ServerSpace {
  spaceId: string;
  name: string;
  icon?: string;
  accent?: string;
}
interface Environment {
  environmentId: string;
  name: string;
  fingerprint: string;
  state: string;
  activeRoute?: string;
  active?: ActiveRoute;
  routes: RouteStatus[];
  coreVersion?: string;
  platform?: string;
  managedBy?: string;
  lastError?: string;
  sshHost?: string;
  serverId?: string;
  edPub?: string;
  keyChanged?: { presented?: string; presentedFingerprint?: string; at: number };
  pendingRevocations?: number;
  addressSource?: string;
  serverUpdate?: { from?: string; to: string; needsSignIn: boolean; reason?: string };
  spaces?: ServerSpace[];
  idle?: boolean;
}
interface Device {
  deviceId: string;
  name: string;
  platform?: string;
  fingerprint?: string;
  scopes: string[];
  spaces?: string[];
  createdAt: number;
  lastSeenAt: number;
  revokedAt?: number;
  approvedBy?: string;
  online?: number;
  publicKey?: string;
  basis?: string;
}
interface PairingRequest {
  requestId: string;
  name: string;
  platform: string;
  fingerprint: string;
  words: string;
  scopes: string[];
  expiresAt: number;
}
interface Service {
  manager: string;
  installed: boolean;
  running: boolean;
  detail?: string;
}
interface Invitation {
  id: string;
  link: string;
  expiresAt: number;
  qrSvg?: string;
}
interface Access {
  settings: { tunnel: boolean; direct: boolean; directPort?: number; publish: boolean; directChoice?: boolean; portMapping?: boolean };
  tunnel: { state: string; url?: string; restarts: number; error?: string };
  endpoint?: { urls: { kind: string; url: string; via?: string }[] };
  listening: boolean;
  /** Windows only: the Firewall may block devices on the network until it is allowed. */
  firewall?: { platform: string; program: string; port: number };
  portMapping?: { state: string; mapping?: { externalIp: string; externalPort: number; protocol: string }; reason?: string };
}
interface PendingRevocation {
  environmentId: string;
  name: string;
  spaceId: string;
  edPub?: string;
  at: number;
}
interface DiagLine {
  at: number;
  level: string;
  message: string;
}

// MARK: - Labels (RouteKindLabel, DeviceIcon, PairingScopes)

function routeName(kind?: string, via?: string): string {
  if (kind === "direct" || kind === "lan" || kind === "vpn")
    return via === "tailnet" ? "Tailscale" : via === "ipv6" ? "IPv6" : via === "mapped" ? "Router port mapping" : "Local network";
  switch (kind) {
    case "tunnel":
      return "Cloudflare tunnel";
    case "ssh":
      return "SSH";
    case "relay":
      return "Relay (retired)";
    case "local":
      return "This computer";
    case undefined:
      return "—";
    default:
      return kind;
  }
}
function describeRoute(a: ActiveRoute): string {
  let how: string;
  if (a.kind === "tunnel") how = "Through the Cloudflare tunnel";
  else if (a.kind === "ssh") how = "Through an SSH connection";
  else if (a.kind === "local") how = "On this computer";
  else if (a.via === "tailnet") how = "Directly, over Tailscale";
  else if (a.via === "ipv6") how = "Directly, over IPv6";
  else if (a.via === "mapped") how = "Directly, through your router's port mapping";
  else how = a.source === "bonjour" ? "Directly, on the local network (found nearby)" : "Directly, on the local network";
  return a.latencyMs != null ? `${how} · ${a.latencyMs} ms` : how;
}
const SOURCES: Record<string, string> = {
  lease: "signed address lease",
  pairing: "pairing link",
  manual: "entered by hand",
  ssh: "SSH",
  bonjour: "found on the local network",
};
function deviceGlyph(platform?: string): IconName {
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
      return "Unknown device";
    default:
      return platform!;
  }
}
const SCOPES = [
  { id: "pty", label: "Terminal" },
  { id: "agents", label: "Agents" },
  { id: "fs", label: "Files" },
] as const;

const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
/** "2 minutes ago" / "in 10 minutes", as `.formatted(.relative(presentation: .named))`. */
function relative(ms: number): string {
  const s = (ms - Date.now()) / 1000;
  const a = Math.abs(s);
  if (a < 60) return rtf.format(Math.round(s), "second");
  if (a < 3600) return rtf.format(Math.round(s / 60), "minute");
  if (a < 86400) return rtf.format(Math.round(s / 3600), "hour");
  if (a < 86400 * 30) return rtf.format(Math.round(s / 86400), "day");
  return rtf.format(Math.round(s / (86400 * 30)), "month");
}
const hostOf = (url?: string) => {
  try {
    return url ? new URL(url.replace(/^wss?:/, "https:")).hostname.replace(/^\[|\]$/g, "") : undefined;
  } catch {
    return undefined;
  }
};

// MARK: - Model

function useConnections(host: Host) {
  const [environments, setEnvironments] = useState<Environment[]>([]);
  const [devices, setDevices] = useState<Device[]>([]);
  const [requests, setRequests] = useState<PairingRequest[]>([]);
  const [access, setAccess] = useState<Access | null>(null);
  const [revocations, setRevocations] = useState<PendingRevocation[]>([]);
  const [service, setService] = useState<Service | null>(null);
  const [sshHosts, setSshHosts] = useState<string[]>([]);
  const [local, setLocal] = useState<{ fingerprint?: string } | null>(null);
  const [invitation, setInvitation] = useState<Invitation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [waiting, setWaiting] = useState<string | null>(null);
  const [myWords, setMyWords] = useState<string>();
  const [busy, setBusy] = useState<Set<string>>(new Set());

  const quiet = useCallback(
    <T,>(method: string, params: object = {}, timeout = 8000) => callCore<T>(host, method as CoreMethod, params, timeout).catch(() => undefined),
    [host],
  );
  const refresh = useCallback(async () => {
    const [e, a, d, p, r, s] = await Promise.all([
      quiet<Environment[]>("remote.environments"),
      quiet<Access>("remote.access"),
      quiet<Device[]>("devices.list"),
      quiet<PairingRequest[]>("pairing.pending"),
      quiet<PendingRevocation[]>("remote.pendingRevocations"),
      quiet<Service>("remote.service", { action: "status" }),
    ]);
    if (e) setEnvironments(e);
    setAccess(a ?? null);
    if (d) setDevices(d);
    if (p) setRequests(p);
    if (r) setRevocations(r);
    if (s) setService(s);
  }, [quiet]);

  useEffect(() => {
    void refresh();
    // The shell lets `ssh.hosts` through only once the engine allows the prefix: until then the menu stays empty.
    void quiet<{ host: string }[]>("ssh.hosts").then((h) => h && setSshHosts(h.map((x) => x.host)));
    void quiet<{ fingerprint?: string }>("remote.info").then((l) => l && setLocal(l));
    const timer = setInterval(() => void refresh(), 2000);
    return () => clearInterval(timer);
  }, [refresh, quiet]);

  /** One command: marks `key` busy, shows the Core's error in the banner, then reloads everything. */
  const run = async <T,>(key: string, method: string, params: object = {}, timeout = 30_000): Promise<T | undefined> => {
    setBusy((b) => new Set(b).add(key));
    setError(null);
    try {
      return await callCore<T>(host, method as CoreMethod, params, timeout);
    } catch (e) {
      setError((e as Error).message);
      return undefined;
    } finally {
      setBusy((b) => {
        const n = new Set(b);
        n.delete(key);
        return n;
      });
      void refresh();
    }
  };

  return {
    environments,
    devices,
    requests,
    access,
    revocations,
    service,
    sshHosts,
    local,
    invitation,
    setInvitation,
    error,
    setError,
    notice,
    setNotice,
    waiting,
    myWords,
    busy,
    run,
    async addSsh(h: string, install: boolean) {
      const env = await run<Environment>("addSsh", "remote.addSsh", { host: h.trim(), install: true, service: install }, 10 * 60_000);
      if (env) setNotice(`Added ${env.name}.`);
    },
    async pair(link: string) {
      const url = link.trim();
      let server = "the server";
      try {
        server = new URL(url).searchParams.get("n") || server;
      } catch {
        /* not a URL: the Core says why */
      }
      setWaiting(server);
      setMyWords((await quiet<{ words?: string }>("remote.deviceIdentity"))?.words);
      const env = await run<Environment>("pair", "remote.pair", { url }, 11 * 60_000);
      setWaiting(null);
      if (env) setNotice(`Paired with ${env.name}.`);
    },
    setRoutes(env: Environment, routes: RouteStatus[]) {
      const list = routes.map((r, i) => ({ id: r.id, kind: r.kind, priority: i * 10, enabled: r.enabled, url: r.url, sshHost: r.sshHost, source: r.source }));
      void run(`routes:${env.environmentId}`, "remote.setRoutes", { environmentId: env.environmentId, routes: list });
    },
    async setAccess(p: object) {
      const a = await run<Access>("access", "remote.access", p, 60_000);
      if (a) setAccess(a);
    },
    async invite() {
      const inv = await run<Invitation>("invite", "pairing.invite", { ttlSec: 600 });
      if (inv) setInvitation(inv);
    },
    async approve(r: PairingRequest, scopes: string[]) {
      await run(`req:${r.requestId}`, "pairing.approve", { requestId: r.requestId, scopes });
      setInvitation(null);
    },
    async service_(action: string, environmentId?: string) {
      const s = await run<Service>("service", "remote.service", environmentId ? { action, environmentId } : { action }, 120_000);
      if (s && !environmentId) setService(s);
    },
  };
}
type Model = ReturnType<typeof useConnections>;

// MARK: - Controls (the macOS window's standard controls)

function Btn({ children, onClick, disabled, destructive, kind }: { children: ReactNode; onClick?: () => void; disabled?: boolean; destructive?: boolean; kind?: "default" | "link" | "plain" }) {
  const cls = kind === "link" ? "cw-link" : kind === "plain" ? "cw-plain" : `cw-btn${kind === "default" ? " default" : ""}${destructive ? " destructive" : ""}`;
  return (
    <button type="button" className={cls} disabled={disabled} onClick={onClick}>
      {children}
    </button>
  );
}
function Check({ on, set, children, disabled }: { on: boolean; set(v: boolean): void; children: ReactNode; disabled?: boolean }) {
  return (
    <label className={disabled ? "cw-check disabled" : "cw-check"}>
      <input type="checkbox" checked={on} disabled={disabled} onChange={(e) => set(e.target.checked)} />
      <span className="cw-box-mark">{on && <Icon name="checkmark" size={10} weight="bold" />}</span>
      <span>{children}</span>
    </label>
  );
}
function MiniSwitch({ on, set }: { on: boolean; set(v: boolean): void }) {
  return <button type="button" role="switch" aria-checked={on} className={on ? "cw-switch on" : "cw-switch"} onClick={() => set(!on)} />;
}
const Spinner = () => <span className="cw-spinner" />;
const Dot = ({ color, size = 7 }: { color: string; size?: number }) => <span className="cw-dot" style={{ background: color, width: size, height: size }} />;
const GREEN = "#32d74b";
const ORANGE = "#ff9f0a";
const RED = "#ff453a";
const GRAY = "#8e8e93";

function Header({ title, icon, sub }: { title: string; icon: IconName; sub: string }) {
  return (
    <div className="cw-h">
      <b>
        <Icon name={icon} size={18} weight="regular" />
        {title}
      </b>
      <span>{sub}</span>
    </div>
  );
}

/** A confirmation (`confirmationDialog`): the title, a message, the destructive action and Cancel. */
interface Confirm {
  title: string;
  message?: string;
  action: string;
  run(): void;
}

// MARK: - Window

/** The window's content: Settings swaps its dialog (`.sd`) for it, on the same element (`.sd.cw`), so the glass behind follows. */
export function ConnectionsWindow({ host, close, openSpace }: { host: Host; close(): void; openSpace?(id: string): void }) {
  const m = useConnections(host);
  const [ssh, setSsh] = useState("");
  const [install, setInstall] = useState(false);
  const [pairLink, setPairLink] = useState("");
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [sheet, setSheet] = useState<{ kind: "log" | "address"; env: Environment } | { kind: "rename"; device: Device } | null>(null);
  const [sshMenu, setSshMenu] = useState(false);

  // A host whose key isn't known yet is shown with its fingerprints and trusted on the person's say-so (RemoteHostSetup's
  // check/trust steps); the Core refuses it otherwise, and "not in known_hosts" alone gave nothing to act on.
  async function connectSsh(h: string, installService: boolean) {
    const name = h.trim();
    const check = await callCore<{ ok: boolean; kind?: string }>(host, "ssh.check" as never, { host: name }, 45_000).catch(() => undefined);
    if (check && !check.ok && check.kind === "host-key-unknown") {
      const keys = await callCore<{ type: string; fingerprint: string }[]>(host, "ssh.hostKeys" as never, { host: name }, 20_000).catch(() => []);
      setConfirm({
        title: `Trust the host key of ${name}?`,
        message: `${name} isn't in known_hosts yet.${keys.length ? ` It presents ${keys.map((k) => `${k.type} ${k.fingerprint}`).join(", ")}.` : ""} Only continue if that matches the server's own key (ssh-keygen -lf on the host).`,
        action: "Trust and Connect",
        run: () =>
          void (async () => {
            // Only the keys shown above are trusted; anything else (or none shown) is refused.
            const trusted = await callCore<{ ok: boolean; kind?: string; error?: string }>(host, "ssh.trust" as never, { host: name, fingerprints: keys.map((k) => k.fingerprint) }, 45_000).catch((e: Error) => ({ ok: false, kind: "ssh", error: e.message }));
            if (!trusted.ok && trusted.kind === "ssh") return m.setError(trusted.error ?? `Couldn't trust ${name}.`);
            await m.addSsh(name, installService);
          })(),
      });
      return;
    }
    await m.addSsh(name, installService);
  }

  const used = m.environments.filter((e) => e.spaces?.length);
  const unused = m.environments.filter((e) => !e.spaces?.length);
  const card = (e: Environment) => (
    <EnvironmentCard
      key={e.environmentId}
      env={e}
      m={m}
      confirm={setConfirm}
      showLog={() => setSheet({ kind: "log", env: e })}
      updateAddress={() => setSheet({ kind: "address", env: e })}
      openSpace={openSpace}
    />
  );

  return (
    <>
      <header className="cw-titlebar">
        <span>Connections</span>
        <button className="cw-close" aria-label="Close" title="Close" onClick={close}>
          <Icon name="xmark" size={11} weight="semibold" />
        </button>
      </header>
      <div className="cw-scroll">
        <div className="cw-content">
          {m.error && <Banner text={m.error} icon="exclamationmark.triangle.fill" tint={ORANGE} close={() => m.setError(null)} />}
          {m.notice && <Banner text={m.notice} icon="checkmark.circle.fill" tint={GREEN} close={() => m.setNotice(null)} />}
          {m.waiting && (
            <div className="cw-banner waiting">
              <Spinner />
              <div>
                <b>Waiting for approval on {m.waiting}…</b>
                <small>Approve this computer on a device that already uses that server. It can take up to 10 minutes.</small>
                {m.myWords && (
                  <small>
                    The approving device should show <b className="cw-words cw-select">{m.myWords}</b>
                  </small>
                )}
              </div>
            </div>
          )}

          <Header title="Servers" icon="server.rack" sub="The computers your Spaces run on. Each keeps its own files, terminals and agents; Melon reaches it the fastest way it can." />
          {m.environments.length === 0 && <p className="cw-callout">No servers yet. Add one over SSH below, or pair with a link from another device.</p>}
          {used.map(card)}
          {unused.length > 0 && (
            <div className="cw-subhead">
              <b>Not used by any Space</b>
              <span>
                Their Space was deleted or moved, or they were added for a Space that isn't here. Melon doesn't connect to them until something needs them; remove
                the ones you don't need.
              </span>
            </div>
          )}
          {unused.map(card)}

          {m.revocations.length > 0 && (
            <div className="cw-group">
              <div className="cw-stack tight">
                <b className="cw-label">
                  <Icon name="clock.badge.exclamationmark" size={14} />
                  Revocations waiting for a server
                </b>
                <small className="cw-sec">These servers were offline when access was revoked. Melon applies each revocation the next time it reaches the server.</small>
                {m.revocations.map((r) => (
                  <div key={`${r.environmentId}|${r.spaceId}|${r.edPub ?? "*"}|${r.at}`} className="cw-hrow">
                    <Icon name="nosign" size={14} style={{ color: ORANGE }} />
                    <span className="cw-medium">{r.name}</span>
                    <small className="cw-sec">{r.edPub ? "one device" : "every device given this Space"}</small>
                    <small className="cw-sec cw-mono">Space {r.spaceId.slice(0, 8)}…</small>
                    <span className="cw-grow" />
                    <small className="cw-sec">{relative(r.at)}</small>
                  </div>
                ))}
              </div>
            </div>
          )}

          <Header title="Add a server" icon="plus.circle" sub="SSH needs only inbound SSH on the host: Melon installs or reuses Melon Server there and tunnels to it." />
          <div className="cw-group">
            <div className="cw-stack">
              <div className="cw-hrow">
                <span className="cw-menuwrap">
                  <button type="button" className="cw-menu" onClick={() => setSshMenu((v) => !v)}>
                    <Icon name="terminal" size={14} />
                    {ssh || "Choose from ~/.ssh/config"}
                    <Icon name="chevron.down" size={9} weight="bold" />
                  </button>
                  {sshMenu && (
                    <Popover close={() => setSshMenu(false)}>
                      {m.sshHosts.length === 0 && <div className="cw-mi disabled">No hosts in ~/.ssh/config</div>}
                      {m.sshHosts.map((h) => (
                        <button
                          key={h}
                          className="cw-mi"
                          onClick={() => {
                            setSsh(h);
                            setSshMenu(false);
                          }}
                        >
                          {h}
                        </button>
                      ))}
                    </Popover>
                  )}
                </span>
                <TextField value={ssh} set={setSsh} placeholder="alias or user@host" />
                <Btn
                  disabled={!ssh || m.busy.has("addSsh")}
                  onClick={() => {
                    void connectSsh(ssh, install);
                    setSsh("");
                  }}
                >
                  {m.busy.has("addSsh") ? <Spinner /> : "Connect over SSH"}
                </Btn>
              </div>
              <Check on={install} set={setInstall}>
                Install as a background service (keeps agents and terminals running when you disconnect)
              </Check>
              <hr className="cw-divider" />
              <small className="cw-sec cw-note">
                Pair with a link — for a server you set up yourself (no Melon account needed). Create the link on the server with “Pair a device”, or run{" "}
                <code>melon-service pair</code> there.
              </small>
              <div className="cw-hrow">
                <TextField value={pairLink} set={setPairLink} placeholder="melon://pair?v=2&…" mono />
                <Btn
                  disabled={!pairLink.trim().startsWith("melon://pair") || m.busy.has("pair")}
                  onClick={() => {
                    const l = pairLink;
                    setPairLink("");
                    void m.pair(l);
                  }}
                >
                  {m.busy.has("pair") ? <Spinner /> : "Pair"}
                </Btn>
              </div>
            </div>
          </div>

          <Header
            title="This computer"
            icon="laptopcomputer"
            sub="Let your other devices use this computer as a Melon Server. Every connection is end-to-end encrypted and needs a device you approved; the route only carries it."
          />
          <ThisComputer m={m} />

          <Header title="Authorized devices" icon="checkmark.shield" sub="Devices that can use this computer as a server. Revoking cuts their connection immediately. A device with Terminal or Agents can reach everything on this computer, even if only some Spaces are shared with it." />
          <div className="cw-group">
            <div className="cw-stack">
              {m.devices.length === 0 && <p className="cw-callout">No devices have paired with this computer.</p>}
              {[...m.devices]
                .sort((a, b) => Number(!!a.revokedAt) - Number(!!b.revokedAt) || b.lastSeenAt - a.lastSeenAt)
                .map((d, i) => (
                  <div key={d.deviceId}>
                    {i > 0 && <hr className="cw-divider" />}
                    <DeviceRow
                      d={d}
                      m={m}
                      rename={() => setSheet({ kind: "rename", device: d })}
                      revoke={() =>
                        setConfirm({
                          title: `Revoke ${d.name}?`,
                          message:
                            d.basis === "account"
                              ? "Its open terminals and agent sessions on this computer close at once. It is also signed out of your Melon account, so it can't come back on its own."
                              : "Its open terminals and agent sessions on this computer close at once. Pairing it again needs a new invitation and your approval.",
                          action: "Revoke Access",
                          run: () => void revokeDevice(<T,>(method: string, params: object) => m.run<T>(`dev:${d.deviceId}`, method, params), d),
                        })
                      }
                    />
                  </div>
                ))}
            </div>
          </div>

          <Header
            title="Background service on this computer"
            icon="gearshape.arrow.triangle.2.circlepath"
            sub="Runs Melon Server outside the app so your devices can reach this computer while Melon is closed."
          />
          <div className="cw-group">
            <div className={m.busy.has("service") ? "cw-hrow busy" : "cw-hrow"}>
              {m.service ? (
                <>
                  <Dot color={m.service.running ? GREEN : m.service.installed ? ORANGE : GRAY} size={8} />
                  <span className="cw-small">
                    {m.service.manager} · {m.service.installed ? (m.service.running ? "running" : "installed, stopped") : "not installed"}
                  </span>
                </>
              ) : (
                <Spinner />
              )}
              <span className="cw-grow" />
              {m.service?.installed ? (
                <>
                  <Btn onClick={() => void m.service_("restart")}>Restart</Btn>
                  <Btn onClick={() => void m.service_(m.service?.running ? "stop" : "start")}>{m.service.running ? "Stop" : "Start"}</Btn>
                  <Btn destructive onClick={() => void m.service_("uninstall")}>
                    Uninstall
                  </Btn>
                </>
              ) : (
                <Btn onClick={() => void m.service_("install")}>Install</Btn>
              )}
            </div>
            {m.service?.detail && <small className="cw-sec cw-detail">{m.service.detail}</small>}
          </div>
        </div>
      </div>

      {sheet?.kind === "address" && <UpdateAddressSheet env={sheet.env} m={m} close={() => setSheet(null)} />}
      {sheet?.kind === "rename" && <RenameSheet device={sheet.device} m={m} close={() => setSheet(null)} />}
      {sheet?.kind === "log" && <LogSheet env={sheet.env} host={host} close={() => setSheet(null)} />}
      {confirm && (
        <div className="cw-scrim" onClick={() => setConfirm(null)}>
          <div className="cw-alert" role="alertdialog" onClick={(e) => e.stopPropagation()}>
            <img src="appicon.png" alt="" width={56} height={56} draggable={false} />
            <b>{confirm.title}</b>
            {confirm.message && <p>{confirm.message}</p>}
            <button
              className="cw-alertbtn destructive"
              autoFocus
              onClick={() => {
                confirm.run();
                setConfirm(null);
              }}
            >
              {confirm.action}
            </button>
            <button className="cw-alertbtn" onClick={() => setConfirm(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </>
  );
}

function Banner({ text, icon, tint, close }: { text: string; icon: IconName; tint: string; close(): void }) {
  return (
    <div className="cw-banner" style={{ background: `color-mix(in srgb, ${tint} 12%, transparent)` }}>
      <Icon name={icon} size={14} style={{ color: tint }} />
      <span className="cw-grow cw-select">{text}</span>
      <button className="cw-plain" aria-label="Dismiss" onClick={close}>
        <Icon name="xmark" size={11} weight="semibold" />
      </button>
    </div>
  );
}

function TextField({ value, set, placeholder, mono, autoFocus, submit }: { value: string; set(v: string): void; placeholder?: string; mono?: boolean; autoFocus?: boolean; submit?(): void }) {
  return (
    <input
      className={mono ? "cw-field mono" : "cw-field"}
      value={value}
      placeholder={placeholder}
      autoFocus={autoFocus}
      spellCheck={false}
      onChange={(e) => set(e.target.value)}
      onKeyDown={submit ? (e) => e.key === "Enter" && submit() : undefined}
    />
  );
}

/** A pull-down menu's list, closed by a click outside it. */
function Popover({ children, close, right }: { children: ReactNode; close(): void; right?: boolean }) {
  const el = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const down = (e: PointerEvent) => !el.current?.contains(e.target as Node) && close();
    const t = setTimeout(() => window.addEventListener("pointerdown", down), 0);
    return () => {
      clearTimeout(t);
      window.removeEventListener("pointerdown", down);
    };
  }, [close]);
  return (
    <div ref={el} className={right ? "cw-pop right" : "cw-pop"}>
      {children}
    </div>
  );
}

// MARK: - This computer

function ThisComputer({ m }: { m: Model }) {
  const a = m.access;
  const inv = m.invitation;
  const off = a == null;
  const directUrls = a?.endpoint?.urls.filter((u) => u.kind === "direct") ?? [];
  const t = a?.tunnel;
  return (
    <div className="cw-group">
      <div className="cw-stack">
        {m.local?.fingerprint && (
          <div className="cw-hrow tight">
            <small className="cw-sec">Server identity</small>
            <small className="cw-mono cw-select">{m.local.fingerprint}</small>
          </div>
        )}
        <Check on={!!a?.settings.tunnel} disabled={off || m.busy.has("access")} set={(v) => void m.setAccess({ tunnel: v })}>
          Reachable through a Cloudflare tunnel
        </Check>
        {a?.settings.tunnel && t && (
          <div className="cw-hrow tight cw-indent">
            <Dot color={t.state === "running" ? GREEN : t.state === "error" ? RED : ORANGE} />
            {t.state === "running" ? (
              <small className="cw-mono cw-select">{t.url ?? "running"}</small>
            ) : t.state === "error" ? (
              <small style={{ color: RED }}>{t.error ?? "The tunnel failed"}</small>
            ) : (
              <small className="cw-sec">
                {t.state === "restarting" ? `Restarting the tunnel…${t.restarts > 0 ? ` (${t.restarts} restarts)` : ""}` : t.state === "starting" ? "Starting the tunnel…" : "Stopped"}
                {t.error && (t.state === "starting" || t.state === "restarting") ? <span style={{ color: ORANGE }}> {t.error}</span> : null}
              </small>
            )}
            {t.state === "running" && t.url && (
              <button className="cw-plain" title="Copy the tunnel address" onClick={() => void navigator.clipboard?.writeText(t.url!)}>
                <Icon name="doc.on.doc" size={12} />
              </button>
            )}
          </div>
        )}
        <Check on={!!a?.settings.direct} disabled={off || m.busy.has("access")} set={(v) => void m.setAccess({ direct: v })}>
          Direct access (local network, Tailscale, IPv6)
        </Check>
        {a?.settings.directChoice == null && (
          <small className="cw-sec cw-fine cw-indent">
            On whenever the tunnel is: your devices on the same network (or tailnet) connect straight to this computer, and the tunnel is the fallback. Connections
            are end-to-end encrypted and only your devices are let in.
          </small>
        )}
        {a?.settings.direct && (
          <>
            {directUrls.length === 0 && <small className="cw-sec">{a.listening ? "Listening; no local address found yet." : "Starting…"}</small>}
            {directUrls.map((u) => (
              <div key={u.url} className="cw-hrow tight cw-indent">
                <small className="cw-sec cw-fine" style={{ width: 128, flex: "none" }}>
                  {routeName("direct", u.via)}
                </small>
                <small className="cw-mono cw-select">{u.url}</small>
              </div>
            ))}
            {a.firewall && (
              <small className="cw-sec cw-fine cw-indent">
                Windows asks to allow Node.js JavaScript Runtime (the part of Melon that other devices connect to) through the firewall: choose Allow.
                Until then devices on the network can't connect straight to this computer; they use the tunnel instead. To allow it later, set this
                network to Private in Windows and run both commands as administrator (the first removes the block Windows added when it asked):
                <span className="cw-mono cw-select" style={{ display: "block", marginTop: 4 }}>
                  netsh advfirewall firewall delete rule name=all dir=in program="{a.firewall.program}"
                </span>
                <span className="cw-mono cw-select" style={{ display: "block", marginTop: 4 }}>
                  netsh advfirewall firewall add rule name="Melon direct access" dir=in action=allow protocol=TCP localport={a.firewall.port}{" "}
                  profile=private program="{a.firewall.program}"
                </span>
              </small>
            )}
            <Check on={!!a.settings.portMapping} disabled={m.busy.has("access")} set={(v) => void m.setAccess({ portMapping: v })}>
              Ask the router to forward a port (NAT-PMP / UPnP)
            </Check>
            <small className="cw-sec cw-fine cw-indent" style={a.portMapping?.state === "failed" ? { color: ORANGE } : undefined}>
              {!a.portMapping || a.portMapping.state === "off"
                ? "Works on many home routers, not behind carrier NAT. Off unless you turn it on."
                : a.portMapping.state === "mapped"
                  ? a.portMapping.mapping
                    ? `Forwarded from ${a.portMapping.mapping.externalIp}:${a.portMapping.mapping.externalPort} (${a.portMapping.mapping.protocol === "upnp" ? "UPnP" : "NAT-PMP"})`
                    : "Forwarded"
                  : a.portMapping.state === "mapping"
                    ? "Asking the router…"
                    : `Not available: ${a.portMapping.reason ?? "the router didn't answer"}`}
            </small>
          </>
        )}
        {off && <small className="cw-sec">Melon Server isn't available in this Core.</small>}
        <hr className="cw-divider" />
        <div className="cw-hrow">
          <Btn disabled={m.busy.has("invite")} onClick={() => void m.invite()}>
            Pair a device…
          </Btn>
          <small className="cw-sec">A one-time invitation, valid for 10 minutes. You approve the new device here before it gets access.</small>
        </div>
        {inv && (
          <div className="cw-invite">
            {inv.qrSvg && <img className="cw-qr" alt="Pairing code" src={`data:image/svg+xml;utf8,${encodeURIComponent(inv.qrSvg)}`} />}
            <div className="cw-stack tight">
              <small className="cw-sec">Scan this with Melon on the new device, or paste the link into its Connections window.</small>
              <small className="cw-mono cw-select cw-linkbox">{inv.link}</small>
              <div className="cw-hrow">
                <Btn onClick={() => void navigator.clipboard?.writeText(inv.link)}>Copy link</Btn>
                <small className="cw-sec">expires {relative(inv.expiresAt)}</small>
                <span className="cw-grow" />
                <Btn kind="link" onClick={() => m.setInvitation(null)}>
                  Done
                </Btn>
              </div>
              {!(a && (a.settings.tunnel || a.settings.direct)) && <small style={{ color: ORANGE }}>Turn on the tunnel or direct access so the new device can reach this computer.</small>}
            </div>
          </div>
        )}
        {m.requests.map((r) => (
          <PendingRequest key={r.requestId} r={r} m={m} />
        ))}
      </div>
    </div>
  );
}

function PendingRequest({ r, m }: { r: PairingRequest; m: Model }) {
  const [terminal, setTerminal] = useState(true);
  const [agents, setAgents] = useState(true);
  const busy = m.busy.has(`req:${r.requestId}`);
  const narrow = () => r.scopes.filter((s) => (s === "pty" ? terminal : s === "agents" ? agents : true));
  return (
    <div className="cw-request">
      <div className="cw-hrow">
        <Icon name={deviceGlyph(r.platform)} size={14} style={{ color: ORANGE }} />
        <b className="cw-semibold">{r.name} wants to use this computer</b>
        <small className="cw-sec">{platformName(r.platform)}</small>
      </div>
      <span className="cw-words cw-select">{r.words}</span>
      <small className="cw-sec">Approve only if the new device shows these same words.</small>
      <div className="cw-hrow">
        {r.scopes.includes("pty") && (
          <Check on={terminal} set={setTerminal} disabled={busy}>
            Terminal
          </Check>
        )}
        {r.scopes.includes("agents") && (
          <Check on={agents} set={setAgents} disabled={busy}>
            Agents
          </Check>
        )}
        <span className="cw-grow" />
        <Btn disabled={busy} onClick={() => void m.run(`req:${r.requestId}`, "pairing.deny", { requestId: r.requestId })}>
          Decline
        </Btn>
        <Btn kind="default" disabled={busy} onClick={() => void m.approve(r, narrow())}>
          Approve
        </Btn>
      </div>
    </div>
  );
}

// MARK: - Authorized device

function approver(by: string, devices: Device[]): string {
  switch (by) {
    case "ssh-bootstrap":
      return "over SSH";
    case "admin-cli":
      return "from the command line";
    case "legacy":
      return "before approvals existed";
    case "local":
      return "on this computer";
    default: {
      const d = devices.find((x) => x.deviceId === by);
      return d ? `by ${d.name}` : "by another device";
    }
  }
}

function DeviceRow({ d, m, rename, revoke }: { d: Device; m: Model; rename(): void; revoke(): void }) {
  const revoked = d.revokedAt != null;
  const busy = m.busy.has(`dev:${d.deviceId}`);
  const parts: string[] = [];
  if (d.lastSeenAt > 0) parts.push(`last seen ${relative(d.lastSeenAt)}`);
  if (d.approvedBy) parts.push(`approved ${approver(d.approvedBy, m.devices)}`);
  if (d.spaces) parts.push(d.spaces.length === 1 ? "1 Space only" : `${d.spaces.length} Spaces only`);
  const all = d.scopes.includes("*");
  const setScope = (scope: string, on: boolean) => {
    const scopes = d.scopes.filter((s) => s !== scope);
    if (on) scopes.push(scope);
    // Omitting `spaces` would make a Space-restricted device unrestricted: always carry its list over.
    void m.run(`dev:${d.deviceId}`, "devices.setPermissions", d.spaces ? { deviceId: d.deviceId, scopes, spaces: d.spaces } : { deviceId: d.deviceId, scopes });
  };
  return (
    <div className="cw-device">
      <span className="cw-devglyph" style={revoked ? { color: RED } : undefined}>
        <Icon name={revoked ? "nosign" : deviceGlyph(d.platform)} size={15} />
      </span>
      <div className="cw-stack tight cw-grow">
        <div className="cw-hrow tight">
          <span className="cw-medium">{d.name}</span>
          {d.platform && <small className="cw-sec cw-fine">{platformName(d.platform)}</small>}
          {!!d.online && !revoked && <small className="cw-online">{d.online === 1 ? "online" : `online · ${d.online} sessions`}</small>}
        </div>
        <small className="cw-sec cw-fine">{parts.join(" · ")}</small>
        {d.fingerprint && <small className="cw-sec cw-mono cw-select">{d.fingerprint}</small>}
        {!revoked && (
          <div className="cw-hrow scopes">
            {SCOPES.map((s) => (
              <Check key={s.id} on={all || d.scopes.includes(s.id)} disabled={all || busy} set={(v) => setScope(s.id, v)}>
                {s.label}
              </Check>
            ))}
          </div>
        )}
      </div>
      {revoked ? (
        <small style={{ color: RED }}>Revoked</small>
      ) : (
        <>
          <Btn disabled={busy} onClick={rename}>
            Rename…
          </Btn>
          <Btn destructive disabled={busy} onClick={revoke}>
            Revoke…
          </Btn>
        </>
      )}
    </div>
  );
}

// MARK: - A server

function EnvironmentCard({
  env,
  m,
  confirm,
  showLog,
  updateAddress,
  openSpace,
}: {
  env: Environment;
  m: Model;
  confirm(c: Confirm): void;
  showLog(): void;
  updateAddress(): void;
  openSpace?(id: string): void;
}) {
  const [details, setDetails] = useState(false);
  const [menu, setMenu] = useState(false);
  const id = env.environmentId;
  const dot = env.keyChanged
    ? RED
    : env.idle
      ? GRAY
      : env.state === "connected"
        ? GREEN
        : env.state === "connecting" || env.state === "reconnecting"
          ? ORANGE
          : env.state === "error"
            ? RED
            : GRAY;
  const where = env.active?.host ?? env.routes.map((r) => hostOf(r.url)).find(Boolean);
  const title = env.name === "Melon Server" && where ? `Melon Server at ${where}` : env.name;
  const status = env.keyChanged
    ? "Stopped: different identity"
    : env.idle
      ? "Not connected"
      : env.state === "connected"
        ? env.active
          ? describeRoute(env.active)
          : "Connected"
        : env.state === "connecting"
          ? "Connecting…"
          : env.state === "reconnecting"
            ? "Reconnecting…"
            : env.state === "error"
              ? "Can't reach it"
              : "Not connected";
  const lifetime: [IconName, string, boolean] | null =
    env.managedBy === "service"
      ? ["bolt.fill", "Always on: installed as a background service, it keeps running after restarts.", false]
      : env.managedBy === "ephemeral" && env.sshHost
        ? ["clock", "Runs while in use: this computer starts it over SSH and it stops after an hour unused. Melon starts it again when needed.", false]
        : env.managedBy === "ephemeral"
          ? ["exclamationmark.triangle.fill", "Started by another device: it stops after an hour unused, and this computer can't start it again (no SSH access from here).", true]
          : env.managedBy === "foreground"
            ? ["macwindow", `Runs inside Melon on ${env.name}: reachable while Melon is open there.`, false]
            : null;
  const live = env.state === "connected" || env.state === "connecting" || env.state === "reconnecting";
  const remove = () =>
    confirm({
      title: `Remove ${title}?`,
      message: env.spaces?.length
        ? `${env.spaces.map((s) => s.name).join(", ")} won't reach it until you add it again. Nothing on the server is deleted.`
        : "Melon forgets this server. Nothing on the server is deleted.",
      action: "Remove Server",
      run: () => void m.run(`r:${id}`, "remote.remove", { environmentId: id }),
    });
  const isActive = (r: RouteStatus) => {
    if (env.state !== "connected" || !env.activeRoute) return false;
    const rh = hostOf(r.url);
    if (env.active?.host && rh) return rh === env.active.host && r.kind === env.active.kind;
    const norm = (k: string) => (k === "lan" || k === "vpn" ? "direct" : k);
    return norm(env.activeRoute) === norm(r.kind);
  };
  const k = env.keyChanged;

  return (
    <div className="cw-group">
      <div className="cw-stack env">
        <div className="cw-hrow">
          <span className="cw-envtile" style={{ background: `color-mix(in srgb, ${dot} 15%, transparent)`, color: dot === GRAY ? "var(--cw-secondary)" : dot }}>
            <Icon name={deviceGlyph(env.platform?.split("/")[0])} size={15} weight="medium" />
          </span>
          <div className="cw-stack tight cw-grow" style={{ minWidth: 0 }}>
            <b className="cw-envtitle">{title}</b>
            <div className="cw-hrow tight">
              <Dot color={dot} size={6} />
              <small className="cw-sec cw-ellipsis">{status}</small>
            </div>
          </div>
          {live ? (
            <Btn onClick={() => void m.run(`c:${id}`, "remote.disconnect", { environmentId: id })}>Disconnect</Btn>
          ) : (
            <Btn disabled={!!k || m.busy.has(`c:${id}`)} onClick={() => void m.run(`c:${id}`, "remote.connect", { environmentId: id }, 90_000)}>
              Connect
            </Btn>
          )}
          <span className="cw-menuwrap">
            <button type="button" className="cw-plain" aria-label="More" onClick={() => setMenu((v) => !v)}>
              <Icon name="ellipsis.circle" size={16} />
            </button>
            {menu && (
              <Popover close={() => setMenu(false)} right>
                <button
                  className="cw-mi"
                  onClick={() => {
                    setMenu(false);
                    showLog();
                  }}
                >
                  Connection Log…
                </button>
                <button
                  className="cw-mi"
                  disabled={!env.serverId}
                  onClick={() => {
                    setMenu(false);
                    updateAddress();
                  }}
                >
                  Update Server Address…
                </button>
                <hr />
                <button
                  className="cw-mi destructive"
                  onClick={() => {
                    setMenu(false);
                    remove();
                  }}
                >
                  Remove Server…
                </button>
              </Popover>
            )}
          </span>
        </div>

        {env.spaces?.length ? (
          <div className="cw-hrow top">
            <small className="cw-sec" style={{ paddingTop: 4 }}>
              Used by
            </small>
            <div className="cw-chips">
              {env.spaces.map((s) => {
                const tint = s.accent ?? "#8e8e93";
                return (
                  <button
                    key={s.spaceId}
                    className="cw-chip"
                    title={`Open ${s.name}`}
                    style={{ background: `color-mix(in srgb, ${tint} 16%, transparent)`, boxShadow: `inset 0 0 0 0.5px color-mix(in srgb, ${tint} 35%, transparent)` }}
                    onClick={() => openSpace?.(s.spaceId)}
                  >
                    {s.icon && !/^[a-z0-9.]+$/.test(s.icon) && <span>{s.icon}</span>}
                    {s.name}
                  </button>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="cw-hrow tight">
            <span className="cw-capsule">
              <Icon name="circle.dashed" size={11} />
              Not used by any Space
            </span>
            <Btn kind="link" onClick={remove}>
              Remove…
            </Btn>
          </div>
        )}

        {lifetime && (
          <div className="cw-hrow top tight cw-small" style={{ color: lifetime[2] ? "var(--cw-text)" : "var(--cw-secondary)" }}>
            <Icon name={lifetime[0]} size={12} style={{ color: lifetime[2] ? ORANGE : "var(--cw-secondary)", flex: "none", marginTop: 1 }} />
            <span>{lifetime[1]}</span>
          </div>
        )}

        {k && (
          <div className="cw-keychanged">
            <b>
              <Icon name="exclamationmark.shield.fill" size={14} />
              This server presented a different identity
            </b>
            <span className="cw-small">
              Melon stopped connecting to {env.name} because the key it answered with isn't the one you paired with. That happens when the server was reset or
              reinstalled — or when something is impersonating it. Check the identity on the server (Connections → This computer, or{" "}
              <code>melon-service auth identity</code>) before trusting it.
            </span>
            <div className="cw-grid">
              <span className="cw-sec">Paired identity</span>
              <span className="cw-mono cw-select">{env.fingerprint}</span>
              <span className="cw-sec">Presented now</span>
              <span className="cw-mono cw-select">{k.presentedFingerprint ?? "unknown"}</span>
            </div>
            <div className="cw-hrow">
              <small className="cw-sec cw-fine">Seen {relative(k.at)}</small>
              <span className="cw-grow" />
              <Btn
                disabled={!k.presented || m.busy.has(`key:${id}`)}
                onClick={() =>
                  confirm({
                    title: `Trust the new identity of ${env.name}?`,
                    message: `Only continue if you checked, on the server itself, that its identity is now ${k.presentedFingerprint ?? "the new one"} (for example after reinstalling it). If you didn't change anything, someone may be impersonating it.`,
                    action: "Trust the New Identity",
                    run: () => void m.run(`key:${id}`, "remote.acceptIdentity", { environmentId: id, edPub: k.presented }),
                  })
                }
              >
                Trust the new identity…
              </Btn>
            </div>
          </div>
        )}

        {env.lastError && env.state !== "connected" && !k && !env.idle && (
          <div className="cw-hrow top tight cw-small">
            <Icon name="exclamationmark.circle.fill" size={12} style={{ color: RED, flex: "none", marginTop: 1 }} />
            <span className="cw-clamp3">{env.lastError}</span>
          </div>
        )}
        {!!env.pendingRevocations && (
          <div className="cw-hrow tight cw-small" style={{ color: ORANGE }}>
            <Icon name="clock.badge.exclamationmark" size={12} />
            {env.pendingRevocations === 1 ? "1 access removal waiting to reach this server" : `${env.pendingRevocations} access removals waiting to reach this server`}
          </div>
        )}
        {env.serverUpdate && (
          <div className="cw-hrow">
            <Icon name="arrow.down.circle" size={14} style={{ color: ORANGE }} />
            <div className="cw-stack tight cw-grow">
              <small>
                An update is available: Melon Server {env.serverUpdate.from ? `${env.serverUpdate.from} → ` : ""}
                {env.serverUpdate.to}
              </small>
              <small className="cw-sec cw-fine">
                {env.serverUpdate.reason ?? (env.serverUpdate.needsSignIn ? "Updating it signs in over SSH (Melon asks for the password)." : "It keeps working until then.")}
              </small>
            </div>
            <Btn disabled={m.busy.has(`u:${id}`)} onClick={() => void m.run(`u:${id}`, "remote.updateEnvironment", { environmentId: id }, 20 * 60_000)}>
              Update…
            </Btn>
          </div>
        )}

        <button type="button" className="cw-disclosure" aria-expanded={details} onClick={() => setDetails((v) => !v)}>
          <Icon name="chevron.right" size={9} weight="bold" />
          Details
        </button>
        {details && (
          <div className="cw-stack details">
            <div className="cw-grid">
              {env.coreVersion && (
                <>
                  <span className="cw-sec">Version</span>
                  <span>Melon Server {env.coreVersion}</span>
                </>
              )}
              {env.platform && (
                <>
                  <span className="cw-sec">System</span>
                  <span>{platformName(env.platform.split("/")[0])}</span>
                </>
              )}
              {env.sshHost && (
                <>
                  <span className="cw-sec">SSH host</span>
                  <span className="cw-mono">{env.sshHost}</span>
                </>
              )}
              {env.addressSource && SOURCES[env.addressSource] && (
                <>
                  <span className="cw-sec">Address</span>
                  <span>from {SOURCES[env.addressSource]}</span>
                </>
              )}
              {env.fingerprint && (
                <>
                  <span className="cw-sec">Identity</span>
                  <span className="cw-mono cw-select">{env.fingerprint}</span>
                </>
              )}
            </div>
            <small className="cw-sec cw-routeshead">Ways to reach it — tried in this order; Melon goes back to a better one when it recovers</small>
            {env.routes.map((r, i) => {
              const active = isActive(r);
              const color = r.state === "healthy" ? GREEN : r.state === "probing" ? ORANGE : r.state === "denied" ? RED : GRAY;
              const move = (dir: number) => {
                const l = [...env.routes];
                [l[i], l[i + dir]] = [l[i + dir]!, l[i]!];
                m.setRoutes(env, l);
              };
              return (
                <div key={r.id} className="cw-hrow cw-route">
                  <MiniSwitch
                    on={r.enabled}
                    set={() => {
                      const l = env.routes.map((x, j) => (j === i ? { ...x, enabled: !x.enabled } : x));
                      m.setRoutes(env, l);
                    }}
                  />
                  <Dot color={color} />
                  <span style={{ fontWeight: active ? 600 : 400 }}>{routeName(r.kind, r.via)}</span>
                  <small className="cw-sec cw-mono cw-ellipsis">{r.url ?? r.sshHost ?? ""}</small>
                  {r.source && SOURCES[r.source] && r.kind !== "ssh" && <small className="cw-sec cw-tiny">{SOURCES[r.source]}</small>}
                  {active && <small className="cw-online">in use</small>}
                  {r.state === "denied" ? (
                    <small style={{ color: RED, fontSize: 10 }}>different server — refused</small>
                  ) : r.latencyMs != null && r.state === "healthy" ? (
                    <small className="cw-sec" style={{ fontSize: 10 }}>
                      {r.latencyMs} ms
                    </small>
                  ) : r.error && r.state === "unhealthy" ? (
                    <small className="cw-sec cw-ellipsis" style={{ fontSize: 10 }}>
                      {r.error}
                    </small>
                  ) : null}
                  <span className="cw-grow" />
                  <button type="button" className="cw-plain" disabled={i === 0} aria-label="Move up" onClick={() => move(-1)}>
                    <Icon name="chevron.up" size={11} weight="semibold" />
                  </button>
                  <button type="button" className="cw-plain" disabled={i === env.routes.length - 1} aria-label="Move down" onClick={() => move(1)}>
                    <Icon name="chevron.down" size={11} weight="semibold" />
                  </button>
                </div>
              );
            })}
            {env.sshHost && (
              <div className="cw-hrow">
                <small className="cw-sec">Background service on {env.sshHost}</small>
                <span className="cw-grow" />
                <Btn onClick={() => void m.service_("install", id)}>Install</Btn>
                <Btn onClick={() => void m.service_("status", id)}>Status</Btn>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// MARK: - Sheets

function Sheet({ children, width = 460, close }: { children: ReactNode; width?: number; close(): void }) {
  return (
    <div className="cw-scrim sheet" onClick={close} onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), close())}>
      <div className="cw-sheet" style={{ width }} onClick={(e) => e.stopPropagation()}>
        {children}
      </div>
    </div>
  );
}

function UpdateAddressSheet({ env, m, close }: { env: Environment; m: Model; close(): void }) {
  const [link, setLink] = useState("");
  const id = env.environmentId;
  const ok = /^(melon:\/\/pair|wss?:\/\/|https:\/\/|\{)/.test(link.trim());
  const save = async () => {
    if (!ok) return;
    // A refused address stays on screen with the reason (macOS UpdateAddressSheet).
    const done = await m.run(`addr:${id}`, "remote.updateAddress", { environmentId: id, link: link.trim() }, 60_000);
    if (done !== undefined) close();
  };
  return (
    <Sheet close={close}>
      <b className="cw-sheettitle">Update the address of {env.name}</b>
      <small className="cw-sec cw-note">
        Paste a Melon pairing link from the server, or its tunnel address (wss://….trycloudflare.com). Melon keeps the identity you paired with: an address for a
        different server is refused.
      </small>
      <TextField value={link} set={setLink} placeholder="melon://pair?… or wss://….trycloudflare.com" mono autoFocus submit={() => void save()} />
      {m.error && <small style={{ color: RED }}>{m.error}</small>}
      <div className="cw-hrow end">
        <Btn onClick={close}>Cancel</Btn>
        <Btn kind="default" disabled={!ok || m.busy.has(`addr:${id}`)} onClick={() => void save()}>
          {m.busy.has(`addr:${id}`) ? <Spinner /> : "Update"}
        </Btn>
      </div>
    </Sheet>
  );
}

function RenameSheet({ device, m, close }: { device: Device; m: Model; close(): void }) {
  const [name, setName] = useState(device.name);
  const save = () => {
    const n = name.trim();
    if (n && n !== device.name) void m.run(`dev:${device.deviceId}`, "devices.rename", { deviceId: device.deviceId, name: n });
    close();
  };
  return (
    <Sheet close={close} width={340}>
      <b className="cw-sheettitle">Rename device</b>
      <TextField value={name} set={setName} placeholder="Name" autoFocus submit={save} />
      <div className="cw-hrow end">
        <Btn onClick={close}>Cancel</Btn>
        <Btn kind="default" onClick={save}>
          Rename
        </Btn>
      </div>
    </Sheet>
  );
}

function LogSheet({ env, host, close }: { env: Environment; host: Host; close(): void }) {
  const [lines, setLines] = useState<DiagLine[]>([]);
  useEffect(() => {
    let on = true;
    const load = () =>
      callCore<DiagLine[] | { lines: DiagLine[] }>(host, "remote.diagnostics", { environmentId: env.environmentId })
        .then((r) => on && setLines(Array.isArray(r) ? r : (r?.lines ?? [])))
        .catch(() => undefined);
    void load();
    const t = setInterval(load, 2000);
    return () => {
      on = false;
      clearInterval(t);
    };
  }, [host, env.environmentId]);
  return (
    <Sheet close={close} width={640}>
      <div className="cw-hrow">
        <b className="cw-sheettitle cw-grow">{env.name} — connection log</b>
        <Btn onClick={close}>Done</Btn>
      </div>
      <div className="cw-log cw-select">
        {lines.length === 0 && <span className="cw-sec">No events yet.</span>}
        {lines.map((l) => (
          <div key={l.at} style={l.level === "error" ? { color: RED } : l.level === "warn" ? { color: ORANGE } : undefined}>
            {new Date(l.at).toLocaleTimeString()} {l.level.toUpperCase()} {l.message}
          </div>
        ))}
      </div>
    </Sheet>
  );
}
