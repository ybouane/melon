import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PASTE_ATTACHMENT_BYTES,
  PLAN_DAY,
  PromptHistory,
  clearDraft,
  draftKey,
  loadDraft,
  loadDraftAttachments,
  loadDraftState,
  pasteBecomesAttachment,
  promptTooLong,
  pruneDrafts,
  saveDraft,
  saveDraftAttachments,
  REPORT_ASK, takePlanRequest, takeReportRequest,
  type KV,
} from "./drafts.js";

function memKV(): KV & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
    key: (i) => [...map.keys()][i] ?? null,
    get length() {
      return map.size;
    },
  };
}

describe("paste and length limits", () => {
  it("32 KiB of pasted text (in UTF-8 bytes) becomes an attachment", () => {
    expect(pasteBecomesAttachment("a".repeat(PASTE_ATTACHMENT_BYTES - 1))).toBe(false);
    expect(pasteBecomesAttachment("a".repeat(PASTE_ATTACHMENT_BYTES))).toBe(true);
    // Multi-byte characters count as bytes, not characters.
    expect(pasteBecomesAttachment("é".repeat(PASTE_ATTACHMENT_BYTES / 2))).toBe(true);
  });
  it("prompts over 120k characters are refused", () => {
    expect(promptTooLong("a".repeat(120_000))).toBe(false);
    expect(promptTooLong("a".repeat(120_001))).toBe(true);
  });
});

describe("drafts", () => {
  it("persist per session, and an empty draft is removed", () => {
    const kv = memKV();
    const k = draftKey("run-1", "sp");
    expect(k).toBe("melon.agent.draft.run-1");
    expect(draftKey(null, "sp")).toBe("melon.agent.draft.new:sp");
    saveDraft(k, "- [ ] half typed", kv, 1000);
    expect(loadDraft(k, kv)).toBe("- [ ] half typed");
    saveDraft(k, "   ", kv, 2000);
    expect(kv.map.has(k)).toBe(false);
    saveDraft(k, "x", kv);
    clearDraft(k, kv);
    expect(loadDraft(k, kv)).toBe("");
  });
  it("keeps the newest 60 and none older than a month", () => {
    const kv = memKV();
    const now = 100 * 86_400_000;
    for (let i = 0; i < 70; i++) kv.setItem(`melon.agent.draft.r${i}`, JSON.stringify({ md: "x", at: now - i * 1000 }));
    kv.setItem("melon.agent.draft.old", JSON.stringify({ md: "x", at: now - 40 * 86_400_000 }));
    kv.setItem("other.key", "kept");
    pruneDrafts(kv, now);
    expect([...kv.map.keys()].filter((k) => k.startsWith("melon.agent.draft.")).length).toBe(60);
    expect(kv.map.has("melon.agent.draft.r0")).toBe(true);
    expect(kv.map.has("melon.agent.draft.r69")).toBe(false);
    expect(kv.map.has("melon.agent.draft.old")).toBe(false);
    expect(kv.map.get("other.key")).toBe("kept");
  });
});

describe("prompt history (ArrowUp / ArrowDown)", () => {
  it("walks back through prompts, then forward to what was being typed", () => {
    const h = new PromptHistory();
    h.set(["third", "second", "second", "first"]);
    expect(h.prev("draft")).toBe("third");
    expect(h.prev("ignored")).toBe("second");
    expect(h.prev("ignored")).toBe("first");
    expect(h.prev("ignored")).toBeNull();
    expect(h.next()).toBe("second");
    expect(h.next()).toBe("third");
    expect(h.next()).toBe("draft");
    expect(h.browsing).toBe(false);
    expect(h.next()).toBeNull();
  });
  it("a sent prompt goes on top and resets the walk", () => {
    const h = new PromptHistory();
    h.set(["a"]);
    h.prev("");
    h.push("b");
    expect(h.browsing).toBe(false);
    expect(h.prev("")).toBe("b");
  });
});

describe("thread drafts kept with their sync state", () => {
  it("every save keeps the rev and synced text it last had; a clear with nothing synced removes the record", () => {
    const kv = memKV();
    saveDraft("melon.agent.draft.t1", "hello", kv, 1, { rev: 3, synced: "hello" });
    saveDraft("melon.agent.draft.t1", "hello there", kv, 2);
    expect(loadDraftState("melon.agent.draft.t1", kv)).toEqual({ text: "hello there", rev: 3, synced: "hello" });
    // Emptied locally but the Core still has text: keep the record (the empty text is an unsynced edit).
    saveDraft("melon.agent.draft.t1", "", kv, 3);
    expect(loadDraftState("melon.agent.draft.t1", kv)).toEqual({ text: "", rev: 3, synced: "hello" });
    saveDraft("melon.agent.draft.t1", "", kv, 4, { rev: 4, synced: "" });
    expect(kv.map.has("melon.agent.draft.t1")).toBe(false);
  });
  it("attachments are kept beside the text and cleared with it", () => {
    const kv = memKV();
    saveDraftAttachments("melon.agent.draft.t2", [{ name: "a.png", dataUrl: "data:image/png;base64,AA" }], kv, 1);
    expect(loadDraftAttachments("melon.agent.draft.t2", kv)).toEqual([{ name: "a.png", dataUrl: "data:image/png;base64,AA" }]);
    clearDraft("melon.agent.draft.t2", kv);
    expect(loadDraftAttachments("melon.agent.draft.t2", kv)).toEqual([]);
  });
});

describe("Plan My Day", () => {
  const open = (search: string) => {
    let href = `http://127.0.0.1/${search}`;
    vi.stubGlobal("window", { get location() { return new URL(href); } });
    vi.stubGlobal("history", { state: null, replaceState: (_s: unknown, _t: string, u: string) => void (href = u) });
    return () => href;
  };
  afterEach(() => vi.unstubAllGlobals());

  it("writes its request into the new session once, under what was already typed", () => {
    const kv = memKV();
    const key = draftKey(null, "sp");
    saveDraft(key, "half a thought", kv);
    const href = open("?tool=agents&plan=day");
    takePlanRequest("sp", kv);
    expect(loadDraft(key, kv)).toBe(`half a thought\n\n${PLAN_DAY}`);
    expect(href()).not.toContain("plan");
    takePlanRequest("sp", kv); // a reload
    open("?tool=agents&plan=day");
    takePlanRequest("sp", kv); // asked again
    expect(loadDraft(key, kv)).toBe(`half a thought\n\n${PLAN_DAY}`);
  });
  it("takes no words from the address", () => {
    const kv = memKV();
    for (const q of ["?plan=rm%20-rf", "?plan=day&run=r1", "?prompt=hello"]) {
      open(q);
      takePlanRequest("sp", kv);
    }
    expect(kv.map.size).toBe(0);
  });
  it("puts a report the Core holds under what was typed, and only by its id", async () => {
    const kv = memKV();
    const key = draftKey(null, "sp");
    saveDraft(key, "half a thought", kv);
    const asked: string[] = [];
    const read = async (id: string) => (asked.push(id), { text: "<page-data>boom</page-data>" });
    const href = open("?tool=agents&plan=report&report=r7");
    expect(await takeReportRequest("sp", read, kv)).toBe(true);
    expect(loadDraft(key, kv)).toBe(`half a thought\n\n${REPORT_ASK}\n\n<page-data>boom</page-data>`);
    expect(href()).not.toContain("report");
    expect(await takeReportRequest("sp", read, kv)).toBe(false);
    expect(asked).toEqual(["r7"]);
  });
});
