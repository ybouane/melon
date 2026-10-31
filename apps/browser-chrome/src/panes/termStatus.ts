/** Maps a Core `pty.status` event to the small non-blocking badge text shown over the terminal (null = hide). */
export interface PtyStatusLike {
  state: "connecting" | "reconnecting" | "connected" | "failed";
  attempt: number;
  maxAttempts: number;
  error?: { message: string };
}

export function statusLabel(s: PtyStatusLike | null): { text: string; tone: "info" | "error" } | null {
  if (!s) return null;
  switch (s.state) {
    case "reconnecting":
      return { text: `Reconnecting… (${s.attempt}/${s.maxAttempts})`, tone: "info" };
    case "failed":
      return { text: "Connection lost — press ⏎ to retry", tone: "error" };
    default:
      return null; // connecting (first attempt) / connected: nothing to show
  }
}

/** Does this event belong to the terminal with this id / stable sid? */
export function statusMatches(p: { id: string; sid?: string }, termId: string | null, sid?: string): boolean {
  return (termId != null && p.id === termId) || (!!sid && p.sid === sid);
}
