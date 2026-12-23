# Security review

Last reviewed: 30 November 2026, against the current tree. This is a source review by the maintainers, not an
independent audit. It covers the Core RPC surface, the local transports and origin gating, Melon Remote (Noise sessions,
device authorization, Space-scoped grants, tunnels and direct routes), the MCP server, agents, the file system, git, ssh
and pty modules, the secret store, sync/vault encryption, the web tools, the `melon://` scheme and the updater.

Each item is marked **Fixed** (a change is in the tree and covered by a test where noted), **Open** (a known gap with a
planned fix) or **Accepted risk** (a deliberate trade-off). Regression tests live in `core/test/` (`security.test.ts`,
`security-unix.test.ts`, `remote.test.ts`, `space-grants.test.ts`, `grants.test.ts`, `secure-session.test.ts`,
`noise.test.ts`, `vault.test.ts`, `ssh.test.ts`, `secrets-key-guard.test.ts`).

To report a vulnerability, write to security@melon.surf rather than opening a public issue (see `SECURITY.md`).

## Threat model and trust boundaries

| Boundary | Who is on the far side | Trust granted |
|---|---|---|
| Unix socket (packaged app) | the native shell (no origin) and engine-relayed `melon://<tool>` pages | no origin = full trust; `melon://app` = full trust; `melon://<tool>` = that tool's allowlist (`capabilities.ts`); any other origin = refused |
| Loopback TCP (dev builds only, no unix socket) | anything that can reach 127.0.0.1, including web pages in any browser | same "no identity = trusted" path, so it is guarded by Host/Origin checks |
| Melon Server session (Noise over WebSocket; LAN, direct route, Cloudflare Quick Tunnel) | paired devices and account devices | nothing from reachability; mutual key authentication, then the device's scopes and (optionally) its Spaces |
| MCP endpoint (`/mcp`, local processes) | MCP clients on the same Mac | bearer token minted after the owner approves a pairing; access level per client |
| Child processes (terminals, agents, LSP) | user code and third-party agents | must not inherit Core secrets |
| Remote host over ssh | the user's own server | commands are built by Core from Space config and RPC params |

Assets: shell execution (pty, agents, tasks), files under and beyond Spaces, the secret store, the server identity and
device keys, synced and vault data. Attackers considered: (1) a malicious website in the user's browser, (2) a
compromised page or dependency inside a `melon://<tool>` origin, (3) a paired remote device with limited scopes or
Spaces, (4) a network attacker or a hostile client of a public tunnel address, (5) a local process of another OS user,
(6) untrusted code run in a terminal or agent, (7) hostile content in a repository or file the user opens.

Out of scope by design: a malicious process running as the same OS user can already reach the user's files, Keychain
prompts and unix socket; Melon does not claim to defend against it (the MCP token and socket mode limit accidental and
cross-user access only).

## Findings from the first review

| ID | Finding | Status |
|---|---|---|
| H1 | Drive-by RPC through the dev TCP transport (wildcard CORS, any `Host`, unauthenticated WebSocket) | **Fixed.** `sync/guard.ts#tcpDenial` runs on every TCP request and WebSocket upgrade (loopback `Host`, loopback or `melon://` `Origin`, no CORS headers on denial, client-supplied `x-melon-origin` stripped). The packaged app uses only the unix socket. |
| H2 | Non-`melon://` initiators fell through to the trusted path | **Fixed.** `unixOriginDenial` refuses any relayed origin that is not `melon://` (including opaque `null` origins) for `/__melon/*`, `/shot`, `/clip`. The engine also registers the `melon://` loader only for `melon://` initiators or browser-initiated loads, so a web page's `fetch('melon://...')` fails. |
| M1 | ssh option injection through the host name | **Fixed.** `isSafeSshHost` is checked at every ssh spawn site (ssh, remote-fs, pty, lsp, native remote sessions). |
| M2 | Command injection through the remote root | **Fixed.** `rootArg()` quotes the root and keeps a leading `~` expandable; remote paths go through `q()`. |
| M3 | Master key inherited by every child process | **Fixed.** `pinSecretKeyFromEnv()` moves `MELON_SECRET_KEY` into memory and deletes it before anything is spawned. |
| M4 | Unix socket permissions | **Fixed.** Socket is `chmod 0600` after listen. |
| L1 | Secret names are environment-variable names (`LD_PRELOAD`, `NODE_OPTIONS`, ...) | **Fixed.** `assertSecretName` refuses hijacking names and caps values; the store is written atomically. |
| L2 | git option injection (`--upload-pack=...`) | **Fixed.** `assertGitRef` on checkout and worktree arguments; positional paths follow `--`; `git.log` limit clamped. |
| L3 | Stash endpoints (`/shot`, `/clip`) memory use and malformed `Range` | **Fixed.** 1 GiB budget with eviction; strict range parsing. |
| L4 | `/v1/tcp` loopback bridge reaching the server's own port | **Fixed.** Port forwarding (now a Noise stream) refuses the server's own port and is refused for Space-restricted devices. Other loopback ports are the `ports` scope's purpose. |
| I1 | Space containment is lexical | **Changed, see "File access" below.** |
| I2 | Rate limiting by remote address behind a tunnel | **Accepted risk** (see "Melon Server"). |
| I3 | Internal error text returned to remote peers | **Accepted risk.** Messages may include local paths; no stack traces. |
| I4 | Capability allowlist failed open for unknown tools | **Fixed.** An unknown tool host now gets only the common read-only Space context. |

## Current review

### Local transports and capability gating

- **Fixed:** one `authorize()` layer (`remote/authz.ts`) serves both the local socket and remote sessions. Tool identity
  comes from the engine's `request_initiator` relayed as a top-level field (not a header), and the Core overwrites any
  page-supplied value.
- **Fixed:** the MCP endpoint refuses any request that carries a relayed page origin, so web content cannot reach it.
- **Accepted risk:** a request with no origin (the native shell, or any process of the same user on the socket) is fully
  trusted. The socket is owner-only.
- **Fixed:** the event downlink (`GET /__melon/events`) and the raw stream endpoint (`POST /__melon/stream`) apply the
  per-tool allowlist. Each downlink remembers the tool that opened it; an event goes to it only if the tool may call the
  methods the event reports on (`capabilities.ts#eventAllowed`: terminal events and streams need `pty.create`, agent
  frames `agents.*`, file changes `fs.*`, …; Space and activity context goes to every tool; pairing, server status and
  privacy events only to the trusted shell). Terminal input through `/__melon/stream` is refused (403) unless the tool
  may run terminals (`streamAllowed`). Regression test: `security-unix.test.ts` (a `melon://notes` downlink receives no
  terminal stream or `pty.*` event and cannot type into a terminal; `melon://terminal` can) and `security.test.ts`.
- **Fixed:** the web tools' HTML is served with a Content-Security-Policy (`server.ts#toolPageCsp`):
  `script-src 'self' blob: 'wasm-unsafe-eval' 'nonce-…'; object-src 'none'; base-uri 'none'`. The Core's one inline
  script (the page context) carries a per-response nonce. Styles, images and frames are not restricted (tools show
  remote images, inline styles and sandboxed previews). `melon://` resources still bypass a page's CSP in the engine,
  so this contains inline and foreign script, which is what an injection would use. Verified in the engine: every tool
  page renders with its context, and a script injected into it does not run.
- **Accepted risk:** per-tool allowlists are coarse. `editor`, `files` and `agents` hold `fs.*`, which is unconfined
  (see "File access"), so a compromised tool with `fs.write` can obtain code execution (for example by editing shell
  start-up files). Allowlists reduce blast radius between tools; they are not a sandbox inside a tool.

### File access

- **Accepted risk (confirmed by the owner, 30 November 2026):** `resolveInSpace` does not confine paths to the Space
  folder: absolute and `~` paths are allowed and symlinks are followed. This is intended. Whoever may use a Space's
  computer through its terminal or agents can already reach every file the user can, so confining the file explorer
  and editor to one folder would protect nothing and only break links to other places. Local trust rests on the tool
  allowlist and the user; remote devices restricted to some Spaces stay confined (below).
- **Fixed:** devices restricted to some Spaces are confined to those Space roots, lexically and through `realpath` for
  local folders (`remote/spaceScope.ts`), and cannot use `secrets`, `ssh`, `remote`, `profiles`, worktree
  management or Space creation/deletion. A device holding the `pty` or `*` scope is deliberately not path-confined,
  since a shell reaches everything the user can. `pty` and `agents` are default scopes, so by default a Space list is
  not a security boundary; the apps say so where devices are managed.
- **Fixed:** the direct ways a device without `pty` could have the computer run a program through files or git are closed
  (`remote/noShell.ts`): no `mcp.connect`, no changes under `.git`, no git hooks, and no repository around a restricted
  device's Space.
- **Remaining:** such a device with `fs` can still write a file that runs later (a package script, a shell startup file in
  a Space that covers it, a trusted folder's own TypeScript). Withhold `fs` from a device that mustn't run anything.
- **Accepted risk:** a forwarded preview port listens on 127.0.0.1 on the client, reachable by anything local (as
  `ssh -L`).
- **Fixed:** the static web server resolves the requested path under the web root and refuses escapes.
- **Fixed:** the web-root containment check requires the resolved path to be the root itself or start with the root
  plus a path separator, so a sibling directory sharing the root's name prefix no longer passes.
- **Accepted risk:** git runs in repositories the user opens, so hooks and repository configuration in an untrusted
  checkout run as the user, exactly as with the `git` command line.

### Command execution (git, ssh, pty, search, tasks)

- **Fixed:** all subprocess launches use argument arrays (no shell) locally; remote commands quote every
  interpolated value. `rg` receives the query after `--`. `gh pr create` passes user text as option values.
- **Accepted risk:** `pty.*`, `tasks.*`, agents and `lsp` execute user-chosen commands by design; they are gated by
  scope or tool allowlist, never by input filtering.

### Melon Server (remote access over Noise, tunnels, direct routes)

- **Fixed / sound:** reaching the port grants nothing. Every session is a Noise handshake with mutual authentication
  against the server's and the device's long-term keys (device key certified in the handshake), then admission by the
  server's own device authority. Unknown devices are denied and rate-limited; invitations are single-use, bound to the
  handshake and the device key, hashed at rest, atomically consumed and burn attempts on a wrong proof. Approval of a
  new device is by the owner on the Mac.
- **Fixed / sound:** permissions are re-read from the authority on every call, so revocation and narrowing take effect
  immediately. Methods that mint or revoke trust for other devices (`remote.issueGrant`, `remote.revokeGrant`,
  `remote.cloudSession`, vault envelope operations) are local-only.
- **Fixed / sound:** Space-scoped grants are enforced in the server before dispatch: every call must name an allowed
  Space (or a resource owned by one), listings are filtered, events and terminal streams are delivered only for allowed
  Spaces, and `spaces.update` is limited to cosmetic fields.
- **Fixed / sound:** browsers cannot drive the WebSocket (a present `Origin` must be allow-listed); native clients
  send none. Frames are size-capped and request/read timeouts are set. The audit log records sensitive calls without
  token material.
- **Accepted risk:** rate limits key on the peer address (or the tunnel's forwarded client address), so a hostile client
  of a public tunnel address can exhaust the unknown-device budget for others sharing a source address. This delays new
  pairings; it does not grant access.
- **Accepted risk:** a Quick Tunnel address is public and discoverable if leaked; security rests on the Noise
  authentication, not on the address being secret. Direct routes and Bonjour advertise only public identity data.
- **Accepted risk:** the `ports` scope bridges to arbitrary loopback ports of the server (other than its own). Grant it
  only to fully trusted devices. In a dev build this includes the dev TCP port.
- **Fixed:** self-update and runtime downloads install nothing unless an Ed25519 release signature over
  `version|os|arch|sha256` verifies against the pinned public key, then the checksum matches, and a new server version is
  verified before it becomes current (with rollback). Release URLs must be https (or loopback for development).

### Device authorization, account access and sync/vault encryption

- **Fixed / sound:** account devices are admitted by a proof bound to the handshake and the device key, tied to an
  epoch; removing a device bumps the epoch so a removed device cannot prove it. Devices revoked deliberately stay
  revoked regardless of proofs.
- **Fixed / sound:** vault (end-to-end encrypted sync) keys and recovery envelopes use HPKE and AEAD; envelope signing
  and opening are local-only operations. See `docs/SYNC-E2E.md` for the design; it has not had an independent
  cryptographic audit.
- **Accepted risk:** Melon Cloud sees account metadata and ciphertext but, for end-to-end encrypted data, not keys.
  Features that are not yet end-to-end encrypted are described in the sync documentation.

### MCP and agents

- **Fixed / sound:** MCP clients pair through an owner-approved request and receive a bearer token; each tool declares
  the minimum access level (`read-only` to `full-access`), a client cannot launch or message a thread with a broader
  permission mode than its own, and a Melon thread's own MCP session gets exactly its thread's access. Plan mode reads
  only.
- **Accepted risk:** the token is a bearer secret for local processes. Any process of the same user can read it from the
  client's configuration; it separates clients and access levels, not users from their own processes.
- **Accepted risk:** agents run with the user's authority. Approval prompts and permission modes are the control;
  "bypass permissions" and "auto" are explicit user choices. Agent processes never inherit the Core master key.
- **Fixed:** `agents.readImage` outside the Space is limited to image types with a size cap.

### Secret store and Keychain

- **Fixed / sound:** secrets are AES-256-GCM encrypted at rest under a master key vended by the shell from the macOS
  Keychain and held only in Core memory; a mismatched key locks the store rather than overwriting it. Without the
  shell (dev/CI) a 0600 key file is used. Identity and key files are 0600 and the home directory 0700.
- **Accepted risk:** anything that can run as the user and approve the Keychain prompt can read the store.

### Web tools, `melon://` scheme and the engine

- **Fixed / sound:** web content cannot issue `melon://` fetches; tool pages cannot be rendered as ordinary tabs
  (tool mode is forced for any tool origin). Internal pages escape all dynamic text. Markdown, SVG and file previews are
  sanitized with DOMPurify; HTML file previews use a sandboxed frame without scripts.
- **Open (to verify):** a web page may be able to navigate a tab to `melon://<tool>/`. The page loaded is Melon's own
  bundle (no attacker-controlled script), and its Space/theme context is supplied by the shell, but tool URL
  parameters that pre-select files or repositories should be reviewed so a link cannot pre-fill a destructive action.
- **Accepted risk:** the browser engine is Chromium without Google services; security fixes arrive by tracking
  upstream. Keep the app and engine up to date.

## Operational guidance

- Use the packaged app (unix socket, no TCP). Never expose a dev TCP port beyond loopback.
- Grant remote devices the narrowest scopes and Spaces. `pty`, `agents`, `secrets`, `fs` without Space confinement,
  `ports` and `admin` are each equivalent to code execution or broad data access on the server.
- Treat MCP tokens like credentials.
- Run `pnpm audit` before releases; remaining advisories at the last triage were in development-only tooling and
  transitive packages of the agent SDKs, reached only through the agent adapters, and are handled by routine dependency
  updates.
