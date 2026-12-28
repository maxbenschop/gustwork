import type { ClientRequest } from "node:http";
import { finished, type Readable, type Writable } from "node:stream";

/**
 * How long a code host may neither send nor take a single byte before its connection counts as lost.
 * There is no limit on the whole transfer: a large repository on a slow line keeps moving, and a git
 * server that is still preparing an answer sends an empty packet every few seconds
 * (`uploadpack.keepAlive` and `receive.keepAlive` in git's configuration).
 */
export const IDLE_MS = 10 * 60_000;

/**
 * `from.pipe(to)`, and when `from` breaks off, `to` does too. `pipe` alone leaves it waiting for the
 * rest forever, and an error nobody listens for ends the process, with every other run in it.
 */
export function feed<T extends Writable>(from: Readable, to: T): T {
  finished(from, { writable: false }, (err) => err && to.destroy(err));
  return from.pipe(to);
}

/** Breaks off a request, made with the option `timeout: idleMs`, whose other side has gone silent. */
export function endWhenIdle(up: ClientRequest, host: string, idleMs: number) {
  const why = `${host} sent nothing for ${idleMs >= 60_000 ? `${Math.round(idleMs / 60_000)} minutes` : `${idleMs} ms`}`;
  up.on("timeout", () => up.destroy(Object.assign(new Error(why), { code: "ETIMEDOUT" })));
}
