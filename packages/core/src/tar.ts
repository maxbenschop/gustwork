/**
 * A streaming reader for the (ustar/pax/GNU) tar archives code hosts serve as
 * repository tarballs. Files bigger than `maxFileBytes` are skipped without
 * being held in memory.
 */
export interface TarEntry {
  path: string;
  size: number;
  /** Undefined when the file was skipped for its size. */
  bytes?: Uint8Array;
}

const BLOCK = 512;

export async function* readTar(chunks: AsyncIterable<Uint8Array>, opts: { maxFileBytes: number }): AsyncGenerator<TarEntry> {
  let buf = Buffer.alloc(0);
  const it = chunks[Symbol.asyncIterator]();
  let done = false;

  /** Makes sure `n` bytes are buffered. False at the end of the stream. */
  const fill = async (n: number): Promise<boolean> => {
    while (buf.length < n && !done) {
      const r = await it.next();
      if (r.done) done = true;
      else buf = buf.length ? Buffer.concat([buf, Buffer.from(r.value)]) : Buffer.from(r.value);
    }
    return buf.length >= n;
  };
  /** Drops `n` bytes, reading through the stream as needed without keeping them. */
  const skip = async (n: number) => {
    while (n > 0) {
      if (!buf.length) {
        if (done) return;
        const r = await it.next();
        if (r.done) {
          done = true;
          return;
        }
        buf = Buffer.from(r.value);
      }
      const k = Math.min(n, buf.length);
      buf = buf.subarray(k);
      n -= k;
    }
  };
  const padded = (size: number) => Math.ceil(size / BLOCK) * BLOCK;

  let longName: string | undefined;
  let paxPath: string | undefined;
  try {
    for (;;) {
      if (!(await fill(BLOCK))) return;
      const header = buf.subarray(0, BLOCK);
      buf = buf.subarray(BLOCK);
      if (header.every((b) => b === 0)) return; // end of archive
      const size = parseSize(header.subarray(124, 136));
      const type = String.fromCharCode(header[156]!);
      const name = cstr(header.subarray(0, 100));
      const prefix = header.subarray(257, 262).toString("latin1") === "ustar" ? cstr(header.subarray(345, 500)) : "";

      if (type === "L" || type === "x" || type === "g") {
        // Metadata entries are small; read them whole.
        if (!(await fill(padded(size)))) return;
        const data = buf.subarray(0, size);
        buf = buf.subarray(padded(size));
        if (type === "L") longName = cstr(data);
        // Global ("g") headers only carry GitHub's commit id ("comment"); nothing to keep.
        if (type === "x") paxPath = paxRecords(data).path;
        continue;
      }

      const path = longName ?? paxPath ?? (prefix ? `${prefix}/${name}` : name);
      longName = paxPath = undefined;
      const file = type === "0" || type === "\0" || type === "7";
      if (!file || size > opts.maxFileBytes) {
        await skip(padded(size));
        if (file) yield { path, size };
        continue;
      }
      if (!(await fill(padded(size)))) return;
      const bytes = new Uint8Array(buf.subarray(0, size));
      buf = buf.subarray(padded(size));
      yield { path, size, bytes };
    }
  } finally {
    await it.return?.();
  }
}

function cstr(b: Uint8Array): string {
  const end = b.indexOf(0);
  return Buffer.from(end === -1 ? b : b.subarray(0, end)).toString("utf8");
}

/** Octal, or GNU base-256 for sizes over 8 GB. */
function parseSize(b: Uint8Array): number {
  if (b[0]! & 0x80) {
    let n = 0;
    for (let i = 1; i < b.length; i++) n = n * 256 + b[i]!;
    return n;
  }
  const s = cstr(b).trim();
  return s ? parseInt(s, 8) : 0;
}

/** "<len> key=value\n" records; `len` counts bytes, the record included. */
function paxRecords(data: Uint8Array): Record<string, string> {
  const out: Record<string, string> = {};
  const b = Buffer.from(data);
  let i = 0;
  while (i < b.length) {
    const space = b.indexOf(0x20, i);
    if (space === -1) break;
    const len = Number(b.subarray(i, space).toString("latin1"));
    if (!Number.isInteger(len) || len <= 0 || i + len > b.length) break;
    const record = b.subarray(space + 1, i + len).toString("utf8").replace(/\n$/, "");
    const eq = record.indexOf("=");
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    i += len;
  }
  return out;
}
