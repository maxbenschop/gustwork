/**
 * Tenant scoping (docs/hosted.md section 1, HALL-48).
 *
 * Every tenant table carries organization_id and has a row-level security policy that compares
 * it with the connection's `gustwork.organization_id` setting. A scoped handle sets that setting on
 * every connection it takes from the pool, before the query runs, so a query that forgets its
 * `where organization_id = …` still only sees (and can only write) the scoped organization's rows.
 * With no organization the setting is empty and the policies match nothing.
 *
 * - `orgDb(id)`: a handle scoped to one organization.
 * - `scopedDb(pool, source)`: a handle whose organization is looked up for each connection
 *   (the web app's per-request `db`, the worker's per-job `db`; see `withOrganization`).
 * - `systemDb()`: the unscoped handle, for migrations, the operator console and the worker's jobs
 *   that cover every organization. A source test keeps the list of its users short.
 * - `resolve(kind, key)`: the resolver, which finds the organization of a session token, an API
 *   token, a run, a host name… before there is a scoped handle to look with.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { checkOut, exactlyOnce, isRidingOut, openPool, runStatement, transactionStart } from "./outage";
import * as schema from "./schema";

type Db = ReturnType<typeof drizzle<typeof schema>>;

/** The connection setting the policies read (through `gustwork_current_organization()`). */
export const ORGANIZATION_SETTING = "gustwork.organization_id";

/**
 * Tables that belong to the install, not to an organization: no organization_id, no policy.
 * Reviewed list; schema.test.ts fails for any other table without organization_id.
 */
export const INSTALL_TABLES: Readonly<Record<string, string>> = {
  sandbox_workers: "Which sandbox providers the install's workers run (Admin → Environments, operator console on hosted).",
  system_reports: "`gustwork doctor` reports about the install's own servers.",
  setup_codes: "The one-time code that claims a fresh self-hosted install, before any organization exists.",
  delivery_status: "Whether the install's mail server and Slack bot accept messages; one row per channel.",
  signup_requests: "Hosted sign-up requests, before the organization they would create exists.",
  retired_slugs: "Hosted: slugs of deleted organizations, held so nobody else takes the address.",
  operator_sessions: "Hosted: operators signed in to the operator console (apps/console). gustwork_app has no rights on it.",
  github_trials: "Hosted: which GitHub account started which organization's trial. Outlives the organization; gustwork_app has no rights on it.",
  github_installations: "Hosted: installations of the one public GitHub App and the organization that claimed each; unclaimed ones belong to nobody yet. gustwork_app has no rights on it.",
  billing_plans: "Hosted: the operator's catalogue of plans and their limits. gustwork_app may only read it.",
  webhook_deliveries: "Ids of webhook deliveries already handled, so a redelivery does nothing. Recorded before the delivery's organization is known; holds no payload.",
};

/**
 * Database functions that run with their owner's rights (SECURITY DEFINER) and so see past the
 * policies. Reviewed list; tenancy.test.ts fails when the database has one that isn't here.
 */
export const DEFINER_FUNCTIONS: Readonly<Record<string, string>> = {
  gustwork_resolve: "The resolver: the organization (and row id) for one key. Never returns the row.",
  gustwork_create_organization: "Sign-up and first-run setup: inserts an organization and returns its id.",
  gustwork_insert_organization: "The default of organization_id: the scoped organization, else the only one.",
  gustwork_slug_available: "Hosted sign-up: whether a slug (or a look-alike, or a recently deleted one) is free. Returns a boolean.",
  gustwork_sign_up: "Hosted sign-up: inserts an organization with its slug and region and returns its id.",
  gustwork_trial: "Hosted trials: the scoped organization's own trial (GitHub login, start). Takes no organization id.",
  gustwork_start_trial: "Hosted trials: starts the scoped organization's trial with a proved GitHub account, once per account. Returns started, already or used.",
  gustwork_github_pause_account: "Hosted GitHub App: pauses or resumes one organization's workspaces on one GitHub account. Not granted to gustwork_app; called by the functions below.",
  gustwork_github_installation_seen: "Hosted GitHub App: records an installation from GitHub's signed webhook, unclaimed. Never changes who holds it.",
  gustwork_github_installation_suspended: "Hosted GitHub App: marks an installation suspended or not, from GitHub's signed webhook.",
  gustwork_github_installation_removed: "Hosted GitHub App: forgets an uninstalled installation and pauses the workspaces that used it. Returns nothing.",
  gustwork_github_route: "Hosted GitHub App: the organization holding an installation, only when claimed and not suspended (webhook routing).",
  gustwork_github_installation_for_claim: "Hosted GitHub App: one installation's account and whether it is unclaimed, the scoped organization's, or someone else's. Never names the holder.",
  gustwork_github_claim: "Hosted GitHub App: claims an unclaimed installation for the scoped organization after the app checked the claimer administers its account.",
  gustwork_github_release: "Hosted GitHub App: the scoped organization lets go of one of its own installations.",
  gustwork_github_installations: "Hosted GitHub App: the scoped organization's own installations.",
  gustwork_claim_next_run: "Fair queueing: marks the next queued run (fewest running per organization when plans apply, then per team, within plan and team limits) running for a worker. Returns the run id and its organization, never the row. The two-argument form (0016, hosted organizations only) is kept for workers of the previous release.",
  gustwork_claimable_runs: "Fair queueing: ids of queued runs a worker could start now (within team and, hosted, plan limits), for the sweep that wakes held runs. Ids only.",
};

/** What `gustwork_resolve` can look up, and by what. */
export type ResolveKind =
  /** organizations.slug, from the host name (hosted). */
  | "slug"
  /** The only organization, when there is exactly one (self-hosted). The key is ignored. */
  | "sole"
  /** organizations.invite_link_token. */
  | "invite_link"
  /** The hash of a session cookie, API token, device code, sign-in link, invitation or sandbox token. */
  | "auth_session"
  | "api_token"
  /** service_account_tokens.token_hash ("gustwork_svc_..." tokens, docs/integrations.md). */
  | "service_token"
  | "device_code"
  | "sign_in_link"
  | "invitation"
  | "sandbox_session"
  /** The hash of an identity provider's SCIM bearer token (/scim/v2). */
  | "scim_token"
  /** device_codes.user_code, as typed by the person approving a CLI login. */
  | "user_code"
  /** runs.id: the worker takes `{ runId }` from the queue before it knows whose run it is. */
  | "run";

export interface Resolved {
  organizationId: string;
  rowId: string;
}

/** The part of a pg.Pool a scoped handle needs. pg.Pool fits; tests adapt PGlite. */
export interface BasePool {
  connect(): Promise<BaseClient>;
}
export interface BaseClient {
  query(...args: never[]): Promise<unknown>;
  release(err?: Error | boolean): void;
}

/** Where a scoped handle gets its organization: called once per connection taken from the pool. */
export type OrganizationSource = () => string | null | undefined | Promise<string | null | undefined>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);

/** The organization each pooled connection is currently set to, to skip setting it again. */
const applied = new WeakMap<object, string>();

/**
 * Makes instances of `cls` pass drizzle's pool check, so `db.transaction()` takes one connection
 * (`connect()`) for `BEGIN`, every statement and `COMMIT`, instead of sending each through
 * `query()` to whichever connection is free.
 *
 * Drizzle decides with `client instanceof pg.Pool`, else whether the class name contains "Pool".
 * A bundler's minifier renames classes (Next.js does, for the web app's server build), so the
 * name can't be relied on: this puts `pg.Pool.prototype` in the prototype chain instead (gustwork#319).
 * Call it right after the class, for every class handed to `drizzle()` in place of a pg.Pool.
 *
 * The class also inherits pg.Pool's other methods, which expect a real pool's state. Only `end()`
 * is one callers reach for (`db.$client.end?.()`); these pools are views on another pool and own
 * no connections, so theirs does nothing unless the class has its own.
 */
export function actsAsPool(cls: { prototype: object }): void {
  Object.setPrototypeOf(cls.prototype, pg.Pool.prototype);
  if (!Object.hasOwn(cls.prototype, "end")) Object.defineProperty(cls.prototype, "end", { value: async () => {}, writable: true, configurable: true });
}

const TRANSACTION_CONTROL = /^\s*(begin|start\s+transaction|commit|end|rollback|abort|savepoint|release|prepare\s+transaction)\b/i;

/**
 * Refuses a transaction statement sent to a pool rather than to one connection: each would run on
 * whichever connection is free, so nothing would be atomic and a connection would go back to the
 * pool inside an open transaction. Only reached if drizzle stops recognising the pool
 * (`actsAsPool`); failing the transaction then is better than half of it committing.
 */
export function refusePooledTransaction(args: readonly unknown[]): void {
  const q = args[0];
  const text = typeof q === "string" ? q : q && typeof q === "object" && typeof (q as { text?: unknown }).text === "string" ? (q as { text: string }).text : "";
  if (TRANSACTION_CONTROL.test(text)) {
    throw new Error(`Refusing to send "${text.trim().slice(0, 40)}" to the connection pool: a transaction needs one connection. Use db.transaction(); if this came from db.transaction(), drizzle did not recognise the pool (packages/db/src/tenancy.ts, actsAsPool).`);
  }
}

/**
 * A pool that scopes every connection it hands out. Drizzle treats it as a pool (`actsAsPool`),
 * so a transaction takes one connection, scoped once, for all its statements.
 */
export class ScopedPool {
  constructor(
    private readonly base: BasePool,
    private readonly organization: OrganizationSource,
  ) {}

  async connect(): Promise<BaseClient> {
    // Looked up before taking a connection: finding it may need one of its own.
    const org = (await this.organization()) ?? "";
    if (org && !isUuid(org)) throw new Error(`Not an organization id: ${JSON.stringify(org)}`);
    return checkOut(this.base, async (client, connection) => {
      if (applied.get(connection) === org) return;
      applied.delete(connection);
      // Session level, not `SET LOCAL`: outside a transaction every statement is its own. It is
      // set again on every checkout, so a connection never carries one request's scope into the next.
      await (client.query as (text: string, values: unknown[]) => Promise<unknown>)("select set_config($1, $2, false)", [ORGANIZATION_SETTING, org]);
      applied.set(connection, org);
    });
  }

  async query(...args: never[]): Promise<unknown> {
    refusePooledTransaction(args);
    return runStatement(() => this.connect(), args);
  }
}
actsAsPool(ScopedPool);

/** A drizzle handle over `base` whose connections are scoped to `organization()`. Inside `ridingOut` its transactions, like its statements, wait for a Postgres that is away. */
export function scopedDb(base: BasePool, organization: OrganizationSource): Db {
  const pool = new ScopedPool(base, organization);
  const db = drizzle(pool as unknown as pg.Pool, { schema });
  const attempt = db.transaction.bind(db);
  db.transaction = (fn, config) => {
    if (!isRidingOut()) return attempt(fn, config);
    return exactlyOnce(
      () => pool.connect(),
      (ready) =>
        attempt(async (tx) => {
          const { rows } = await tx.execute<{ xid: string }>(sql.raw(transactionStart()));
          const result = await fn(tx);
          ready(rows[0]!.xid, result);
          return result;
        }, config),
    );
  };
  return db;
}

/** Hosted Gustwork (GUSTWORK_HOSTED=1): many organizations in one database. */
export const isHosted = () => process.env.GUSTWORK_HOSTED === "1";

/**
 * Settings a hosted process refuses to start with (docs/hosted.md section 3), each with the
 * reason. Web and worker check this at start-up; `gustwork doctor` reports it. Empty off hosted.
 */
export function hostedSettingProblems(env: Record<string, string | undefined> = process.env): string[] {
  if (env.GUSTWORK_HOSTED !== "1") return [];
  const out: string[] = [];
  if (env.GUSTWORK_ALLOW_ACT_AS) out.push("GUSTWORK_ALLOW_ACT_AS is set: it lets anyone signed in act as anyone else in their organization.");
  if (env.GUSTWORK_SANDBOX_EGRESS === "open") out.push("GUSTWORK_SANDBOX_EGRESS=open: sandboxes could reach the whole internet, including other services on the network.");
  if (!env.GUSTWORK_HOSTED_DOMAIN?.trim()) out.push("GUSTWORK_HOSTED_DOMAIN is not set: organizations are found by their address under it.");
  // Install-wide connections (docs/hosted.md, "Out of scope"): one Slack workspace or tracker account for the whole service.
  const shared = Object.keys(env).filter((k) => /^GUSTWORK_(SLACK|LINEAR|JIRA)_/.test(k) && env[k]).sort();
  if (shared.length) {
    out.push(`${shared.join(", ")} ${shared.length === 1 ? "is" : "are"} set: every organization would share that one Slack workspace or issue tracker account. Slack, Linear and Jira are not available on hosted yet.`);
  }
  if (!env.GUSTWORK_KMS_URL?.trim()) out.push("GUSTWORK_KMS_URL is not set: on hosted, organizations' data keys are wrapped by a key management service, so deleting an organization makes its secrets unreadable in backups too. See docs/hosted.md.");
  else if (!/^https?:\/\//.test(env.GUSTWORK_KMS_URL.trim())) out.push("GUSTWORK_KMS_URL is a cloud key management service: on hosted the master key must be a Vault or OpenBao transit engine, which keeps a key per organization that is destroyed with it.");
  else if (!env.GUSTWORK_KMS_TOKEN?.trim()) out.push("GUSTWORK_KMS_TOKEN is not set: Gustwork needs it to reach the key management service at GUSTWORK_KMS_URL.");
  if (env.GUSTWORK_EXTERNAL_SECRETS?.trim()) out.push("GUSTWORK_EXTERNAL_SECRETS is set: references are read with the service's own identity, so an organization could read secrets that are not its own. It has no effect on hosted; remove it.");
  if (env.GUSTWORK_ORGANIZATION_KEYS === "0") out.push("GUSTWORK_ORGANIZATION_KEYS=0: on hosted every organization's secrets are encrypted with its own data key.");
  return out;
}

/** The legal documents a hosted sign-up asks people to accept (HALL-55, docs/legal/README.md). */
export interface HostedTerms {
  termsUrl: string;
  privacyUrl: string;
  /** Which version of the terms is published, e.g. `2027-01-15`. Stored on the organization at sign-up. */
  version: string;
}

const webUrl = (v: string | undefined) => {
  try {
    const u = new URL((v ?? "").trim());
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
  } catch {
    return null;
  }
};

/**
 * GUSTWORK_TERMS_URL, GUSTWORK_PRIVACY_URL and GUSTWORK_TERMS_VERSION, when all three are set and
 * the URLs are web addresses; otherwise null and sign-up asks nothing (`gustwork doctor` warns).
 * Only on hosted: a self-hosted install has no terms between us and its users.
 */
export function hostedTerms(env: Record<string, string | undefined> = process.env): HostedTerms | null {
  if (env.GUSTWORK_HOSTED !== "1") return null;
  const termsUrl = webUrl(env.GUSTWORK_TERMS_URL);
  const privacyUrl = webUrl(env.GUSTWORK_PRIVACY_URL);
  const version = (env.GUSTWORK_TERMS_VERSION ?? "").trim().slice(0, 64);
  return termsUrl && privacyUrl && version ? { termsUrl, privacyUrl, version } : null;
}

/** Why `hostedTerms` is null on a hosted process, or null when it isn't (or off hosted). */
export function hostedTermsProblem(env: Record<string, string | undefined> = process.env): string | null {
  if (env.GUSTWORK_HOSTED !== "1" || hostedTerms(env)) return null;
  const missing = [
    !webUrl(env.GUSTWORK_TERMS_URL) && "GUSTWORK_TERMS_URL",
    !webUrl(env.GUSTWORK_PRIVACY_URL) && "GUSTWORK_PRIVACY_URL",
    !(env.GUSTWORK_TERMS_VERSION ?? "").trim() && "GUSTWORK_TERMS_VERSION",
  ].filter(Boolean);
  return `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not set (URLs must be http or https): sign-up doesn't ask anyone to accept terms of service or a privacy policy.`;
}

/**
 * Sandbox settings a hosted worker refuses to start with (docs/hosted.md section 3): agents from
 * different companies run on the same machines, so every sandbox needs a kernel of its own or a
 * sandboxed runtime. Separate from `hostedSettingProblems` because the web app has no sandbox
 * settings, and an unset GUSTWORK_SANDBOX_PROVIDER means Docker. Empty off hosted.
 */
export function hostedWorkerProblems(env: Record<string, string | undefined> = process.env): string[] {
  if (env.GUSTWORK_HOSTED !== "1") return [];
  const provider = env.GUSTWORK_SANDBOX_PROVIDER || "docker";
  if (provider === "docker") {
    return [
      `GUSTWORK_SANDBOX_PROVIDER is ${env.GUSTWORK_SANDBOX_PROVIDER ? "docker" : "not set, which means docker"}: Docker sandboxes share this host's kernel, which is not enough between organizations. Use firecracker, or kubernetes with a sandboxed RuntimeClass (gVisor or Kata).`,
    ];
  }
  const out: string[] = [];
  if (provider === "firecracker") {
    const jailer = (env.GUSTWORK_FIRECRACKER_JAILER ?? "").trim();
    if (!jailer || jailer === "off") out.push("GUSTWORK_FIRECRACKER_JAILER is not set: on hosted every microVM must run under Firecracker's jailer. See docs/deploy-firecracker.md.");
  }
  if (provider === "kubernetes") {
    if (!env.GUSTWORK_K8S_RUNTIME_CLASS?.trim()) out.push("GUSTWORK_K8S_RUNTIME_CLASS is not set: on hosted, sandbox Pods need a sandboxed RuntimeClass (gVisor or Kata), not the node's own kernel. See docs/deploy-kubernetes.md.");
    if (env.GUSTWORK_K8S_ISOLATION === "container") out.push("GUSTWORK_K8S_ISOLATION=container: that says the RuntimeClass shares the node's kernel, which is not enough between organizations.");
  }
  return out;
}

const g = globalThis as unknown as { __gustworkPool?: pg.Pool; __gustworkSystemDb?: Db; __gustworkResolverDb?: Db; __gustworkOrgDbs?: Map<string, Db> };

/** basePool(), created on first use rather than at import (the web app imports this at build time). */
class LazyPool implements BasePool {
  connect = () => basePool().connect() as Promise<BaseClient>;
  query = async (...args: never[]) => {
    refusePooledTransaction(args);
    return (basePool().query as (...a: never[]) => Promise<unknown>)(...args);
  };
}
actsAsPool(LazyPool);
const lazyPool = new LazyPool();

/** The process's connection pool (DATABASE_URL), shared by every scoped handle. */
export function basePool(): pg.Pool {
  if (g.__gustworkPool) return g.__gustworkPool;
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  return (g.__gustworkPool = openPool(url, poolMax()));
}

/**
 * Connections each pool of this process may open: GUSTWORK_DB_POOL_MAX, default 10. Every web
 * replica and worker opens a pool (and pg-boss its own), so with many replicas this times their
 * number must stay under Postgres' max_connections or PgBouncer's pool (docs/scaling.md).
 */
export function poolMax(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.GUSTWORK_DB_POOL_MAX);
  return Number.isInteger(n) && n > 0 ? n : 10;
}

/** A handle scoped to one organization. Cached per organization; they share one pool. */
export function orgDb(organizationId: string, base: BasePool = basePool()): Db {
  if (!isUuid(organizationId)) throw new Error(`Not an organization id: ${JSON.stringify(organizationId)}`);
  if (base !== g.__gustworkPool) return scopedDb(base, () => organizationId);
  const cache = (g.__gustworkOrgDbs ??= new Map());
  let db = cache.get(organizationId);
  if (!db) {
    if (cache.size >= 1000) cache.clear();
    cache.set(organizationId, (db = scopedDb(base, () => organizationId)));
  }
  return db;
}

/**
 * The unscoped handle (GUSTWORK_SYSTEM_DATABASE_URL, else DATABASE_URL). On hosted it connects as a
 * role with BYPASSRLS, so it sees every organization. Only migrations, the operator console and
 * the worker's jobs over every organization may use it: tenancy.test.ts keeps that list.
 */
export function systemDb(): Db {
  if (g.__gustworkSystemDb) return g.__gustworkSystemDb;
  const url = process.env.GUSTWORK_SYSTEM_DATABASE_URL || process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  return (g.__gustworkSystemDb = drizzle(openPool(url, 4), { schema }));
}

/**
 * An unscoped handle on the app's own pool, only for calling the resolver functions
 * (`gustwork_resolve`, `gustwork_create_organization`) before there is an organization to scope to.
 * On hosted it connects as gustwork_app, so a tenant query through it returns nothing.
 */
export function resolverDb(): Db {
  return (g.__gustworkResolverDb ??= drizzle(lazyPool as unknown as pg.Pool, { schema }));
}

/** The resolver: which organization `key` belongs to, or null. Runs on `base` unscoped; the function is SECURITY DEFINER. */
export async function resolve(kind: ResolveKind, key: string, base: BasePool = basePool()): Promise<Resolved | null> {
  const client = await checkOut(base);
  try {
    const { rows } = (await (client.query as (text: string, values: unknown[]) => Promise<{ rows: { organization_id: string; row_id: string }[] }>)(
      "select organization_id, row_id from gustwork_resolve($1, $2)",
      [kind, key],
    ));
    const row = rows[0];
    return row ? { organizationId: row.organization_id, rowId: row.row_id } : null;
  } finally {
    client.release();
  }
}

/** Creates an organization (first-run setup, sign-up) and returns its id. */
export async function createOrganization(name: string, base: BasePool = basePool()): Promise<string> {
  const client = await checkOut(base);
  try {
    const { rows } = (await (client.query as (text: string, values: unknown[]) => Promise<{ rows: { id: string }[] }>)("select gustwork_create_organization($1) as id", [name]));
    return rows[0]!.id;
  } finally {
    client.release();
  }
}

/**
 * The organization of a self-hosted install: the only one there is. Cached once found, since an
 * install never gains a second one (and one is never deleted). Null before first-run setup, and
 * always on hosted, where it would be a guess.
 */
let sole: string | undefined;
export async function soleOrganization(base: BasePool = basePool()): Promise<string | null> {
  if (isHosted()) return null;
  if (sole && base === g.__gustworkPool) return sole;
  const found = (await resolve("sole", "", base))?.organizationId ?? null;
  if (found && base === g.__gustworkPool) sole = found;
  return found;
}

/**
 * The organization the code running now works for, when it was set explicitly: a worker job, a
 * webhook after its sender was checked, a test. `withOrganization` runs `fn` with it set.
 */
const current = new AsyncLocalStorage<string | null>();
export function withOrganization<T>(organizationId: string | null, fn: () => T): T {
  if (organizationId !== null && !isUuid(organizationId)) throw new Error(`Not an organization id: ${JSON.stringify(organizationId)}`);
  return current.run(organizationId, fn);
}
/** The organization set by `withOrganization`: undefined outside one, null inside `withOrganization(null, …)`. */
export const explicitOrganization = (): string | null | undefined => current.getStore();

/**
 * A handle for code that runs for one organization at a time without a request to say which: the
 * one set by `withOrganization`, else (self-hosted only) the install's only organization, else
 * none, and every tenant query returns nothing.
 */
export function contextDb(fallback: OrganizationSource = () => soleOrganization(), base?: BasePool): Db {
  const pool = base ?? lazyPool;
  return scopedDb(pool, async () => {
    const set = explicitOrganization();
    return set === undefined ? fallback() : set;
  });
}


/**
 * On hosted, web and worker must connect as a role row-level security applies to: not a
 * superuser, without BYPASSRLS, owning no tables (docs/hosted.md section 1). Says what is wrong
 * with the role `db` connects as, or null.
 */
export async function connectionRoleProblem(db: { execute: Db["execute"] }): Promise<string | null> {
  const { rows } = await db.execute<{ name: string; super: boolean; bypass: boolean; owns: number }>(sql`
    select r.rolname as name, r.rolsuper as super, r.rolbypassrls as bypass,
      (select count(*)::int from pg_class c where c.relowner = r.oid and c.relkind = 'r' and c.relnamespace = current_schema()::regnamespace) as owns
    from pg_roles r where r.rolname = current_user`);
  const me = rows[0];
  if (!me) return "Couldn't look up the database role DATABASE_URL connects as.";
  if (!me.super && !me.bypass && me.owns === 0) return null;
  const why = me.super ? "is a superuser" : me.bypass ? "has BYPASSRLS" : "owns Gustwork's tables";
  return `GUSTWORK_HOSTED=1 needs DATABASE_URL to connect as a role row-level security applies to (a member of gustwork_app), but ${me.name} ${why}. See docs/hosted.md.`;
}

/**
 * The unscoped handle (`systemDb()`) must see every organization: the worker lists organizations,
 * purges audit events and clears old sandboxes through it. That holds for a superuser, a role
 * with BYPASSRLS, or the tables' owner (the policies are not forced, so they skip the owner, as on
 * a self-hosted install on managed Postgres). Says what is wrong with the role `db` connects as, or null.
 */
export async function systemRoleProblem(db: { execute: Db["execute"] }): Promise<string | null> {
  const { rows } = await db.execute<{ name: string; super: boolean; bypass: boolean; owner: boolean; forced: boolean }>(sql`
    select r.rolname as name, r.rolsuper as super, r.rolbypassrls as bypass,
      coalesce(pg_has_role(r.oid, c.relowner, 'USAGE'), false) as owner, coalesce(c.relforcerowsecurity, false) as forced
    from pg_roles r
    left join pg_class c on c.relname = 'organizations' and c.relkind = 'r' and c.relnamespace = current_schema()::regnamespace
    where r.rolname = current_user`);
  const me = rows[0];
  if (!me) return "Couldn't look up the database role the worker's system connection uses.";
  if (me.super || me.bypass || (me.owner && !me.forced)) return null;
  const via = process.env.GUSTWORK_SYSTEM_DATABASE_URL ? "GUSTWORK_SYSTEM_DATABASE_URL" : "DATABASE_URL (GUSTWORK_SYSTEM_DATABASE_URL is not set)";
  return `The worker's system connection, ${via}, connects as ${me.name}, which row-level security applies to, so it would see no organizations and skip their scheduled work. Use the role that owns Gustwork's tables, or one with BYPASSRLS. See docs/hosted.md.`;
}
