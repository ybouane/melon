import { afterEach, describe, expect, it, vi } from "vitest";
import { MelonClient } from "@melon/client";

describe("MelonClient.sendStream", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps order and sends what waited behind a request together", async () => {
    const sent: { streamId: string; data: string }[] = [];
    let release = () => {};
    vi.stubGlobal("fetch", (_url: string, init: { body: string }) => {
      sent.push(JSON.parse(init.body));
      return new Promise<void>((r) => (release = r));
    });
    const client = new MelonClient({ url: "http://core.test" });
    const tick = () => new Promise((r) => setTimeout(r));
    client.sendStream("a", "l");
    await tick();
    for (const key of "s -l") client.sendStream("a", key);
    client.sendStream("b", "x");
    client.sendStream("a", "\r");
    for (let i = 0; i < 4; i++) {
      release();
      await tick();
    }
    expect(sent).toEqual([
      { streamId: "a", data: "l" },
      { streamId: "a", data: "s -l" },
      { streamId: "b", data: "x" },
      { streamId: "a", data: "\r" },
    ]);
  });

  it("doesn't join more than a request should carry", async () => {
    const sizes: number[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => void sizes.push(JSON.parse(init.body).data.length));
    const client = new MelonClient({ url: "http://core.test" });
    for (let i = 0; i < 3; i++) client.sendStream("a", "x".repeat(40_000));
    await new Promise((r) => setTimeout(r, 10));
    expect(sizes).toEqual([40_000, 40_000, 40_000]);
  });
});
