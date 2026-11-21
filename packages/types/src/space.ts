/**
 * A Space *is* a project (PLAN.md §1.1). The common case: one bound folder (the
 * project root) that every app operates on — git, terminal, agents, file tree. A
 * folder-less Space is a lightweight "browse space" (e.g. YouTube). The Space is a
 * Melon-level workspace that references its folder by path; its metadata lives
 * OUTSIDE the repo by default (Tier-1 external store).
 */
import type { ProfileId, SpaceId } from "./ids.js";
import type { SavedLayout } from "./tab.js";

/** A git folder binding: a path, plus the remote so the Space can re-bind if moved/cloned. */
export interface FolderBinding {
  /** Project root path. For a LOCAL space, an absolute path on disk; for a REMOTE (ssh) space, the
   *  path on the remote host. */
  path: string;
  /** Primary git remote URL, if any (used to re-locate/clone). */
  remote?: string;
  /** When set, this is a REMOTE space backed by an SSH host (a `~/.ssh/config` alias or user@host).
   *  Terminals open an ssh session into it; the agent runs in the remote login shell (Codex model). */
  ssh?: string;
  /** Melon Remote: the persistent ENVIRONMENT (a Core with its own durable state) this Space executes in.
   *  `path` is then a path on that environment. Absent = this machine's Core. Routes (LAN/VPN/SSH/relay)
   *  are the environment's business; the Space only names the environment. */
  environmentId?: string;
  /** The Space's id on the owning environment (the remote Core owns its own Space records). */
  remoteSpaceId?: string;
}

/** An SSH host discovered from `~/.ssh/config` (concrete aliases only — wildcards skipped). */
export interface SshHost {
  /** The Host alias (what you `ssh <host>`). */
  host: string;
  /** Resolved HostName, if specified. */
  hostName?: string;
  /** Resolved User, if specified. */
  user?: string;
  /** Port, when not 22. */
  port?: number;
  /** Where Melon found it: an alias in ~/.ssh/config, or a machine you've connected to before (known_hosts). */
  source?: "config" | "known-hosts";
}

/** What `ssh -G` says a host resolves to (OpenSSH's own reading of your config: Match, ProxyJump and all). */
export interface SshResolved {
  hostName: string;
  user: string;
  port: number;
  proxyJump?: string;
  identityFiles: string[];
}

/** A connection check, with what went wrong in a form the UI can act on. */
export interface SshCheckResult {
  ok: boolean;
  /** `uname -sm` on success ("Linux x86_64"). */
  platform?: string;
  error?: string;
  /** host-key-unknown → offer to trust it; host-key-changed → refuse; ssh-auth → sign in or set up a key; ssh-network → retry. */
  kind?: "host-key-unknown" | "host-key-changed" | "ssh-auth" | "ssh-network" | "ssh";
  /** On ssh-auth: the host takes a password (or verification code). */
  passwordAllowed?: boolean;
  /** Melon holds a password for this host for this session. */
  signedIn?: boolean;
}

/** Melon Mobile: how this Space syncs to the user's other devices. Absent = syncs (the default); `enabled:false` = opted out. */
export interface SpaceSync {
  enabled: boolean;
  /** The device (Melon Cloud device id) whose Core owns this Space's environment. */
  ownerDeviceId?: string;
  enabledAt?: number;
  /** `local`: this machine shared it; `remote`: a copy received from another device. */
  origin?: "local" | "remote";
  /** Set when the owner stopped sharing and this copy became independent. */
  detachedAt?: number;
  /** "Available on all my devices" (docs/ACCOUNT-ACCESS.md): every device of the account may open this Space through its
   *  server, no grant needed. Absent = the default: on for a Space on a remote server, off for a local folder. */
  accountAccess?: boolean;
}

export interface Space {
  id: SpaceId;
  name: string;
  /** Emoji or short glyph shown in the Arc-style Space switcher. */
  icon?: string;
  /** Accent color (hex) for per-Space theming. */
  accent?: string;
  /** The gradient's second color (hex). Absent derives a family from `accent`. */
  accent2?: string | null;
  /** This Space's own window background (noise|gradient|aurora|glass|midnight|paper). Absent uses the browser-wide choice. */
  background?: string | null;
  /**
   * The project root. Usually present (folder-backed Space). Absent → a pure browse
   * Space (just tabs). Multi-root is a possible later extension; the model assumes one.
   */
  folder?: FolderBinding;
  /** The web identity this Space's tabs render under (PLAN.md §1.2). */
  profileId: ProfileId;
  /** Pinned tab references (URLs / file paths / tool ids), Arc-style. */
  pinned: string[];
  /** Attached note folders (vault(s)); wikilinks resolve across all (PLAN.md §1.1 Tier 3). */
  noteFolders: string[];
  /** The saved visual arrangement of the content area (PLAN.md §11). */
  layout?: SavedLayout;
  /** Sort rank in the Space switcher (drag-reorder). Absent → fall back to createdAt order. */
  order?: number;
  /** Per-Space sync (Melon Mobile). Every Space syncs while the account's sync is on; `enabled:false` is the Space's
   *  opt-out, and nothing about an opted-out Space leaves this machine. */
  sync?: SpaceSync;
  createdAt: number;
  updatedAt: number;
}

/**
 * A profile is an isolated web identity — its own cookies/cache/localStorage/extensions
 * (a Chromium profile / storage partition). A Space binds to a profile; a profile can be
 * dedicated to one Space or shared by several (PLAN.md §1.2).
 */
export interface Profile {
  id: ProfileId;
  name: string;
  /** Path under ~/Library/Application Support/Melon/profiles/<id>/. */
  partitionDir: string;
  createdAt: number;
}

/** Persisted form of a Space (what space.json holds), ids as plain strings on disk. */
export interface SpaceRecord {
  id: string;
  name: string;
  icon?: string;
  accent?: string;
  folder?: FolderBinding;
  profileId: string;
  pinned: string[];
  noteFolders: string[];
  createdAt: number;
  updatedAt: number;
}
