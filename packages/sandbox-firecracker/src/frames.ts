/**
 * The wire format between the worker and the guest agent (src/guest/agent.cjs):
 * frames of [type: u8][length: u32 BE][payload], both ways, one TCP connection
 * per process.
 */
export const Frame = {
  /** worker → guest: bytes for the process's stdin. */
  STDIN: 0,
  STDOUT: 1,
  STDERR: 2,
  /** guest → worker: the exit code as text; the last frame. */
  EXIT: 3,
  /** worker → guest: JSON `{ cols, rows }`. */
  RESIZE: 4,
  STDIN_END: 5,
  /** worker → guest: stop the process and everything it started (TERM, then KILL). */
  KILL: 6,
  /** worker → guest, first: JSON `StartRequest`. */
  START: 7,
} as const;

export interface StartRequest {
  argv: string[];
  env?: Record<string, string>;
  cwd?: string;
  pty?: { cols: number; rows: number };
  /** Marks the process and its descendants, so KILL finds them all. */
  marker?: string;
}

export const MAX_FRAME = 16 * 1024 * 1024;
/** Payloads are split so one frame never holds more than this. */
const CHUNK = 1024 * 1024;

export function encodeFrame(type: number, payload: Uint8Array | string = ""): Buffer {
  const body = typeof payload === "string" ? Buffer.from(payload) : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  if (body.length > MAX_FRAME) throw new Error(`frame of ${body.length} bytes is too large`);
  const head = Buffer.alloc(5);
  head[0] = type;
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
}

/** Frames for `data`, however large. */
export function encodeData(type: number, data: Uint8Array | string): Buffer[] {
  const body = typeof data === "string" ? Buffer.from(data) : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const frames: Buffer[] = [];
  for (let i = 0; i < body.length; i += CHUNK) frames.push(encodeFrame(type, body.subarray(i, i + CHUNK)));
  return frames;
}

/** Returns a function to feed received bytes to; it calls `onFrame` for each complete frame. */
export function frameDecoder(onFrame: (type: number, payload: Buffer) => void): (chunk: Buffer) => void {
  let buf: Buffer = Buffer.alloc(0);
  return (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length >= 5) {
      const len = buf.readUInt32BE(1);
      if (len > MAX_FRAME) throw new Error(`frame of ${len} bytes is too large`);
      if (buf.length < 5 + len) return;
      onFrame(buf[0]!, buf.subarray(5, 5 + len));
      buf = buf.subarray(5 + len);
    }
  };
}
