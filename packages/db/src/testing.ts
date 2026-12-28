/**
 * Test databases: PGlite (Postgres in process) with Gustwork's real migrations applied, so tests
 * see the same functions, row-level security policies and roles as an install. Not exported
 * from the package's main entry; tests import "@gustwork/db/testing".
 */
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/node-postgres";
import { runMigrations } from "./migrate";
import * as schema from "./schema";
import type { Db } from "./index";
import { actsAsPool, refusePooledTransaction, type BasePool } from "./tenancy";

/** A fresh PGlite with every migration applied. */
export async function migratedPglite(opts: { until?: string } = {}): Promise<PGlite> {
  const pg = new PGlite({ extensions: { pg_trgm } });
  await runMigrations({ query: (sql, params) => pg.query(sql, params), exec: (sql) => pg.exec(sql) }, { log: () => {}, until: opts.until });
  return pg;
}


/** node-postgres leaves these as text and drizzle parses them; PGlite must do the same. */
const RAW_TYPES = [20, 1700, 1082, 1114, 1115, 1182, 1184, 1185, 1186, 1187];
const raw = Object.fromEntries(RAW_TYPES.map((oid) => [oid, (v: string) => v]));

/** PGlites whose own parsers are `raw` already. */
const parsesRaw = new WeakSet<PGlite>();

/** Which role each PGlite session is currently set to (PGlite is one session). */
const roles = new WeakMap<PGlite, string | null>();

/** Runs what comes next as `role`; null is the superuser again. */
export async function asRole(pg: PGlite, role: string | null): Promise<void> {
  if ((roles.get(pg) ?? null) === role) return;
  await pg.query(role ? `set role ${role}` : "reset role");
  roles.set(pg, role);
}

/**
 * PGlite as a pg.Pool, for `scopedDb` and `orgDb` in tests. Every query runs as `role`
 * (`gustwork_app` by default, so row-level security applies), or as the superuser with `role: null`.
 */
export function pglitePool(pg: PGlite, opts: { role?: string | null } = {}): BasePool {
  const role = opts.role === undefined ? "gustwork_app" : opts.role;
  if (!parsesRaw.has(pg)) {
    // Once, on the database: for a query that brings its own parsers PGlite copies all of them, which takes longer than the query.
    pg.parsers = { ...pg.parsers, ...raw };
    parsesRaw.add(pg);
  }
  const run = async (q: string | { text: string; rowMode?: string }, params?: unknown[]) => {
    await asRole(pg, role);
    const text = typeof q === "string" ? q : q.text;
    const rowMode = typeof q === "string" ? undefined : q.rowMode === "array" ? "array" : undefined;
    const res = await pg.query(text, params as unknown[] | undefined, { rowMode });
    return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length, fields: res.fields, command: "" };
  };
  return new PglitePool(pg, run);
}

/**
 * PGlite is one session, so a "connection" holds it until released, as a pooled connection would:
 * two transactions never interleave. (PGlite's own transactions lock it the same way.)
 */
const locks = new WeakMap<PGlite, Promise<void>>();
export async function lock(pg: PGlite): Promise<() => void> {
  const before = locks.get(pg) ?? Promise.resolve();
  let unlock!: () => void;
  const mine = new Promise<void>((r) => (unlock = r));
  locks.set(pg, before.then(() => mine));
  await before;
  return unlock;
}

/** Drizzle takes a connection from it for a transaction, as with pg.Pool (`actsAsPool`). */
class PglitePool implements BasePool {
  constructor(
    private readonly pg: PGlite,
    private readonly run: (...args: never[]) => Promise<unknown>,
  ) {}
  connect = async () => {
    const unlock = await lock(this.pg);
    let released = false;
    return {
      query: this.run,
      release: () => {
        if (!released) (released = true), unlock();
      },
    };
  };
  query = async (...args: never[]) => {
    refusePooledTransaction(args);
    const client = await this.connect();
    try {
      return await client.query(...args);
    } finally {
      client.release();
    }
  };
}
actsAsPool(PglitePool);

/** An unscoped handle connected as `role` (`gustwork_app` by default; null for the superuser). */
export function pgliteDb(pg: PGlite, opts: { role?: string | null } = {}): Db {
  return drizzle(pglitePool(pg, opts) as never, { schema }) as unknown as Db;
}

/** A superuser handle (row-level security does not apply), through the same adapter. */
export function pgliteSystemDb(pg: PGlite): Db {
  return pgliteDb(pg, { role: null });
}

/**
 * Makes `role` (a new login role, not a superuser, without BYPASSRLS) the owner of Gustwork's tables,
 * sequences and functions, as on a self-hosted install on managed Postgres (RDS, Cloud SQL), where
 * the migrations run as such a role. Query as it with `pglitePool(pg, { role })`.
 */
export async function makeTableOwner(pg: PGlite, role = "gustwork_owner"): Promise<string> {
  await pg.exec(`
    reset role;
    create role ${role} login nosuperuser nobypassrls;
    do $$ declare r record; begin
      -- Sequences owned by a column move with their table.
      for r in select c.relname, c.relkind from pg_class c where c.relnamespace = 'public'::regnamespace and (c.relkind = 'r'
          or (c.relkind = 'S' and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype in ('a', 'i')))) loop
        if r.relkind = 'S' then execute format('alter sequence %I owner to ${role}', r.relname);
        else execute format('alter table %I owner to ${role}', r.relname); end if;
      end loop;
      for r in select p.oid::regprocedure as fn from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname like 'gustwork\\_%' loop
        execute format('alter function %s owner to ${role}', r.fn);
      end loop;
    end $$;`);
  roles.set(pg, null);
  return role;
}
