import type { ExecResult } from "./ports";

/** What is kept of a command's stdout, and of its stderr, unless the caller asks for more (`maxOutput`). */
export const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

/**
 * `maxOutput` for a caller that reads all of the output: a diff that is scanned, a list of files.
 * Still a limit: a run shares its worker's memory with every other run on it.
 */
export const WHOLE_OUTPUT_BYTES = 64 * 1024 * 1024;

/** The last `max` bytes of what a command prints, however much that is. */
export class OutputTail {
  private buf = Buffer.alloc(0);
  private length = 0;
  private dropped = false;

  constructor(private max: number = MAX_OUTPUT_BYTES) {}

  /** There was more than `max` bytes: the beginning is gone. */
  get truncated(): boolean {
    return this.dropped || this.length > this.max;
  }

  push(chunk: Uint8Array) {
    const part = chunk.subarray(-this.max);
    if (part.length < chunk.length) {
      // This chunk alone is too much: nothing from before it stays.
      this.length = 0;
      this.dropped = true;
    }
    if (this.length + part.length > this.buf.length) this.makeRoom(part.length);
    this.buf.set(part, this.length);
    this.length += part.length;
  }

  bytes(): Buffer {
    return this.buf.subarray(Math.max(0, this.length - this.max), this.length);
  }

  text(): string {
    const kept = this.bytes();
    let from = 0;
    // The cut can fall inside a character: leave out the rest of it.
    if (this.truncated) while (from < 3 && (kept[from]! & 0xc0) === 0x80) from++;
    return kept.toString("utf8", from);
  }

  /** Grows up to twice `max`, and then drops the beginning: one copy for every `max` bytes that arrive. */
  private makeRoom(more: number) {
    const needed = this.length + more;
    if (needed <= 2 * this.max) {
      const grown = Buffer.allocUnsafe(Math.min(2 * this.max, Math.max(1024, 2 * this.buf.length, needed)));
      this.buf.copy(grown, 0, 0, this.length);
      this.buf = grown;
      return;
    }
    const keep = this.max - more;
    this.buf.copyWithin(0, this.length - keep, this.length);
    this.length = keep;
    this.dropped = true;
  }
}

/** The result of a command whose output went into two `OutputTail`s. */
export const execResult = (exitCode: number, stdout: OutputTail, stderr: OutputTail): ExecResult => ({
  exitCode,
  stdout: stdout.text(),
  stderr: stderr.text(),
  ...(stdout.truncated ? { truncated: true } : {}),
});
