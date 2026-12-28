/**
 * Applies the SQL migrations in packages/db/migrations (docs/upgrading.md).
 *
 * - One runner at a time: a session advisory lock, so every replica, the Compose `migrate`
 *   service and the Helm hook can all call it at once. The others wait, then find nothing to do.
 * - Each migration runs in its own transaction together with the row that records it, so a
 *   failed upgrade leaves the database at the last good migration and a rerun resumes there.
 * - A database made by `drizzle-kit push` (before migrations existed) is adopted: the
 *   legacy upgrades run, then the baseline in an idempotent form that only adds what is
 *   missing (tables, columns, indexes, constraints), then everything after it as usual.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import pg from "pg";
import { MIGRATIONS, MIGRATIONS_TABLE, schemaStatus, type SchemaStatus } from "./migrations";

export const MIGRATIONS_DIR = resolve(import.meta.dirname, "../migrations");

/** The migration equal to the schema `db:push` used to create; adoption starts from it. */
export const BASELINE = "0001_baseline";

/** pg_advisory_lock key: "gustwork migrations". Any constant works as long as it never changes. */
const LOCK_KEY = 0x48414c4c4559n;

export interface Migration {
  tag: string;
  sql: string;
  hash: string;
}

export function loadMigrations(dir = MIGRATIONS_DIR): Migration[] {
  return MIGRATIONS.map((tag) => {
    const sql = readFileSync(resolve(dir, `${tag}.sql`), "utf8");
    return { tag, sql, hash: createHash("sha256").update(sql).digest("hex") };
  });
}

export interface MigrateResult {
  applied: string[];
  /** True when this run adopted a database created by `db:push`. */
  adopted: boolean;
  status: SchemaStatus;
}

export interface MigrateOptions {
  dir?: string;
  /** Stop after this migration (tests of an upgrade from an older schema). */
  until?: string;
  log?: (line: string) => void;
}

/**
 * A database connection: `query` runs one statement with parameters, `exec` runs a script
 * of several. Both pg.Client and PGlite fit (PGlite in tests).
 */
export interface MigrationConnection {
  query<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: R[] }>;
  exec(sql: string): Promise<unknown>;
}

/** Connects to `url`, migrates, disconnects. */
export async function migrate(url: string, opts: MigrateOptions = {}): Promise<MigrateResult> {
  const client = new pg.Client({ connectionString: url, application_name: "gustwork migrate" });
  await client.connect();
  try {
    return await runMigrations(
      { query: async <R,>(sql: string, params?: unknown[]) => (await client.query(sql, params)) as unknown as { rows: R[] }, exec: (sql) => client.query(sql) },
      opts,
    );
  } finally {
    // Ending the session releases the advisory lock too.
    await client.end();
  }
}

export async function runMigrations(db: MigrationConnection, opts: MigrateOptions = {}): Promise<MigrateResult> {
  const log = opts.log ?? ((l: string) => console.log(l));
  const dir = opts.dir ?? MIGRATIONS_DIR;
  const all = loadMigrations(dir);
  const stop = opts.until ? all.findIndex((m) => m.tag === opts.until) : -1;
  if (opts.until && stop < 0) throw new Error(`No migration ${opts.until}`);
  const migrations = stop < 0 ? all : all.slice(0, stop + 1);
  const { rows: locked } = await db.query<{ got: boolean }>("select pg_try_advisory_lock($1) as got", [LOCK_KEY.toString()]);
  if (!locked[0]?.got) {
    log("[migrate] another migration is running; waiting for it to finish");
    await db.query("select pg_advisory_lock($1)", [LOCK_KEY.toString()]);
  }
  try {
    await db.exec(`create table if not exists ${MIGRATIONS_TABLE} (
      tag text primary key,
      hash text not null,
      adopted boolean not null default false,
      applied_at timestamptz not null default now()
    )`);
    const { rows: done } = await db.query<{ tag: string; hash: string }>(`select tag, hash from ${MIGRATIONS_TABLE}`);
    const have = new Map(done.map((r) => [r.tag, r.hash]));
    for (const m of migrations) {
      const h = have.get(m.tag);
      if (h && h !== m.hash) log(`[migrate] warning: ${m.tag}.sql changed after it was applied; applied migrations must never be edited`);
    }

    // Baseline not recorded but its tables there: db:push made this database. Checked on every
    // run, not only the first, so an adoption that failed half way is resumed as an adoption.
    const adopting = !have.has(BASELINE) && (await isPushedDatabase(db, dir));
    if (adopting) log("[migrate] found a database created by db:push; adopting it (only missing tables, columns, indexes and constraints are added)");

    const applied: string[] = [];
    let baselinePassed = false;
    for (const m of migrations) {
      const inBaseline = !baselinePassed;
      if (m.tag === BASELINE) baselinePassed = true;
      if (have.has(m.tag)) continue;
      const adopt = adopting && inBaseline;
      const sql = adopt && m.tag === BASELINE ? adoptSql(m.sql, readSnapshot(dir, m.tag)) : m.sql;
      log(`[migrate] applying ${m.tag}${adopt ? " (adopt)" : ""}`);
      try {
        await db.exec("begin");
        await db.exec(sql);
        await db.query(`insert into ${MIGRATIONS_TABLE} (tag, hash, adopted) values ($1, $2, $3)`, [m.tag, m.hash, adopt]);
        await db.exec("commit");
      } catch (e) {
        await db.exec("rollback").catch(() => {});
        throw new Error(`Migration ${m.tag} failed and was rolled back; the database is at the migration before it. ${e instanceof Error ? e.message : e}`, { cause: e });
      }
      applied.push(m.tag);
    }

    const status = await schemaStatus(db);
    if (status.unknown.length) log(`[migrate] the database also has migrations this release doesn't know: ${status.unknown.join(", ")} (a newer release ran them)`);
    log(applied.length ? `[migrate] done: applied ${applied.length}, database at ${status.applied.at(-1)}` : `[migrate] up to date at ${status.applied.at(-1) ?? "(none)"}`);
    return { applied, adopted: adopting, status };
  } finally {
    await db.query("select pg_advisory_unlock($1)", [LOCK_KEY.toString()]).catch(() => {});
  }
}

/** Any table from the baseline already there. */
async function isPushedDatabase(db: MigrationConnection, dir: string): Promise<boolean> {
  const tables = Object.values(readSnapshot(dir, BASELINE).tables).map((t) => t.name);
  const { rows } = await db.query<{ n: number }>(
    "select count(*)::int as n from information_schema.tables where table_schema = current_schema() and table_name = any($1)",
    [tables],
  );
  return (rows[0]?.n ?? 0) > 0;
}

interface SnapshotColumn {
  name: string;
  type: string;
  primaryKey: boolean;
  notNull: boolean;
  default?: string | number | boolean;
}
interface SnapshotTable {
  name: string;
  columns: Record<string, SnapshotColumn>;
  uniqueConstraints: Record<string, { name: string; columns: string[]; nullsNotDistinct: boolean }>;
}
export interface Snapshot {
  tables: Record<string, SnapshotTable>;
}

function readSnapshot(dir: string, tag: string): Snapshot {
  const idx = tag.slice(0, tag.indexOf("_"));
  return JSON.parse(readFileSync(resolve(dir, "meta", `${idx}_snapshot.json`), "utf8")) as Snapshot;
}

const q = (id: string) => `"${id.replace(/"/g, '""')}"`;
/** Runs `stmt`, ignoring "already exists" for a constraint or the index behind one. */
const ignoreExisting = (stmt: string) =>
  `DO $gustwork$ BEGIN ${stmt.trim().replace(/;$/, "")}; EXCEPTION WHEN duplicate_object OR duplicate_table THEN NULL; END $gustwork$;`;

/**
 * The baseline migration rewritten so it can run on a database `db:push` made, at this
 * schema or an older one: it creates what is missing and leaves what is there alone.
 * Existing columns keep their type; a NOT NULL column without a default can't be added
 * to a table that has rows, and the migration fails (and rolls back) saying so.
 */
export function adoptSql(baseline: string, snapshot: Snapshot): string {
  const creates: string[] = [];
  const rest: string[] = [];
  for (const raw of baseline.split("--> statement-breakpoint")) {
    const stmt = raw.trim();
    if (!stmt) continue;
    if (/^CREATE TABLE "/.test(stmt)) creates.push(stmt.replace(/^CREATE TABLE "/, 'CREATE TABLE IF NOT EXISTS "'));
    else if (/^CREATE (UNIQUE )?INDEX "/.test(stmt)) rest.push(stmt.replace(/^CREATE (UNIQUE )?INDEX "/, 'CREATE $1INDEX IF NOT EXISTS "'));
    else if (/^ALTER TABLE "[^"]+" ADD CONSTRAINT "/.test(stmt)) rest.push(ignoreExisting(stmt));
    else throw new Error(`adoptSql: can't make this baseline statement idempotent: ${stmt.slice(0, 80)}`);
  }
  const columns: string[] = [];
  const uniques: string[] = [];
  for (const t of Object.values(snapshot.tables)) {
    for (const c of Object.values(t.columns)) {
      if (c.primaryKey) continue;
      const def = c.default === undefined ? "" : ` DEFAULT ${String(c.default)}`;
      columns.push(`ALTER TABLE ${q(t.name)} ADD COLUMN IF NOT EXISTS ${q(c.name)} ${c.type}${def}${c.notNull ? " NOT NULL" : ""};`);
    }
    for (const u of Object.values(t.uniqueConstraints)) {
      const nnd = u.nullsNotDistinct ? " NULLS NOT DISTINCT" : "";
      uniques.push(ignoreExisting(`ALTER TABLE ${q(t.name)} ADD CONSTRAINT ${q(u.name)} UNIQUE${nnd}(${u.columns.map(q).join(", ")})`));
    }
  }
  return [...creates, ...columns, ...uniques, ...rest].join("\n");
}
