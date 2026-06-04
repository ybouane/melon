/**
 * Notes / knowledge (PLAN.md §9.5). Markdown files on disk, Obsidian-compatible,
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
