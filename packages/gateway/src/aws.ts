import { createHash, createHmac } from "node:crypto";

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();
/** RFC 3986 encoding as SigV4 wants it: everything but unreserved characters. */
export const awsEncode = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * Signs a request with AWS Signature Version 4 and returns the headers to send:
 * the given ones plus `x-amz-date`, `x-amz-security-token` (for temporary
 * credentials) and `authorization`. Every header given is signed. `url` must
 * already be encoded the way it is sent; its path is encoded once more for the
 * signature, as every service but S3 expects.
 */
export function signAws(o: {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | Uint8Array;
  credentials: AwsCredentials;
  region: string;
  service: string;
  now: number;
}): Record<string, string> {
  const url = new URL(o.url);
  const amzDate = new Date(o.now).toISOString().replace(/[-:]|\.\d{3}/g, "");
  const date = amzDate.slice(0, 8);
  const headers: Record<string, string> = { ...o.headers, host: url.host, "x-amz-date": amzDate };
  if (o.credentials.sessionToken) headers["x-amz-security-token"] = o.credentials.sessionToken;
  const names = Object.keys(headers).map((k) => k.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v.trim().replace(/\s+/g, " ")]));
  const path = url.pathname.split("/").map((seg) => awsEncode(seg)).join("/") || "/";
  const query = [...url.searchParams.entries()]
    .map(([k, v]) => [awsEncode(k), awsEncode(v)] as const)
    .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const signed = names.join(";");
  const canonical = [o.method.toUpperCase(), path, query, ...names.map((n) => `${n}:${lower[n]}`), "", signed, sha256(o.body)].join("\n");
  const scope = `${date}/${o.region}/${o.service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${o.credentials.secretAccessKey}`, date), o.region), o.service), "aws4_request");
  const signature = hmac(key, toSign).toString("hex");
  const { host: _host, ...sent } = headers;
  return { ...sent, authorization: `AWS4-HMAC-SHA256 Credential=${o.credentials.accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}` };
}

export interface EventStreamMessage {
  headers: Record<string, string>;
  payload: Buffer;
}

/**
 * Decodes the binary framing AWS streams use (`application/vnd.amazon.eventstream`):
 * total length, headers length, prelude CRC, headers, payload, message CRC.
 * Only string headers are kept; they are the ones that say what a message is.
 * Checksums are not verified: the stream arrives over TLS.
 */
export class EventStreamDecoder {
  private buf: Buffer = Buffer.alloc(0);
  static readonly MAX_MESSAGE = 16 << 20;

  push(chunk: Uint8Array): EventStreamMessage[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
    const out: EventStreamMessage[] = [];
    while (this.buf.length >= 12) {
      const total = this.buf.readUInt32BE(0);
      const headersLength = this.buf.readUInt32BE(4);
      if (total < 16 || total > EventStreamDecoder.MAX_MESSAGE || headersLength > total - 16) throw new Error("malformed AWS event stream");
      if (this.buf.length < total) break;
      out.push({ headers: readHeaders(this.buf.subarray(12, 12 + headersLength)), payload: this.buf.subarray(12 + headersLength, total - 4) });
      this.buf = this.buf.subarray(total);
    }
    return out;
  }
}

// Value sizes by header type; -1 means a 2-byte length follows (bytes, string).
const HEADER_SIZES = [0, 0, 1, 2, 4, 8, -1, -1, 8, 16];

function readHeaders(b: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < b.length) {
    const nameLength = b.readUInt8(i);
    const name = b.toString("utf8", i + 1, i + 1 + nameLength);
    i += 1 + nameLength;
    const type = b.readUInt8(i++);
    let size = HEADER_SIZES[type];
    if (size === undefined) throw new Error("malformed AWS event stream header");
    if (size < 0) {
      size = b.readUInt16BE(i);
      i += 2;
    }
    if (type === 7) out[name] = b.toString("utf8", i, i + size);
    i += size;
  }
  return out;
}
