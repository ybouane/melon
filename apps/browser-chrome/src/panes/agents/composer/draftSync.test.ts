import { describe, expect, it } from "vitest";
import { DraftSync, type RemoteDraft, type SaveResult } from "./draftSync.js";

/** The Core's draft rules (core/src/agents/drafts.ts), with its `agent.draft` fan-out to every device. */
class FakeCore {
  text = "";
  rev = 0;
  devices: Device[] = [];
  set(text: string, baseRev: number, deviceId: string): SaveResult {
    const ok = baseRev === this.rev || (baseRev === 0 && !this.text);
    if (!ok) return { conflict: true, current: { text: this.text, rev: this.rev, deviceId: "x" } };
    if (text === this.text) return { rev: this.rev };
    this.write(text, deviceId);
    return { rev: this.rev };
  }
  /** A prompt was sent: the draft is cleared. */
  clear(): void {
    if (this.text) this.write("", "core");
  }
  private write(text: string, deviceId: string): void {
    this.text = text;
    this.rev++;
    const ev: RemoteDraft = { text, rev: this.rev, deviceId };
    // Delivered after the RPC returns, as over the wire.
    queueMicrotask(() => this.devices.forEach((d) => d.sync.remote(ev)));
  }
}

/** One device's composer: its text, focus, and a manual clock for the debounce. */
class Device {
  shown = "";
  timers: Array<{ fn: () => void; at: number } | null> = [];
  now = 0;
  sync: DraftSync;
  constructor(
    readonly id: string,
    core: FakeCore,
  ) {
    this.sync = new DraftSync({
      save: async (text, baseRev) => core.set(text, baseRev, id),
      apply: (text) => {
        this.shown = text;
      },
      setTimer: (fn, ms) => this.timers.push({ fn, at: this.now + ms }) - 1,
      clearTimer: (h) => {
        this.timers[h as number] = null;
      },
    });
    core.devices.push(this);
  }
  type(text: string): void {
    this.shown = text;
    this.sync.edit(text);
  }
  focus(on = true): void {
    this.sync.setFocused(on);
  }
  /** Let time pass (fires due debounce timers) and settle the promises. */
  async wait(ms = 600): Promise<void> {
    this.now += ms;
    for (let i = 0; i < this.timers.length; i++) {
      const t = this.timers[i];
      if (t && t.at <= this.now) {
        this.timers[i] = null;
        t.fn();
      }
    }
    await settle();
  }
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe("DraftSync", () => {
  it("debounces saves (~500 ms) and syncs the text with its rev", async () => {
    const core = new FakeCore();
    const a = new Device("a", core);
    a.sync.init(null, null);
    a.focus();
    a.type("F");
    a.type("Fi");
    a.type("Fix");
    await a.wait(300);
    expect(core.rev).toBe(0); // still typing
    await a.wait(300);
    expect([core.text, core.rev]).toEqual(["Fix", 1]);
    expect(a.sync.rev).toBe(1);
    expect(a.sync.dirty).toBe(false);
  });

  it("never replaces the text while the composer is focused; takes it on blur when nothing local is unsynced", async () => {
    const core = new FakeCore();
    const a = new Device("a", core);
    const b = new Device("b", core);
    a.sync.init(null, null);
    b.sync.init(null, null);
    a.focus();
    a.type("hello");
    await a.wait();
    expect(b.shown).toBe("hello"); // b isn't focused and has nothing of its own
    // b focuses (no typing); a keeps writing: b's text is not touched while it is focused.
    b.focus();
    a.type("hello world");
    await a.wait();
    expect(b.shown).toBe("hello");
    expect(b.sync.pending?.text).toBe("hello world");
    b.focus(false);
    expect(b.shown).toBe("hello world");
    expect(b.sync.rev).toBe(core.rev);
  });

  it("unsynced local edits are kept: the save's CAS fails, nothing is overwritten, and blur re-bases", async () => {
    const core = new FakeCore();
    const a = new Device("a", core);
    const b = new Device("b", core);
    a.sync.init(null, null);
    b.sync.init(null, null);
    a.focus();
    a.type("plan A");
    await a.wait();
    expect(b.shown).toBe("plan A");
    // Both edit at once; b's save lands first.
    a.type("plan A, then tests");
    b.focus();
    b.type("plan B");
    await b.wait();
    expect(core.text).toBe("plan B");
    // a is focused with unsynced edits: the remote draft isn't applied, and a's save conflicts instead of clobbering.
    expect(a.shown).toBe("plan A, then tests");
    await a.wait();
    expect(core.text).toBe("plan B");
    expect(a.shown).toBe("plan A, then tests");
    expect(a.sync.pending?.text).toBe("plan B");
    // a leaves the field: its text is what the user wrote, so it re-bases onto plan B's rev and saves.
    a.focus(false);
    await a.wait(0);
    expect(core.text).toBe("plan A, then tests");
    // b is still focused, holding its own (synced) text: it isn't replaced under the user's fingers.
    expect(b.shown).toBe("plan B");
    b.focus(false);
    expect(b.shown).toBe("plan A, then tests");
  });

  it("a save whose base is stale (the event hasn't arrived) conflicts: nothing is written, the local text stays", async () => {
    const core = new FakeCore();
    const a = new Device("a", core);
    core.devices = []; // a hears nothing
    a.sync.init(null, null);
    a.focus();
    a.type("one");
    await a.wait();
    expect(core.rev).toBe(1);
    // Another device writes; a doesn't know.
    core.set("other device", 1, "b");
    a.type("one two");
    await a.wait();
    expect(core.text).toBe("other device");
    expect(a.shown).toBe("one two");
    expect(a.sync.pending).toEqual({ text: "other device", rev: 2, deviceId: "x" });
    // Still typing: no retry that would clobber.
    a.type("one two three");
    await a.wait();
    expect(core.text).toBe("other device");
    a.focus(false);
    await a.wait(0);
    expect(core.text).toBe("one two three");
  });

  it("a conflict whose current text equals the local text just adopts the rev", async () => {
    const core = new FakeCore();
    const a = new Device("a", core);
    a.sync.init(null, null);
    core.text = "same";
    core.rev = 7;
    a.focus();
    a.type("same");
    await a.wait();
    expect(a.sync.rev).toBe(7);
    expect(a.sync.pending).toBeNull();
    expect(a.sync.dirty).toBe(false);
  });

  it("send clears: no save for the sent text, the clear reaches the other device, a later edit starts fresh", async () => {
    const core = new FakeCore();
    const a = new Device("a", core);
    const b = new Device("b", core);
    a.sync.init(null, null);
    b.sync.init(null, null);
    a.focus();
    a.type("run the tests");
    await a.wait();
    expect(b.shown).toBe("run the tests");
    // a sends: the pending debounce is dropped, the Core clears the draft.
    a.type("run the tests now");
    a.sync.sent();
    a.shown = "";
    core.clear();
    await a.wait();
    expect(core.text).toBe("");
    expect(b.shown).toBe(""); // b had nothing unsynced
    expect(a.sync.rev).toBe(core.rev);
    a.type("next");
    await a.wait();
    expect([core.text, b.shown]).toEqual(["next", "next"]);
  });

  it("a clear from another device doesn't wipe text being typed; that text survives as the new draft", async () => {
    const core = new FakeCore();
    const a = new Device("a", core);
    const b = new Device("b", core);
    a.sync.init(null, null);
    b.sync.init(null, null);
    a.focus();
    a.type("draft");
    await a.wait();
    b.focus();
    b.type("draft, edited on b");
    // a sends the old text meanwhile.
    a.sync.sent();
    core.clear();
    await settle();
    expect(b.shown).toBe("draft, edited on b");
    await b.wait();
    expect(core.text).toBe(""); // b's stale save conflicted
    b.focus(false);
    await b.wait(0);
    expect(core.text).toBe("draft, edited on b");
  });

  it("reopening: local unsynced text wins over the Core; a synced local copy follows the Core (including a clear)", () => {
    const core = new FakeCore();
    const a = new Device("a", core);
    // Unsynced edits from before a reload.
    expect(a.sync.init({ text: "mine", rev: 2, synced: "old" }, { text: "theirs", rev: 3 })).toBe("mine");
    expect(a.sync.pending?.text).toBe("theirs");
    const b = new Device("b", core);
    expect(b.sync.init({ text: "old", rev: 2, synced: "old" }, { text: "theirs", rev: 3 })).toBe("theirs");
    const c = new Device("c", core);
    expect(c.sync.init({ text: "old", rev: 2, synced: "old" }, null)).toBe("");
    expect(c.sync.rev).toBe(0);
    const d = new Device("d", core);
    expect(d.sync.init({ text: "typed offline", rev: 2, synced: "old" }, null)).toBe("typed offline");
  });
});
