/** HALL-39: versioned migrations, on PGlite (no server needed). */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { describe, expect, it } from "vitest";
import { adoptSql, BASELINE, loadMigrations, MIGRATIONS_DIR, runMigrations, type MigrationConnection, type Snapshot } from "../src/migrate";
import { MIGRATIONS, schemaProblem, schemaStatus } from "../src/migrations";

const fresh = () => new PGlite({ extensions: { pg_trgm } });
const conn = (pg: PGlite): MigrationConnection => ({ query: (sql, params) => pg.query(sql, params), exec: (sql) => pg.exec(sql) });
const quiet = { log: () => {} };
const sqlOf = (tag: string) => readFileSync(resolve(MIGRATIONS_DIR, `${tag}.sql`), "utf8");
const snapshot = JSON.parse(readFileSync(resolve(MIGRATIONS_DIR, "meta", `${BASELINE.slice(0, 4)}_snapshot.json`), "utf8")) as Snapshot;

/** Columns and indexes of the public schema, to compare two databases. */
async function shape(pg: PGlite) {
  const cols = await pg.query<{ c: string }>(
    `select table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable || ' ' || coalesce(column_default, '') as c
     from information_schema.columns where table_schema = 'public' and table_name <> 'gustwork_migrations' order by 1`,
  );
  const idx = await pg.query<{ c: string }>(`select indexdef as c from pg_indexes where schemaname = 'public' and tablename <> 'gustwork_migrations' order by 1`);
  const cons = await pg.query<{ c: string }>(
    `select conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid) as c from pg_constraint
     where connamespace = 'public'::regnamespace and conrelid::regclass::text <> 'gustwork_migrations' order by 1`,
  );
  return { cols: cols.rows.map((r) => r.c), idx: idx.rows.map((r) => r.c), cons: cons.rows.map((r) => r.c) };
}

/** What `pnpm db:push` used to leave behind: the schema, and no record of migrations. */
async function pushed(pg: PGlite) {
  await pg.exec(sqlOf("0000_legacy_upgrades"));
  await pg.exec(sqlOf(BASELINE));
  await pg.exec(sqlOf("0002_audit_guards"));
}

// Each test boots a fresh PGlite and applies the whole schema: seconds each, slower on CI runners.
describe("migrations", { timeout: 60_000 }, () => {
  it("lists the migrations in journal order, each with its SQL file", () => {
    expect(MIGRATIONS.slice(0, 3)).toEqual(["0000_legacy_upgrades", "0001_baseline", "0002_audit_guards"]);
    expect(loadMigrations().map((m) => m.tag)).toEqual(MIGRATIONS);
  });

  it("creates the whole schema on an empty database, and does nothing the second time", async () => {
    const pg = fresh();
    expect(schemaProblem(await schemaStatus(conn(pg)))).toMatch(/no Gustwork schema yet/);
    const first = await runMigrations(conn(pg), quiet);
    expect(first).toMatchObject({ applied: MIGRATIONS, adopted: false, status: { pending: [], unknown: [] } });
    const second = await runMigrations(conn(pg), quiet);
    expect(second.applied).toEqual([]);
    expect(schemaProblem(second.status)).toBeNull();
    // 0002: the audit log is append-only.
    await expect(pg.exec("truncate audit_events")).rejects.toThrow(/append-only/);
  });

  it("reports pending migrations when the database is behind the code", async () => {
    const pg = fresh();
    await runMigrations(conn(pg), quiet);
    await pg.exec(`delete from gustwork_migrations where tag = '0002_audit_guards'`);
    await pg.exec(`insert into gustwork_migrations (tag, hash) values ('9999_from_the_future', 'x')`);
    const status = await schemaStatus(conn(pg));
    expect(status).toMatchObject({ pending: ["0002_audit_guards"], unknown: ["9999_from_the_future"] });
    expect(schemaProblem(status)).toMatch(/behind this version of Gustwork: 1 migration not applied \(0002_audit_guards\)\. Run `pnpm db:migrate`/);
  });

  it("adopts a database made by db:push without losing anything", async () => {
    const reference = fresh();
    await runMigrations(conn(reference), quiet);
    const pg = fresh();
    await pushed(pg);
    await pg.exec("insert into organizations (name) values ('Acme')");
    const before = await shape(pg);
    const result = await runMigrations(conn(pg), quiet);
    expect(result.adopted).toBe(true);
    // Adoption keeps everything db:push made; only migrations after the db:push era (0002) add to it.
    const after = await shape(pg);
    // 0007_tenant_scoping replaces these unique keys with ones per organization.
    const replaced = /\b(code_repos_repo_unique|environments_name_unique|mcp_servers_name_unique|sessions_issue_key_unique|pull_requests_repo_number|slack_threads_channel_ts|test_maps_repo_commit|tracker_projects_tracker_project_pk|slack_channels_pkey)\b/;
    // 0043_auto-review-agent-default changes this column's default from 'all' to 'agent' (gustwork#194).
    const changed = /^workspaces\.auto_review /;
    for (const key of ["cols", "idx", "cons"] as const) expect(after[key]).toEqual(expect.arrayContaining(before[key].filter((c) => !replaced.test(c) && !changed.test(c))));
    expect(after).toEqual(await shape(reference));
    expect((await pg.query("select * from organizations")).rows).toHaveLength(1);
    const rows = (await pg.query<{ tag: string; adopted: boolean }>("select tag, adopted from gustwork_migrations order by tag")).rows;
    expect(rows.filter((r) => r.adopted).map((r) => r.tag)).toEqual(["0000_legacy_upgrades", BASELINE]);
  });

  it("brings an older pushed database up to date, keeping its data", async () => {
    const reference = fresh();
    await runMigrations(conn(reference), quiet);
    const pg = fresh();
    await pushed(pg);
    // An install from before #16 and HALL-22, where a push also stopped half way.
    await pg.exec(`
      insert into organizations (name) values ('Acme');
      insert into providers (name, protocol, base_url) values ('Anthropic', 'anthropic', 'https://api.anthropic.com');
      alter table providers add column monthly_budget_usd integer;
      update providers set monthly_budget_usd = 50;
      drop table budgets cascade;
      alter table plan_reviews drop column request_note;
      alter table environments drop column allowed_hosts;
      alter table environments drop constraint environments_name_unique;
      drop index audit_events_actor;
    `);
    await runMigrations(conn(pg), quiet);
    const after = await shape(pg);
    const ref = await shape(reference);
    // Re-added columns come last in their table; compare regardless of order.
    expect(after.cols.toSorted()).toEqual(ref.cols.toSorted());
    expect(after.idx).toEqual(ref.idx);
    expect(after.cons).toEqual(ref.cons);
    // #16: the provider budget moved into budgets.
    expect((await pg.query("select scope, amount_usd, blocks from budgets")).rows).toEqual([{ scope: "provider", amount_usd: 50, blocks: true }]);
  });

  it("rolls back a failed migration and resumes from it", async () => {
    const pg = fresh();
    await pushed(pg);
    // The baseline can't add a NOT NULL column without a default to a table with rows.
    await pg.exec(`insert into organizations (name) values ('Acme'); alter table organizations drop column name`);
    await expect(runMigrations(conn(pg), quiet)).rejects.toThrow(/Migration 0001_baseline failed and was rolled back/);
    expect((await schemaStatus(conn(pg))).applied).toEqual(["0000_legacy_upgrades"]);
    await pg.exec(`alter table organizations add column name text not null default 'Acme'`);
    const result = await runMigrations(conn(pg), quiet);
    expect(result.applied).toEqual(MIGRATIONS.slice(1));
  });
});

describe("adoptSql", () => {
  it("makes every baseline statement idempotent", () => {
    const sql = adoptSql(sqlOf(BASELINE), snapshot);
    expect(sql).not.toMatch(/^CREATE TABLE "/m);
    expect(sql).not.toMatch(/^CREATE (UNIQUE )?INDEX "/m);
    expect(sql).not.toMatch(/^ALTER TABLE "[^"]+" ADD CONSTRAINT/m);
    expect(sql).toContain('ALTER TABLE "environments" ADD COLUMN IF NOT EXISTS "allowed_hosts" text[];');
    expect(sql).toContain(`ALTER TABLE "providers" ADD COLUMN IF NOT EXISTS "models" jsonb DEFAULT '[]'::jsonb NOT NULL;`);
  });

  it("refuses a statement it can't make idempotent", () => {
    expect(() => adoptSql(`DROP TABLE "x";`, { tables: {} })).toThrow(/can't make this baseline statement idempotent/);
  });
});
