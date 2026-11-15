/**
 * Terminal domain (PLAN.md §9.2). xterm.js in the web app ↔ node-pty in the Core.
 * Persistent sessions survive window close (Core-owned resource).
 */
import type { TerminalId } from "./ids.js";

export interface TerminalSession {
  id: TerminalId;
  /** Working directory — defaults to the Space's folder. */
  cwd: string;
  shell: string;
  cols: number;
  rows: number;
  title: string;
  alive: boolean;
  createdAt: number;
  /** The stable session id a tab attaches by (`pty.create {sid}`), when it was given one. */
  sid?: string;
}

export interface TerminalSize {
  cols: number;
  rows: number;
}
