# Notes (v2): Notion-like, per Space, end-to-end encrypted, collaborative

Notes are rich documents (Markdown in and out) organised in a folder tree per Space. They are edited with Milkdown
(Crepe), stored as Yjs CRDT documents, and synced through Melon Cloud as end-to-end encrypted records, so several
devices (Macs and phones) can edit the same note at once and every edit merges. This replaces the file-based notes tool
(v1, `.md` files in the Space folder); v1 files can be imported.

Contract for: Core `notes` module (§4), the web tool and the shared editor (§5), the Mac shell (§6),
Melon Mobile (§7).

## 1. Data model

A Space has a tree of **nodes**. A node is a `folder` (holds nodes) or a `note` (holds a document; no children).
Roots have `parentId: null`. Siblings sort by `order` (a float; insert between two siblings at the midpoint), then id.

```jsonc
Node = {
  "id": "n_<22 base62>",        // random, never reused
  "spaceId": "<Space id>",
  "parentId": "n_…" | null,     // a folder's id, or null (root)
  "kind": "folder" | "note",
  "title": "Plan",              // shown in the tree and as the page title (not part of the document); "" = untitled (clients show "Untitled" as a placeholder)
  "icon": "📝" | null,          // one emoji (grapheme cluster), or null for the default glyph
  "order": 1.5,
  "url": "https://example.com/page",  // optional: the website the note is about (notes only; http or https)
  "createdAt": 1732400000000,   // ms
  "updatedAt": 1732400000000
}
```

A note's **document** is a Yjs `Y.Doc` whose content is the `Y.XmlFragment` named `"prosemirror"` (y-prosemirror's
default, what `@milkdown/plugin-collab` binds). The doc is the source of truth; Markdown is derived from it by the
editor (Milkdown's serializer) and cached by hosts for search, previews and export.

Tree rules every client applies when it builds the tree: a node whose parent is missing, deleted, not a folder, or in
another Space shows at the root; a parent chain that loops is cut at the first repeated node (that node shows at the
root). Nothing is rewritten because of this; the next move by a person fixes it for everyone.

## 2. Records (synced as encrypted records)

Two collections, both **opt-in** (§3):

* `notes/<nodeId>`: the Node, last writer wins by `hlc` like every record. Deleting a node = a tombstone (`data: null`).
  Deleting a folder tombstones every descendant too (the deleting device does it, one record each), and every
  `noteops` record of each deleted note.
* `noteops/<opId>`: append-only pieces of a note's document. Never rewritten; only tombstoned once merged into a
  snapshot. `data`:

```jsonc
{ "noteId": "n_…", "spaceId": "…",
  "kind": "update",                         // one Yjs update (Y.encodeStateAsUpdate diff / an editor transaction batch)
  "y": "<base64 of the update bytes>" }

{ "noteId": "n_…", "spaceId": "…",
  "kind": "snapshot", "gen": "g_<16 base62>",  // one snapshot generation, split in parts
  "part": 0, "parts": 3,                       // part index, part count
  "y": "<base64 of this part's bytes>" }       // parts concatenated in order = one Yjs update (the full state)
```

Op ids: `u_<22 base62>` for updates, `s_<gen>_<part>` for snapshot parts. **Size**: a record's `data` must stay under
64 KB once sealed; keep `y` ≤ 36,000 base64 chars per record. An update bigger than that is pushed as a
snapshot generation of its own (parts), which is just as valid: any set of Yjs updates applies in any order, repeatedly.

**Applying**: an `update` record is applied as soon as it is read. A snapshot generation is applied once all its
`parts` are present (buffer parts until then). Tombstones of `noteops` mean "already merged elsewhere": drop the stored
piece, never undo anything in the doc.

**Compaction** (any device that has the note's full state, typically while it is open): when a note has more than 40
live `noteops` records or more than 200 KB of them, the device
1. encodes `Y.encodeStateAsUpdate(doc)` (it includes every op the device applied), pushes it as a new snapshot
   generation, and waits until every part is accepted;
2. then tombstones exactly the `noteops` records it had applied before step 1 (updates and older snapshot parts).
Two devices compacting at once is fine: both snapshots stay until a later compaction merges them.

**Encryption**: notes records are sealed exactly like other records (docs/SYNC-E2E.md §2: `{v:2, e, n, c}`,
ChaCha20-Poly1305, the same padding and AAD `"melon-rec/1\n" ‖ collection ‖ "\n" ‖ recordId ‖ "\n" ‖ e`) but with the
**notes key** `NK[e] = HKDF(AK[e], "notes", 32)` instead of `RK[e]`. Hosts that edit notes are given NK only (never
the keyring), as the Core is given lease and access keys. To the sync service they are opaque data.

**Scope**: a device uploads notes of Spaces it syncs (per-Space opt-in, docs/MELON-MOBILE.md). Pulled notes of a Space
the device doesn't have are kept (they appear if the Space does).

## 3. Opt-in collections

`notes` and `noteops` are returned to a client only when it asks for them: desktop builds up to 0.9.2 keep records of
collections they don't know and later read them as deleted (they would tombstone every note).

## 4. Core `notes` module (Mac app Core; the notes tool always talks to the local app Core, whatever the Space's location)

Storage: `node:sqlite` at `<MELON_HOME>/notes.db` (tables for nodes with their `hlc` + pending flag, ops with their
bytes + pushed/applied state, a Markdown cache per note, the sync cursor). Yjs (`yjs`) runs in the Core to merge
updates, serve state and compact; it needs no ProseMirror.

RPCs (capabilities: the `notes` tool origin may call `notes.*`):

| Method | Params → Result |
|---|---|
| `notes.tree` | `{spaceId}` → `{nodes: Node[]}` (live nodes of the Space, any order) |
| `notes.create` | `{spaceId, parentId, kind, title?, icon?, url?, afterId?, markdown?}` → `{node}`; `markdown` seeds a new note (§5 import) |
| `notes.updateNode` | `{id, title?, icon?, url?, parentId?, order?}` (`url: null` takes the website off) → `{node}` |
| `notes.forUrl` | `{spaceId, url}` → `{nodes}`: the notes about that page, then those linked to its site's front page |
| `notes.remove` | `{id}` → `{}` (folder: with its descendants) |
| `notes.open` | `{id}` → `{state: b64, seed?: string}`: the full doc state; `seed` = pending import Markdown for an empty doc |
| `notes.push` | `{id, update: b64, markdown?: string, clientId: string}` → `{}`: apply + persist + queue for the cloud + broadcast |
| `notes.close` | `{id, clientId}` → `{}` |
| `notes.markdown` | `{id}` → `{markdown}` (cached) |
| `notes.search` | `{spaceId, q}` → `{hits: [{id, title, icon, snippet}]}` (title + cached Markdown) |

Events (the Core event bus, to every connected client; clients filter): `notes.changed {spaceId}` when the tree of a
Space changed (local or pulled), `notes.update {id, update: b64, clientId}` for every update applied to a note (local
pushes carry the pushing `clientId`, pulled ones `"cloud"`), so other open editors apply it.

Sync (in the Core, not the shell): the shell hands the Core, with the account session, `notesKeys:
{"<epoch>": b64u(NK[epoch]), …}` (every epoch it holds) and `notesSpaces: [spaceId…]` (Spaces this Mac syncs). The Core
then keeps its own pull cursor over the notes collections only, pushes its queued records (hybrid logical clock, its own
counter, the session's device id), listens for live changes and also pulls every 60 s. Push latency target: an edit is
pushed within ~300 ms (debounce 250 ms, batch). Signed out, locked or no NK: notes work locally and queue.

## 5. The web tool and the shared editor

`melon://notes/?spaceId=…[&note=<id>]`. Left: the Space's tree (icons + titles, folders expand/collapse, drag to move,
context menu: New Note, New Folder, Rename, Change Icon, Delete, Copy as Markdown, Export…, Import Markdown…); a search
field filters by title and content. Right: the note as a page: a large icon (click: emoji picker) and title (editable
in place, Notion-like) above the Milkdown Crepe editor (slash menu, block handles, toolbar, tables, task lists, code
blocks with highlighting, links). Empty Space: an empty state with New Note.

### 5.1 Blocks

Melon's "/" menu (`notes/slash.ts`, replacing Crepe's) turns the current block into: Text, Heading 1–3, To-do list,
Bulleted list, Numbered list, Toggle list, Quote, Callout, Divider, Code, Table, Image. It opens on `/` at the start
of a line or after a space (also inside lists) and from the block handle's +, filters by name and synonyms ("todo",
"check", "collapse", "warn"…), ↑/↓ + Return/Tab, Escape closes. Markdown shortcuts: `[] ` / `[ ] ` / `[x] ` (to-do),
`- ` `* ` `1. `, `# `…`### `, `> `, `---`, ` ``` ` + Return or space (code). Tab / Shift-Tab nest list items.

**Compatibility rule (synced documents):** y-prosemirror deletes a Yjs element whose node type the opening editor's
schema doesn't know, so a new block must never be a new node type: older Macs and older Melon Mobile pages would
delete it for everyone. New blocks are optional attributes (null by default) on existing nodes; an editor without
them shows the plain node and keeps the content (`notes/blocks.ts`):

| Block | Document | Older editors show | Markdown |
|---|---|---|---|
| To-do | `list_item` `checked: bool` (GFM) | the same to-do | `- [ ] …` |
| Toggle | bullet `list_item` `toggle: "open"\|"closed"`; first paragraph = summary | a bullet with nested blocks | a bullet |
| Callout | `blockquote` `callout: "note"\|"tip"\|"important"\|"warning"\|"caution"` | a quote | GitHub alert `> [!NOTE]` (read back on import) |

An older editor that edits such a block drops its attribute (the block becomes the plain node, text intact).

The editor is host-agnostic (`NoteHost`): `open(id) → {state, seed?}`, `push(update, markdown?)`, `onRemote(cb)`.
The Mac host is the Core (RPC + events). Melon Mobile embeds the same editor as a standalone page (§7.2).

## 6. Mac shell

Hands `notesKeys` + `notesSpaces` to the Core with the cloud session (re-sent when the keyring or the synced Spaces
change). Notes opens from the tool menus as before.

## 7. Melon Mobile

### 7.1 Sync and storage (MelonKit)
`NotesSync`: its own cursor and state (`include=notes,noteops`), NK from the keyring (MelonVault), store in the app
container (nodes + ops per note + Markdown cache), pushes queued records, pulls on the live `changed` signal, on
foreground and every 60 s while notes are open. iOS doesn't run Yjs natively: it stores op bytes as received and hands
them to the editor page, which merges them; compaction is asked of the open editor (`snapshot`).

### 7.2 Editor page bridge
The bundled page (`ios/MelonMobile/Notes/Editor/index.html`, built from `apps/browser-chrome` entry `notes-editor`)
speaks over `window.webkit.messageHandlers.notes.postMessage(msg)` (page → app) and `window.melonNotes.<fn>(…)` (app →
page):

| Direction | Message |
|---|---|
| page → app | `{type:"ready"}` once loaded |
| app → page | `melonNotes.load({noteId, updates: [b64…], seed?: string, editable: true, theme: "light"|"dark", accent?: "#rrggbb"})` |
| page → app | `{type:"update", noteId, update: b64}` for each local change (batched ≤ 250 ms) |
| page → app | `{type:"markdown", noteId, markdown}` after changes (debounced 1 s) |
| app → page | `melonNotes.remote([b64…])` updates pulled from the cloud |
| app → page | `melonNotes.snapshot()` → page answers `{type:"snapshot", noteId, state: b64}` |
| page → app | `{type:"openLink", url}` (the app opens it in a tab) |
| page → app | `{type:"height"…}` not needed: the page scrolls itself |

### 7.3 UI
Per synced Space, Notes sits with the Space's tools: a tree list (disclosure for folders, swipe to delete, long-press
menu: Rename, Change Icon, Move, Delete; + to add a note or a folder), a note screen with the icon and title header and
the editor page under it. Works offline; sync catches up.
