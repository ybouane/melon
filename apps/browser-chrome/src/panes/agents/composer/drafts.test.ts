import { describe, expect, it } from "vitest";
import {
  PASTE_ATTACHMENT_BYTES,
  PromptHistory,
  clearDraft,
  draftKey,
  loadDraft,
  pasteBecomesAttachment,
  promptTooLong,
  pruneDrafts,
  saveDraft,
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
