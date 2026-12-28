import { deflateRawSync, inflateRawSync } from "node:zlib";

export interface ZipEntry {
  path: string;
  /** Undefined when the file is bigger than `maxFileBytes`: only its size is known. */
  bytes?: Uint8Array;
  size: number;
}

/**
 * The files in a zip archive held in memory (Azure DevOps serves a repository at a commit as a
 * zip, never a tar). Reads the central directory, so it needs the whole archive; stored and
 * deflated entries only, no zip64, which is what Azure DevOps writes.
 */
export function* readZip(zip: Uint8Array, opts: { maxFileBytes: number }): Generator<ZipEntry> {
  const buf = Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength);
  // The end of central directory record: at least 22 bytes from the end, before a comment of up to 64 KiB.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a zip archive");
  const count = buf.readUInt16LE(eocd + 10);
  let at = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || at === 0xffffffff) throw new Error("zip64 archives are not supported");
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(at) !== 0x02014b50) throw new Error("broken zip central directory");
    const method = buf.readUInt16LE(at + 10);
    const compressed = buf.readUInt32LE(at + 20);
    const size = buf.readUInt32LE(at + 24);
    const nameLength = buf.readUInt16LE(at + 28);
    const extraLength = buf.readUInt16LE(at + 30);
    const commentLength = buf.readUInt16LE(at + 32);
    const local = buf.readUInt32LE(at + 42);
    const path = buf.toString("utf8", at + 46, at + 46 + nameLength);
    at += 46 + nameLength + extraLength + commentLength;
    if (path.endsWith("/")) continue;
    if (size > opts.maxFileBytes) {
      yield { path, size };
      continue;
    }
    if (buf.readUInt32LE(local) !== 0x04034b50) throw new Error(`broken zip entry ${path}`);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + compressed);
    if (method === 0) yield { path, size, bytes: new Uint8Array(data) };
    else if (method === 8) yield { path, size, bytes: new Uint8Array(inflateRawSync(data, { maxOutputLength: Math.max(size, 1) })) };
    else throw new Error(`zip entry ${path} uses compression method ${method}`);
  }
}

/** A zip of `files`, deflated, without checksums (`readZip` doesn't check them): for stand-ins and tests. */
export function writeZip(files: Map<string, string> | Record<string, string>): Uint8Array {
  const entries = files instanceof Map ? [...files] : Object.entries(files);
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [path, content] of entries) {
    const name = Buffer.from(path, "utf8");
    const raw = Buffer.from(content, "utf8");
    const data = deflateRawSync(raw);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(8, 8);
    head.writeUInt32LE(data.length, 18);
    head.writeUInt32LE(raw.length, 22);
    head.writeUInt16LE(name.length, 26);
    locals.push(head, name, data);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(8, 10);
    dir.writeUInt32LE(data.length, 20);
    dir.writeUInt32LE(raw.length, 24);
    dir.writeUInt16LE(name.length, 28);
    dir.writeUInt32LE(offset, 42);
    central.push(dir, name);
    offset += head.length + name.length + data.length;
  }
  const dirBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(dirBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, dirBytes, end]));
}
