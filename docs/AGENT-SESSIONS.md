# Agent sessions: thread system design

The design of the agent thread system: thread store, native sessions, ownership, live controls, MCP server and the
web pane. Code is in `core/src/agents/` and `packages/agent-adapters/`.

---

## 0. Summary

Melon's agent tool becomes a **thread system**. The Core owns threads, turns and items in SQLite. Every thread carries a **native ref**: the
Claude session UUID or the Codex thread id. A **runtime registry** makes sure only one provider process ever writes to a
native session. A **native-session monitor** tells which sessions are open or running in Claude Code, Codex, VS Code or
another Melon. Melon then offers **Follow live**, **Queue for when it's free**, **Fork now** and **Take over** in place of
"continue anyway". When a session continued outside Melon, a **tailer** reads the native file from the last byte offset
it saw and adds those turns to the thread. Clients subscribe per thread: they get a snapshot or a
bounded replay, then live events, plus a separate channel for command output. Live controls (send, queue, steer,
interrupt, wait) are idempotent commands with defined semantics. The Core also serves an **MCP server** over its unix
socket, through a stdio bridge, so Claude Code and Codex can list, read, launch, message and wait on Melon threads.

### Decisions

| # | Decision | Status |
|---|---|---|
| D1 | Composer = **Tiptap 3** (ProseMirror) | decided |
| D2 | MCP is served **through the Core's unix socket** with a small **stdio bridge** (`melon-mcp`), so Melon stays portless. Per-client tokens and access levels. Melon's own Claude agents also get an **in-process SDK MCP server** | decided |
| D3 | Session open or running externally: **no "continue anyway"**. Offer Follow live (read-only tail), Queue for when it's free, Fork now, and Take over once the external process exits | decided |
| D4 | Imported history is **complete** and paged lazily. The 200-message cap goes | decided |
| D5 | External additions are reconciled by **tailing native files** (byte offset plus native-id dedupe) | decided |
| D6 | Message rendering keeps **marked + DOMPurify + highlight.js**, with block-split streaming (only the last block re-parses). Adopt **@pierre/diffs** and **@legendapp/list**. React stays on 18; @pierre/words waits for a React 19 move (§16.3) | decided |
| D7 | Naming: **Thread** = today's `AgentRun`, and its id stays the `AgentRunId` so URLs `melon://agents/?run=` keep working. **Turn** = one dispatched message and everything it causes. **Item** = one thing in a turn | decided |
| D8 | After a Core crash nothing re-runs by itself. A **Continue** action sends a continuation prompt. Automatic continuation is an opt-in setting | decided |
| D9 | Streaming text: live `item.append` frames every 50 ms, not persisted. The full item is persisted at markdown block boundaries (at most every 400 ms) and on completion | decided |
| D10 | Idle provider processes are closed after a TTL (Claude 15 min, Codex 5 min, never while background tasks run). An idle Melon process otherwise blocks or races external CLIs | decided |

---

## 1. Goals

Requirements, and where each part is answered:

| Req | Meaning | Section |
|---|---|---|
| R1 | Keep native sessions (Claude Agent SDK session, Codex app-server thread). Store native ids next to Melon thread ids | §5, §6 |
| R2 | Discover and import sessions created outside Melon, with their history. Resume through the provider | §9 |
| R3 | Work both ways: Melon ⇄ CLI. Reconcile messages added outside when the user comes back | §8, §9 |
| R4 | One active owner at a time. Track ownership, running state and availability | §7 |
| R5 | Explicit handoff: attach to Melon-managed agents, release to an external CLI, resume idle, fork when needed | §8 |
| R6 | Live controls streamed to every client: send, queue, steer, interrupt, wait | §11, §12 |
| R7 | Execution keeps going without the UI | §13 |
| R8 | An MCP interface for managing sessions and controlling them live | §14 |
| F | Much more feedback while an agent works | §10, §16 |
| X | Rule: resuming a native session ≠ attaching to a running process. **Never start a second provider process for a session that is already running** | §7.4 |

---

## 2. Terms

| Term | Meaning |
|---|---|
| Thread | A Melon conversation in a Space, shown as one agent tab | thread |
| Native session | The provider's own conversation: a Claude session UUID (a `~/.claude/projects/<slug>/<uuid>.jsonl` file) or a Codex thread id (a `~/.codex/sessions/…/rollout-*.jsonl` file) | provider thread / `nativeThreadRef` |
| Native ref | The link from a thread to its native session: `{provider, host, nativeId, strength, path, headRef, cursor}` | `OrchestrationV2ProviderRef` |
| Turn | One dispatched user message and all the work it causes until it settles. Queued messages are turns in `queued` status | run |
| Provider turn | The provider's own turn id (Codex `turn.id`; Claude has none, so Melon uses the prompt UUID it set). One Turn can span several provider turns (restart, continuation) | provider turn / run attempt |
| Item | One thing in a turn: a message, a tool call, reasoning, a plan, a subagent, a request | turn item |
| Runtime | A live provider process Melon owns for one native session (a Claude `query()`, a `codex app-server`) | provider session |
| Owner / holder | Whoever has the native session loaded: Melon, or an external process | none |
| Client | Something attached to the Core: the web pane, Melon Mobile, an MCP client, the shell (badges) | client |

---

## 4. Architecture

```
 clients:  web pane (melon://agents)   Melon Mobile   shell badges   MCP clients (claude / codex CLI, Melon's own agents)
              │ agents.subscribe/dispatch/…  (RPC over unix socket; remote link for environments)      │ melon-mcp (stdio) ─┐
              ▼                                                                                                          ▼
 ┌──────────────────────────────────────────────── Core: agents subsystem ────────────────────────────────────────────────┐
 │  RPC layer (modules/agents.ts)   ──►  Orchestrator.execute(command)                     McpService (/mcp on the socket)  │
 │                                       │ one SQLite txn: receipt + events + projections + effects                       │
 │                                       ▼                                                                                │
 │  ThreadStream hub  ◄── committed events ──  ThreadStore (ag_* tables)  ──►  EffectWorker (outbox, 1 running/thread)    │
 │   snapshot | replay | live                                                    │                                         │
 │  CommandOutputHub (live only)  ◄──────────┐                                   ▼                                         │
 │                                           │                  RuntimeRegistry (THE single-writer guard)                 │
 │  NativeMonitor ── availability ──► Orchestrator               │ acquire(nativeKey) → attach | wait | refuse | spawn     │
 │   ~/.claude/sessions/*.json                                    ▼                                                        │
 │   ~/.codex/thread-writer-locks/*.lock        ProviderRuntime (ClaudeRuntime: one query() / CodexRuntime: app-server)   │
 │  NativeTailer ── external turns ──► Orchestrator               │ ProviderEvent stream                                   │
 │   byte-offset cursors per native ref                           ▼                                                        │
 │  NativeIndex (scan + fs.watch)               ProviderEventIngestor (50 ms commit batches) ──► Orchestrator              │
 └────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

Rules:

1. **Every state change is a command**, from users, MCP, the provider, the monitor or the tailer. Commands go through
   `Orchestrator.execute`. Nothing else writes projections.
2. **Effects run after commit.** Starting a turn, steering, interrupting, answering a request or releasing a process is
   an outbox row that the `EffectWorker` runs.
3. **Runtimes are reached only through the RuntimeRegistry** (§7.4).
4. **Clients never fold raw provider events.** They render projections (items, turns, requests) and the live overlay.

Code layout (new): `core/src/agents/` with `store.ts`, `orchestrator.ts`, `policy.ts`, `effects.ts`, `runtimes.ts`,
`ingest.ts`, `stream.ts`, `commandOutput.ts`, `recovery.ts`, `monitor/{claude,codex,index}.ts`,
`native/{tail,reconcile,import}.ts`, `mcp/{server,tools,auth}.ts`, `legacy.ts`. `core/src/modules/agents.ts` becomes a thin
RPC layer over them.

---

## 5. Thread store

One event log plus projections (threads, turns, items, requests, checkpoints), with ownership state and reconcile cursors.

Engine: the Core's existing `node:sqlite` wrapper (`core/src/remote/db.ts`, WAL), migration **v6**. Every write uses
`BEGIN IMMEDIATE … COMMIT`. A Core without a DB (old Node, tests) uses an in-memory store with the same interface.

```sql
-- Append-only log. Global sequence; one stream per thread. Payload = the FULL entity after the change (no deltas),
-- so replay is "apply upserts in order" and old events can be pruned safely.
CREATE TABLE ag_events (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id     TEXT NOT NULL UNIQUE,
  command_id   TEXT,                 -- the command that caused it (NULL for monitor/tailer/provider batches)
  thread_id    TEXT NOT NULL,
  turn_id      TEXT,
  type         TEXT NOT NULL,        -- see §10.1
  at           INTEGER NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE INDEX ag_events_thread ON ag_events(thread_id, seq);

-- Idempotency: a retried command (iOS reconnect, MCP retry, double click) returns the first result.
CREATE TABLE ag_command_receipts (
  command_id  TEXT PRIMARY KEY,
  thread_id   TEXT,
  type        TEXT NOT NULL,
  client      TEXT NOT NULL,         -- "pane:<origin>", "ios:<deviceId>", "mcp:<clientId>", "core"
  accepted_at INTEGER NOT NULL,
  result_seq  INTEGER,
  status      TEXT NOT NULL,         -- accepted | rejected
  result_json TEXT,
  error       TEXT
);

CREATE TABLE ag_threads (
  thread_id        TEXT PRIMARY KEY,  -- = AgentRunId (existing ids kept)
  space_id         TEXT NOT NULL,
  provider         TEXT NOT NULL,     -- claude | codex | cursor | opencode
  title            TEXT NOT NULL,
  cwd              TEXT NOT NULL,
  model            TEXT, effort TEXT,
  permission_mode  TEXT NOT NULL,
  origin           TEXT NOT NULL,     -- melon | import | fork | mcp
  parent_thread_id TEXT,              -- fork / MCP-launched lineage
  availability     TEXT NOT NULL,     -- §7.1 state
  active_turn_id   TEXT,
  last_seq         INTEGER NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER, deleted_at INTEGER,
  payload_json     TEXT NOT NULL      -- folder notes (imported.folder/movedFrom), usage, context, counts, holder info
);
CREATE INDEX ag_threads_space ON ag_threads(space_id, updated_at);

CREATE TABLE ag_native_refs (
  thread_id   TEXT PRIMARY KEY,
  provider    TEXT NOT NULL,
  host        TEXT NOT NULL DEFAULT '',   -- '' = the machine this Core runs on; plain-SSH host alias otherwise
  native_id   TEXT NOT NULL,
  strength    TEXT NOT NULL,              -- strong (provider confirmed) | weak (expected, unconfirmed) | none
  path        TEXT,                       -- the native file, when known
  head_ref    TEXT,                       -- Claude: last record uuid; Codex: last turn id
  cursor_json TEXT,                       -- {dev, ino, size, offset, lastLineHash, fenceAt} (§9.3)
  updated_at  INTEGER NOT NULL
);
-- One Melon thread per native session, enforced (today's "already open in <Space>" rule, now a constraint).
CREATE UNIQUE INDEX ag_native_refs_native ON ag_native_refs(host, provider, native_id);

CREATE TABLE ag_turns (
  turn_id      TEXT PRIMARY KEY,
  thread_id    TEXT NOT NULL,
  ordinal      INTEGER NOT NULL,
  origin       TEXT NOT NULL,     -- user | mcp | external | import | continuation
  status       TEXT NOT NULL,     -- queued | starting | running | waiting | interrupting
                                  -- | completed | interrupted | failed | cancelled
  gate         TEXT,              -- queued only: NULL (next free slot) | external_free | manual
  queue_pos    REAL,              -- queued only; fractional so reorder touches one row
  requested_at INTEGER NOT NULL, started_at INTEGER, completed_at INTEGER,
  payload_json TEXT NOT NULL      -- text, attachments, dispatch mode, providerTurnIds[], steers[], usage, failure
);
CREATE UNIQUE INDEX ag_turns_ordinal ON ag_turns(thread_id, ordinal);
CREATE INDEX ag_turns_status ON ag_turns(thread_id, status);

CREATE TABLE ag_items (
  item_id        TEXT PRIMARY KEY,
  thread_id      TEXT NOT NULL,
  turn_id        TEXT NOT NULL,
  ordinal        INTEGER NOT NULL,     -- position in the turn
  parent_item_id TEXT,                 -- a subagent's children
  type           TEXT NOT NULL,        -- §10.2
  status         TEXT NOT NULL,        -- pending | running | completed | failed | declined | interrupted
  native_id      TEXT,                 -- Claude record uuid(+#block) / Codex item id or call_id
  streaming      INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER, completed_at INTEGER, updated_at INTEGER NOT NULL,
  payload_json   TEXT NOT NULL
);
CREATE INDEX ag_items_turn ON ag_items(thread_id, turn_id, ordinal);
CREATE UNIQUE INDEX ag_items_native ON ag_items(thread_id, native_id) WHERE native_id IS NOT NULL;

CREATE TABLE ag_requests (           -- approvals, questions, plan reviews, MCP elicitations
  request_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, item_id TEXT,
  kind TEXT NOT NULL,                -- approval | question | plan_review | elicitation
  status TEXT NOT NULL,              -- pending | answered | expired | cancelled
  resumable INTEGER NOT NULL,        -- 0 = dies with the provider process
  created_at INTEGER NOT NULL, resolved_at INTEGER, payload_json TEXT NOT NULL
);

CREATE TABLE ag_provider_sessions (  -- one row per provider process lifetime (diagnostics + recovery)
  session_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, provider TEXT NOT NULL, pid INTEGER,
  status TEXT NOT NULL,              -- starting | ready | busy | closing | exited
  started_at INTEGER NOT NULL, exited_at INTEGER, payload_json TEXT NOT NULL
);

CREATE TABLE ag_checkpoints (        -- today's per-turn tree + pinned ref (refs/melon/ckpt/<thread>-*)
  turn_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, tree TEXT NOT NULL, files INTEGER, added INTEGER, removed INTEGER,
  created_at INTEGER NOT NULL
);

  effect_id TEXT PRIMARY KEY, command_id TEXT NOT NULL, thread_id TEXT NOT NULL, type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','running','succeeded','failed')),
  process_bound INTEGER NOT NULL,    -- 1: only meaningful to a live process (start/steer/interrupt/respond)
  attempts INTEGER NOT NULL DEFAULT 0, available_at INTEGER NOT NULL,
  lease_owner TEXT, lease_expires_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  last_error TEXT
);
CREATE INDEX ag_effects_claim ON ag_effects(status, available_at, lease_expires_at, created_at);

CREATE TABLE ag_mcp_clients (        -- §14.3
  client_id TEXT PRIMARY KEY, label TEXT NOT NULL, kind TEXT NOT NULL,  -- external | session
  access TEXT NOT NULL, token_hash TEXT NOT NULL, thread_id TEXT,
  created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER
);
```

**Write path.** `Orchestrator.execute(cmd)`: open a transaction. Look up the receipt (a duplicate returns the stored
result). `policy.decide(cmd, projections)` returns events and effects or a typed rejection. Append the events, apply
them to the projections, insert the effects and the receipt, then commit. After the commit, publish to the ThreadStream
hub and wake the EffectWorker.

**Provider events** are batched per thread for 50 ms into one `provider.batch` command, so that one transaction carries
many items.

**Large payloads.** A tool output over 64 KB is written to `<home>/agent-media/<thread>/out-<item>.txt`. The item keeps
a head and tail preview of 8 KB and a `ref`. Images keep today's `agents.media` refs.

**Retention.** Snapshots read projections, not the event log. The log only has to cover the replay window (§11). A daily
job prunes upserts that have been superseded and are older than 7 days. The latest event per entity is always kept.
This replaces the blunt 50 k cap.

---

## 6. Native refs and identity

- **Created with the thread.** For a new Melon thread the ref starts as `weak` with the native id Melon expects: Claude
  gets a UUID that Melon passes as `sessionId` (SDK option: "Use a specific session ID … Must be a valid UUID"), and
  Codex gets none until `thread/start` answers. It becomes `strong` on Claude `system/init.session_id` or on Codex
  `thread/started` or the `thread/start` response. Since Melon picks Claude's session id itself, the native session is
  linked before the first byte is written.
- **Imports** get a deterministic thread id `imp-<provider>-<nativeId>`, made URL-safe. A re-import is then a no-op.
- **Forks** get a new thread and a new native id: Claude `forkSession: true` + `resumeSessionAt`, Codex `thread/fork` +
  `lastTurnId`. The parent is recorded in `parent_thread_id`. A fork is per turn ("Fork from here" on a reply, or the whole
  conversation up to the last finished one): its history is copied into the new thread (without checkpoints) and the native
  point is pinned then, though the provider forks only at the fork's first message. Grok Build and Antigravity have no
  native fork and are not offered it (`core/src/agents/fork.ts`).
- **Resume keeps the id.** Claude `resume` without `forkSession` keeps the same session id and appends to the same jsonl
 . Codex `thread/resume` keeps the thread id.
- **Claude's cwd rule.** Claude finds a session only from the folder it ran in (verified on CLI 2.1.177). A thread whose
  folder is gone is marked `unavailable` for resume but stays forkable into the Space folder. Codex can move
  (`imported.movedFrom`).

---

## 7. Ownership and availability

### 7.1 States

Availability is computed **per native ref** and stored on the thread. Every change is an `ownership.changed` event.

| State | Sub-state | Meaning | What the user can do |
|---|---|---|---|
| `idle` | (none) | No process has the session loaded. Melon may resume it | Send (resumes), fork, release (no-op) |
| `melon` | `ready` | Melon's runtime is alive, no turn running | Send, steer n/a, release, fork |
| `melon` | `turn_running` | A Melon turn is running | Queue, steer, interrupt, wait, fork (from the last settled point) |
| `melon` | `waiting_on_you` | A request is pending (approval, question, plan review) | Answer, interrupt |
| `open_external` | (none) | Another process has it loaded and isn't working (Claude `status: idle`; Codex lock held, rollout ends with `task_complete`) | Follow live, Queue for when it's free, Fork now. **No send** |
| `running_external` | (none) | Another process is mid-turn | Same as `open_external`, plus a live tail |
| `released` | (none) | Melon closed its runtime for a handoff and waits for the external CLI | Copy or open the resume command, Take back |
| `unavailable` | reason | Can't resume: native file missing, Claude folder gone, provider missing or signed out, remote host unreachable | Fork (when the history is readable), fix action |

Each state carries `holder` info when external: `{pid, label ("Claude Code · Terminal", "Codex app", "VS Code",
"another Melon"), cwd, since, busySince?, confidence: "certain" | "heuristic"}`.

### 7.2 Transitions

| From | Event | To |
|---|---|---|
| idle | Melon acquires a runtime (send, compact, MCP send) | melon/ready, then turn_running |
| melon/turn_running | turn settles | melon/ready (then the queue drains) |
| melon/* | approval or question raised / answered | waiting_on_you ⇄ turn_running |
| melon/ready | idle TTL (D10), release, thread closed, Space removed | idle (or `released` for a release) |
| melon/ready | **an external holder appears for the same native id** | Melon closes its runtime at once, then open_external (§7.5) |
| melon/turn_running | an external holder appears | stays melon/turn_running with a conflict banner; auto-release at settle |
| idle, released | the monitor sees an external holder | open_external / running_external |
| open_external | external `busy` / back to `idle` | running_external ⇄ open_external |
| open_/running_external | the external holder exits | idle. The tailer reconciles. The `external_free` queue gate opens. A pending Take over fires |
| any | native file deleted, folder gone, provider missing | unavailable |
| unavailable | cause fixed (re-check) | idle |

### 7.3 Detection rules

The `NativeMonitor` runs on the Core of the machine that holds the native files: the local Mac, or the environment host
for remote Spaces.

**Claude Code.** Every running Claude Code process, including SDK launches, writes `~/.claude/sessions/<pid>.json`
(or under `$CLAUDE_CONFIG_DIR`). On this Mac (CLI 2.1.330) the file has these fields: `pid`, `sessionId`, `cwd`,
`startedAt`, `status` (`busy` | `idle`), `statusUpdatedAt`, `kind` (e.g. `interactive`), `entrypoint` (e.g. `cli`,
`sdk-ts`), `procStart`, `version`, `messagingSocketPath`, `peerProtocol`, `name`, `updatedAt`.

- A holder is a file whose `pid` is alive and whose `procStart` matches the process start time (`ps -o lstart= -p`), so a
  reused pid doesn't count. Re-read it on change: one process can switch sessions with `/resume` or `/clear`, and its
  `sessionId` changes.
- **Exclude Melon's own processes.** Melon spawns Claude through `spawnClaudeCodeProcess`, knows the child pid, and
  records it in `ag_provider_sessions`. Its own `entrypoint: sdk-ts` files then don't show up as external. A file whose
  sessionId belongs to a live Melon runtime but whose pid is a different process is a second writer (§7.5).
- `status: busy` → `running_external`. `idle` → `open_external`.
- **Fallback for older CLIs** with no sessions file, confidence `heuristic`: the jsonl was modified less than 30 s ago and
  its last record isn't a turn end (an assistant message with `stop_reason` `end_turn`, or a `system` turn-duration
  record). That means `running_external`. Otherwise `idle`.
- Labels come from `entrypoint`, `kind` and the parent process name (`ps -o comm= -p <ppid>`: Terminal, iTerm2, Code,
  Cursor, Claude).

**Lock files
stay behind after release** (9 present on this Mac), so whether the file exists means nothing.

- A holder is a process that has the lock file open: `lsof -Fp -- <lockfile>` on macOS, or a `/proc/*/fd` scan on Linux.
  It excludes the pid of Melon's own app-server child. **Don't probe by taking the lock**, even briefly (`lockf -k -s -t 0`
  reports 75 when it's held). A probe that holds it at the moment another client starts would make that client fail with
  "already has an active writer".
- Busy or idle comes from the rollout tail: the last `event_msg` `task_started` with no later `task_complete` or
  `turn_aborted` means `running_external`. Otherwise `open_external`.
- **Hard guard as a backstop:** Codex rejects a second writer with JSON-RPC `-32600 … already has an active writer`. Melon maps it to the typed error `native_session_busy` and moves to `open_external`.
- The Codex app keeps threads loaded long after they were last used. Expect `open_external` often, and say "Open in the
  Codex app (idle)" plainly.

**Cadence.** `fs.watch` on `~/.claude/sessions/` and `~/.codex/thread-writer-locks/` (debounced 250 ms), plus:

- every 2 s for threads that a client has open, or that have an `external_free` queue gate or a pending Take over;
- every 30 s for other linked threads;
- **always synchronously inside `RuntimeRegistry.acquire`**, right before a spawn.

The lsof calls are batched: one `lsof` with every lock path of interest per tick.

### 7.4 The guard: never start a second provider process

`RuntimeRegistry.acquire(nativeKey, purpose)` is the **only** way to get a runtime. `nativeKey = host:provider:nativeId`.
It is single-flight per key: concurrent callers share one promise. Steps, in order:

1. **A live Melon runtime exists** → return it (*attach*). Never spawn.
2. **A Melon runtime is retiring** (exiting after release or TTL) → wait for `exited()`, at most 10 s, then continue.
   This is today's `retiring` map, made general.
3. **Detect synchronously** (§7.3). An external holder → reject `native_session_busy {state, holder}`. The orchestrator
   turns that into the D3 choices. It never "continues anyway".
4. **The native ref is `unavailable`** → reject with the reason.
5. **Spawn** with `resume` (Claude) or `thread/resume` (Codex), record the pid, mark `melon/ready`.

Every path that can start a process goes through `acquire`: dispatch, compact, model or permission changes that need a
restart, MCP `send` and `launch` (on an existing thread), Take over, and continuation. **Fork** also goes through
`acquire`, but with the *new* native key. It only reads the source: Claude reads the jsonl, and Codex `thread/fork`
takes a source id. If another client holds the thread, the fork may be refused (`-32600`); the UI then says to fork after it closes.

### 7.5 Two writers anyway

Melon can't stop someone from running `claude --resume <id>` in a terminal while Melon holds a live process.

- **Melon is `ready` (idle process).** Close Melon's runtime right away (`query.close()`, or `thread/unsubscribe` plus
  kill for Codex) and move to `open_external`. Melon's process had nothing in flight, so nothing is lost.
- **A Melon turn is running.** Codex can't get here, because the lock refuses the second client. For Claude: keep the
  Melon turn and show a banner: "Also open in Claude Code (Terminal). Anything sent there won't reach this turn." When the
  turn settles, auto-release and move to `open_external`. The tailer then picks up whatever the external process
  appended (§9).

---

## 8. Handoff flows

| Flow | Trigger | Steps |
|---|---|---|
| **Attach** | Open a thread whose runtime is live (another tab, iOS, after a UI reload) | `agents.subscribe` only. No process change |
| **Resume idle** | Send on an `idle` thread | Reconcile (§9) → `acquire` → spawn with resume → dispatch. Claude gets `CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1` when the last turn was cut off |
| **Release** | "Continue in terminal" in the thread menu, or MCP `melon_thread_handoff {action:"release"}` | Refuse while a turn runs (offer Interrupt and release). Close the runtime and wait for exit. Set `released`. Advance the reconcile fence. Show the command (`claude --resume <id>` run in `cwd`, or `codex resume <id>`), with Copy and **Open in Terminal** (Melon's terminal tool: `toolURL("terminal", {spaceId, cwd, command})`) |
| **Follow live** | Thread is `open_external` or `running_external`, user opens it | Read-only timeline fed by the tailer (fs.watch on the native file, 300 ms debounce). The banner says who holds it. Message granularity only: native files get whole records, not tokens |
| **Queue for when it's free** | Composer while external | Creates a turn `queued` with gate `external_free`, shown in the queue strip. When the holder exits: reconcile → acquire → dispatch. Cancel or edit from the queue |
| **Fork now** | Button while external | New thread from the native file's current head (Claude `forkSession` + `resumeSessionAt: <last record uuid>`; Codex `thread/fork`). The original stays followable |
| **Take over** | "Take over when it closes", or a banner after the external process exits | Armed flag. When the holder exits: reconcile → `acquire` → `melon/ready`. Melon never kills an external process. The user ends it there; the UI says how (`/exit` or Ctrl-D in Claude Code; quit or close the thread in the Codex app) |
| **Take back** | On a `released` thread with no external holder seen yet | Same as Resume idle |

Release keeps the thread's tab, queue and drafts. Queued turns stay queued with gate `external_free`, so a handoff never
silently drops queued work.

---

## 9. Import, index and reconciliation

### 9.1 Index (discovery)

`NativeIndex` builds on `sessions.ts` (`findNativeSessions`, the light 512 KB window, the mtime+size cache). Two changes:

- **It stays live.** `fs.watch` on `~/.claude/projects/**` and `~/.codex/sessions/**`, debounced at 1 s, updates the index
  and pushes `sessions.changed` to subscribed "Earlier sessions" lists.
- **Each entry carries availability** (§7.3), so the list can say "Running in Terminal".

### 9.2 Import (full history)

`agents.importSession` creates the thread (deterministic id), its native ref (`strong`, path) and an import job. The job
streams the **whole** native file once, in the background. It writes turns and items in batches of 500 per transaction
and reports `import.progress`. The UI shows the newest page as soon as the tail is parsed: the job reads the last 4 MB
first, then the rest. Melon keeps everything, with tool calls, results (large ones as refs), reasoning,
subagents and compaction markers.

Parsers (`packages/agent-adapters/src/native/`) return records with **byte offsets and native ids**:

| | Claude jsonl | Codex rollout |
|---|---|---|
| Records used | `user` (text and `tool_result` blocks), `assistant` (text, `thinking`, `tool_use`), `system` (compact boundary, turn duration), `summary`, `custom-title`/`ai-title` (title), `isSidechain` → subagent children, `isMeta`/`isCompactSummary` skipped (today's rules) | `session_meta`, `turn_context`, `response_item` (`message`, `reasoning`, `function_call`/`_output`, `custom_tool_call`, `local_shell_call`, `web_search_call`), `event_msg` (`task_started`, `task_complete`, `turn_aborted`, `user_message`, `agent_message`, `token_count`, `exec_command_end`, `patch_apply_end`), `session_index.jsonl` names |
| Native id | record `uuid`, plus `#<blockIndex>` for multi-block records | `turn_id` + `call_id` / item id. Fallback `L<byteOffset>` |
| Turn boundary | a `user` record with real text (not tool_result-only) | `task_started` … `task_complete`/`turn_aborted` |
| Notes | Files reach 700 MB: stream them, never read whole | Codex zstd-compresses older rollouts. Read `.jsonl.zst` with streaming zstd; offsets count decompressed bytes |

The SDK's `getSessionMessages()`, `getSessionInfo()`, `listSessions()` and `getSubagentMessages()` (Agent SDK 0.3.177)
are used **in tests** as an oracle for the Claude parser, not at runtime. Melon needs byte offsets and streaming over
huge files, and the SDK doesn't give either.

### 9.3 Reconciliation (tailing)

Each native ref has a cursor: `{dev, ino, size, offset, lastLineHash, fenceAt}`.

- **The fence rule.** The guard (§7.4) makes Melon the only writer while it owns the session. So every time a Melon turn
  settles, and when a Melon runtime exits, the cursor moves to EOF (`fenceAt = offset = size`). Anything past the fence
  was written by someone else. This avoids mapping live SDK ids to file ids for Melon's own turns. Native-id dedupe is
  the safety net.
- **When the tail runs:** the holder exits; a client opens the thread and `size > offset`; every debounce in Follow mode;
  and **always before Melon resumes**. The provider reads its own file on resume, so the model's context is right either
  way. Reconciling first keeps Melon's UI right and in order.
- **What it does:** read from `offset`, parse whole lines (a partial last line waits), and group them into turns with
  `origin: "external"` and the holder label. Upsert items, skipping native ids already present. Insert a divider item:
  "3 messages added in Claude Code (Terminal) · 10:42". Advance the cursor.
- **Rewrites:** if `ino` changed, the file shrank, or the line at `offset - 1` no longer hashes to `lastLineHash`,
  re-parse from the start with native-id dedupe. This is a background job.
- **Claude branches:** `/rewind` in the CLI appends records whose `parentUuid` isn't the current head. Melon marks items
  after the branch point `superseded` (hidden behind "Earlier attempt"), renders the new branch, and moves `head_ref`.
- **Housekeeping records** (`ai-title`, `summary`) update metadata only.

---

## 10. Event model

### 10.1 Domain events (persisted, full-entity upserts)

| Type | Payload | Drives |
|---|---|---|
| `thread.upserted` | the whole thread projection (title, model, effort, permission mode, cwd, availability, holder, active turn, usage, context, counts) | header, tab title, favicon or badge, sidebar dots, `AgentBadges` |
| `turn.upserted` | the whole turn (status, origin, gate, queue_pos, text, attachments, provider turn ids, steers, usage, failure) | queue strip, Working row, turn footer, wait |
| `item.upserted` | the whole item (type, status, payload, streaming flag) | timeline rows |
| `request.upserted` | the whole request (kind, status, payload) | approval and question panels, ThreadNow "needs you", iOS notifications |
| `ownership.changed` | `{availability, holder, previous}` | ownership banner, composer mode |
| `native_ref.upserted` | the ref without its cursor | debug, MCP `read` |
| `thread.deleted` | `{threadId}` | lists |

### 10.2 Item types

`user_message`, `assistant_message`, `reasoning`, `command_execution`, `file_change`, `file_read`, `file_search`
(glob/grep), `web_search`, `web_fetch`, `mcp_tool`, `dynamic_tool` (any other tool), `subagent` (children through
`parent_item_id`), `background_task`, `todo_list`, `proposed_plan`, `approval_request`, `user_input_request`,
`compaction`, `hook`, `image` (view or generation), `checkpoint` (turn diff), `system_notice` (retries, limits, model
reroutes, denials), `error`, `divider` (external additions, restarts).

### 10.3 Live-only frames (not persisted)

| Frame | Payload | Notes |
|---|---|---|
| `item.append` | `{itemId, from, text, kind: "text" | "reasoning" | "tool_input"}` | Every 50 ms per item. `from` = character offset, so a client finds gaps (`from` > its length) and refetches the item. A persisted `item.upserted` replaces the accumulated text |
| `thread.live` | `{phase, hint?, since, retry?: {attempt, max, delayMs, why}, thinkingTokens?}` | phase ∈ `starting | requesting | thinking | streaming | tool | compacting | retrying | waiting_on_you | settling`. In-memory per runtime and **included in snapshots** as the live overlay |
| `tool.progress` | `{itemId, elapsedMs}` | Claude `tool_progress` |
| `command.output` | `{itemId, seq, chunk}` | Only to `agents.commandOutput` subscribers (§11.3) |

**Coalescing.** Adapters coalesce text deltas for 50 ms per item, and the
wire coalescer merges frames for 50 ms per thread.

### 10.4 Claude adapter: what Melon consumes

Runtime shape: **one long-lived `query()` per native session in streaming-input mode.** The prompt is an
async iterable fed from a queue. A turn is an offered `SDKUserMessage` with a Melon-set `uuid`. A steer is an offer with
`priority: "now"`. Options: `includePartialMessages: true`, `settingSources: ["user","project","local"]`, the
`claude_code` preset, `pathToClaudeCodeExecutable`, `thinking: {type:"adaptive", display:"summarized"}`, `canUseTool`,
`toolConfig.askUserQuestion`, `sessionId` (new threads), `resume` / `forkSession` / `resumeSessionAt`, and
`spawnClaudeCodeProcess` (to get the pid). Melon leaves it off by default.

| SDK message (0.3.177) | Melon mapping | UI |
|---|---|---|
| `system/init` | native ref → strong. Model, tools, MCP servers, slash commands, permission mode | slash menu, MCP health chip |
| `stream_event` `message_start` / `message_delta` | usage so far, `stop_reason` | context meter (live) |
| `stream_event` `content_block_start` (text/thinking/tool_use) | open an item (streaming) | new row appears at once |
| `stream_event` `text_delta` | `item.append` text | assistant text streams |
| `stream_event` `thinking_delta` | `item.append` reasoning | Thinking row streams |
| `stream_event` `input_json_delta` | `item.append` tool_input. A best-effort partial-JSON parse pulls out `file_path` and `command` | "Writing src/app.ts…" before the call finishes |
| `assistant` | finalize items (exact text, thinking, `tool_use` input). `error` → failure (`failureMessage`) | rows settle |
| `user` (tool_result) | complete the tool item: result, isError, images (`splitResultImages`) | ✓/✗, output preview |
| `user` replay (`isReplay`) / echoed `user_message_uuid(s)` | steer and prompt delivery confirmation | steer chip "delivered" |
| `command_lifecycle` (undocumented) | prompt accepted/started state by `command_uuid` | steer chip |
| `result` | provider turn end: usage, cost, duration, `num_turns`, `permission_denials`, errors. Settles the turn unless background tasks remain | turn footer, Worked-for summary |
| `system/status` (`compacting` / `requesting` / null, `permissionMode`, `compact_result`) | `thread.live.phase`. Permission mode synced | "Compacting context…", "Waiting for Claude…" |
| `system/compact_boundary` (`trigger`, `pre_tokens`, `post_tokens`, `duration_ms`) | `compaction` item, context reset | divider "Compacted · 182k → 31k tokens" |
| `system/api_retry` (`attempt`, `max_retries`, `retry_delay_ms`, `error_status`, `error`) | `thread.live.retry` **from attempt 1** (today: a message at attempt 3) | banner "Overloaded · retrying 2/10 in 8 s" |
| `system/task_started` (`task_id`, `description`, `subagent_type`, `task_type`, `prompt`) | `subagent` or `background_task` item | subagent row and bar |
| `system/task_progress` (`usage.total_tokens`, `tool_uses`, `duration_ms`, `last_tool_name`, `summary`) | update the item. `summary` comes from `agentProgressSummaries` | "Explorer · Reading auth module · 14 tools · 1m 02s" |
| `system/task_updated` (`patch.status`, `is_backgrounded`, `error`) | item status | paused, backgrounded, failed |
| `system/task_notification` (`status`, `summary`, `output_file`, `usage`) | complete the item. Link to the output | "Finished: <summary>" |
| `tool_progress` (`tool_use_id`, `elapsed_time_seconds`, `task_id`) | `tool.progress` | "Running · 12 s" on the tool row |
| `tool_use_summary` (`summary`, `preceding_tool_use_ids`) | label for the work group | "Read 4 files, edited 2" (Claude's words, else Melon's) |
| `system/thinking_tokens` (`estimated_tokens`) | `thread.live.thinkingTokens` | "Thinking · ~1.2k tokens" until the summary streams |
| `system/hook_started` / `hook_progress` / `hook_response` | `hook` item (name, event, output, exit code, outcome) | "PreToolUse hook lint · failed" |
| `system/permission_denied` (`tool_name`, `decision_reason`, `message`) | `system_notice` in the work group | "Not allowed: Bash(rm -rf build) · auto mode" |
| `system/notification` (`key`, `text`, `priority`, `timeout_ms`) | ThreadNow line or toast by priority | status line |
| `system/local_command_output` | `system_notice` (output of `/context`, `/cost`, …) | inline block |
| `system/session_state_changed` | authoritative idle/running/requires_action when emitted | phase |
| `system/commands_changed` | refresh slash commands | slash menu |
| `system/memory_recall` | `system_notice` "Recalled 2 memories" (paths) | work log |
| `system/model_refusal_fallback` | `system_notice` | "Switched to <model> after a refusal" |
| `system/elicitation_complete` | resolve the elicitation request | panel closes |
| `rate_limit_event` | plan limits (existing) and banner | ComposerUsageLimits |
| `auth_status` | banner "Signing in…" or the auth failure | banner |
| `prompt_suggestion` | ghost suggestion (setting, off by default) | composer hint |
| `system/files_persisted`, `system/plugin_install`, `system/mirror_error` | log only (plugin install → notice) | (none) |

Callbacks and controls:

- `canUseTool` → `approval_request` (with SDK `suggestions` for "always allow"). AskUserQuestion → `user_input_request`.
  ExitPlanMode → `proposed_plan` plus a `plan_review` request.
- Hooks: `SubagentStart` and `Stop`. Melon re-queues them (§12.3).
- `Query` methods used: `interrupt`, `setModel`, `setPermissionMode`, `setMaxThinkingTokens` (effort), `getContextUsage`
  (exact context breakdown for the meter), `stopTask(taskId)` (stops a subagent or background Bash from its row),
  `backgroundTasks`, `supportedCommands`, `mcpServerStatus`, `setMcpServers`, `close`.
- **Live Bash output.** The SDK holds back stdout until the tool result. Melon ports this. Foreground Bash shows the
  elapsed time from `tool_progress`.

### 10.5 Codex adapter: what Melon consumes

Runtime shape: one `codex app-server` per runtime (as today, `codexRpc.ts`). Generate typed protocol bindings from
`codex app-server generate-json-schema` into `packages/agent-adapters/src/codex/protocol.gen.ts`.

| Notification / server request | Melon mapping | UI |
|---|---|---|
| `thread/started` | native ref → strong | (none) |
| `thread/status/changed` | runtime status | phase |
| `thread/tokenUsage/updated` | usage and context | context meter |
| `thread/compacted` | `compaction` item | divider |
| `thread/name/updated` | title | tab title |
| `thread/settings/updated` | model and effort sync | composer chips |
| `thread/closed` | runtime gone → idle | (none) |
| `turn/started` | provider turn id. **Interrupt and steer allowed from here** | Working row |
| `turn/completed` | settle (completed / interrupted / failed, error) | turn footer |
| `turn/plan/updated` | `todo_list` | "Tasks 2/5 · <current step>" |
| `turn/diff/updated` | live turn diff | Changes panel updates mid-turn |
| `item/started` / `item/updated` / `item/completed` | item lifecycle for `agentMessage`, `reasoning`, `commandExecution`, `fileChange`, `mcpToolCall`, `dynamicToolCall`, `webSearch`, `imageView`, `imageGeneration`, `contextCompaction`, `collabAgentToolCall` (→ `subagent`), `plan` (→ `proposed_plan`), `userMessage` | rows |
| `item/agentMessage/delta` | `item.append` text | streaming text |
| `item/reasoning/summaryTextDelta`, `summaryPartAdded` | `item.append` reasoning (new paragraph on part added) | Thinking row |
| `item/reasoning/textDelta` | raw reasoning: kept, hidden behind "Show raw reasoning" | (none) |
| `item/plan/delta` | `item.append` on `proposed_plan` | plan card streams |
| `item/commandExecution/outputDelta` | `command.output` | CommandOutputPanel |
| `item/commandExecution/terminalInteraction` | `thread.live.hint` "Waiting for input in `<cmd>`" | command row |
| `item/fileChange/outputDelta`, `item/fileChange/patchUpdated` | file change payload updates | live patch preview |
| `item/mcpToolCall/progress` | progress text on the item | MCP row |
| `item/autoApprovalReview/started` / `completed` | `system_notice` (auto mode) | "Auto-reviewer checking…" |
| `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, `item/permissions/requestApproval` | `approval_request` | approval panel |
| `item/tool/requestUserInput` | `user_input_request` | question panel |
| `mcpServer/elicitation/request` | `elicitation` request | question panel |
| `serverRequest/resolved` | request resolved elsewhere → `answered` | panel closes on every client |
| `hook/started`, `hook/completed` | `hook` item | hook row |
| `account/rateLimits/updated` | plan limits | usage banner |
| `account/updated` | auth state | banner |
| `model/rerouted` | `system_notice` | "Running on <model>" |
| `mcpServer/startupStatus/updated` | MCP health | chip |
| `error`, `warning`, `configWarning`, `deprecationNotice` | `system_notice` / failure | banner or inline |

Requests Melon sends: `initialize`, `thread/start`, `thread/resume` (`excludeTurns: true` once Melon has the history), `thread/fork`, `turn/start`, `turn/steer {expectedTurnId}`, `turn/interrupt`,
`thread/compact/start`, `thread/name/set`, `thread/unsubscribe` (release), `thread/loaded/list` (own runtime check),
`model/list`, `account/read`, `account/rateLimits/read`. `thread/read` and `thread/turns/list` are a possible structured
alternative to parsing rollouts for imports.

### 10.6 The normalized `ProviderEvent` (adapter → Core)

```ts
// packages/types/src/agentThread.ts
type ProviderEvent =
  | { t: "native"; nativeId: string; path?: string }
  | { t: "turn.started"; providerTurnId: string; promptUuid?: string }
  | { t: "turn.settled"; providerTurnId?: string; outcome: "completed" | "interrupted" | "failed"; usage?: Usage; failure?: AgentFailure; backgroundWork?: boolean }
  | { t: "item.open"; key: string; type: ItemType; nativeId?: string; parentKey?: string; payload: ItemPayload }
  | { t: "item.append"; key: string; kind: "text" | "reasoning" | "tool_input"; text: string }
  | { t: "item.update"; key: string; status?: ItemStatus; payload?: Partial<ItemPayload> }
  | { t: "request"; requestId: string; kind: RequestKind; resumable: boolean; payload: RequestPayload }
  | { t: "request.resolved"; requestId: string; by: "provider" | "other_client" }
  | { t: "steer.delivered" | "steer.unread"; promptUuid: string }
  | { t: "live"; phase?: LivePhase; hint?: string; retry?: RetryInfo; thinkingTokens?: number }
  | { t: "tool.progress"; key: string; elapsedMs: number }
  | { t: "command.output"; key: string; chunk: string }
  | { t: "usage"; usage: Usage; context?: ContextUsage }
  | { t: "limits"; limit: PlanLimit }
  | { t: "meta"; title?: string; model?: string; effort?: string; permissionMode?: string; slashCommands?: SlashCommand[] }
  | { t: "exit"; code?: number; reason?: string };
```

The older `AgentEvent` stream is still served as a **legacy projection** (`core/src/agents/legacy.ts`) for older clients.

---

## 11. Client streaming

### 11.1 Subscribe

`agents.subscribe {threadId, afterSeq?}` → one of:

- `{kind: "snapshot", seq, thread, turns (latest page), items (latest page), requests, live, queue}`, when there's no
  `afterSeq` or the gap can't be replayed;
- `{kind: "replay", events[]}`, at most **128 events and 1 MiB** encoded;

then live frames `agent.thread {threadId, seq, event}` and the live-only frames. Clients **dedupe by seq**, apply
upserts in order, and resubscribe with `afterSeq` after a reconnect.

**Per-subscription fan-out.** The legacy `agent.event` reaches every sink (`core/src/sync/server.ts`); the hub
sends thread frames only to that thread's subscribers. A small **shell stream** (`agents.subscribeSpace {spaceId?}` →
thread summaries: availability, phase, needs-you, unseen) feeds the sidebar, tab badges and Melon Mobile lists. Slow consumers get a bounded buffer. Past that, the subscription is dropped with `resync_required`.

### 11.2 History paging

`agents.historyPage {threadId, before?: cursor, maxTurns?: 10}` → `{turns, items, requests, cursor | null}`. Work groups over 150 items load their children on
expand: `agents.items {turnId, parentItemId?}`.

The snapshot carries the newest turns within 10 turns / 150 items / 256 KB, a page within
`maxTurns` / 200 items / 512 KB. A turn bigger than that comes in parts: its newest items (plus its `user_message`) first,
the rest on the next page; clients merge by id. Cursors are opaque: `t<turnId>` (turns before that turn, stable across an
import's renumbering), `t<turnId>~<n>` (that turn's items below ordinal n, then the turns before it); `o<ordinal>` is still
accepted. An import's older-history batches (`placement: "history"`) are committed but only their thread upserts are
pushed; the batch that ends the pass sends `agent.resync`. Clients drop a pushed `turn.upserted` for an unknown turn older
than their window. The pane pages on scroll (LegendList `onStartReached`, data anchoring keeps the view still).

### 11.2a Shared drafts and new-thread defaults

`agents.draft {threadId}` → `{text, rev, deviceId, updatedAt} | null`. `agents.setDraft {threadId, text, baseRev,
deviceId}` → `{rev}` or `{conflict: true, current}`: compare-and-set, accepted when `baseRev` is the current rev, or 0 while
there is no draft text; empty text clears (the row keeps its rev). A dispatched user/MCP prompt clears the draft (rev + 1,
deviceId "core"). Every change → `agent.draft {threadId, text, rev, deviceId, updatedAt}` to the thread's subscribers; the
snapshot carries `draft`. Drafts are not thread events (no seq). Clients debounce saves (500 ms), apply a remote draft only
when their composer isn't focused and holds no unsynced edits, keep local text on a conflict and re-base on blur
(`apps/browser-chrome/src/panes/agents/composer/draftSync.ts`).

`agents.defaults {}` → `{claude?: {model, effort}, codex?: {model, effort}, …}`: the last model/effort per provider,
updated by `thread.create` (origin melon/mcp), `thread.configure` and user/MCP dispatches; `agent.defaults {defaults}` on a
change (delivered to Space-restricted devices too); also in `agents.subscribeSpace`'s result as `defaults`.

### 11.3 Command output side channel

`agents.commandOutput {threadId, itemId, fromSeq?}` → a ring buffer (256 KB per command, the last 32 commands per
thread), then live chunks until the item completes. Only the final aggregated output is persisted on the item (truncated
head and tail, with a ref for the full text).

---

## 12. Live controls

Every mutating RPC takes a client-generated `commandId`, which makes it idempotent (§5). Every RPC returns typed errors:
`busy`, `native_session_busy`, `unavailable`, `not_found`, `conflict`, `invalid_params`, `forbidden`.

### 12.1 Dispatch

`agents.dispatch {commandId, threadId, text, attachments?, mode, targetTurnId?}`.

| Mode | Idle (melon/ready or idle) | Melon turn running | External holder |
|---|---|---|---|
| `auto` (Enter) | start | the user's follow-up setting: `queue` (default) or `steer`. ⌘Enter does the other | `native_session_busy`. The UI offers Queue for when it's free |
| `start` | start | `busy` | `native_session_busy` |
| `queue` | start (nothing to wait for) | append a queued turn | queued turn, gate `external_free` |
| `steer` | start (nothing to steer) | steer into `targetTurnId` (§12.3) | `native_session_busy` |
| `restart` | start | interrupt the active turn, then start this one first | `native_session_busy` |
| `defer` | queued turn, gate `manual` (a parked message) | same | same |

### 12.2 Queue

Queued turns are rows (status `queued`, fractional `queue_pos`, `gate`). `agents.queue {commandId, threadId, action,
turnId?, text?, beforeTurnId?}` supports `list | edit | cancel | reorder | promote_to_steer | send_now`. Writes fail once
the turn isn't queued any more. **Drain:**
when a turn settles with no pending request, the policy starts the lowest `queue_pos` turn whose gate is open, inside the
same transaction that settles the previous one. One active turn per thread. `queued` turns survive Core restarts.

### 12.3 Steer and its confirmation

- **Claude:** offer an `SDKUserMessage {uuid, priority: "now"}` into the live query's input queue. The steer is
  recorded on the turn (`steers[] {uuid, text, status: sent}`). It's confirmed by the echoed uuid or a `command_lifecycle`
  event (`steer.delivered`). If the provider turn ends (`result` or the `Stop` hook) before Claude read it, it becomes
  `steer.unread`: Melon turns it into a queued turn **at the head of the queue** and tells the user "Delivered as the
  next message".
- **Codex:** `turn/steer {threadId, expectedTurnId, input}`. If the turn changed (it ended first), the error becomes a
  head-of-queue turn as well.
- A steer before the provider turn started (no provider turn id yet) is folded into the pending prompt for Codex, or
  offered normally for Claude (it lands in the same input stream).

### 12.4 Interrupt (gated)

`agents.interrupt {commandId, threadId, turnId?}`:

- Turn `queued` → `cancelled`.
- Turn `starting` (no provider turn yet) → `interrupted` directly, in the policy. The `provider-turn.start` effect checks
  the turn status before it calls the provider and does nothing.
- Turn `running` / `waiting` → status `interrupting`, then the process-bound effect `provider-turn.interrupt` (Claude
  `query.interrupt()`, Codex `turn/interrupt {turnId}`). Pending requests are cancelled. If the provider doesn't confirm
  within 10 s: close the runtime (Claude `close()`, Codex kill), mark `interrupted`, and record the failure as
  "Stopped (the provider didn't respond)". Background subagents are stopped with `stopTask` first.
- An accepted interrupt never ends the turn as `completed`.

### 12.5 Wait

`agents.wait {threadId, turnId?, until: "settled" | "needs_input" | "any", timeoutMs ≤ 45000}` →
`{status, timedOut, turn, lastAssistantText (≤ 4 KB), pendingRequests[]}`. If the condition already holds, it returns at
once. Otherwise an in-memory waiter wakes on the matching committed event. MCP uses it, and so can iOS.

### 12.6 Other controls

| RPC | Notes |
|---|---|
| `agents.respond {commandId, requestId, decision}` | Approvals, answers, plan review (Build / Build, ask first / Keep planning). The first answer wins; a later one gets `conflict` and every client's panel closes |
| `agents.configure {commandId, threadId, model?, effort?, permissionMode?}` | Live on a running runtime when supported. Otherwise stored and applied at the next acquire |
| `agents.compact`, `agents.revert`, `agents.fork {threadId, atItemId?}` | `fork` cuts after the turn of `atItemId`: Claude `resumeSessionAt` (that turn's last record), Codex `thread/fork` `lastTurnId` |
| `agents.release`, `agents.takeOver {arm: boolean}`, `agents.follow` | §8 |
| `agents.stopTask {threadId, itemId}` | Claude `stopTask` for a subagent or background Bash |

---

## 13. Persistence and recovery

**The UI doesn't own execution.** The Core runs agents whether or not any client is attached. That's true today and
stays true. Two additions:

- **Keep awake.** While any turn is running on a Mac, hold a power assertion (`caffeinate -i -w <corePid>` as a child,
  stopped when idle).
- **App quit.** If the Core is the app's child and turns are running, quitting asks: "2 agents are working. Keep them
  running in the background / Stop them and quit". "Keep" hands the Core to the `melon-service` LaunchAgent
  (`core/src/remote/service.ts`) when it's installed. Otherwise the choice isn't offered.

**Startup recovery** (`core/src/agents/recovery.ts`):

1. Projections are intact, because each command was one transaction.
2. Turns in `starting | running | waiting | interrupting` → `interrupted`, cause `core_restart`. A `divider` item is
   added: "Melon restarted while this was running. Nothing was re-run."
3. Effects still `pending` or `running`: if `process_bound` (`provider-turn.start/steer/interrupt/restart`,
   `request.respond`), mark them failed ("process lost"). Replay-safe
   ones (checkpoint capture, title generation, reconcile, import job, cleanup) run again.
4. Requests with `resumable = 0` → `expired`.
5. Queued turns stay queued but **don't auto-drain** after a crash. The queue strip says "Paused after a restart ·
   Resume queue".
6. Run the monitor and the tailer once for every linked thread, before accepting dispatches.

**Continuation policy (D8).** The interrupted turn shows **Continue**. It dispatches the prompt: "Continue where you left off. Your last turn was cut short, so a command or other action it started
may have finished or may still be running. Before you repeat one that changes state, confirm it did not take effect and
is not still running; if you cannot tell, say so instead of repeating it." It resumes with
`CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1` for Claude. Setting `agents.continueAfterRestart` (default **off**) makes it automatic, limited to a short chain of continuations within a loop window. Never automatic while a request was pending or the thread is now external. Planned updates already wait for zero busy turns (`environment/busy.json`, `recordBusy`), so continuation matters only
after crashes and forced restarts.

**Provider process dies under a live Core:** the turn is `failed` with the failure kind (auth, usage limit, crash, …) and
the existing FailureCard, plus Continue. If it dies while the runtime is idle, it silently becomes `idle`.

---

## 14. MCP server

### 14.1 Transport

- **On the Core:** an MCP server (`@modelcontextprotocol/sdk` server, Streamable HTTP semantics) mounted at `/mcp` on the
  **existing unix-socket HTTP handler** (`core/src/sync/server.ts`). No TCP port.
- **The `melon-mcp` stdio bridge:** a tiny Node script in the app bundle (`Melon.app/Contents/Resources/core/bin/melon-mcp`)
  and in remote runtimes (`~/.melon-core/current/bin/melon-mcp`). It speaks MCP stdio to the agent and forwards to the
  Core socket (`$MELON_SOCK` or the default path) with `Authorization: Bearer <token>`.
  - Claude Code: `claude mcp add melon -- "<bundle>/melon-mcp"`
  - Codex `config.toml`: `[mcp_servers.melon] command = "<bundle>/melon-mcp"`
  - Settings ▸ Agents ▸ **Connect Claude Code / Codex to Melon** shows the command, or writes the config after the user
    confirms.
- **Off by default per session.** A Melon session gets none of this unless the person turns on "Browser access (MCP)" in that session's ⋯ menu (`agents.setMelonMcp`, stored as `internal.melonMcp`; an idle provider process is closed so the next message restarts it with the server). `MELON_AGENTS_MCP=0` still disables it everywhere.
- **Melon's own Claude agents:** an in-process `createSdkMcpServer({name: "melon", tools})` passed in `mcpServers`, bound
  to the calling thread. No bridge, no token.
- **Melon's own Codex agents:** the stdio bridge with `MELON_MCP_TOKEN` set per provider session. It's revoked when the
  process exits.

### 14.2 Identity and capability gating

`capabilities.ts` gets a third kind of caller: `mcp:<clientId>` with an access level. It's resolved from the token
before dispatch, never from headers the client controls. MCP tool handlers call the orchestrator with that identity. The
socket is already user-only (0600). **Any process of the same user can reach it**, so a token gives identity and an
access level, not a security boundary against that user's own processes. The doc says so plainly; so does Settings.

### 14.3 Auth and access levels

- A token is 32 random bytes, stored hashed in `ag_mcp_clients`, shown once.
- An **external** client is created by the user in Settings ("Add MCP client": a label and an access level), or by the
  bridge's first-run pairing: the bridge asks the Core for a pairing, Melon shows a native sheet "Claude Code (Terminal,
  ~/proj) wants to manage Melon agents", the user picks an access level, and the token is written to `~/.melon/mcp/<client>.token`
  (0600) for the bridge to read.
- A **session** token exists per Melon-run Codex process, with access = that thread's permission mode.
- Levels: `read-only < approval-required < auto-accept-edits < auto < full-access`.
- Rules: a client can't launch or send to a thread whose permission mode is broader than its own access ("The target
  cannot run with broader modes than yours"). **Approvals can never be answered over MCP.** `pending_request` answers
  questions only. Launches record `parent_thread_id`. Launch depth is capped at 3, and launches at 10 per minute per
  client.

### 14.4 Tools

| Tool | Access | Does |
|---|---|---|
| `melon_space_list` | read-only | Spaces with their folders and providers |
| `melon_thread_list` | read-only | threads (Space filter, availability, phase, needs-you), paged |
| `melon_thread_read` | read-only | a paged transcript, at most 16 k characters per call, items summarized (work groups as one line unless expanded) |
| `melon_thread_launch` | ≥ approval-required | new thread in a Space: provider, model, prompt, permission ≤ caller |
| `melon_thread_send` | ≥ approval-required | `mode: auto | queue | steer | restart`, idempotent with `commandId` |
| `melon_thread_wait` | read-only | §12.5, ≤ 45 s, `timedOut` and a `next` hint |
| `melon_thread_interrupt` | ≥ approval-required | §12.4 |
| `melon_queue` | list/read: read-only; others ≥ approval-required | list / read / edit / cancel / reorder / promote_to_steer |
| `melon_pending_request` | list/read: read-only; respond ≥ approval-required | questions only, never approvals |
| `melon_thread_fork` | ≥ approval-required | fork, optionally at an item |
| `melon_thread_handoff` | ≥ approval-required | `status | release | take_over`. Lets a terminal agent take over a Melon thread properly: release in Melon, resume in the CLI |
| `melon_session_search` / `melon_session_import` | read-only / ≥ approval-required | the native session index (§9) |
| `melon_events` | read-only | poll milestones after a cursor, long-polling up to 45 s, for clients without notifications |

**Milestones**: `thread.turn_settled`, `thread.needs_input`, `thread.input_resolved`,
`thread.ownership_changed`, `thread.created`. They're sent as MCP `notifications/message` to clients that subscribed, and
are always available through `melon_events`.

---

## 15. Remote Spaces and Melon Mobile

- **Environment Spaces** (a Melon Server Core on the host): everything in this doc runs **on the host Core**: store,
  runtimes, monitor (it sees CLIs running on the host), tailer, index, and `melon-mcp` in the host runtime. The Mac pane
  and Melon Mobile are clients over the remote link with the same subscribe semantics. Command output and live frames are
  forwarded at the same coalescing. Snapshots are bounded, so a phone on a slow link gets a page, not a thread.
- **Plain-SSH Spaces** (no environment): adapters run over ssh (`remote-ssh.ts`). Detection is an ssh probe script every
  15 s while the thread is open: `ls ~/.claude/sessions/*.json` with `kill -0`, plus `fuser`/`lsof` on the Codex lock
  files if present. Availability gets `confidence: "heuristic"`. The tailer works from the mirror (`nativeRemote.ts`)
  with a byte range (`tail -c +<offset>`). The Codex writer-lock error is still the hard guard. The UI recommends adding
  the host as an environment for the full experience.
- **`spaceScope.ts`:** every new `agents.*` method has a `threadId` that maps to a Space and must be classified. List
  results are filtered (`agents.subscribeSpace`, `melon_*` lists). Space-restricted devices get **no** MCP and no
  `searchSessions scope:"all"`. That closes the gap noted in `native-session-import`.
- **Melon Mobile** (`ios/MelonKit/Sources/MelonKit/Agents/Agents.swift`, `ios/MelonMobile/Tools/Agent/*`): swap
  `agents.events` folding for `agents.subscribe` (snapshot, replay, live) and the shell stream. Render the new item types
  (command rows with an output sheet, subagent rows, todo progress, hooks, notices), the ownership banner and its actions
  (Follow, Queue for when it's free, Fork, Release, Take over), the queue strip with edit, reorder and cancel, a steer or
  queue choice on send, the Working row with phase hints, and the needs-you state. `commandId` makes the retries
  `MelonSession` already does safe. During the transition the Core still serves `agents.events` and `agent.event` from
  the legacy projection, so older app builds keep working.

---

## 16. UI plan (web pane)

`AgentsPane.tsx` is split into `apps/browser-chrome/src/panes/agents/`: `ThreadView.tsx`,
`timeline/*`, `composer/*`, `banners/*`, `state/threadClient.ts` (subscription, reducer, dedupe), `markdown/*`, and
`agentModel.ts` → `presentation.ts`. Every rule in `docs/TOOLS-DESIGN.md` applies: tokens only, `--accent` = Space color,
light theme, 13/12px text, `.mln-*` primitives, line icons from Melon's one set (**no lucide**), skeleton, empty and
error states, `nativeMenu.ts` for right-click.

### 16.1 Timeline (virtualized)

| Melon row | Shows |
|---|---|
| `UserMessageRow` | text, attachments, chips. Badge for origin `external`/`mcp`/`continuation`. Steer chips (sent → delivered / became next message) |
| `AssistantRow` | streamed markdown |
| `WorkingRow` | "Working for 1m 05s" plus the phase hint (Requesting / Compacting / Retrying 2/10 in 8 s / Waiting for you) |
| `ThinkingRow` | streaming summary, or "Thinking · ~1.2k tokens", timed from the previous action |
| `LiveWorkRow` | the current action in present tense ("Editing src/app.ts", "Running npm test · 12 s") and the last 4 lines of the latest thought |
| `WorkGroupRow` | the collapsed summary ("Ran 2 commands, edited 3 files, searched the web"), or Claude's `tool_use_summary` when present. Expands to steps. Stays expanded while live and folds when the turn settles (today's behavior, kept) |
| `CommandRow` + `CommandOutputPanel` | the command, live ANSI output (ANSI → spans, no xterm), exit code, duration, Stop for background tasks |
| `TodoRow` | "Tasks 2/5 · <current step>", expands to the checklist |
| `PlanCard` | plan markdown with today's `PlanReview` actions |
| `SubagentRow` + `SubagentBar` | each live subagent: type, summary, tokens, tool count, elapsed, Stop. The bar sits above the composer while any run |
| `HookRow` | hook name, event, outcome, output on expand |
| `DiffRow` | per-file stats. Expands to a unified or split diff. Revert (existing checkpoints) |
| `Divider` | compaction, external additions, restarts |
| `NoticeRow` | notices, typed failures (the existing `FailureCard`) |

### 16.2 Status, banners, meter

- **ThreadNow line** under the header: "Needs you: approve `npm install`",
  "2 background tasks running", "Running in Claude Code (Terminal) · busy 40 s".
- **Banner stack** above the composer,
  in priority order: ownership (with the D3 actions) › needs you › API retry › usage limit › Core link reconnecting ›
  paused queue › auth.
- **Read-only composer bar** while following an external session: Queue for when it's
  free (the text box stays usable and creates a gated turn), Fork now, Take over when it closes.
- **Context meter**: a ring in the composer footer. The popover shows the breakdown: Claude
  `getContextUsage()` categories, or Codex `thread/tokenUsage`. Compact action. Plan windows (existing `PlanMeter`).
- **Queue strip**: queued turns with gate labels (next / when Claude Code closes / parked),
  drag to reorder (`@dnd-kit` optional; arrow-key reorder required), edit in place, Steer now, Cancel.
- **Approvals and questions** move into the composer area with keyboard navigation. Today's `Approval` and `QuestionCard` are restyled.

### 16.3 Markdown rendering (D6)

Keep `marked` + `DOMPurify` + `highlight.js` (Melon's themes, `useHljs`) + lazy mermaid UMD (the ESM build breaks under
Vite). Strengthen it:

- **Block-split streaming:** `splitMarkdownBlocks` already exists (`agentModel.ts`). Each finished block is memoized by
  its text.
- **Interactive islands:** file links, code-block copy and "open in editor", and image lightbox are hydrated by delegated
  handlers on the sanitized HTML.
Revisit with a React 19 upgrade.

Adopt `@pierre/diffs` (peer `react ^18.3.1 || ^19`) to replace `DiffText`. `@pierre/trees` (same peers) is optional for
the Changes panel file tree.

### 16.4 Composer (D1)

`@tiptap/core`, `@tiptap/react`, `@tiptap/pm` and `@tiptap/starter-kit` 3.x (`@tiptap/react` 3 supports React 17, 18
and 19).

- `StarterKit.configure({ blockquote:false, bulletList:false, codeBlock:false, heading:false, horizontalRule:false,
  listItem:false, link:false, orderedList:false, underline:false, dropcursor:false, gapcursor:false, trailingNode:false,
  code:false, listKeymap:false, italic:false, bold:false, strike:false, paragraph:false, undoRedo:{newGroupDelay} })`
- `Paragraph.extend({selectable:false})`, undo grouping, text direction.
- Inline atom chips (`Node.create`): **Mention** (`@file`, `@folder`, `@file#L5-10`), **Skill/command** (`/cmd`, `$skill`),
  **Context reference** (editor selection, terminal selection, image). Model chips are
  left out: a Melon thread keeps its platform.
- Rich text (markdown typing rules, markers shown under the cursor): MarkdownSource, Bold, Italic, Strike, Code,
  CodeBlock (node view with a language picker, highlighting through highlight.js),
  Blockquote, Heading, HorizontalRule, bullet, ordered and task lists (`@tiptap/extension-list`, `-task-list`,
  `-task-item`) with list continuation.
- `serializeEditorDoc` → the **exact markdown string** sent to the provider. Port `composer-rich-text-doc.ts` and its
  round-trip tests.
- Keys: Enter sends; Shift+Enter is a newline or list continuation; while a turn runs, Enter = the follow-up setting
  (queue by default) and ⌘Enter = the other; ArrowUp at the start goes back through prompt history
  (`composerPromptHistory.ts`); Esc closes menus, then interrupts (keep today's Lightbox Esc capture); `/` opens the slash
  menu and `@` the mention menu (existing `mentionAt` logic).
- Paste: text ≥ **32 KiB** becomes a `pasted-text.txt` attachment. Input limit **120,000** characters. Images go through today's downscale-to-webp path.
They survive reloads and handoffs.

---

## 19. Edge cases

| # | Situation | Behavior |
|---|---|---|
| 1 | User sends on a thread whose Claude session is open in a terminal (idle) | `native_session_busy`. Banner "Open in Claude Code (Terminal)". The message becomes a queued turn with gate `external_free` if the user picks Queue; otherwise it stays in the composer |
| 2 | Same, but Claude Code is mid-turn there | `running_external`. Follow live shows its turns as they're written. Same choices |
| 3 | The external CLI exits with a queued turn waiting | Reconcile → acquire → dispatch. The divider shows what was added outside before Melon's message |
| 4 | Melon holds an idle Claude process and the user runs `claude --resume <id>` | Melon closes its process at once and becomes `open_external` (§7.5) |
| 5 | Same while a Melon turn runs | Conflict banner. Auto-release at settle. The tailer picks up the external writes |
| 6 | A Codex thread is loaded in the Codex app, which keeps it loaded for hours | `open_external` "Codex app (idle)". The user quits it or closes the thread there, or forks |
| 7 | External Codex fails to resume because Melon holds the thread | Melon's idle TTL (5 min) shortens the window. Release ends it at once. The thread menu shows "Melon has this open" |
| 8 | Claude session from a folder that no longer exists | `unavailable` (resume). Fork into the Space folder is offered (Claude reads history by id through the SDK) |
| 9 | The native file was deleted | `unavailable`. Melon's stored history stays readable. Fork is offered only when the provider can still load the session |
| 10 | A native file rewritten or truncated (compaction tools, manual edits) | Full re-parse with dedupe. Items that vanished are marked superseded, not deleted |
| 11 | `/rewind` in Claude Code after the import | Branch handling (§9.3) |
| 12 | Two Melon Spaces import the same session | The unique index → `conflict` "Already open in <Space>" (today's rule) |
| 13 | Two Melon Cores on one machine (dev build + app) | Each sees the other's processes as external ("another Melon"). Nothing special |
| 14 | Interrupt pressed before Claude even started | The turn ends `interrupted` with no provider call. The start effect is skipped |
| 15 | Interrupt never confirmed | After 10 s the process is closed and the turn `interrupted`. The next send resumes |
| 16 | A steer arrives just as the turn ends | `steer.unread` → head-of-queue turn, "Delivered as the next message" |
| 17 | The same command sent twice (iOS retry, double Enter) | The receipt returns the first result. No duplicate turn |
| 18 | Two clients answer the same approval | The first wins. The second gets `conflict` and its panel closes |
| 19 | The Core crashes mid-turn | `interrupted` + Continue (§13). Queue paused. Approvals expired |
| 20 | Provider signed out mid-session | Turn `failed` with the `signed_out` failure and its Sign-in action. The thread stays resumable |
| 21 | Usage limit reached with queued turns | Queue paused with "Resumes after <reset time>". Opt-in auto-resume at reset |
| 22 | A huge pasted prompt | ≥ 32 KiB → attachment. Over 120 k characters → blocked with a count |
| 23 | Thread closed (tab closed) while a turn runs | Keeps running (the Core owns it). Badge "finished while hidden" |
| 24 | Space deleted with running threads | Today's behavior: close runtimes. The threads are archived, not purged, for 30 days |
| 25 | MCP client asks to launch with `bypassPermissions` while its access is `auto` | `forbidden` "can't run with broader modes than yours" |
| 26 | MCP client tries to approve a tool | Impossible: approvals aren't exposed |
| 27 | A Melon agent uses MCP to message its own thread | Allowed only as `queue`. `steer` into its own active turn is refused (a loop) |
| 28 | Plain-SSH host where neither `lsof` nor `fuser` exists | Claude detection still works (sessions dir). Codex availability `heuristic` (rollout tail only). The writer-lock error is the guard |
| 29 | A session started in Melon, continued in the terminal, then reopened in Melon | It's linked already (native ref), so no import. The tailer adds the terminal turns. The thread resumes the same id |
| 30 | An older client on a newer Core | Served through the legacy `agents.events` / `agent.event` projection |
