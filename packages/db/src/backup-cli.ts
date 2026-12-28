/**
 * `pnpm gustwork backup` and `pnpm gustwork restore`: see docs/backup-and-restore.md.
 *
 * By default the Postgres tools run inside the docker compose `postgres` service,
 * so their version always matches the server. --local uses pg_dump, pg_restore and
 * psql from PATH against DATABASE_URL instead (managed databases, Kubernetes jobs).
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, createReadStream, existsSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  DATA_TABLES,
  DUMP_FILE,
  INTERRUPT_RUNS_SQL,
  MANIFEST_FILE,
  MANIFEST_FORMAT,
  type Manifest,
  backupName,
  checkRestorable,
  keyFingerprint,
  libpqEnv,
  parseCounts,
  rowCountMismatches,
} from "./backup";
import { MIGRATIONS } from "./migrations";

/** Migrations are append-only, so how many this code knows is its schema level. */
const SCHEMA_LEVEL = MIGRATIONS.length;

const root = resolve(import.meta.dirname, "../../..");
/** pnpm runs this from packages/db; paths the user typed are relative to where they ran it. */
const cwd = process.env.INIT_CWD ?? process.cwd();
const gustworkVersion = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;

const USAGE = `Usage:
  pnpm gustwork backup [--out <dir>] [--local]
  pnpm gustwork restore <dir> [--force] [--ignore-key-mismatch] [--local]

  --local                 use pg_dump/pg_restore/psql from PATH and DATABASE_URL
                          instead of the docker compose postgres service
  --force                 restore over a database that already has data
  --ignore-key-mismatch   restore even though GUSTWORK_SECRET_KEY differs from the backup's`;

// ── Postgres access ─────────────────────────────────────────────────────────

interface Pg {
  /**
   * argv for a Postgres client tool, plus the environment it needs. `connect: false`
   * leaves out the connection flags, for `pg_restore -f -`, which only converts a dump to SQL.
   */
  tool(name: "pg_dump" | "pg_restore" | "psql", args: string[], connect?: boolean): { argv: string[]; env: NodeJS.ProcessEnv };
}

function composePg(): Pg {
  const file = process.env.GUSTWORK_COMPOSE_FILE ?? join(root, "docker-compose.yml");
  const user = process.env.POSTGRES_USER ?? "gustwork";
  const db = process.env.POSTGRES_DB ?? "gustwork";
  return {
    tool: (name, args, connect = true) => ({
      argv: ["docker", "compose", "-f", file, "exec", "-T", "postgres", name, ...(connect ? ["-U", user, "-d", db] : []), ...args],
      env: process.env,
    }),
  };
}

/** Connection details go in PG* variables, not argv, so the password never shows in `ps`. */
function localPg(): Pg {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error("DATABASE_URL is not set");
  const env = { ...process.env, ...libpqEnv(raw, process.env, existsSync(join(homedir(), ".postgresql", "root.crt"))) };
  return { tool: (name, args) => ({ argv: [name, ...args], env }) };
}

type Stdio = "inherit" | "pipe" | number;

function run(pg: Pg, name: "pg_dump" | "pg_restore" | "psql", args: string[], io: { stdin?: Stdio; stdout?: Stdio; connect?: boolean } = {}) {
  const { argv, env } = pg.tool(name, args, io.connect);
  return spawn(argv[0]!, argv.slice(1), { env, stdio: [io.stdin ?? "ignore", io.stdout ?? "pipe", "inherit"] });
}

/** Resolves with the child's stdout, unless `collect` is false (its stdout is piped elsewhere). */
function wait(child: ReturnType<typeof spawn>, what: string, collect = true): Promise<string> {
  let out = "";
  if (collect) child.stdout?.on("data", (d: Buffer) => (out += d.toString()));
  return new Promise((ok, fail) => {
    child.on("error", (e) => fail(new Error(`${what}: ${e.message}`)));
    child.on("close", (code) => (code === 0 ? ok(out) : fail(new Error(`${what} exited with code ${code}`))));
  });
}

const PSQL_ARGS = ["-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1"];
const sql = (pg: Pg, query: string) => wait(run(pg, "psql", [...PSQL_ARGS, "-c", `set client_min_messages = warning; ${query}`]), "psql");

/**
 * Exact rows per table, in one statement. Tables in `only` that don't exist are skipped,
 * so it works on an empty database too.
 */
const countRowsSql = (only?: readonly string[]) => `
  select t.table_name, (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from public.%I', t.table_name), false, true, '')))[1]::text
  from information_schema.tables t
  where t.table_schema = 'public' and t.table_type = 'BASE TABLE'${only ? ` and t.table_name in (${only.map((n) => `'${n}'`).join(", ")})` : ""}
  order by 1`;

/**
 * A psql session holding a repeatable-read transaction whose snapshot pg_dump reuses,
 * so the row counts in the manifest describe exactly the data in the dump even while
 * Gustwork keeps running.
 */
function snapshotSession(pg: Pg) {
  const child = run(pg, "psql", PSQL_ARGS, { stdin: "pipe" });
  let buffer = "";
  const waiters: ((s: string) => void)[] = [];
  child.stdout!.on("data", (d: Buffer) => {
    buffer += d.toString();
    let i: number;
    while ((i = buffer.indexOf("__gustwork_done__\n")) >= 0) {
      const chunk = buffer.slice(0, i);
      buffer = buffer.slice(i + "__gustwork_done__\n".length);
      waiters.shift()?.(chunk);
    }
  });
  const exited = wait(child, "psql");
  exited.catch(() => {});
  const query = (q: string) =>
    new Promise<string>((ok, fail) => {
      waiters.push(ok);
      exited.catch(fail);
      child.stdin!.write(`${q.trim().replace(/;?$/, ";")}\n\\echo __gustwork_done__\n`);
    });
  return { query, end: async () => (child.stdin!.end("commit;\n"), await exited) };
}

// ── Commands ────────────────────────────────────────────────────────────────

async function backup(pg: Pg, outArg: string | undefined) {
  const dir = resolve(cwd, outArg ?? backupName());
  if (existsSync(join(dir, MANIFEST_FILE))) throw new Error(`${dir} already holds a backup`);
  mkdirSync(dir, { recursive: true });

  const session = snapshotSession(pg);
  await session.query("begin isolation level repeatable read read only");
  const snapshot = (await session.query("select pg_export_snapshot()")).trim();
  const postgresVersion = (await session.query("show server_version")).trim();
  const rowCounts = parseCounts(await session.query(countRowsSql()));

  const dumpPath = join(dir, DUMP_FILE);
  const fd = openSync(dumpPath, "w", 0o600);
  try {
    await wait(run(pg, "pg_dump", ["-Fc", "--no-owner", "--no-privileges", `--snapshot=${snapshot}`], { stdout: fd }), "pg_dump");
  } finally {
    closeSync(fd);
    await session.end();
  }

  const manifest: Manifest = {
    format: MANIFEST_FORMAT,
    gustworkVersion,
    schemaLevel: SCHEMA_LEVEL,
    createdAt: new Date().toISOString(),
    postgresVersion,
    dump: { file: DUMP_FILE, sha256: await sha256(dumpPath), bytes: statSync(dumpPath).size },
    secretKeyFingerprint: keyFingerprint(process.env.GUSTWORK_SECRET_KEY),
    rowCounts,
  };
  writeFileSync(join(dir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });

  const rows = Object.values(rowCounts).reduce((a, b) => a + b, 0);
  console.log(`Backed up ${rows} rows in ${Object.keys(rowCounts).length} tables to ${dir}`);
  if (!manifest.secretKeyFingerprint) console.warn("GUSTWORK_SECRET_KEY is not set here. Store the install's key with this backup's records: without it, provider keys can't be restored.");
  else console.log("The backup does not contain GUSTWORK_SECRET_KEY. Keep the key in your secret manager: a restore needs it.");
}

async function restore(pg: Pg, dirArg: string, opts: { force: boolean; ignoreKeyMismatch: boolean }) {
  const dir = resolve(cwd, dirArg);
  const manifest = JSON.parse(readFileSync(join(dir, MANIFEST_FILE), "utf8")) as Manifest;
  const dumpPath = join(dir, manifest.dump.file);
  if ((await sha256(dumpPath)) !== manifest.dump.sha256) throw new Error(`${dumpPath} does not match its manifest: the backup is damaged or incomplete.`);

  const verdict = checkRestorable(
    manifest,
    {
      gustworkVersion,
      schemaLevel: SCHEMA_LEVEL,
      secretKeyFingerprint: keyFingerprint(process.env.GUSTWORK_SECRET_KEY),
      otherKeyFingerprints: `${process.env.GUSTWORK_SECRET_KEY_PREVIOUS ?? ""},${process.env.GUSTWORK_SECRET_KEY_NEXT ?? ""}`
        .split(/[\s,]+/)
        .filter(Boolean)
        .map((k) => keyFingerprint(k)!),
    },
    { ignoreKeyMismatch: opts.ignoreKeyMismatch },
  );
  if (!verdict.ok) throw new Error(verdict.reason);

  const inUse = Object.entries(parseCounts(await sql(pg, countRowsSql(DATA_TABLES)))).filter(([, n]) => n > 0);
  if (inUse.length && !opts.force) {
    throw new Error(`This database already has data (${inUse.map(([t, n]) => `${n} ${t}`).join(", ")}). Restore replaces all of it: back it up first, stop the web app and worker (\`docker compose stop web worker\`), then pass --force.`);
  }

  console.log(`Restoring the backup from ${manifest.createdAt} (Gustwork ${manifest.gustworkVersion}, schema level ${manifest.schemaLevel})...`);
  await replaceSchemas(pg, dumpPath);

  const mismatches = rowCountMismatches(manifest.rowCounts, parseCounts(await sql(pg, countRowsSql())));
  if (mismatches.length) throw new Error(`The restored database doesn't match the backup:\n  ${mismatches.join("\n  ")}`);

  const interrupted = (await sql(pg, `with r as (${INTERRUPT_RUNS_SQL} returning 1) select count(*) from r`)).trim();
  const rows = Object.values(manifest.rowCounts).reduce((a, b) => a + b, 0);
  console.log(`Restored ${rows} rows; every table matches the backup.`);
  if (interrupted !== "0") console.log(`Marked ${interrupted} run(s) that were in progress as interrupted.`);
  for (const w of verdict.warnings) console.warn(`Warning: ${w}`);
  if (verdict.upgradeSchema) console.log("This backup is from an older schema: run `pnpm gustwork migrate` before starting Gustwork.");
  console.log("Next: start the web app and worker (`docker compose up -d`). Sandboxes and warm pools rebuild themselves.");
}

/**
 * Drops Gustwork's schemas and loads the dump in ONE transaction, so a restore that
 * fails part way (a damaged dump, an object the server can't create, a dropped
 * connection, Ctrl-C) rolls back and leaves the old database exactly as it was.
 *
 * `pg_restore -f -` only converts the dump to SQL; psql runs it between our own
 * `begin` and `commit`, and the drops go first so tables a newer migration added
 * can't linger. `commit` is sent only after pg_restore has exited cleanly; otherwise
 * psql gets `rollback` (and the server rolls back anyway if psql dies or the
 * connection drops before then).
 */
async function replaceSchemas(pg: Pg, dumpPath: string) {
  const psql = run(pg, "psql", PSQL_ARGS, { stdin: "pipe" });
  const applied = wait(psql, "psql (restore)");
  applied.catch(() => {});
  const send = (text: string) => new Promise<void>((ok) => (psql.stdin!.write(text) ? ok() : psql.stdin!.once("drain", ok)));
  psql.stdin!.on("error", () => {}); // psql exiting early (ON_ERROR_STOP) is reported through `applied`
  await send(
    "set client_min_messages = warning;\nbegin;\n" +
      "drop schema if exists pgboss cascade; drop schema if exists drizzle cascade; drop schema if exists public cascade; create schema public;\n",
  );

  const fd = openSync(dumpPath, "r");
  let converted: Promise<string>;
  try {
    const restore = run(pg, "pg_restore", ["--no-owner", "--no-privileges", "--exit-on-error", "-f", "-"], { stdin: fd, stdout: "pipe", connect: false });
    restore.stdout!.pipe(psql.stdin!, { end: false });
    // If psql stops early (ON_ERROR_STOP), nothing reads pg_restore's output any more: stop it.
    psql.on("close", () => restore.exitCode === null && restore.kill());
    converted = wait(restore, "pg_restore", false);
    await converted.catch(() => {});
  } finally {
    closeSync(fd);
  }

  try {
    await converted;
  } catch (err) {
    psql.stdin!.end("rollback;\n");
    await applied.catch(() => {});
    throw new Error(`${(err as Error).message}. Nothing was changed: the database still holds its old data.`);
  }
  psql.stdin!.end("commit;\n");
  try {
    await applied;
  } catch (err) {
    throw new Error(`${(err as Error).message}. Nothing was changed: the restore was rolled back and the database still holds its old data.`);
  }
}

function sha256(path: string): Promise<string> {
  return new Promise((ok, fail) => {
    const h = createHash("sha256");
    createReadStream(path)
      .on("data", (d) => h.update(d))
      .on("end", () => ok(h.digest("hex")))
      .on("error", fail);
  });
}

// ── Entry point ─────────────────────────────────────────────────────────────

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: "string" },
    local: { type: "boolean", default: false },
    force: { type: "boolean", default: false },
    "ignore-key-mismatch": { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

const [command, target] = positionals;
try {
  const pg = values.local ? localPg() : composePg();
  if (command === "backup" && !values.help) await backup(pg, values.out ?? target);
  else if (command === "restore" && target && !values.help) await restore(pg, target, { force: values.force, ignoreKeyMismatch: values["ignore-key-mismatch"] });
  else {
    console.log(USAGE);
    process.exitCode = values.help ? 0 : 1;
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
