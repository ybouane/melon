import type { Host } from "@melon/bridge";
import { useCallback, useEffect, useState } from "react";
import { callCore } from "./core.js";
import { revokeDevice } from "./revokeDevice.js";

interface Route {
  id: string;
  kind: string;
  state: string;
  latencyMs?: number;
  url?: string;
  sshHost?: string;
}
export interface Environment {
  environmentId: string;
  name: string;
  state: string;
  activeRoute?: string;
  active?: { kind: string; via?: string; host?: string; latencyMs?: number };
  routes: Route[];
  coreVersion?: string;
  platform?: string;
  lastError?: string;
  sshHost?: string;
  serverUpdate?: { to: string; needsSignIn: boolean };
  spaces?: { spaceId: string; name: string; icon?: string }[];
  idle?: boolean;
  keyChanged?: { presentedFingerprint?: string; presented?: string };
}
interface Device {
  deviceId: string;
  name: string;
  platform?: string;
  scopes: string[];
  lastSeenAt: number;
  revokedAt?: number;
  online?: number;
  publicKey?: string;
  basis?: string;
}
interface Pairing {
  requestId: string;
  name: string;
  platform: string;
  words: string;
  fingerprint: string;
}
interface Invitation {
  link: string;
  expiresAt: number;
  qrSvg?: string;
}
interface Access {
  settings: { tunnel: boolean; direct: boolean };
  tunnel?: { state: string; url?: string; error?: string };
  endpoint?: unknown;
}

const dot = (state: string) => (state === "connected" || state === "ready" ? "on" : state === "error" || state === "failed" ? "bad" : "");
const ago = (ms: number) => {
  const m = Math.round((Date.now() - ms) / 60_000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};

/** Settings ▸ Connections: servers this computer works on, and this computer as a server. Everything runs in the Core. */
export function Connections({ host }: { host: Host }) {
  const [environments, setEnvironments] = useState<readonly Environment[]>([]);
  const [devices, setDevices] = useState<readonly Device[]>([]);
  const [pending, setPending] = useState<readonly Pairing[]>([]);
  const [access, setAccess] = useState<Access | null>(null);
  const [invite, setInvite] = useState<Invitation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [ssh, setSsh] = useState("");
  const [link, setLink] = useState("");

  const refresh = useCallback(async () => {
    const quiet = <T,>(method: string, params: object = {}) => callCore<T>(host, method as never, params, 6000).catch(() => undefined);
    const [e, d, p, a] = await Promise.all([
      quiet<Environment[]>("remote.environments"),
      quiet<Device[]>("devices.list"),
      quiet<Pairing[]>("pairing.pending"),
      quiet<Access>("remote.access"),
    ]);
    if (e) setEnvironments(e);
    if (d) setDevices(d);
    if (p) setPending(p);
    if (a) setAccess(a);
  }, [host]);
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 3000);
    return () => clearInterval(timer);
  }, [refresh]);

  const run = async (key: string, method: string, params: object = {}, timeout = 30_000) => {
    setBusy(key);
    setError(null);
    try {
      const r = await callCore<unknown>(host, method as never, params, timeout);
      await refresh();
      return r;
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="connections">
      {error && <p className="error">{error}</p>}
      <h4>Servers</h4>
      {environments.length === 0 && <p className="note">No servers yet. Add one over SSH or pair with a link from another Melon.</p>}
      <ul className="servers">
        {environments.map((e) => {
          const live = e.state === "connected" || e.state === "ready";
          const route = e.active ? `${e.active.kind}${e.active.via ? ` (${e.active.via})` : ""}${e.active.latencyMs ? ` · ${e.active.latencyMs} ms` : ""}` : e.lastError ?? e.state;
          return (
            <li key={e.environmentId}>
              <span className={`state ${dot(e.state)}`} />
              <div className="what">
                <strong>{e.name}</strong>
                <small>
                  {route}
                  {e.platform ? ` · ${e.platform}` : ""}
                  {e.spaces?.length ? ` · ${e.spaces.map((s) => s.name).join(", ")}` : ""}
                </small>
                {e.keyChanged && (
                  <small className="warn">
                    This server's identity changed ({e.keyChanged.presentedFingerprint ?? "new key"}).{" "}
                    <button onClick={() => void run(`k${e.environmentId}`, "remote.acceptIdentity", { environmentId: e.environmentId, edPub: e.keyChanged?.presented })}>Trust the new key</button>
                  </small>
                )}
              </div>
              {e.serverUpdate && (
                <button disabled={busy === `u${e.environmentId}`} onClick={() => void run(`u${e.environmentId}`, "remote.updateEnvironment", { environmentId: e.environmentId }, 300_000)}>
                  Update to {e.serverUpdate.to}
                </button>
              )}
              <button disabled={busy === `c${e.environmentId}`} onClick={() => void run(`c${e.environmentId}`, live ? "remote.disconnect" : "remote.connect", { environmentId: e.environmentId }, 90_000)}>
                {busy === `c${e.environmentId}` ? "…" : live ? "Disconnect" : "Connect"}
              </button>
              <button className="danger" onClick={() => void run(`r${e.environmentId}`, "remote.remove", { environmentId: e.environmentId })}>
                Remove
              </button>
            </li>
          );
        })}
      </ul>
      <div className="add-row">
        <input value={ssh} placeholder="user@host or an SSH config name" onChange={(e) => setSsh(e.target.value)} />
        <button
          disabled={!ssh.trim() || busy === "ssh"}
          onClick={async () => {
            await run("ssh", "remote.addSsh", { host: ssh.trim(), install: true }, 300_000);
            setSsh("");
          }}
        >
          {busy === "ssh" ? "Setting up…" : "Add over SSH"}
        </button>
      </div>
      <div className="add-row">
        <input value={link} placeholder="Paste a melon://pair link" onChange={(e) => setLink(e.target.value)} />
        <button
          disabled={!link.trim() || busy === "pair"}
          onClick={async () => {
            await run("pair", "remote.pair", { url: link.trim() }, 120_000);
            setLink("");
          }}
        >
          Pair
        </button>
      </div>

      <h4>This computer as a server</h4>
      <p className="note">Let your other devices reach this computer's Spaces, terminals and agents.</p>
      <label className="check">
        <input type="checkbox" checked={!!access?.settings.tunnel} onChange={(e) => void run("tunnel", "remote.access", { tunnel: e.target.checked }, 60_000)} />
        Reachable from anywhere (secure tunnel){access?.tunnel?.state ? ` · ${access.tunnel.state}` : ""}{access?.tunnel?.error && access.tunnel.state !== "running" ? ` (${access.tunnel.error})` : ""}
      </label>
      <label className="check">
        <input type="checkbox" checked={!!access?.settings.direct} onChange={(e) => void run("direct", "remote.access", { direct: e.target.checked }, 60_000)} />
        Reachable on this network
      </label>
      <div className="add-row">
        <button
          onClick={async () => {
            const r = (await run("invite", "pairing.invite", {})) as Invitation | undefined;
            if (r) setInvite(r);
          }}
        >
          Invite a device
        </button>
      </div>
      {invite && (
        <div className="invite">
          {invite.qrSvg && <img alt="Pairing code" src={`data:image/svg+xml;utf8,${encodeURIComponent(invite.qrSvg)}`} />}
          <input readOnly value={invite.link} onFocus={(e) => e.target.select()} />
          <button onClick={() => void navigator.clipboard?.writeText(invite.link)}>Copy link</button>
          <small>Valid until {new Date(invite.expiresAt).toLocaleTimeString()}. You approve the device here before it can connect.</small>
        </div>
      )}
      {pending.map((p) => (
        <div key={p.requestId} className="pending">
          <div className="what">
            <strong>{p.name} wants to connect</strong>
            <small>
              {p.platform} · {p.words} · {p.fingerprint}
            </small>
          </div>
          <button onClick={() => void run(`a${p.requestId}`, "pairing.approve", { requestId: p.requestId })}>Approve</button>
          <button className="danger" onClick={() => void run(`d${p.requestId}`, "pairing.deny", { requestId: p.requestId })}>
            Deny
          </button>
        </div>
      ))}
      <h4>Devices that can connect</h4>
      <p className="note">A device with Terminal or Agents can reach everything on this computer, even if only some Spaces are shared with it.</p>
      {devices.filter((d) => !d.revokedAt).length === 0 && <p className="note">None yet.</p>}
      <ul className="servers">
        {devices
          .filter((d) => !d.revokedAt)
          .map((d) => (
            <li key={d.deviceId}>
              <span className={`state ${d.online ? "on" : ""}`} />
              <div className="what">
                <strong>{d.name}</strong>
                <small>
                  {d.platform ?? "device"} · {d.online ? "online" : `seen ${ago(d.lastSeenAt)}`}
                </small>
              </div>
              <button className="danger" onClick={() => void revokeDevice(<T,>(method: string, params: object) => run(`x${d.deviceId}`, method, params) as Promise<T | undefined>, d)}>
                Revoke
              </button>
            </li>
          ))}
      </ul>
    </div>
  );
}
