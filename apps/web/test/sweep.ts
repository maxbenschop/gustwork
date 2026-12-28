/**
 * Sweeps: every server action, API route and page, called as one person with ids that aren't theirs.
 * tenancy.test.ts does it across organizations, cross-team/ across the teams of one.
 *
 * - They run on PGlite with Gustwork's migrations, connected as gustwork_app as the web app is.
 * - Each call runs in a transaction that is undone afterwards (`attempt`). So every call starts from the
 *   same rows, and the person is still signed in after signing out, being removed or losing a role.
 * - A trigger on every table records each row a call writes, before and after. A check reads those,
 *   which is much faster than comparing every table and says exactly what changed.
 * - Actions, routes and pages are found from the source, and what to send them comes from the names of
 *   their parameters and form fields (sweep-seed.ts), so a new one is covered without touching a test.
 *
 * The test file imports sweep-mocks.ts first.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { INSTALL_TABLES, type BaseClient, type BasePool, type Db } from "@gustwork/db";
import { migratedPglite, pglitePool, pgliteSystemDb } from "@gustwork/db/testing";
import { request } from "./sweep-request";

export const ROOT = resolve(import.meta.dirname, "..");

// ── The database ────────────────────────────────────────────────────────────────────────────

/** A row a call wrote, as JSON: before (null for an insert) and after (null for a delete). */
export interface Change {
  table: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

/** What a call answered, whether that was a success, and what it wrote. */
export interface Outcome {
  answer: string;
  ok: boolean;
  changes: Change[];
  /** Where it used `db` inside a transaction (see `watched`). */
  secondConnection: string | null;
}

let pg: PGlite;
let undoing = false;
let busy = 0;
let secondConnection: string | null = null;

type Send = (query: string | { text: string }, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
/** Past row-level security, for the sweep's own statements. */
const superuser: Send = async (query, values) => {
  const client = await pglitePool(pg, { role: null }).connect();
  try {
    return await (client.query as unknown as Send)(query, values);
  } finally {
    client.release();
  }
};

/** Starts the database, fills it with `seed` and turns the recorder on. */
export async function startSweep<T>(seed: (system: Db) => Promise<T>): Promise<T> {
  // Whatever this machine is set up with stays out of it.
  for (const name of Object.keys(process.env)) if (/^(GUSTWORK|GITHUB|GITLAB|DATABASE)_/.test(name)) delete process.env[name];
  process.env.GUSTWORK_SECRET_KEY = Buffer.alloc(32, 7).toString("base64");
  process.env.GITHUB_TOKEN = "not-a-token";
  process.env.GUSTWORK_NOTION_CLIENT_ID = process.env.GUSTWORK_NOTION_CLIENT_SECRET = "not-an-app";
  pg = await migratedPglite();
  request.pool = pool;
  const seeded = await seed(pgliteSystemDb(pg));
  await superuser("create table sweep_changes (n bigint generated always as identity, name text, old jsonb, new jsonb)");
  await superuser(`
    create function sweep_record() returns trigger language plpgsql security definer as $$
    begin
      if tg_op <> 'UPDATE' or to_jsonb(old) <> to_jsonb(new) then
        insert into sweep_changes (name, old, new) values (tg_table_name, case when tg_op <> 'INSERT' then to_jsonb(old) end, case when tg_op <> 'DELETE' then to_jsonb(new) end);
      end if;
      return null;
    end $$`);
  await superuser(`
    do $$ declare t text; begin
      for t in select relname from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' and relname <> 'sweep_changes' loop
        execute format('create trigger sweep_record after insert or update or delete on %I for each row execute function sweep_record()', t);
      end loop;
    end $$`);
  return seeded;
}

/** The tables without a row of `organizationId`, to see that a seed left none out. */
export async function tablesWithout(organizationId: string): Promise<string[]> {
  const { rows } = await superuser("select table_name as t from information_schema.columns where table_schema = 'public' and column_name = 'organization_id' order by 1");
  const empty: string[] = [];
  for (const { t } of rows) if (!(String(t) in INSTALL_TABLES) && !(await superuser(`select 1 from "${t}" where organization_id = $1 limit 1`, [organizationId])).rows.length) empty.push(String(t));
  return empty;
}

const inTransaction = new AsyncLocalStorage<true>();

/**
 * The app's `db`, noticing when it is used inside `db.transaction()`. In production such a query waits for
 * a second connection while it holds one: enough of them at once and the pool is stuck for good.
 * Here there is one connection, so it would wait forever; it fails instead, and `attempt` says where.
 */
export function watched(db: Db): Db {
  return new Proxy(db, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key);
      if (typeof value !== "function") return value;
      if (key !== "transaction") return (value as (...a: unknown[]) => unknown).bind(target);
      return (work: (tx: unknown) => Promise<unknown>, config?: never) => target.transaction((tx) => inTransaction.run(true, () => work(tx)), config);
    },
  });
}

/** The app's connections. While a call is being undone, the transactions it opens are savepoints in the one around it. */
const pool: BasePool = {
  async connect(): Promise<BaseClient> {
    if (inTransaction.getStore()) {
      const at = new Error("A query on `db` inside `db.transaction()`: use `tx`.");
      const frames = at.stack?.split("\n").filter((l) => /\/apps\/web\/(app|lib)\/|\/packages\/[\w-]+\/src\//.test(l)).map((l) => l.trim().replace(ROOT, "").slice(3));
      secondConnection ??= frames?.slice(0, 4).join(" < ") || "somewhere";
      throw at;
    }
    busy++;
    const client = await pglitePool(pg).connect();
    const send = client.query as unknown as Send;
    const undo = async (name: string) => {
      await send(`rollback to savepoint ${name}`);
      return send(`release savepoint ${name}`);
    };
    let transaction = false;
    const query: Send = async (q, values) => {
      if (!undoing) return send(q, values);
      const text = (typeof q === "string" ? q : q.text).trim().toLowerCase();
      if (text.startsWith("begin")) {
        transaction = true;
        return send("savepoint app");
      }
      if (text === "commit" || text === "rollback") {
        transaction = false;
        return text === "commit" ? send("release savepoint app").catch(() => undo("app")) : undo("app");
      }
      if (transaction) return send(q, values);
      // On its own, a statement that fails must leave the transaction around it usable.
      await send("savepoint one");
      try {
        const result = await send(q, values);
        await send("release savepoint one");
        return result;
      } catch (e) {
        await undo("one");
        throw e;
      }
    };
    let released = false;
    return {
      query: query as unknown as BaseClient["query"],
      release: () => {
        if (!released) (released = true), busy--, client.release();
      },
    };
  },
};

/** Longer than any call takes; a call that needs it is stuck. */
const STUCK_MS = 20_000;

/** Calls `fn`, returns what it answered and wrote, and undoes it. */
export async function attempt(fn: () => unknown, read: (value: unknown) => string | Promise<string> = (v) => JSON.stringify(v ?? null)): Promise<Outcome> {
  await superuser("begin");
  undoing = true;
  secondConnection = null;
  let timer: NodeJS.Timeout | undefined;
  try {
    const stuck = new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error(`Still waiting after ${STUCK_MS / 1000} seconds.`)), STUCK_MS)));
    const { answer, ok } = await Promise.race([answerOf(fn, read), stuck]);
    await Promise.race([settled(), stuck]);
    const { rows } = await superuser("select name, old, new from sweep_changes order by n");
    return { answer, ok, secondConnection, changes: rows.map((r) => ({ table: String(r.name), before: r.old as Change["before"], after: r.new as Change["after"] })) };
  } finally {
    clearTimeout(timer);
    undoing = false;
    await superuser("rollback");
  }
}

/** Waits for what the call left running: `after`, and queries nobody waited for. */
async function settled() {
  while (request.deferred.length) await Promise.allSettled(request.deferred.splice(0));
  do await new Promise((r) => setImmediate(r));
  while (busy);
}

async function answerOf(fn: () => unknown, read: (value: unknown) => string | Promise<string>): Promise<{ answer: string; ok: boolean }> {
  try {
    const value = await fn();
    if (value instanceof Response) {
      // A stream that stays open says nothing yet; that it opened is the answer.
      const live = /event-stream/.test(value.headers.get("content-type") ?? "");
      if (live) await value.body?.cancel();
      return { ok: value.status < 400, answer: `${value.status} ${value.headers.get("location") ?? ""} ${live ? "(live)" : await value.text()}` };
    }
    const failed = typeof value === "object" && value !== null && (("ok" in value && value.ok === false) || ("error" in value && !!value.error));
    return { ok: !failed, answer: await read(value) };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { ok: /^NEXT_REDIRECT (?!\/sign-in)/.test(message), answer: message };
  }
}

// ── The source ──────────────────────────────────────────────────────────────────────────────

function files(dir: string, name: RegExp, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry.startsWith(".")) continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) files(path, name, out);
    else if (name.test(entry)) out.push(path);
  }
  return out;
}

export interface Parameter {
  name: string;
  form: boolean;
}
export interface Action {
  /** `(app)/inbox/actions.ts muteSession`. */
  label: string;
  file: string;
  name: string;
  params: Parameter[];
  /** The form fields its source names. */
  fields: string[];
  call: (...args: unknown[]) => unknown;
}

const FIELD = [/\(\s*fd\s*,\s*"([\w.-]+)"/g, /fd\.(?:get|getAll|has)\("([\w.-]+)"\)/g, /\bfd: FormData, \w+ = "([\w.-]+)"/g];
const fieldsIn = (source: string) => FIELD.flatMap((re) => [...source.matchAll(re)].map((m) => m[1]!));

const actionFiles = files(join(ROOT, "app"), /^actions\.ts$/);

/** Fields the source reads by a name it computes, `for (const k of KINDS) fd.get(k)`. sweepActions says when one is missing. */
const COMPUTED = [
  ...["modelsMode", "environmentsMode", "toolsMode", "environments", "tools"],
  ...["sessions", "messages", "run_events", "sandbox_logs", "model_call_bodies", "doc_pages", "archived_code_index"],
  ...["in_progress", "in_review", "done", "code_search", "read_file", "find_symbol"],
];

/** Every form field any action reads: `field(fd, "x")`, `fd.get("x")`, `fd.getAll("x")`, or a helper's `key = "x"`. */
export const formFields = [...new Set([...COMPUTED, ...[...actionFiles, ...files(join(ROOT, "lib"), /(?<!\.test)\.ts$/)].flatMap((f) => fieldsIn(readFileSync(f, "utf8")))])];

/** Every server action, from the source: `export async function name(a: T, fd: FormData)`. */
export async function serverActions(): Promise<Action[]> {
  const out: Action[] = [];
  for (const file of actionFiles) {
    const source = readFileSync(file, "utf8");
    const exports = (await import(file)) as Record<string, unknown>;
    const found = [...source.matchAll(/^export async function (\w+)\(([^)]*)\)/gm)];
    const missed = Object.keys(exports).filter((name) => !found.some((m) => m[1] === name));
    if (missed.length) throw new Error(`The sweep can't read ${missed.join(", ")} in ${relative(ROOT, file)}: declare it as \`export async function\`.`);
    found.forEach((m, i) => {
      const params = m[2]!.split(",").map((p) => p.trim()).filter(Boolean);
      out.push({
        label: `${relative(join(ROOT, "app"), file)} ${m[1]}`,
        file: relative(join(ROOT, "app"), file),
        name: m[1]!,
        params: params.map((p) => ({ name: /^\w+/.exec(p)![0], form: /:\s*FormData\b/.test(p) })),
        fields: [...new Set(fieldsIn(source.slice(m.index, found[i + 1]?.index)))],
        call: exports[m[1]!] as Action["call"],
      });
    });
  }
  return out;
}

export interface Route {
  /** `api/v1/runs/[runId]/cancel POST`. */
  label: string;
  method: string;
  /** With `[param]`s, as Next.js serves it. */
  path: string;
  source: string;
  call: (req: Request, context: { params: Promise<Record<string, string>> }) => unknown;
}

/** Every handler of every route.ts. */
export async function routes(): Promise<Route[]> {
  const out: Route[] = [];
  for (const file of files(join(ROOT, "app"), /^route\.ts$/)) {
    const handlers = (await import(file)) as Record<string, unknown>;
    const path = urlOf(file);
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
      if (typeof handlers[method] === "function") out.push({ label: `${path} ${method}`, method, path, source: readFileSync(file, "utf8"), call: handlers[method] as Route["call"] });
    }
  }
  return out;
}

export interface Page {
  /** With `[param]`s, as Next.js serves it. */
  path: string;
  source: string;
  render: (props: { params: Promise<Record<string, string>>; searchParams: Promise<Record<string, string>> }) => unknown;
}

/** Every page. */
export async function pages(): Promise<Page[]> {
  const out: Page[] = [];
  for (const file of files(join(ROOT, "app"), /^page\.tsx$/)) {
    const path = urlOf(file);
    out.push({ path, source: readFileSync(file, "utf8"), render: ((await import(file)) as { default: Page["render"] }).default });
  }
  return out;
}

/** app/(app)/runs/[runId]/page.tsx → /runs/[runId] */
const urlOf = (file: string) => `/${relative(join(ROOT, "app"), file).replace(/\([^)]*\)\//g, "").replace(/\/?(page\.tsx|route\.ts)$/, "")}`;

/** A form that remembers which fields were read. */
export class ReadForm extends FormData {
  readonly read = new Set<string>();
  override get(name: string) {
    this.read.add(name);
    return super.get(name);
  }
  override getAll(name: string) {
    this.read.add(name);
    return super.getAll(name);
  }
  override has(name: string) {
    this.read.add(name);
    return super.has(name);
  }
}
