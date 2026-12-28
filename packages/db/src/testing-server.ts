/**
 * A Postgres that can go away, for tests of what happens then (gustwork#370): PGlite behind a TCP
 * port, so that real node-postgres connections can be dropped at the moment a test picks.
 * Tests import "@gustwork/db/testing-server".
 *
 * PGlite is one session. Connections take turns, and one that is inside a transaction keeps its turn
 * until the transaction ends, as in ./testing.ts. Session settings are shared, so all connections
 * must work for one organization.
 */
import net from "node:net";
import type { PGlite } from "@electric-sql/pglite";
import { asRole, lock } from "./testing";

/** What happens to a statement: its connection drops before it runs, or after it ran and before the answer, or it never gets an answer. */
export type Fault = "before" | "after" | "silence";

export interface PgliteServer {
  /** For DATABASE_URL. */
  url: string;
  /** Open connections. */
  readonly connections: number;
  /** Asked for every statement; the connection fails as it says. */
  fault: (sql: string) => Fault | undefined;
  /** What `docker compose stop postgres` does: every client is told and disconnected, and nobody can connect. */
  stop(): Promise<void>;
  /** Accepts connections again, at the same address. */
  start(): Promise<void>;
  /** What a network does that loses its state: every connection is reset. */
  reset(): void;
  close(): Promise<void>;
}

const int32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n);
  return b;
};
const message = (type: string, body = Buffer.alloc(0)) => Buffer.concat([Buffer.from(type, "latin1"), int32(body.length + 4), body]);
const FATAL = message("E", Buffer.from("SFATAL\0VFATAL\0C57P01\0Mterminating connection due to administrator command\0\0"));
const GREETING = Buffer.concat([message("R", int32(0)), message("S", Buffer.from("server_version\x0017.0\0")), message("K", Buffer.concat([int32(1), int32(2)])), message("Z", Buffer.from("I"))]);

/** The statement in a Query or Parse message. */
function sqlOf(batch: Buffer): string {
  const type = String.fromCharCode(batch[0]!);
  const body = batch.subarray(5, 1 + batch.readInt32BE(1));
  if (type === "Q") return body.subarray(0, -1).toString("utf8");
  if (type !== "P") return "";
  const text = body.subarray(body.indexOf(0) + 1);
  return text.subarray(0, text.indexOf(0)).toString("utf8");
}

export async function servePglite(pg: PGlite, opts: { role?: string | null } = {}): Promise<PgliteServer> {
  const role = opts.role === undefined ? "gustwork_app" : opts.role;
  const sockets = new Set<net.Socket>();

  async function talk(socket: net.Socket) {
    /** Gives this connection's turn away; set while it has one. */
    let unlock: (() => void) | undefined;
    let buffer = Buffer.alloc(0);
    let started = false;
    let arrived: (() => void) | undefined;
    socket.on("data", (d: Buffer) => {
      buffer = Buffer.concat([buffer, d]);
      arrived?.();
    });
    const closed = new Promise<"closed">((r) => socket.on("close", () => r("closed")));
    /** The next messages the server acts on: the login, or everything up to a Query or a Sync. */
    const next = (): Buffer | undefined => {
      let end = 0;
      for (;;) {
        const head = started ? 1 : 0;
        if (buffer.length < end + head + 4) return undefined;
        const length = head + buffer.readInt32BE(end + head);
        if (buffer.length < end + length) return undefined;
        const type = started ? String.fromCharCode(buffer[end]!) : "";
        end += length;
        if (!started || type === "Q" || type === "S" || type === "X") break;
      }
      const batch = buffer.subarray(0, end);
      buffer = buffer.subarray(end);
      return batch;
    };
    try {
      for (;;) {
        const batch = next();
        if (!batch) {
          if ((await Promise.race([new Promise<void>((r) => (arrived = r)), closed])) === "closed") return;
          continue;
        }
        if (!started) {
          started = true;
          socket.write(GREETING);
          continue;
        }
        if (batch[0] === "X".charCodeAt(0)) return void socket.end();
        const fault = server.fault(sqlOf(batch));
        if (fault === "before") return void socket.resetAndDestroy();
        if (fault === "silence") {
          await closed;
          return;
        }
        unlock ??= await lock(pg);
        await asRole(pg, role);
        const answer = Buffer.from(await pg.execProtocolRaw(batch));
        // The last message says whether the session is idle ("I") or in a transaction.
        if (answer.at(-1) === "I".charCodeAt(0)) {
          unlock();
          unlock = undefined;
        }
        if (fault === "after") return void socket.resetAndDestroy();
        if (socket.destroyed) return;
        socket.write(answer);
      }
    } finally {
      // As a server does for a client that is gone.
      if (unlock) {
        await pg.exec("rollback");
        unlock();
      }
    }
  }

  const listener = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    void talk(socket);
  });
  const listen = (port: number) =>
    new Promise<number>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(port, "127.0.0.1", () => resolve((listener.address() as net.AddressInfo).port));
    });
  const port = await listen(0);

  const server: PgliteServer = {
    url: `postgres://gustwork:x@127.0.0.1:${port}/gustwork`,
    get connections() {
      return sockets.size;
    },
    fault: () => undefined,
    async stop() {
      const closed = new Promise((r) => listener.close(r));
      for (const s of sockets) s.end(FATAL);
      await closed;
    },
    start: async () => void (await listen(port)),
    reset() {
      for (const s of sockets) s.resetAndDestroy();
    },
    async close() {
      const closed = new Promise((r) => listener.close(r));
      for (const s of sockets) s.destroy();
      await closed;
    },
  };
  return server;
}
