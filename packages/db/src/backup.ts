/**
 * What a Gustwork backup is and when it may be restored (docs/backup-and-restore.md).
 * Pure functions only; the CLI in cli.ts runs pg_dump and pg_restore around them.
 */
import { createHash } from "node:crypto";

export const MANIFEST_FILE = "manifest.json";
export const DUMP_FILE = "gustwork.dump";
export const MANIFEST_FORMAT = 1;

export interface Manifest {
  format: number;
  /** Gustwork's version (root package.json) when the backup was made. */
  gustworkVersion: string;
  /** How many migrations (packages/db/migrations) the code that made the backup knew. */
  schemaLevel: number;
  createdAt: string;
  postgresVersion: string;
  /** pg_dump custom format, next to the manifest. */
  dump: { file: string; sha256: string; bytes: number };
  /** Identifies GUSTWORK_SECRET_KEY without revealing it; null when the key was not set. */
  secretKeyFingerprint: string | null;
  /** Rows per table in the public schema, checked again after a restore. */
  rowCounts: Record<string, number>;
}

/** A short, one-way fingerprint of the encryption key: enough to tell two keys apart, useless for decrypting. */
export function keyFingerprint(key: string | undefined): string | null {
  if (!key) return null;
  return createHash("sha256").update(`gustwork-secret-key-check:${key.trim()}`).digest("hex").slice(0, 16);
}

/** Compares dotted versions numerically ("0.10.0" > "0.9.3"); pre-release suffixes are ignored. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) => v.split("-")[0]!.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
}

export interface Install {
  gustworkVersion: string;
  schemaLevel: number;
  secretKeyFingerprint: string | null;
  /** Fingerprints of GUSTWORK_SECRET_KEY_PREVIOUS (and _NEXT): keys this install can also decrypt with. */
  otherKeyFingerprints?: string[];
}

export type RestoreCheck = { ok: true; warnings: string[]; upgradeSchema: boolean } | { ok: false; reason: string };

/**
 * Decides whether a backup may be restored into this install. A dump from a
 * newer Gustwork or schema is refused: older code can't know what it means.
 */
export function checkRestorable(m: Manifest, here: Install, opts: { ignoreKeyMismatch?: boolean } = {}): RestoreCheck {
  if (m.format !== MANIFEST_FORMAT) return { ok: false, reason: `Unknown backup format ${m.format}; this Gustwork reads format ${MANIFEST_FORMAT}.` };
  if (compareVersions(m.gustworkVersion, here.gustworkVersion) > 0) {
    return { ok: false, reason: `This backup was made by Gustwork ${m.gustworkVersion}, newer than this install (${here.gustworkVersion}). Upgrade Gustwork first, then restore.` };
  }
  if (m.schemaLevel > here.schemaLevel) {
    return { ok: false, reason: `This backup has schema level ${m.schemaLevel}, newer than this install (${here.schemaLevel}). Upgrade Gustwork first, then restore.` };
  }
  const warnings: string[] = [];
  // A backup from before a key rotation restores with its key as GUSTWORK_SECRET_KEY_PREVIOUS.
  const previous = !!m.secretKeyFingerprint && (here.otherKeyFingerprints ?? []).includes(m.secretKeyFingerprint);
  if (previous) warnings.push("This backup was made with a previous GUSTWORK_SECRET_KEY. Keep it as GUSTWORK_SECRET_KEY_PREVIOUS and run `gustwork secrets rotate` after the restore.");
  if (m.secretKeyFingerprint && m.secretKeyFingerprint !== here.secretKeyFingerprint && !previous) {
    const reason = here.secretKeyFingerprint
      ? "GUSTWORK_SECRET_KEY is not the key this backup was made with, so the stored model provider keys could not be decrypted."
      : "GUSTWORK_SECRET_KEY is not set, so the stored model provider keys could not be decrypted.";
    if (!opts.ignoreKeyMismatch) return { ok: false, reason: `${reason} Set the original key (as GUSTWORK_SECRET_KEY_PREVIOUS if it was rotated since), or pass --ignore-key-mismatch and re-enter every provider key afterwards.` };
    warnings.push(`${reason} Re-enter every provider key under Models.`);
  }
  return { ok: true, warnings, upgradeSchema: m.schemaLevel < here.schemaLevel };
}

/** Tables whose rows mean the database is in use; restore won't overwrite them without --force. */
export const DATA_TABLES = ["workspaces", "sessions", "runs", "providers"] as const;

export const INTERRUPTED_ERROR = "Interrupted: Gustwork was restored from a backup while this run was in progress. Start it again.";

/**
 * Runs that were in progress when the backup was taken have no worker any more.
 * Workers skip runs that aren't queued, so without this they'd show as running forever.
 * Queued runs keep their pg-boss jobs (restored with the rest) and are picked up normally.
 */
export const INTERRUPT_RUNS_SQL = `update public.runs set status = 'failed', error = '${INTERRUPTED_ERROR.replaceAll("'", "''")}', finished_at = now() where status = 'running'`;

/** Row-count differences between a manifest and the restored database, as readable lines. */
export function rowCountMismatches(expected: Record<string, number>, actual: Record<string, number>): string[] {
  const out: string[] = [];
  for (const [table, n] of Object.entries(expected)) {
    const got = actual[table];
    if (got === undefined) out.push(`${table}: missing after restore`);
    else if (got !== n) out.push(`${table}: ${got} rows, expected ${n}`);
  }
  return out;
}

/** Parses psql -tA output of "table|count" lines. */
export function parseCounts(output: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const line of output.split("\n")) {
    const [table, n] = line.trim().split("|");
    if (table && n !== undefined) counts[table] = Number(n);
  }
  return counts;
}

/** Folder name for a new backup: gustwork-backup-2026-12-02T21-16-36Z. */
export const backupName = (now = new Date()) => `gustwork-backup-${now.toISOString().replace(/\.\d+Z$/, "Z").replaceAll(":", "-")}`;

/**
 * `DATABASE_URL` as the PG* variables of `pg_dump`, `pg_restore` and `psql`.
 *
 * Those don't know where Gustwork finds a private certificate authority: NODE_EXTRA_CA_CERTS means nothing
 * to them, and without a `root.crt` in the home directory (`hasRootCert`) they refuse any address that asks
 * for a verified certificate. So one that names no authority gets that file, or else the system's (gustwork#462).
 */
export function libpqEnv(url: string, env: Record<string, string | undefined>, hasRootCert: boolean): Record<string, string> {
  const u = new URL(url);
  const out: Record<string, string> = {
    PGHOST: u.hostname,
    PGPORT: u.port || "5432",
    PGUSER: decodeURIComponent(u.username),
    PGPASSWORD: decodeURIComponent(u.password),
    PGDATABASE: decodeURIComponent(u.pathname.slice(1)),
  };
  for (const [param, name] of [["sslmode", "PGSSLMODE"], ["sslrootcert", "PGSSLROOTCERT"], ["sslcert", "PGSSLCERT"], ["sslkey", "PGSSLKEY"]] as const) {
    const value = u.searchParams.get(param);
    if (value) out[name] = value;
  }
  const mode = out.PGSSLMODE ?? env.PGSSLMODE;
  // Encrypted without checking the certificate: a word only Gustwork's own driver knows.
  if (mode === "no-verify") out.PGSSLMODE = "require";
  if (mode?.startsWith("verify-") && !out.PGSSLROOTCERT && !env.PGSSLROOTCERT) {
    if (env.NODE_EXTRA_CA_CERTS) out.PGSSLROOTCERT = env.NODE_EXTRA_CA_CERTS;
    // Postgres allows the system's authorities only together with a check of the name.
    else if (mode === "verify-full" && !hasRootCert) out.PGSSLROOTCERT = "system";
  }
  return out;
}
