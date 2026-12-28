import { pipeline, Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { createGunzip } from "node:zlib";
import { MAX_CODE_FILE_BYTES, readTar, type SourceFile } from "@gustwork/core";

/**
 * The files of a gzipped tar a host serves a repository as. `prefixed`: every path starts with
 * one directory of the archive's own ("acme-api-0123abcd/"), which is dropped.
 */
export async function* tarGzFiles(body: ReadableStream<Uint8Array>, prefixed: boolean): AsyncIterable<SourceFile> {
  // Not `pipe`: a download that is cut off must fail this index, not the process.
  const gunzip = pipeline(Readable.fromWeb(body as unknown as WebReadableStream<Uint8Array>), createGunzip(), () => {});
  try {
    for await (const entry of readTar(gunzip, { maxFileBytes: MAX_CODE_FILE_BYTES })) {
      const slash = entry.path.indexOf("/");
      const file = prefixed ? (slash === -1 ? "" : entry.path.slice(slash + 1)) : entry.path.replace(/^\.\//, "");
      if (!file || file.endsWith("/")) continue;
      yield entry.bytes ? { path: file, bytes: entry.bytes } : { path: file, bytes: new Uint8Array(0), skipped: entry.size };
    }
  } finally {
    gunzip.destroy();
  }
}

/** Splits a path into segments and encodes each, keeping the slashes. */
export const encodePath = (p: string) => p.split("/").map(encodeURIComponent).join("/");

/** A check's state in the words the readiness report reads (GitHub's check conclusions); null while it runs. */
export type Conclusion = "success" | "failure" | "cancelled" | "skipped" | "neutral" | null;
