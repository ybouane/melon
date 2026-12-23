/**
 * Where an export's bytes go. A long recording makes a file of a gigabyte and more: held in one buffer (and copied when
 * it grows and when it ends) that is several gigabytes of memory, which a laptop answers by swapping. Here the file is
 * filled block by block and every finished block is handed to Blob storage, which the browser may keep on disk.
 */
const BLOCK = 8 * 1024 * 1024;

export class BlobSink {
  /** The first block stays writable to the end: the file's header there is filled in last. */
  private head = new Uint8Array(0);
  private sealed: Blob[] = [];
  private tail: Uint8Array<ArrayBuffer> | null = null;
  private length = 0;

  constructor(private readonly block = BLOCK) {}

  /** Bytes at `position`: appended, or written back into the first block or the one being filled. */
  write(data: Uint8Array, position: number): void {
    let done = 0;
    while (done < data.length) {
      const at = position + done;
      const index = Math.floor(at / this.block);
      const from = at - index * this.block;
      const n = Math.min(this.block - from, data.length - done);
      this.blockAt(index).set(data.subarray(done, done + n), from);
      done += n;
    }
    this.length = Math.max(this.length, position + data.length);
  }

  private blockAt(index: number): Uint8Array {
    if (index === 0) {
      if (!this.head.length) this.head = new Uint8Array(this.block);
      return this.head;
    }
    // Blocks 1… : `sealed` holds 1…n, the tail is n+1.
    const open = this.sealed.length + 1;
    if (index < open) throw new Error("export wrote into a finished part of the file");
    while (this.sealed.length + 1 < index) {
      this.sealed.push(new Blob([this.tail ?? new Uint8Array(this.block)]));
      this.tail = null;
    }
    return (this.tail ??= new Uint8Array(this.block));
  }

  blob(type: string): Blob {
    const tailStart = (this.sealed.length + 1) * this.block;
    const parts: BlobPart[] = [this.head.subarray(0, Math.min(this.block, this.length))];
    parts.push(...this.sealed);
    if (this.tail && this.length > tailStart) parts.push(this.tail.subarray(0, this.length - tailStart));
    return new Blob(parts, { type });
  }
}
