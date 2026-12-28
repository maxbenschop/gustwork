/**
 * HALL-48: source rules that keep tenant scoping true where row-level security can't help.
 *
 * - `organizations` has no organization_id, so a read of it must say which one: a filter on its
 *   id or slug (or the scoped organization, CURRENT_ORGANIZATION). Reading the whole table is for
 *   a short reviewed list.
 * - The handles that see past the policies (or would, as a superuser) are only for a short
 *   reviewed list of files: the system handle, createDb, and the resolver's handle.
 *
 * And one that keeps queries apart (gustwork#438): a transaction holds one connection, and the next
 * major version of `pg` refuses a query on a connection that is still busy with another.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../../..");

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".next" || name === "test" || name === "dist" || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, out);
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) && !name.endsWith(".d.ts")) out.push(path);
  }
  return out;
}
const files = [...sources(join(ROOT, "apps")), ...sources(join(ROOT, "packages"))].map((path) => ({ path: relative(ROOT, path), text: readFileSync(path, "utf8") }));

/** Files that read every organization, and why. */
const READS_EVERY_ORGANIZATION: Record<string, string> = {
  "apps/worker/src/audit-retention.ts": "purges each organization's old audit events, on the system handle",
  "apps/worker/src/scope.ts": "lists organizations to run a scheduled job once for each, on the system handle",
  "packages/db/src/seed.ts": "development data",
  "apps/worker/scripts/load-test.ts": "the load test (docs/scaling.md): finds its own organization by name, and refuses a database with any other",
  "packages/db/src/operations.ts": "purgeDueOrganizations: finds the organizations whose deletion is due, on the system handle",
  "apps/console/src/app.ts": "the operator console's list of organizations (name, address, region, state), on the system handle",
};

/** Files that may use a handle row-level security doesn't limit (or that has no scope), and why. */
const UNSCOPED_HANDLES: Record<string, Record<string, string>> = {
  systemDb: {
    "packages/db/src/tenancy.ts": "defines it",
    "packages/db/src/index.ts": "exports it",
    "apps/worker/src/scope.ts": "lists organizations for jobs that cover every one",
    "apps/worker/scripts/gustwork.ts": "the server CLI's `secrets status` and `secrets rotate`: every organization's data keys and stored secrets",
    "apps/console/src/index.ts": "the operator console (hosted only): organizations, grants, workers; tenant data only through withSupportAccess",
    "apps/worker/src/index.ts": "audit retention, deleting organizations whose deletion is due, clearing this worker's sandboxes from every organization's runs at start, run counts for /metrics, and hosted fair queueing and billing (claimable runs, daily usage)",
  },
  createDb: {
    "packages/db/src/index.ts": "defines it",
    "packages/db/src/seed.ts": "development data",
    "apps/worker/scripts/gustwork.ts": "the server CLI: doctor and migration status (system), and auth link before setup",
    "apps/worker/scripts/check-attach.ts": "an operator's smoke test on a development install",
    "apps/worker/scripts/load-test.ts": "the load test (docs/scaling.md), on a database of its own: seeds and cleans up its organization and reads the results",
  },
  resolverDb: {
    "packages/db/src/tenancy.ts": "defines it",
    "packages/db/src/index.ts": "exports it",
    "apps/web/lib/db.ts": "organizationFor, before the request's handle is scoped",
    "apps/web/proxy.ts": "organizationFor, before the request's handle is scoped",
    "apps/web/lib/api.ts": "the organization of an API token",
    "apps/web/lib/scim-route.ts": "the organization of a SCIM token",
    "apps/web/lib/first-run.ts": "first-run setup, before there is an organization",
    "apps/web/lib/schema-check.ts": "the migrations table and the database role, at start",
    "apps/web/lib/health.ts": "the readiness probe: select 1 and the migrations table, with no organization to scope to",
    "apps/worker/scripts/gustwork.ts": "auth link: the install's organization",
    "apps/worker/scripts/offline-e2e.ts": "the offline test's driver: the install's organization, as gustwork.ts finds it",
  },
};

/** A statement from `start` to the end of its chain: the next `;`, or a blank line. */
function statementAfter(text: string, start: number): string {
  const rest = text.slice(start);
  const end = rest.search(/;|\n\s*\n/);
  return end < 0 ? rest : rest.slice(0, end);
}

describe("tenant scoping in the source", () => {
  it("reads of organizations filter on its id or slug, outside a reviewed list", () => {
    const offenders: string[] = [];
    for (const { path, text } of files) {
      if (READS_EVERY_ORGANIZATION[path]) continue;
      for (const m of text.matchAll(/\.(from|update|delete|innerJoin|leftJoin|rightJoin|fullJoin)\(organizations\b/g)) {
        const statement = statementAfter(text, m.index);
        if (/organizations\.(id|slug)\b|CURRENT_ORGANIZATION/.test(statement)) continue;
        const line = text.slice(0, m.index).split("\n").length;
        offenders.push(`${path}:${line}`);
      }
    }
    expect(offenders, "say which organization: where(eq(organizations.id, …)), or CURRENT_ORGANIZATION for the scoped one").toEqual([]);
  });

  it("finds the reads it is meant to check", () => {
    // A guard on the guard: if the pattern stopped matching, the test above would pass vacuously.
    const reads = files.filter((f) => /\.from\(organizations\b/.test(f.text));
    expect(reads.length).toBeGreaterThan(5);
  });

  for (const [handle, allowed] of Object.entries(UNSCOPED_HANDLES)) {
    it(`${handle} is only used in reviewed files`, () => {
      const users = files.filter((f) => new RegExp(`\\b${handle}\\b`).test(f.text)).map((f) => f.path);
      expect(users.filter((p) => !allowed[p]).sort(), `${handle} sees past (or isn't scoped by) row-level security: use orgDb, contextDb or the request's db, or review this use and add it here`).toEqual([]);
    });
  }
});

/** The text of a call's arguments: from its opening bracket to the matching one. */
function argumentsAt(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if ("([{".includes(text[i]!)) depth++;
    else if (")]}".includes(text[i]!) && --depth === 0) return text.slice(open, i + 1);
  }
  return text.slice(open);
}

/** Every place in a source file that runs queries side by side on a handle that is, or may be, a transaction. */
function parallelOnTransaction(text: string): { line: number; handle: string }[] {
  const found: { line: number; handle: string }[] = [];
  for (const m of text.matchAll(/\bPromise\.all(?:Settled)?\(/g)) {
    // Transactions opened inside it each have a connection of their own.
    let args = argumentsAt(text, m.index + m[0].length - 1);
    for (let own = args.search(/\btransaction\(/); own >= 0; own = args.search(/\btransaction\(/)) {
      args = args.slice(0, own) + args.slice(own + "transaction".length + argumentsAt(args, own + "transaction".length).length);
    }
    // `tx` by name, or a parameter of the function around it whose type lets a transaction in.
    const before = text.slice(0, m.index);
    const around = before.slice(Math.max(0, before.search(/\n(?:export )?(?:default )?(?:async )?(?:function|const|class)\b(?![\s\S]*\n(?:export )?(?:default )?(?:async )?(?:function|const|class)\b)/)));
    const typed = [...around.matchAll(/(\w+)\??:\s*(?:[^,()=;{}]*\b(?:Tx|Reader|Handle)\b|Pick<\s*(?:Db|typeof db)\b)/g)].map((p) => p[1]!);
    const handle = ["tx", ...typed].find((name) => new RegExp(`\\b${name}\\b`).test(args));
    if (handle) found.push({ line: before.split("\n").length, handle });
  }
  return found;
}

describe("one query at a time in a transaction", () => {
  it("nothing runs queries side by side on a handle that may be a transaction", () => {
    const offenders = files.flatMap(({ path, text }) => parallelOnTransaction(text).map((o) => `${path}:${o.line} (${o.handle})`));
    expect(offenders, "a transaction holds one connection: await these queries one after another").toEqual([]);
  });

  it("finds what it is meant to find", () => {
    const at = (text: string) => parallelOnTransaction(text).map((o) => o.handle);
    expect(at("\nasync function a() {\n  await db.transaction(async (tx) => {\n    await Promise.all([tx.select(), tx.select()]);\n  });\n}")).toEqual(["tx"]);
    expect(at("\nasync function b(orgId: string, from: Tx | typeof db = db) {\n  return Promise.all([from.select(), from.select()]);\n}")).toEqual(["from"]);
    expect(at('\nexport async function c(db: Pick<Db, "select">, ids: string[]) {\n  return Promise.allSettled(ids.map((id) => one(db, id)));\n}')).toEqual(["db"]);
    // On the pool each query gets a connection, and so does each transaction.
    expect(at("\nasync function d(from: Reader) {\n  return from.select();\n}\n\nasync function e() {\n  return Promise.all([db.select(), db.select()]);\n}")).toEqual([]);
    expect(at("\nasync function f() {\n  return Promise.all(ids.map((id) => db.transaction((tx) => tx.delete(id))));\n}")).toEqual([]);
  });
});
