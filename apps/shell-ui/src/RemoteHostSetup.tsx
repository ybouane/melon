/**
 * Choosing where a remote Space lives, as macOS's RemoteHostSetup (macos/Sources/Melon/UI/RemoteHostSetup.swift), in
 * three steps that each show their state:
 *
 * 1. Server: a button that opens a popover listing the hosts the Core found (aliases in ~/.ssh/config, then machines from
 *    known_hosts), searchable, with ↑/↓ and Enter, or a typed `user@host:port`. The chosen host shows what OpenSSH
 *    resolves it to (`ssh -G`).
 * 2. Connection: checked as soon as a host is chosen. A failure says what to do next: compare and trust a new host key
 *    (a changed one is refused), sign in with the account password (kept in memory by the Core until Melon quits),
 *    optionally adding this PC's key instead, or try again.
 * 3. Project folder: browsed on the host itself (a clickable path bar, the subfolders, Home and Root), or typed before
 *    connecting.
 *
 * Everything goes through the Core's `ssh.*` (the system ssh with the person's config, keys and agent).
 */
import type { Host } from "@melon/bridge";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { callCore } from "./core.js";
import { Line, type LineName } from "./settingsKit.js";
import type { Space } from "./spaces.js";
import "./remote-setup.css";
import { t as tr } from "@melon/i18n";

export interface SshHost {
  host: string;
  hostName?: string;
  user?: string;
  port?: number;
  source?: "config" | "known-hosts";
}
interface SshResolved {
  hostName: string;
  user: string;
  port: number;
  proxyJump?: string;
  identityFiles: string[];
}
export interface SshCheck {
  ok: boolean;
  error?: string;
  kind?: string;
  platform?: string;
  signedIn?: boolean;
  passwordAllowed?: boolean;
  createdKey?: string;
}
interface Listing {
  path: string;
  dirs: string[];
}

/** The host as the person knows it: without the `ssh://` the Core needs to carry a port. */
export const displayHost = (h: string) => (h.startsWith("ssh://") ? h.slice(6) : h);

/** ~/.ssh/config in a text editor (macOS SshConfigFile.open). */
export const editSshConfig = (host: Host) => host.send({ type: "app.editSshConfig" });

function resolvedSummary(r: SshResolved) {
  let s = `${r.user ? `${r.user}@` : ""}${r.hostName}`;
  if (r.port !== 22) s += ` · port ${r.port}`;
  if (r.proxyJump) s += ` · via ${r.proxyJump}`;
  if (r.identityFiles.length === 1) s += ` · key ${r.identityFiles[0]!.split(/[\\/]/).pop()}`;
  return s;
}

function hostDetail(h: SshHost) {
  if (h.source === "known-hosts") return [tr("Connected before"), h.port ? tr("port {port}", { port: h.port }) : ""].filter(Boolean).join(" · ");
  return `~/.ssh/config${h.hostName ? ` · ${h.user ? `${h.user}@` : ""}${h.hostName}` : ""}`;
}

/** Copy text (the shell page may not hold the clipboard permission: fall back to a selection copy). */
async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const t = document.createElement("textarea");
    t.value = text;
    document.body.append(t);
    t.select();
    document.execCommand("copy");
    t.remove();
  }
}

export function RemoteHostSetup(p: {
  host: Host;
  ssh: string;
  setSsh(h: string): void;
  path: string;
  setPath(p: string): void;
  spaces: readonly Space[];
}) {
  const { host, ssh } = p;
  const [hosts, setHosts] = useState<SshHost[]>([]);
  const [query, setQuery] = useState("");
  const [picking, setPicking] = useState(false);
  const [highlighted, setHighlighted] = useState(0);
  const [resolved, setResolved] = useState<SshResolved | null>(null);
  const [check, setCheck] = useState<SshCheck | null>(null);
  const [checking, setChecking] = useState(false);
  const [keys, setKeys] = useState<{ type: string; fingerprint: string }[]>([]);
  const [password, setPassword] = useState("");
  const [setupError, setSetupError] = useState<string | null>(null);
  const [addKey, setAddKey] = useState(false);
  const [publicKey, setPublicKey] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState(false);
  const [remoteHome, setRemoteHome] = useState<string | null>(null);
  const token = useRef(0);
  const call = <T,>(method: string, params: object = {}, timeout = 30_000) => callCore<T>(host, method as never, params, timeout);

  const loadHosts = () => void call<SshHost[]>("ssh.hosts", {}, 10_000).then(setHosts, () => {});

  function connect(trust = false, h = ssh) {
    if (!h) return;
    const t = ++token.current;
    setChecking(true);
    if (!trust) {
      setCheck(null);
      setKeys([]);
    }
    const res = call<SshResolved | null>("ssh.resolve", { host: h }, 15_000).catch(() => null);
    // Trusting names the fingerprints that were on screen.
    void call<SshCheck>(trust ? "ssh.trust" : "ssh.check", trust ? { host: h, fingerprints: keys.map((k) => k.fingerprint) } : { host: h }, 45_000)
      .catch((e: Error) => ({ ok: false, error: e.message, kind: "ssh" }) as SshCheck)
      .then(async (r) => {
        const rr = await res;
        if (t !== token.current) return;
        setResolved(rr);
        setCheck(r);
        setChecking(false);
        if (r.kind === "host-key-unknown") {
          const k = await call<{ type: string; fingerprint: string }[]>("ssh.hostKeys", { host: h }, 20_000).catch(() => []);
          if (t === token.current) setKeys(k);
        }
        if (r.kind === "ssh-auth" && !r.passwordAllowed) void call<{ key: string | null }>("ssh.publicKey").then((k) => setPublicKey(k.key), () => {});
      });
  }

  useEffect(() => {
    loadHosts();
    if (ssh) connect();
    else {
      const t = setTimeout(() => setPicking(true), 250);
      return () => clearTimeout(t);
    }
    return undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Back from editing ~/.ssh/config: pick up the hosts that changed.
  useEffect(() => {
    const again = () => loadHosts();
    window.addEventListener("focus", again);
    return () => window.removeEventListener("focus", again);
  });
  // Signed in some other way (the password dialog a connection asked for): check again so this card catches up.
  useEffect(
    () =>
      host.listen((e) => {
        if (e.type !== "core.event" || e.event !== "remote.status") return;
        const spaces = ((e.payload as { spaces?: { host?: string; state: string }[] })?.spaces ?? []) as { host?: string; state: string }[];
        if (check && !check.ok && check.kind === "ssh-auth" && !checking && spaces.some((s) => s.host === ssh && s.state === "connected")) connect();
      }),
  );

  // 1. Server
  const q = query.trim().toLowerCase();
  const matches = (q ? hosts.filter((h) => [h.host, h.hostName ?? "", h.user ?? ""].some((v) => v.toLowerCase().includes(q))) : hosts).slice(0, 60);
  const typed = query.trim() && !hosts.some((h) => h.host === query.trim()) ? query.trim() : null;
  const configs = matches.filter((h) => h.source !== "known-hosts");
  const known = matches.filter((h) => h.source === "known-hosts");
  const ordered = [...configs, ...known];
  const count = ordered.length + (typed ? 1 : 0);

  function pick(h: string) {
    const changed = h !== ssh;
    p.setSsh(h);
    setPicking(false);
    if (changed) {
      p.setPath("");
      setRemoteHome(null);
      setResolved(null);
    }
    connect(false, h);
  }
  /** What was typed, as an ssh destination: `user@host:port` becomes `ssh://user@host:port`, which carries the port. */
  function commitTyped(text: string) {
    let t = text.trim();
    if (!t) return;
    const exact = hosts.find((h) => h.host === t || h.hostName === t);
    if (exact) return pick(exact.host);
    if (!t.startsWith("ssh://") && !t.includes("[") && /:\d+$/.test(t)) t = `ssh://${t}`;
    pick(t);
  }
  function choose(i: number) {
    if (typed && i === 0) return commitTyped(typed);
    const h = ordered[i - (typed ? 1 : 0)];
    if (h) pick(h.host);
    else if (typed) commitTyped(typed);
  }

  const name = displayHost(ssh);
  const account = resolved ? (resolved.user ? `${resolved.user}@${resolved.hostName}` : name) : name;

  function signIn() {
    const pw = password;
    if (!pw) return;
    setPassword("");
    setChecking(true);
    const t = ++token.current;
    void call<SshCheck>(addKey ? "ssh.setupKey" : "ssh.signIn", { host: ssh, password: pw }, 60_000)
      .catch((e: Error) => ({ ok: false, error: e.message, kind: "ssh" }) as SshCheck)
      .then((r) => {
        if (t !== token.current) return;
        setChecking(false);
        setCheck(r);
        setSetupError(r.ok ? null : (r.error ?? null));
      });
  }

  const retry = (
    <button type="button" className="se-button" onClick={() => connect()}>{tr("Try Again")}</button>
  );

  function statusCard() {
    if (checking) return <StatusLine text={tr("Connecting to {name}…", { name })} />;
    const c = check;
    if (!c) return null;
    if (c.ok)
      return (
        <>
          <StatusLine glyph="checkmark.circle.fill" tint="var(--rh-green)" text={[tr("Connected"), c.platform].filter(Boolean).join(" · ")}>
            <button type="button" className="rh-link" onClick={() => connect()}>{tr("Check Again")}</button>
          </StatusLine>
          {c.signedIn && !c.createdKey && (
            <div className="rh-row">
              <span className="rh-note">{tr("Signed in with a password. Melon will ask again after you quit.")}</span>
              <span className="se-grow" />
              <button type="button" className="rh-link" onClick={() => void call("ssh.signOut", { host: ssh }).finally(() => connect())}>{tr("Forget Password")}</button>
            </div>
          )}
          {c.createdKey && (
            <span className="rh-note">{tr("Melon made a key for this PC at {value} and added it to {name}.", { value: c.createdKey.replace(/\.pub$/, ""), name })}</span>
          )}
        </>
      );
    if (c.kind === "host-key-unknown")
      return (
        <>
          <StatusLine glyph="questionmark.circle.fill" tint="var(--rh-yellow)" text={tr("First time connecting to {name}", { name })} />
          <Message>{tr("Check that this matches the server's key (ask whoever runs it, or run `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on it) before trusting it.")}</Message>
          {keys.length === 0 ? (
            <Message>{tr("Fetching the key's fingerprint…")}</Message>
          ) : (
            <div className="rh-keys">
              {[...keys]
                .sort((a, b) => (a.type === "ED25519" && b.type !== "ED25519" ? -1 : b.type === "ED25519" && a.type !== "ED25519" ? 1 : 0))
                .map((k) => (
                  <div key={k.type + k.fingerprint}>
                    <span>{k.type}</span>
                    <code>{k.fingerprint}</code>
                  </div>
                ))}
            </div>
          )}
          <div className="rh-row">
            <button type="button" className="se-button prominent" disabled={keys.length === 0} onClick={() => connect(true)}>{tr("Trust and Connect")}</button>
            {retry}
          </div>
        </>
      );
    if (c.kind === "host-key-changed")
      return (
        <>
          <StatusLine glyph="exclamationmark.octagon.fill" tint="var(--rh-red)" text={tr("The host's key has changed")} />
          <Message>{tr("Melon won't connect: this can mean someone is intercepting the connection. If the server was reinstalled, remove its old entry with `ssh-keygen -R {value}` in a terminal, then try again.", { value: resolved?.hostName ?? name })}</Message>
          <div className="rh-row">{retry}</div>
        </>
      );
    if (c.kind === "ssh-auth" && c.passwordAllowed)
      return (
        <>
          <StatusLine glyph="lock.fill" tint="var(--rh-orange)" text={tr("{name} needs a password", { name })} />
          <Message>{tr("None of this PC's SSH keys are accepted there. Sign in with the account password, as you would in a terminal. Melon keeps it until you quit.")}</Message>
          <div className="rh-row">
            <input
              className="rh-secure"
              type="password"
              value={password}
              placeholder={tr("Password for {account}", { account })}
              autoFocus
              onChange={(e) => setPassword(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Enter") return;
                e.preventDefault();
                e.stopPropagation();
                signIn();
              }}
            />
            <button type="button" className="se-button prominent" disabled={!password || checking} onClick={signIn}>
              {addKey ? tr("Add Key") : tr("Sign In")}
            </button>
          </div>
          <label className="rh-check" title={tr("Runs the key setup with this password, making a key at ~/.ssh/id_ed25519 first if this PC has none.")}>
            <input type="checkbox" checked={addKey} onChange={(e) => setAddKey(e.target.checked)} />
            <span>{tr("Also add this PC's key to {name}, so it won't ask again", { name })}</span>
          </label>
          {setupError && <span className="rh-error">{setupError}</span>}
        </>
      );
    if (c.kind === "ssh-auth")
      return (
        <>
          <StatusLine glyph="key.fill" tint="var(--rh-orange)" text={tr("{name} doesn't accept this PC's key", { name })} />
          <Message>{tr("The host only takes SSH keys. Add this PC's public key to ~/.ssh/authorized_keys on the host, or point its entry in your SSH config at the right key with IdentityFile.")}</Message>
          <div className="rh-row">
            {publicKey && (
              <button
                type="button"
                className="se-button"
                onClick={() => {
                  void copyText(`${publicKey}\n`);
                  setCopiedKey(true);
                }}
              >
                {copiedKey ? tr("Copied") : tr("Copy This PC's Public Key")}
              </button>
            )}
            <button type="button" className="se-button" onClick={() => editSshConfig(host)}>{tr("Edit SSH Config…")}</button>
            {retry}
          </div>
        </>
      );
    return (
      <>
        <StatusLine glyph="exclamationmark.triangle.fill" tint="var(--rh-orange)" text={tr("Couldn't connect")} />
        {c.error && <Message>{c.error}</Message>}
        <div className="rh-row">{retry}</div>
      </>
    );
  }

  const recents = useMemo(() => {
    const seen = new Set<string>();
    return p.spaces.flatMap((s) =>
      s.folder?.ssh === ssh && s.folder.path && !seen.has(s.folder.path) && seen.add(s.folder.path) ? [{ title: s.name, glyph: "clock" as LineName, path: s.folder.path }] : [],
    );
  }, [p.spaces, ssh]);

  return (
    <div className="rh">
      <div className="se-step">
        <h6>{tr("Server")}</h6>
        <button
          type="button"
          className={`se-server${picking ? " open" : ""}${ssh && resolved ? " chosen" : ""}`}
          onClick={() => {
            setQuery("");
            setHighlighted(0);
            setPicking(!picking);
          }}
        >
          <Line name="server.rack" size={12} />
          {ssh ? (
            <span className="se-server-text">
              <strong>{name}</strong>
              {resolved && <small>{resolvedSummary(resolved)}</small>}
            </span>
          ) : (
            <span className="se-server-placeholder">{tr("Choose a server…")}</span>
          )}
          <span className="se-grow" />
          <Line name="chevron.up.chevron.down" size={9} />
        </button>
        {picking && (
          <>
            <div className="rh-scrim" onClick={() => setPicking(false)} />
            <div className="se-popover rh-popover">
              <label className="se-search">
                <Line name="magnifyingglass" size={11} />
                <input
                  autoFocus
                  value={query}
                  placeholder={tr("Search hosts, or type user@host:port")}
                  spellCheck={false}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setHighlighted(0);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "ArrowDown") setHighlighted(Math.min(Math.max(0, count - 1), highlighted + 1));
                    else if (e.key === "ArrowUp") setHighlighted(Math.max(0, highlighted - 1));
                    else if (e.key === "Enter") choose(highlighted);
                    else if (e.key === "Escape") setPicking(false);
                    else return;
                    e.preventDefault();
                    e.stopPropagation();
                  }}
                />
              </label>
              {count === 0 ? (
                <div className="rh-empty">
                  <p>{tr("No hosts in ~/.ssh/config or known_hosts yet. Type user@host, or add one to your SSH config.")}</p>
                  <button type="button" className="se-button" onClick={() => editSshConfig(host)}>{tr("Edit SSH Config…")}</button>
                </div>
              ) : (
                <div className="se-popover-list" style={{ maxHeight: Math.min(count * 40 + 40, 300) }}>
                  {typed && <HostRow index={0} hi={highlighted} glyph="arrow.right.circle" title={tr("Connect to “{typed}”", { typed })} detail={tr("A host that isn't in your SSH config")} hover={setHighlighted} run={() => commitTyped(typed)} />}
                  {configs.length > 0 && <h6>{tr("SSH Config")}</h6>}
                  {configs.map((h, i) => (
                    <HostRow key={h.host} index={i + (typed ? 1 : 0)} hi={highlighted} glyph="doc.text" title={h.host} detail={hostDetail(h)} selected={h.host === ssh} hover={setHighlighted} run={() => pick(h.host)} />
                  ))}
                  {known.length > 0 && <h6>{tr("Connected Before")}</h6>}
                  {known.map((h, i) => (
                    <HostRow
                      key={h.host}
                      index={configs.length + i + (typed ? 1 : 0)}
                      hi={highlighted}
                      glyph="clock.arrow.circlepath"
                      title={h.hostName ?? h.host}
                      detail={hostDetail(h)}
                      selected={h.host === ssh}
                      hover={setHighlighted}
                      run={() => pick(h.host)}
                    />
                  ))}
                </div>
              )}
            </div>
          </>
        )}
      </div>
      {ssh ? (
        <>
          <div className="se-step">
            <h6>{tr("Connection")}</h6>
            <div className="se-status">{statusCard()}</div>
          </div>
          <div className="se-step">
            <h6>{tr("Project folder")}</h6>
            {check?.ok ? (
              <FolderBrowser
                key={ssh}
                path={p.path}
                setPath={p.setPath}
                home={remoteHome}
                recents={recents}
                list={async (dir) => {
                  const l = await call<Listing>("ssh.listDir", { host: ssh, path: dir }, 30_000).catch(() => null);
                  if (dir === "~" && l) setRemoteHome(l.path);
                  return l;
                }}
              />
            ) : (
              <div className="rh-row">
                <label className="se-input mono rh-grow">
                  <input value={p.path} placeholder={tr("~ (your home folder on the server)")} spellCheck={false} onChange={(e) => p.setPath(e.target.value)} />
                </label>
                <span className="rh-note">{tr("Connect to browse")}</span>
              </div>
            )}
          </div>
        </>
      ) : (
        <p className="rh-intro">{tr("Melon uses your ~/.ssh/config, keys and ssh-agent, like a terminal. A password stays in memory until you quit.")}</p>
      )}
    </div>
  );
}

function HostRow(p: { index: number; hi: number; glyph: LineName; title: string; detail: string; selected?: boolean; hover(i: number): void; run(): void }) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (p.index === p.hi) ref.current?.scrollIntoView({ block: "nearest" });
  }, [p.index, p.hi]);
  return (
    <button ref={ref} type="button" className={`se-host-row rh-host${p.index === p.hi ? " hi" : ""}`} onMouseEnter={() => p.hover(p.index)} onClick={p.run}>
      <span className="rh-host-glyph">
        <Line name={p.glyph} size={11} />
      </span>
      <span className="se-list-text">
        <strong>{p.title}</strong>
        <small>{p.detail}</small>
      </span>
      {p.selected && (
        <span className="rh-tick">
          <Line name="checkmark" size={10} weight="bold" />
        </span>
      )}
    </button>
  );
}

function StatusLine({ text, glyph, tint, children }: { text: string; glyph?: LineName; tint?: string; children?: ReactNode }) {
  return (
    <div className="se-status-line">
      {glyph ? (
        <span style={{ color: tint }}>
          <Line name={glyph} size={13} />
        </span>
      ) : (
        <span className="se-spinner" />
      )}
      <span>{text}</span>
      <span className="se-grow" />
      {children}
    </div>
  );
}

const Message = ({ children }: { children: ReactNode }) => <p className="se-message">{children}</p>;

// MARK: - Folder browser (SpaceLocationDialogs.swift FolderBrowser)

type Place = { title: string; glyph: LineName; path: string };

const separator = (x: string) => (/^[A-Za-z]:|^\\\\/.test(x) ? "\\" : "/");
/** The top of the path's tree: a drive, a Windows share, or "/". */
const rootOf = (x: string) => (separator(x) === "/" ? "/" : (/^[A-Za-z]:\\?|^\\\\[^\\]+\\[^\\]+/.exec(x)?.[0] ?? x));
const standard = (x: string) => (x.length > rootOf(x).length && x.endsWith(separator(x)) ? x.slice(0, -1) : x);
const nameOf = (x: string) => (x === rootOf(x) ? x : x.split(separator(x)).pop() || x);
const join = (a: string, b: string) => (a.endsWith(separator(a)) ? a + b : a + separator(a) + b);
const parent = (x: string) => {
  const root = rootOf(x);
  const at = standard(x).lastIndexOf(separator(x));
  return at < root.length ? root : x.slice(0, at);
};

/**
 * Folders the way Finder's column shows them, in one pane: a path bar whose every folder is a button, the subfolders of
 * where you are (click one to go in), and places on the left. `list` reads one folder on the host.
 */
export function FolderBrowser(p: {
  path: string;
  setPath(p: string): void;
  home: string | null;
  recents: Place[];
  /** The places beside the list (a server's: Home and Root). */
  places?: Place[];
  list(dir: string): Promise<Listing | null>;
}) {
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [typing, setTyping] = useState(false);
  const [typed, setTyped] = useState("");
  const token = useRef(0);
  const home = p.home;

  async function load(dir: string, fallback?: string) {
    const t = ++token.current;
    setLoading(true);
    const l = await p.list(dir);
    if (t !== token.current) return;
    setLoading(false);
    if (l) {
      setListing(l);
      setError(null);
      p.setPath(l.path);
    } else if (fallback && fallback !== dir) void load(fallback);
    else setError(tr("Couldn't open {dir}.", { dir }));
  }
  useEffect(() => {
    void load(p.path || home || "~", home ?? "~");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const expand = (x: string) => (!home ? x : x === "~" ? home : x.startsWith("~/") ? home + x.slice(1) : x);

  const crumbs = useMemo(() => {
    const at = listing?.path;
    if (!at) return [];
    const out: { title: string; path: string; home?: boolean }[] = [];
    const sep = separator(at);
    let rest = at;
    let base = "";
    if (home && (rest === home || rest.startsWith(home.endsWith(sep) ? home : home + sep))) {
      out.push({ title: tr("Home"), path: home, home: true });
      rest = rest.slice(home.length);
      base = home;
    } else {
      base = rootOf(at);
      out.push({ title: base, path: base });
      rest = rest.slice(base.length);
    }
    for (const part of rest.split(sep).filter(Boolean)) {
      base = join(base, part);
      out.push({ title: part, path: base });
    }
    return out;
  }, [listing?.path, home]);
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    bar.current?.scrollTo({ left: bar.current.scrollWidth });
  }, [crumbs]);

  const places: Place[] = p.places ?? [
    { title: tr("Home"), glyph: "house", path: "~" },
    { title: tr("Root"), glyph: "internaldrive", path: "/" },
  ];
  const place = (title: string, items: typeof places) => (
    <div className="rh-places">
      <h6>{title}</h6>
      {items.map((x) => {
        const here = !!listing && standard(listing.path) === standard(expand(x.path));
        return (
          <button key={x.glyph + x.path} type="button" className={here ? "on" : ""} title={x.path} onClick={() => void load(x.path)}>
            <Line name={x.glyph} size={11} />
            <span>{x.title}</span>
          </button>
        );
      })}
    </div>
  );
  const dirs = listing ? listing.dirs.filter((d) => hidden || !d.startsWith(".")) : [];

  return (
    <div className="rh-browser">
      <div className="rh-side">
        {place(tr("Places"), places)}
        {p.recents.length > 0 && place(tr("Recent"), p.recents)}
      </div>
      <div className="rh-main">
        <div className="rh-bar">
          <button type="button" className="rh-icon" title={tr("Enclosing folder")} disabled={!listing || listing.path === rootOf(listing.path)} onClick={() => listing && void load(parent(listing.path))}>
            <Line name="chevron.backward" size={10} weight="semibold" />
          </button>
          {typing ? (
            <input
              className="rh-typed"
              autoFocus
              value={typed}
              placeholder={tr("Go to folder")}
              spellCheck={false}
              onChange={(e) => setTyped(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  e.stopPropagation();
                  setTyping(false);
                  void load(typed.trim());
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setTyping(false);
                }
              }}
            />
          ) : (
            <div className="rh-crumbs" ref={bar}>
              {crumbs.map((c, i) => (
                <span key={c.path} className="rh-crumb-wrap">
                  {i > 0 && <span className="rh-sep">›</span>}
                  <button type="button" className={`rh-crumb${i === crumbs.length - 1 ? " last" : ""}`} title={c.path} onClick={() => void load(c.path)}>
                    {c.home ? <Line name="house" size={10} /> : c.path === rootOf(c.path) ? <Line name="internaldrive" size={10} /> : null}
                    {c.path !== "/" && <span>{c.title}</span>}
                  </button>
                </span>
              ))}
            </div>
          )}
          <span className="se-grow" />
          <button
            type="button"
            className="rh-icon"
            title={typing ? tr("Cancel") : tr("Type a path")}
            onClick={() => {
              setTyped(listing?.path ?? p.path);
              setTyping(!typing);
            }}
          >
            <Line name={typing ? "xmark.circle.fill" : "text.cursor"} size={11} />
          </button>
          <button type="button" className={`rh-icon${hidden ? " on" : ""}`} title={hidden ? tr("Hide hidden folders") : tr("Show hidden folders")} onClick={() => setHidden(!hidden)}>
            <Line name={hidden ? "eye" : "eye.slash"} size={11} />
          </button>
        </div>
        <div className="rh-folders">
          {error ? (
            <div className="rh-center">
              <span className="rh-warn">
                <Line name="exclamationmark.triangle" size={18} />
              </span>
              <span>{error}</span>
              <button type="button" className="se-button" onClick={() => void load(home ?? "~")}>{tr("Go Home")}</button>
            </div>
          ) : !listing ? (
            <div className="rh-center row">
              <span className="se-spinner" />
              <span>{tr("Reading…")}</span>
            </div>
          ) : dirs.length === 0 ? (
            <div className="rh-center">
              <Line name="folder" size={20} />
              <span>{tr("No folders inside {value}", { value: nameOf(listing.path) })}</span>
            </div>
          ) : (
            <div className="rh-dirs">
              {loading && <span className="se-spinner rh-loading" />}
              {dirs.map((d) => (
                <button key={d} type="button" className={d.startsWith(".") ? "dot" : ""} onClick={() => void load(join(listing.path, d))}>
                  <Line name="folder.fill" size={12} />
                  <span>{d}</span>
                  <span className="se-grow" />
                  <Line name="chevron.right" size={9} weight="semibold" />
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
