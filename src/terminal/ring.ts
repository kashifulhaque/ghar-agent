/** A fixed-size byte buffer that keeps the most recent bytes written to it. */
export class RingBuffer {
  private buf: Uint8Array;
  private start = 0;
  private len = 0;

  constructor(readonly capacity: number) {
    this.buf = new Uint8Array(capacity);
  }

  get size(): number {
    return this.len;
  }

  write(chunk: Uint8Array): void {
    const cap = this.capacity;
    if (chunk.length >= cap) {
      this.buf.set(chunk.subarray(chunk.length - cap));
      this.start = 0;
      this.len = cap;
      return;
    }
    const end = (this.start + this.len) % cap;
    const first = Math.min(chunk.length, cap - end);
    this.buf.set(chunk.subarray(0, first), end);
    if (first < chunk.length) this.buf.set(chunk.subarray(first), 0);
    const total = this.len + chunk.length;
    if (total > cap) {
      this.start = (this.start + (total - cap)) % cap;
      this.len = cap;
    } else {
      this.len = total;
    }
  }

  /** Returns a copy of the saved bytes, oldest first. It never starts in the middle of a UTF-8 character. */
  snapshot(): Uint8Array {
    const out = new Uint8Array(this.len);
    const first = Math.min(this.len, this.capacity - this.start);
    out.set(this.buf.subarray(this.start, this.start + first));
    out.set(this.buf.subarray(0, this.len - first), first);
    let skip = 0;
    // A full buffer may have cut a character. Drop up to three leftover continuation bytes.
    if (this.len === this.capacity) while (skip < 3 && skip < out.length && (out[skip]! & 0xc0) === 0x80) skip++;
    return skip ? out.subarray(skip) : out;
  }
}
