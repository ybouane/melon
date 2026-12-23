import { describe, expect, it } from "vitest";
import { BlobSink } from "./exportSink.js";

const bytes = (...n: number[]) => new Uint8Array(n);
const read = async (b: Blob) => [...new Uint8Array(await b.arrayBuffer())];

describe("the export's file, built block by block", () => {
  it("keeps appended bytes in order across blocks", async () => {
    const s = new BlobSink(4);
    s.write(bytes(1, 2, 3), 0);
    s.write(bytes(4, 5, 6, 7, 8, 9, 10, 11, 12, 13), 3);
    expect(await read(s.blob("video/mp4"))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
  });
  it("lets the header be filled in last, and leaves a gap as zeros", async () => {
    const s = new BlobSink(4);
    s.write(bytes(5, 6), 4);
    s.write(bytes(7), 9);
    s.write(bytes(9, 9), 1);
    expect(await read(s.blob("video/mp4"))).toEqual([0, 9, 9, 0, 5, 6, 0, 0, 0, 7]);
  });
  it("refuses to change a block already handed away", () => {
    const s = new BlobSink(4);
    s.write(bytes(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12), 0);
    expect(() => s.write(bytes(0), 5)).toThrow();
  });
});
