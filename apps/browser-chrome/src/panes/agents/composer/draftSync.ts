/**
 * A thread's composer draft, kept in step with the Core's shared draft (`agents.draft` / `agents.setDraft`, event
 * `agent.draft`) without ever clobbering what someone is typing.
 *
 * Rules:
 *  - Saves are debounced (500 ms) and compare-and-set on the rev this client last synced.
 *  - A remote draft is applied only when this composer is not focused AND its text is the text it last synced (no
 *    unsynced local edits). Otherwise the local text stays; the next save's CAS fails, so it doesn't overwrite the
 *    other device either.
 *  - On blur, a client holding local edits against a newer remote draft re-bases: it saves its text on the remote's
 *    rev (the user just finished writing it). A client without local edits takes the remote text then.
 *  - Sending clears: no save goes out for the sent text; the Core clears the draft and bumps its rev.
 *
 * Pure (timers and the RPC are injected) so the rules are unit-tested.
 */

export interface RemoteDraft {
  text: string;
  rev: number;
  deviceId?: string;
}

export type SaveResult = { rev: number } | { conflict: true; current: RemoteDraft | null };

export interface DraftSyncDeps {
  /** `agents.setDraft`. A throw (offline) leaves the edit pending until the next change, blur or retry. */
  save(text: string, baseRev: number): Promise<SaveResult>;
  /** Replace the composer's text (only called when the rules allow it). */
  apply(text: string): void;
  /** What was synced changed (persist it locally beside the text). */
  onSynced?(state: { text: string; rev: number }): void;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(h: unknown): void;
  debounceMs?: number;
}

export class DraftSync {
  /** The rev this client's text is based on. */
  rev = 0;
  /** The text the Core had at `rev`, as far as this client knows. */
  synced = "";
  /** The composer's text now. */
  local = "";
  focused = false;
  /** A remote draft newer than `rev` that wasn't applied (local edits, or focused). */
  pending: RemoteDraft | null = null;
  private timer: unknown = null;
  private inflight: Promise<void> | null = null;
  private disposed = false;

  constructor(private d: DraftSyncDeps) {}

  private get debounce(): number {
    return this.d.debounceMs ?? 500;
  }
  private set(fn: () => void, ms: number): unknown {
    return (this.d.setTimer ?? ((f, t) => setTimeout(f, t)))(fn, ms);
  }
  private clear(h: unknown): void {
    (this.d.clearTimer ?? ((x) => clearTimeout(x as ReturnType<typeof setTimeout>)))(h);
  }

  /** Unsynced local edits. */
  get dirty(): boolean {
    return this.local !== this.synced;
  }

  /**
   * Start from what this device kept (its text, and the rev/text it had synced) and the Core's draft. Returns the text
   * the composer should show.
   */
  init(local: { text: string; rev?: number; synced?: string } | null, remote: RemoteDraft | null): string {
    this.local = local?.text ?? "";
    this.rev = local?.rev ?? 0;
    this.synced = local?.synced ?? "";
    if (remote) this.remote(remote);
    else {
      // The Core has no draft text: what this device had synced was sent or cleared elsewhere (unsynced edits stay).
      if (!this.dirty) this.local = "";
      // "No draft seen" is base rev 0, which the Core accepts while there is no draft text.
      this.rev = 0;
      this.synced = "";
    }
    if (this.dirty) this.schedule();
    return this.local;
  }

  /** The user changed the text. */
  edit(text: string): void {
    if (text === this.local) return;
    this.local = text;
    this.schedule();
  }

  setFocused(focused: boolean): void {
    if (this.focused === focused) return;
    this.focused = focused;
    if (focused) return;
    // Blur: take a waiting remote draft if nothing here is unsynced; otherwise re-base onto it and save.
    const p = this.pending;
    if (p) {
      if (!this.dirty) {
        this.adopt(p, true);
        return;
      }
      if (p.text === this.local) {
        this.adopt(p, false);
        return;
      }
      this.rev = p.rev;
      this.synced = p.text;
      this.pending = null;
    }
    this.flush();
  }

  /** An `agent.draft` event (or the draft a snapshot carried). `text: ""` = cleared. */
  remote(r: RemoteDraft | null): void {
    if (!r || r.rev <= this.rev) return;
    if (r.text === this.local) {
      this.adopt(r, false);
      return;
    }
    if (!this.focused && !this.dirty) {
      this.adopt(r, true);
      return;
    }
    this.pending = r;
  }

  /** The text was sent: nothing more to save for it (the Core clears the draft). */
  sent(): void {
    if (this.timer) this.clear(this.timer);
    this.timer = null;
    this.local = "";
    this.synced = "";
    this.pending = null;
    this.d.onSynced?.({ text: "", rev: this.rev });
  }

  /** Save now (blur, the tab going to the background). */
  flush(): void {
    if (this.timer) this.clear(this.timer);
    this.timer = null;
    void this.saveNow();
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) this.clear(this.timer);
    this.timer = null;
  }

  private adopt(r: RemoteDraft, applyText: boolean): void {
    this.rev = r.rev;
    this.synced = r.text;
    this.pending = null;
    if (applyText && this.local !== r.text) {
      this.local = r.text;
      this.d.apply(r.text);
    }
    this.d.onSynced?.({ text: r.text, rev: r.rev });
  }

  private schedule(): void {
    if (this.disposed) return;
    if (this.timer) this.clear(this.timer);
    this.timer = this.set(() => {
      this.timer = null;
      void this.saveNow();
    }, this.debounce);
  }

  private async saveNow(): Promise<void> {
    if (this.disposed) return;
    if (this.inflight) {
      await this.inflight;
      if (this.disposed) return;
    }
    if (!this.dirty) return;
    // A save that would fail its CAS anyway (a newer remote is waiting): keep the text here until blur re-bases it.
    if (this.pending) return;
    const text = this.local;
    const base = this.rev;
    const run = (async () => {
      let r: SaveResult;
      try {
        r = await this.d.save(text, base);
      } catch {
        return; // offline: the next change, blur or reopen tries again
      }
      if (this.disposed) return;
      if ("conflict" in r) {
        // Someone else changed it: never overwrite. Keep the local text; re-base on blur or send.
        const cur = r.current ?? { text: "", rev: 0 };
        if (cur.text === this.local) this.adopt(cur, false);
        else if (cur.rev > this.rev) this.pending = cur;
        return;
      }
      if (this.rev !== base) return; // a remote draft was adopted meanwhile
      this.rev = r.rev;
      this.synced = text;
      this.d.onSynced?.({ text, rev: r.rev });
    })();
    this.inflight = run;
    try {
      await run;
    } finally {
      if (this.inflight === run) this.inflight = null;
    }
    // Typed more while it was saving.
    if (!this.disposed && this.dirty && !this.pending && !this.timer) this.schedule();
  }
}
