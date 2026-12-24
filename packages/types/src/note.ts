/**
 * Notes / knowledge. Markdown files on disk, Obsidian-compatible,
 * [[wikilinks]] + backlinks resolved by the Core. Files are the source of truth.
 */
import type { NoteId } from "./ids.js";

export interface Note {
  id: NoteId;
  /** Absolute path on disk (within an attached note folder). */
  path: string;
  title: string;
  /** Outgoing wikilink targets (note titles or paths). */
  links: string[];
  mtime: number;
}

export interface Backlink {
  /** The note that links TO the subject. */
  from: NoteId;
  fromTitle: string;
  /** The line of context around the link. */
  context: string;
}

export interface SearchHit {
  kind: "note" | "code" | "transcript";
  path: string;
  line: number;
  snippet: string;
  score: number;
}

// ── Notes v2 (docs/NOTES.md): a per-Space tree of folders and notes, each note a Yjs document. ─────────────────

/** A folder or a note in a Space's notes tree (docs/NOTES.md §1). */
export interface NoteNode {
  /** `n_<22 base62>`. */
  id: string;
  spaceId: string;
  /** A folder's id, or null at the root. */
  parentId: string | null;
  kind: "folder" | "note";
  title: string;
  /** One emoji, or null for the default glyph. */
  icon: string | null;
  /** Sibling order (ascending, then id). */
  order: number;
  /** The website the note is about (http or https): it's offered when that page is open. */
  url?: string;
  createdAt: number;
  updatedAt: number;
}

export interface NoteSearchHit {
  id: string;
  title: string;
  icon: string | null;
  /** Text around the first match in the note's Markdown (empty for a title-only match). */
  snippet: string;
}
