/**
 * gustwork#319: a transaction on a scoped handle must hold one connection from BEGIN to COMMIT,
 * whatever the pool's class is called. Next.js minifies the web app's server build, and drizzle
 * used to recognise `ScopedPool` by its name only: in production every statement of a
 * transaction went to whichever connection was free.
 *
 * The pool here is a fake with several connections that hands back the one released last, as
 * pg's does, and records which connection ran what. Set DB_TEST_DATABASE_URL (any Postgres; no
 * schema needed) to also run it on a real pg.Pool, comparing pg_backend_pid().
 */
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { describe, expect, it } from "vitest";
import * as schema from "../src/schema";
import { contextDb, refusePooledTransaction, resolverDb, ScopedPool, scopedDb, type BasePool } from "../src/tenancy";
import { migratedPglite, pgliteDb } from "../src/testing";

interface Ran {
  connection: number;
  text: string;
}

function fakePool() {
  const ran: Ran[] = [];
  const idle: number[] = [];
  let opened = 0;
  const pool: BasePool = {
    connect: async () => {
      const connection = idle.pop() ?? ++opened;
      return {
        query: (async (q: string | { text: string }) => {
          ran.push({ connection, text: typeof q === "string" ? q : q.text });
          await new Promise((r) => setImmediate(r));
          return { rows: [], rowCount: 0, fields: [], command: "" };
        }) as never,
        release: () => void idle.push(connection),
      };
    },
  };
  return { pool, ran };
}

/** What the minifier leaves of `class ScopedPool`: the same class under a name without "Pool". */
const Minified = class extends ScopedPool {};
Object.defineProperty(Minified, "name", { value: "m" });
const minifiedDb = (base: BasePool) => drizzle(new Minified(base, () => null) as never, { schema });

const on = (ran: Ran[], text: RegExp) => ran.filter((r) => text.test(r.text)).map((r) => r.connection);

describe("transactions on a scoped handle", () => {
  it("is a pg.Pool to drizzle, whatever the class is called", async () => {
    expect(Minified.name).toBe("m");
    expect(new Minified(fakePool().pool, () => null)).toBeInstanceOf(pg.Pool);
    for (const db of [scopedDb(fakePool().pool, () => null), contextDb(() => null, fakePool().pool), contextDb(() => null), resolverDb()]) {
      expect((db as unknown as { $client: unknown }).$client).toBeInstanceOf(pg.Pool);
    }
  });

  it("end() does nothing: the connections belong to the pool underneath", async () => {
    // pg.Pool's own end() is inherited otherwise, and fails on an object that is no real pool.
    await expect((scopedDb(fakePool().pool, () => null) as unknown as { $client: pg.Pool }).$client.end()).resolves.toBeUndefined();
  });

  it("the test database's pool is one too", { timeout: 60_000 }, async () => {
    expect((pgliteDb(await migratedPglite()) as unknown as { $client: unknown }).$client).toBeInstanceOf(pg.Pool);
  });

  it("keeps BEGIN, every statement and COMMIT on one connection while other queries run", async () => {
    const { pool, ran } = fakePool();
    const db = minifiedDb(pool);
    await db.transaction(async (tx) => {
      await tx.execute(sql`select 'first'`);
      // Queries outside the transaction in between: another request, or a lookup that uses `db` instead of `tx`.
      await Promise.all([db.execute(sql`select 'other'`), db.execute(sql`select 'other'`)]);
      await tx.execute(sql`select 'second'`);
      await tx.transaction(async (inner) => void (await inner.execute(sql`select 'nested'`)));
    });
    const mine = on(ran, /^(begin|commit|savepoint|release)|first|second|nested/);
    expect(mine).toHaveLength(7);
    expect(new Set(mine).size).toBe(1);
    expect(on(ran, /other/)).not.toContain(mine[0]);
    expect(on(ran, /^commit/)).toHaveLength(1);
  });

  it("rolls back on the connection it began on", async () => {
    const { pool, ran } = fakePool();
    const db = minifiedDb(pool);
    await expect(
      db.transaction(async (tx) => {
        await tx.execute(sql`select 'first'`);
        await db.execute(sql`select 'other'`);
        throw new Error("no");
      }),
    ).rejects.toThrow("no");
    expect(on(ran, /^rollback/)).toEqual(on(ran, /^begin/));
    expect(on(ran, /^commit/)).toEqual([]);
  });

  it("refuses a transaction statement sent to the pool itself", async () => {
    const { pool, ran } = fakePool();
    const scoped = new ScopedPool(pool, () => null) as unknown as { query(q: unknown): Promise<unknown> };
    for (const q of ["begin", " BEGIN ISOLATION LEVEL SERIALIZABLE", { text: "commit" }, "rollback", "savepoint a", "release savepoint a", "start transaction"]) {
      await expect(scoped.query(q)).rejects.toThrow(/needs one connection/);
    }
    expect(ran).toEqual([]);
    expect(() => refusePooledTransaction(["select * from releases where note = 'begin'"])).not.toThrow();
    expect(() => refusePooledTransaction([{ text: "update runs set ended_at = now()" }])).not.toThrow();
  });

  const url = process.env.DB_TEST_DATABASE_URL;
  it.skipIf(!url)("holds one backend for a whole transaction on a real pg.Pool", async () => {
    const base = new pg.Pool({ connectionString: url, max: 5 });
    try {
      const db = minifiedDb(base as unknown as BasePool);
      const pid = async (h: { execute: typeof db.execute }) => (await h.execute<{ pid: number; tx: string }>(sql`select pg_backend_pid() as pid, txid_current()::text as tx`)).rows[0]!;
      for (let i = 0; i < 20; i++) {
        const seen = await db.transaction(async (tx) => {
          const a = await pid(tx);
          const others = await Promise.all([pid(db), pid(db), pid(db)]);
          const b = await pid(tx);
          return { a, b, others };
        });
        expect(seen.b).toEqual(seen.a);
        expect(seen.others.map((o) => o.pid)).not.toContain(seen.a.pid);
      }
    } finally {
      await base.end();
    }
  });
});
