/**
 * HALL-48: tenant scoping. Every table but a short reviewed list carries organization_id and a
 * row-level security policy, unique keys are per organization, and a handle scoped to one
 * organization can neither read nor write another's rows. On PGlite, with the real migrations,
 * connected as gustwork_app as web and worker are on hosted.
 */
import type { PGlite } from "@electric-sql/pglite";
import { eq, sql } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { beforeAll, describe, expect, it } from "vitest";
import * as schema from "../src/schema";
import { DEFINER_FUNCTIONS, INSTALL_TABLES, resolve, scopedDb, systemRoleProblem, withOrganization, contextDb, createOrganization } from "../src/tenancy";
import { makeTableOwner, migratedPglite, pgliteDb, pglitePool, pgliteSystemDb } from "../src/testing";
import type { Db } from "../src/index";

const tables = (Object.values(schema) as unknown[]).filter((v): v is PgTable => v instanceof PgTable).map((t) => getTableConfig(t));
const tenantTables = tables.filter((t) => t.name !== "organizations" && !(t.name in INSTALL_TABLES));

/**
 * Unique keys that may leave organization_id out, and why. Anything else must include it, so two
 * organizations can use the same name, repository or issue key.
 */
const GLOBALLY_UNIQUE: Record<string, string> = {
  "invitations.token_hash": "hash of a random secret",
  "auth_sessions.token_hash": "hash of a random secret",
  "sign_in_links.token_hash": "hash of a random secret",
  "passkeys.credential_id": "random id an authenticator makes for one credential; the browser sends it to sign in",
  "api_tokens.token_hash": "hash of a random secret",
  "service_account_tokens.token_hash": "hash of a random secret",
  "device_codes.device_code_hash": "hash of a random secret",
  "device_codes.user_code": "random code the CLI shows; the resolver finds its organization by it",
  "sandbox_sessions.token_hash": "hash of a random secret",
  "github_claim_states.secret_hash": "hash of a random secret",
  "github_apps.organization_id": "one App per organization",
  "gitlab_connections.organization_id": "one GitLab connection per organization",
  "bitbucket_connections.organization_id": "one Bitbucket connection per organization",
  "azure_devops_connections.organization_id": "one Azure DevOps connection per organization",
  "scim_tokens.token_hash": "hash of a random secret",
  "verified_domains.domain": "a domain is verified by one organization at a time (partial index on verified ones): DNS has one owner",
};

/** A unique key led by a column that references a tenant row: the parent's id already scopes it. */
function scopedByParent(t: ReturnType<typeof getTableConfig>, first: string): boolean {
  return t.foreignKeys.some((fk) => {
    const ref = fk.reference();
    const parent = getTableConfig(ref.foreignTable).name;
    return ref.columns.length === 1 && ref.columns[0]!.name === first && parent !== "organizations" && !(parent in INSTALL_TABLES);
  });
}

describe("tenant schema", () => {
  it("every table has organization_id, unless it is on the reviewed list of install-level tables", () => {
    const missing = tenantTables.filter((t) => !t.columns.some((c) => c.name === "organization_id" && c.notNull)).map((t) => t.name);
    expect(missing, "add organizationId: tenantId() to these tables, or (only if the table belongs to the install, not an organization) list them in INSTALL_TABLES").toEqual([]);
    for (const name of Object.keys(INSTALL_TABLES)) expect(tables.some((t) => t.name === name), `${name} is listed in INSTALL_TABLES but is not a table`).toBe(true);
  });

  it("every tenant table has a row-level security policy on organization_id", () => {
    const missing = tenantTables.filter((t) => !t.policies.some((p) => /organization_id = gustwork_current_organization\(\)/.test(sqlText(p.using)))).map((t) => t.name);
    expect(missing, "add tenantRls() to these tables").toEqual([]);
  });

  it("every unique key of a tenant table includes organization_id or is scoped by a parent row", () => {
    const offenders: string[] = [];
    for (const t of tenantTables) {
      const keys: string[][] = [
        ...t.indexes.filter((i) => i.config.unique).map((i) => i.config.columns.map((c) => (c as { name: string }).name)),
        ...t.columns.filter((c) => c.isUnique).map((c) => [c.name]),
        ...t.primaryKeys.map((p) => p.columns.map((c) => c.name)),
        ...Object.values(t.uniqueConstraints ?? {}).map((u) => u.columns.map((c) => c.name)),
      ];
      for (const cols of keys) {
        if (cols.includes("organization_id")) continue;
        if (cols.length === 1 && GLOBALLY_UNIQUE[`${t.name}.${cols[0]}`]) continue;
        if (scopedByParent(t, cols[0]!)) continue;
        offenders.push(`${t.name} (${cols.join(", ")})`);
      }
    }
    expect(offenders, "make these unique per organization (lead with organization_id)").toEqual([]);
  });
});

/** Resolves when `p` fails with a database error matching `re` (drizzle wraps it in "Failed query"). */
async function failsWith(p: PromiseLike<unknown>, re: RegExp) {
  const err = await Promise.resolve(p).then(() => null, (e: unknown) => e as Error & { cause?: Error });
  expect(err, `expected a failure matching ${re}`).not.toBeNull();
  expect(`${err!.message} ${err!.cause?.message ?? ""}`).toMatch(re);
}

/** The SQL text of a drizzle `sql` template, for matching. */
function sqlText(s: unknown): string {
  const chunks = (s as { queryChunks?: unknown[] } | undefined)?.queryChunks ?? [];
  return chunks.map((c) => (typeof c === "string" ? c : ((c as { value?: string[] }).value ?? []).join(""))).join("");
}

describe("tenant scoping (Postgres)", { timeout: 60_000 }, () => {
  let pg: PGlite;
  let system: Db;
  let a: string;
  let b: string;
  const as = (org: string | null) => scopedDb(pglitePool(pg), () => org);

  beforeAll(async () => {
    pg = await migratedPglite();
    system = pgliteSystemDb(pg);
    const orgs = await system.insert(schema.organizations).values([{ name: "Acme", slug: "acme" }, { name: "Globex", slug: "globex" }]).returning();
    [a, b] = [orgs[0]!.id, orgs[1]!.id];
    for (const [org, name] of [[a, "acme"], [b, "globex"]] as const) {
      const [ws] = await system.insert(schema.workspaces).values({ organizationId: org, name, repo: `${name}/api` }).returning();
      await system.insert(schema.sessions).values({ organizationId: org, workspaceId: ws!.id, title: `${name} session`, issueKey: "ENG-1" });
      await system.insert(schema.codeRepos).values({ organizationId: org, repo: "shared/lib" });
    }
  }, 60_000);

  it("the database matches the schema: every tenant table has organization_id, RLS (not forced) and a policy", async () => {
    const { rows } = await pg.query<{ name: string; rls: boolean; forced: boolean; policies: number; org: boolean }>(`
      select c.relname as name, c.relrowsecurity as rls, c.relforcerowsecurity as forced,
        (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies,
        exists (select 1 from information_schema.columns k where k.table_name = c.relname and k.column_name = 'organization_id' and k.is_nullable = 'NO') as org
      from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' and c.relname <> 'gustwork_migrations'`);
    const tenant = rows.filter((r) => r.name !== "organizations" && !(r.name in INSTALL_TABLES));
    expect(tenant.length).toBe(tenantTables.length);
    expect(tenant.filter((r) => !(r.rls && !r.forced && r.policies > 0 && r.org)).map((r) => r.name)).toEqual([]);
    expect(rows.find((r) => r.name === "organizations")).toMatchObject({ rls: true, forced: false, policies: 1 });
  });

  it("only the reviewed functions run with their owner's rights", async () => {
    const { rows } = await pg.query<{ name: string }>(`select distinct proname as name from pg_proc where prosecdef and pronamespace = 'public'::regnamespace order by 1`);
    expect(rows.map((r) => r.name).sort(), "a SECURITY DEFINER function sees every organization's rows; review it and list it in DEFINER_FUNCTIONS").toEqual(Object.keys(DEFINER_FUNCTIONS).sort());
  });

  it("gustwork_app has no way past the policies", async () => {
    const { rows } = await pg.query<{ rolsuper: boolean; rolbypassrls: boolean }>(`select rolsuper, rolbypassrls from pg_roles where rolname = 'gustwork_app'`);
    expect(rows).toEqual([{ rolsuper: false, rolbypassrls: false }]);
  });

  it("a scoped handle sees only its own organization's rows, whatever the query asks for", async () => {
    const mine = await as(a).select().from(schema.workspaces);
    expect(mine.map((w) => w.name)).toEqual(["acme"]);
    const theirs = await system.select().from(schema.workspaces).where(eq(schema.workspaces.organizationId, b));
    expect(await as(a).select().from(schema.workspaces).where(eq(schema.workspaces.id, theirs[0]!.id))).toEqual([]);
    expect((await as(a).select().from(schema.organizations)).map((o) => o.name)).toEqual(["Acme"]);
    expect(await as(a).select().from(schema.organizations).where(eq(schema.organizations.id, b))).toEqual([]);
  });

  it("without an organization every tenant query returns nothing", async () => {
    expect(await as(null).select().from(schema.workspaces)).toEqual([]);
    expect(await as(null).select().from(schema.organizations)).toEqual([]);
  });

  it("can't change or delete another organization's rows", async () => {
    const [theirs] = await system.select().from(schema.workspaces).where(eq(schema.workspaces.organizationId, b));
    const updated = await as(a).update(schema.workspaces).set({ name: "pwned" }).where(eq(schema.workspaces.id, theirs!.id)).returning();
    const deleted = await as(a).delete(schema.workspaces).where(eq(schema.workspaces.id, theirs!.id)).returning();
    expect([updated, deleted]).toEqual([[], []]);
    await as(a).update(schema.organizations).set({ codeSearch: { kind: "sourcegraph", url: "https://evil" } as never }).where(eq(schema.organizations.id, b));
    const [org] = await system.select().from(schema.organizations).where(eq(schema.organizations.id, b));
    expect(org).toMatchObject({ name: "Globex", codeSearch: null });
    expect((await system.select().from(schema.workspaces).where(eq(schema.workspaces.id, theirs!.id)))[0]?.name).toBe("globex");
  });

  it("fills in organization_id on insert, and refuses rows for another organization", async () => {
    const [ws] = await as(a).insert(schema.workspaces).values({ name: "acme-2", repo: "acme/web" }).returning();
    expect(ws!.organizationId).toBe(a);
    await failsWith(as(a).insert(schema.workspaces).values({ organizationId: b, name: "planted", repo: "globex/x" }), /row-level security/);
    await expect(as(null).insert(schema.workspaces).values({ name: "nobody", repo: "x/y" })).rejects.toThrow();
  });

  it("names, repositories and issue keys are unique per organization, not across them", async () => {
    expect(await system.select().from(schema.codeRepos).where(eq(schema.codeRepos.repo, "shared/lib"))).toHaveLength(2);
    expect(await system.select().from(schema.sessions).where(eq(schema.sessions.issueKey, "ENG-1"))).toHaveLength(2);
    await as(a).insert(schema.environments).values({ name: "default", image: "node:22" });
    await as(b).insert(schema.environments).values({ name: "default", image: "node:22" });
    await failsWith(as(a).insert(schema.environments).values({ name: "default", image: "node:22" }), /unique|duplicate/);
  });

  it("the resolver finds an organization by key without a scoped handle, and nothing else", async () => {
    const app = pglitePool(pg);
    expect(await resolve("slug", "globex", app)).toEqual({ organizationId: b, rowId: b });
    expect(await resolve("slug", "initech", app)).toBeNull();
    expect(await resolve("sole", "", app)).toBeNull(); // two organizations: no guessing
    const [run] = await system.select({ id: schema.workspaces.id }).from(schema.workspaces).where(eq(schema.workspaces.organizationId, b));
    const [r] = await system.insert(schema.runs).values({ organizationId: b, workspaceId: run!.id, blueprint: "x", model: "m", harness: "claude-code" }).returning();
    expect(await resolve("run", r!.id, app)).toEqual({ organizationId: b, rowId: r!.id });
    expect(await resolve("run", "not-a-uuid", app)).toBeNull();
  });

  it("contextDb follows withOrganization", async () => {
    const db = contextDb(() => null, pglitePool(pg));
    expect(await db.select().from(schema.workspaces)).toEqual([]);
    // The query must run inside: a query builder only runs when awaited.
    const names = await withOrganization(b, async () => await db.select({ name: schema.workspaces.name }).from(schema.workspaces));
    expect(names).toEqual([{ name: "globex" }]);
  });

  it("creates organizations only through gustwork_create_organization", async () => {
    await failsWith(as(null).insert(schema.organizations).values({ name: "Initech" }), /row-level security/);
    const id = await createOrganization("Initech", pglitePool(pg));
    expect((await as(id).select({ name: schema.organizations.name }).from(schema.organizations))).toEqual([{ name: "Initech" }]);
  });
});

describe("upgrading a single-organization install", { timeout: 60_000 }, () => {
  it("puts every existing row in the organization and keeps working without a scope", async () => {
    const pg = await migratedPglite({ until: "0006_system_reports" });
    await pg.exec(`
      insert into organizations (id, name, setup_completed_at) values ('00000000-0000-4000-8000-000000000001', 'Acme', now());
      insert into users (id, organization_id, name, email, role) values ('00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000001', 'Ada', 'ada@acme.com', 'owner');
      insert into workspaces (id, name, repo) values ('00000000-0000-4000-8000-000000000003', 'api', 'acme/api');
      insert into sessions (id, workspace_id, title, issue_key) values ('00000000-0000-4000-8000-000000000004', '00000000-0000-4000-8000-000000000003', 'Fix it', 'ENG-1');
      insert into runs (id, workspace_id, session_id, blueprint, model, harness) values ('00000000-0000-4000-8000-000000000005', '00000000-0000-4000-8000-000000000003', '00000000-0000-4000-8000-000000000004', 'x', 'm', 'claude-code');
      insert into run_events (run_id, event) values ('00000000-0000-4000-8000-000000000005', '{}');
      insert into providers (name, protocol, base_url) values ('Anthropic', 'anthropic', 'https://api.anthropic.com');
      insert into auth_sessions (user_id, token_hash, expires_at) values ('00000000-0000-4000-8000-000000000002', 'h', now() + interval '1 day');
      insert into slack_channels (channel_id, name, workspace_id) values ('C1', 'eng', '00000000-0000-4000-8000-000000000003');
    `);
    const { runMigrations } = await import("../src/migrate");
    await runMigrations({ query: (s, p) => pg.query(s, p), exec: (s) => pg.exec(s) }, { log: () => {} });
    const org = "00000000-0000-4000-8000-000000000001";
    for (const t of ["workspaces", "sessions", "runs", "run_events", "providers", "auth_sessions", "slack_channels"]) {
      const { rows } = await pg.query<{ organization_id: string }>(`select organization_id from ${t}`);
      expect(rows.length, t).toBeGreaterThan(0);
      expect(rows.every((r) => r.organization_id === org), t).toBe(true);
    }
    // A single-organization install needs no scope for inserts: the only organization is the default.
    await pg.exec(`insert into workspaces (name, repo) values ('web', 'acme/web')`);
    expect((await pg.query<{ o: string }>(`select organization_id as o from workspaces where name = 'web'`)).rows[0]?.o).toBe(org);
    // And a scoped handle sees it all.
    const db = scopedDb(pglitePool(pg), () => org);
    expect((await db.select().from(schema.workspaces)).map((w) => w.name).sort()).toEqual(["api", "web"]);
    expect(await resolve("sole", "", pglitePool(pg))).toEqual({ organizationId: org, rowId: org });
    void sql;
  });
});

describe("a self-hosted install whose role owns the tables but is not a superuser", { timeout: 60_000 }, () => {
  // Managed Postgres (RDS, Cloud SQL, Azure): DATABASE_URL is the tables' owner, never a superuser.
  let pg: PGlite;
  let owner: Db;
  let org: string;
  beforeAll(async () => {
    pg = await migratedPglite();
    const role = await makeTableOwner(pg);
    owner = pgliteDb(pg, { role });
    org = (await owner.insert(schema.organizations).values({ name: "Solo" }).returning())[0]!.id;
    await owner.insert(schema.workspaces).values({ organizationId: org, name: "api", repo: "solo/api" });
  });

  it("sees every organization and its rows on an unscoped connection, as the worker's system handle does", async () => {
    expect((await owner.select({ id: schema.organizations.id }).from(schema.organizations)).map((o) => o.id)).toEqual([org]);
    expect(await owner.select({ name: schema.workspaces.name }).from(schema.workspaces)).toEqual([{ name: "api" }]);
    expect(await systemRoleProblem(owner)).toBeNull();
  });

  it("the resolver (running as the owner) still finds the organization", async () => {
    expect(await resolve("sole", "", pglitePool(pg, { role: "gustwork_owner" }))).toEqual({ organizationId: org, rowId: org });
    expect(await resolve("sole", "", pglitePool(pg))).toEqual({ organizationId: org, rowId: org });
  });

  it("refuses gustwork_app as the system handle: it would see no organizations", async () => {
    const app = pgliteDb(pg);
    expect(await app.select().from(schema.organizations)).toEqual([]);
    expect(await systemRoleProblem(app)).toMatch(/gustwork_app, which row-level security applies to/);
    expect(await systemRoleProblem(pgliteSystemDb(pg))).toBeNull();
  });
});
