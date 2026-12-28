/**
 * Which schema version the code expects, and whether a database has it. No file access:
 * the web app bundles this, so the list of migrations comes from the journal at build time.
 * Applying migrations is ./migrate.ts.
 */
import journal from "../migrations/meta/_journal.json" with { type: "json" };

/** Every migration this code knows, oldest first: the `tag` (file name without .sql). */
export const MIGRATIONS: readonly string[] = journal.entries.toSorted((a, b) => a.idx - b.idx).map((e) => e.tag);

/** The table that records applied migrations, in the connection's current schema. */
export const MIGRATIONS_TABLE = "gustwork_migrations";

export const MIGRATE_HINT =
  "Run `pnpm db:migrate` from a source checkout, `docker compose run --rm migrate` with Docker Compose, or `helm upgrade` (its pre-upgrade job migrates). See docs/upgrading.md.";

export interface Queryable {
  query(sql: string): Promise<{ rows: unknown[] }>;
}

export interface SchemaStatus {
  /** Migrations in this code that the database has. */
  applied: string[];
  /** Migrations in this code the database is missing: the code is newer than the database. */
  pending: string[];
  /** Migrations the database has that this code doesn't: it was migrated by a newer release. */
  unknown: string[];
}

export async function schemaStatus(db: Queryable): Promise<SchemaStatus> {
  const { rows: exists } = await db.query(`select to_regclass('${MIGRATIONS_TABLE}') is not null as present`);
  const present = (exists[0] as { present: boolean } | undefined)?.present ?? false;
  const done = present ? ((await db.query(`select tag from ${MIGRATIONS_TABLE}`)).rows as { tag: string }[]).map((r) => r.tag) : [];
  const have = new Set(done);
  const known = new Set(MIGRATIONS);
  return {
    applied: MIGRATIONS.filter((t) => have.has(t)),
    pending: MIGRATIONS.filter((t) => !have.has(t)),
    unknown: done.filter((t) => !known.has(t)).sort(),
  };
}

/**
 * The line web and worker log when they refuse to start, or null when they may start.
 * A database ahead of the code is allowed: migrations are expand/contract (AGENTS.md),
 * so the previous release keeps working during a rolling upgrade or after a rollback.
 */
export function schemaProblem(status: SchemaStatus): string | null {
  if (status.pending.length === 0) return null;
  const n = status.pending.length;
  const list = status.pending.join(", ");
  if (status.applied.length === 0 && status.unknown.length === 0) {
    return `The database has no Gustwork schema yet (${n} migration${n === 1 ? "" : "s"} to apply). ${MIGRATE_HINT}`;
  }
  return `The database is behind this version of Gustwork: ${n} migration${n === 1 ? "" : "s"} not applied (${list}). ${MIGRATE_HINT}`;
}

export function schemaAheadWarning(status: SchemaStatus): string | null {
  if (status.unknown.length === 0) return null;
  return `The database has migrations this version of Gustwork doesn't know (${status.unknown.join(", ")}): it was upgraded by a newer release. Running anyway; see "Rolling back" in docs/upgrading.md.`;
}
