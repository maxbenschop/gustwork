/**
 * Envelope encryption: a data key per organization (HALL-53, docs/hosted.md section 5).
 *
 * Every secret an organization stores (SECRET_COLUMNS) is AES-256-GCM encrypted with the
 * organization's newest data key, and the ciphertext names that key's version: `k<version>:<base64>`.
 * Data keys live in `organization_keys`, wrapped by the master key:
 *
 * - Self-hosted: GUSTWORK_SECRET_KEY (a key derived from it), as before.
 * - With GUSTWORK_KMS_URL (required on hosted): a Vault or OpenBao transit engine, which holds one
 *   key per organization. Destroying it makes that organization's data keys, and so its secrets,
 *   unreadable in every copy of the database, backups included.
 *
 * Values from before this (no `k<n>:` prefix) are still read with GUSTWORK_SECRET_KEY, so an
 * install upgrades without re-entering anything; `reencryptSecrets` moves them to the data key.
 *
 * Writing with data keys is on with a key management service, or with GUSTWORK_ORGANIZATION_KEYS=1.
 * Off, it writes the old format, which the previous release can read (docs/upgrading.md). The next
 * release turns it on everywhere.
 *
 * Cookies and other values that are not stored in the database stay on encryptSecret (crypto.ts).
 *
 * Rotation (HALL-67, docs/security.md "Rotating keys"). Every data key row names the master key
 * that wrapped it, and a process may hold more master keys than the one it writes with: the
 * GUSTWORK_SECRET_KEY being rotated in or out (crypto.ts), or the key management service the
 * install is moving away from (GUSTWORK_KMS_URL_PREVIOUS). `rotateSecrets` re-wraps every data key
 * with the current master key, adds a data key version per organization and re-encrypts with it.
 * Nothing stops reading while it runs: old versions stay until nothing names them.
 *
 * A stored value may also be a reference to a secret kept elsewhere (external.ts): `openSecret`
 * follows it, `readStoredSecret` returns the reference itself.
 */
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { and, desc, eq, isNull, lt, sql } from "drizzle-orm";
import { auditEvent, SYSTEM_ACTOR } from "@gustwork/core";
import { cloudKeyService, isCloudKmsUrl, systemDeps } from "@gustwork/secrets";
import { decryptSecret, encryptSecret, secretKeys, underPrimaryKey, WrongSecretKeyError } from "./crypto";
import { resolveExternalSecret } from "./external";
import { auditEvents, organizationKeys } from "./schema";
import type { Db } from "./index";

/** The key that wraps data keys. One per install; it may keep a key of its own per organization. */
export interface MasterKey {
  /** Recorded with every data key it wraps (`organization_keys.master_key`). */
  readonly id: string;
  /** For people: "GUSTWORK_SECRET_KEY", "AWS KMS key alias/gustwork". Never a secret. */
  readonly label?: string;
  /** Whether `destroy` also makes copies of the database (backups) unreadable. */
  readonly shreds: boolean;
  wrap(organizationId: string, dataKey: Buffer): Promise<string>;
  unwrap(organizationId: string, wrapped: string): Promise<Buffer>;
  /** Called when the organization is deleted, before its rows go. */
  destroy(organizationId: string): Promise<void>;
}

/** Every column holding an organization's secret. Each table has `id` and `organization_id`. */
export const SECRET_COLUMNS = [
  { table: "providers", column: "api_key_enc" },
  { table: "mcp_servers", column: "authorization_enc" },
  { table: "doc_sources", column: "credentials_enc" },
  { table: "identity_providers", column: "client_secret_enc" },
  { table: "budgets", column: "slack_webhook_enc" },
  { table: "github_apps", column: "client_secret_enc" },
  { table: "github_apps", column: "private_key_enc" },
  { table: "github_apps", column: "webhook_secret_enc" },
  { table: "gitlab_connections", column: "token_enc" },
  { table: "gitlab_connections", column: "webhook_secret_enc" },
  { table: "bitbucket_connections", column: "token_enc" },
  { table: "bitbucket_connections", column: "webhook_secret_enc" },
  { table: "azure_devops_connections", column: "secret_enc" },
  { table: "azure_devops_connections", column: "webhook_secret_enc" },
  { table: "audit_streams", column: "secret_enc" },
  { table: "environment_files", column: "content_enc" },
  { table: "workspaces", column: "commit_signing_key_enc" },
  { table: "smtp_settings", column: "password_enc" },
] as const;

export class OrganizationKeyError extends Error {
  override name = "OrganizationKeyError";
}

// ── Master keys ─────────────────────────────────────────────────────────────

function gcmSeal(key: Buffer, aad: string, plain: Buffer): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(aad, "utf8"));
  const enc = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString("base64");
}

function gcmOpen(key: Buffer, aad: string, payload: string): Buffer {
  const buf = Buffer.from(payload, "base64");
  try {
    const d = createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
    d.setAAD(Buffer.from(aad, "utf8"));
    d.setAuthTag(buf.subarray(12, 28));
    return Buffer.concat([d.update(buf.subarray(28)), d.final()]);
  } catch {
    // The value names its key, so it isn't the key.
    throw new OrganizationKeyError("A stored secret can't be decrypted: it was changed after it was saved, or belongs to another organization. Enter it again.");
  }
}

/**
 * GUSTWORK_SECRET_KEY as the master key (self-hosted). It wraps with a key derived from it, bound
 * to the organization. `destroy` has nothing outside the database to destroy: a backup taken
 * before the deletion stays readable to whoever also has GUSTWORK_SECRET_KEY.
 */
export function localMasterKey(key: Buffer = secretKeys().primary): MasterKey {
  const kek = Buffer.from(hkdfSync("sha256", key, Buffer.alloc(0), "gustwork organization key wrap", 32));
  const fingerprint = createHash("sha256").update(kek).digest("hex").slice(0, 12);
  return {
    id: `local:${fingerprint}`,
    label: `GUSTWORK_SECRET_KEY (${fingerprint})`,
    shreds: false,
    wrap: async (org, dataKey) => gcmSeal(kek, `org:${org}`, dataKey),
    unwrap: async (org, wrapped) => gcmOpen(kek, `org:${org}`, wrapped),
    destroy: async () => {},
  };
}

/**
 * A Vault or OpenBao transit engine as the master key (`url` is the engine's path, for example
 * https://vault.internal:8200/v1/transit). Each organization gets its own transit key,
 * `gustwork-org-<id>`; Gustwork's token needs create, read, update and delete on `keys/gustwork-org-*`
 * and update on `encrypt/gustwork-org-*` and `decrypt/gustwork-org-*`.
 */
export function vaultTransitMasterKey(opts: { url: string; token: string; namespace?: string; fetch?: typeof fetch }): MasterKey {
  const base = opts.url.replace(/\/+$/, "");
  const f = opts.fetch ?? fetch;
  const name = (org: string) => `gustwork-org-${org}`;
  async function call(method: string, path: string, body?: unknown): Promise<Record<string, unknown> | null> {
    const headers: Record<string, string> = { "x-vault-token": opts.token };
    if (opts.namespace) headers["x-vault-namespace"] = opts.namespace;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await f(`${base}/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new OrganizationKeyError(`The key management service answered ${res.status} to ${method} ${path}${text ? `: ${text.slice(0, 200)}` : ""}`);
    }
    if (res.status === 204) return null;
    const json = (await res.json()) as { data?: Record<string, unknown> };
    return json.data ?? null;
  }
  return {
    id: "vault-transit",
    label: `Vault transit engine at ${new URL(base).host}`,
    shreds: true,
    async wrap(org, dataKey) {
      // Creating a key that exists changes nothing.
      await call("POST", `keys/${name(org)}`, { type: "aes256-gcm96" });
      const data = await call("POST", `encrypt/${name(org)}`, { plaintext: dataKey.toString("base64") });
      const ct = data?.ciphertext;
      if (typeof ct !== "string") throw new OrganizationKeyError("The key management service returned no ciphertext.");
      return ct;
    },
    async unwrap(org, wrapped) {
      const data = await call("POST", `decrypt/${name(org)}`, { ciphertext: wrapped });
      const pt = data?.plaintext;
      if (typeof pt !== "string") throw new OrganizationKeyError("The key management service returned no plaintext.");
      return Buffer.from(pt, "base64");
    },
    async destroy(org) {
      // Safe to run again: a purge that rolled back after deleting the transit key keeps the
      // organization_keys rows and calls this again. Vault answers a missing key with 404 only
      // on GET; config and DELETE answer 400, so a key gone in between is caught by its message.
      try {
        await call("GET", `keys/${name(org)}`);
        // Transit keys refuse deletion until it is allowed for that key.
        await call("POST", `keys/${name(org)}/config`, { deletion_allowed: true });
        await call("DELETE", `keys/${name(org)}`);
      } catch (e) {
        if (missingKey(e)) return;
        throw e;
      }
    },
  };
}

/** Whether a Vault transit error means the key doesn't exist (GET: 404; config, DELETE: 400 "… not found"/"could be found"). */
function missingKey(e: unknown): boolean {
  const msg = e instanceof OrganizationKeyError ? e.message : "";
  return /answered 404 /.test(msg) || (/answered 400 /.test(msg) && /not found|could be found/i.test(msg));
}

/**
 * A cloud key management service as the master key: `aws-kms://`, `gcp-kms://` or `azure-kv://`
 * (@gustwork/secrets). One key for the install; where the service can, a wrapped data key is bound
 * to its organization. Deleting an organization can't destroy anything in the service, so its data
 * keys in a backup stay unwrappable: only a Vault transit engine shreds.
 */
export function cloudMasterKey(url: string, env: Record<string, string | undefined> = process.env): MasterKey {
  const service = cloudKeyService(url, systemDeps(env));
  return {
    id: service.id,
    label: service.label,
    shreds: false,
    wrap: (org, dataKey) => service.wrap(`org:${org}`, dataKey),
    unwrap: (org, wrapped) => service.unwrap(`org:${org}`, wrapped),
    destroy: async () => {},
  };
}

let override: MasterKey | null = null;
let fromEnv: { sig: string; keys: MasterKey[] } | null = null;

/** Replaces the master key (tests); null goes back to the settings. Clears the data key cache. */
export function setMasterKey(key: MasterKey | null): void {
  override = key;
  fromEnv = null;
  cache.clear();
}

const RING_SETTINGS = [
  "GUSTWORK_KMS_URL",
  "GUSTWORK_KMS_TOKEN",
  "GUSTWORK_KMS_NAMESPACE",
  "GUSTWORK_KMS_URL_PREVIOUS",
  "GUSTWORK_KMS_TOKEN_PREVIOUS",
  "GUSTWORK_SECRET_KEY",
  "GUSTWORK_SECRET_KEY_NEXT",
  "GUSTWORK_SECRET_KEY_PREVIOUS",
] as const;

function kmsFrom(env: Record<string, string | undefined>, url: string, token: string | undefined, tokenName: string): MasterKey {
  if (isCloudKmsUrl(url)) return cloudMasterKey(url, env);
  if (!/^https?:\/\//.test(url)) cloudKeyService(url, systemDeps(env)); // throws, naming the schemes there are
  if (!token) throw new OrganizationKeyError(`${tokenName.replace("TOKEN", "URL")} is a Vault transit engine but ${tokenName} is not set.`);
  return vaultTransitMasterKey({ url, token, namespace: env.GUSTWORK_KMS_NAMESPACE?.trim() || undefined });
}

/**
 * Every master key this process can unwrap with, the one it wraps with first: the key management
 * service if one is set, then GUSTWORK_SECRET_KEY, then the keys that are only being rotated in or
 * out (GUSTWORK_KMS_URL_PREVIOUS, GUSTWORK_SECRET_KEY_NEXT, GUSTWORK_SECRET_KEY_PREVIOUS).
 */
export function masterKeys(env: Record<string, string | undefined> = process.env): MasterKey[] {
  if (override) return [override];
  const sig = RING_SETTINGS.map((k) => env[k] ?? "").join("|");
  if (fromEnv?.sig === sig) return fromEnv.keys;
  const keys: MasterKey[] = [];
  const url = env.GUSTWORK_KMS_URL?.trim();
  if (url) keys.push(kmsFrom(env, url, env.GUSTWORK_KMS_TOKEN?.trim(), "GUSTWORK_KMS_TOKEN"));
  const previous = env.GUSTWORK_KMS_URL_PREVIOUS?.trim();
  const local = env.GUSTWORK_SECRET_KEY ? secretKeys(env).all.map((k) => localMasterKey(k)) : [];
  if (!keys.length && !local.length) secretKeys(env); // throws: nothing to wrap with
  keys.push(...local);
  if (previous) keys.push(kmsFrom(env, previous, (env.GUSTWORK_KMS_TOKEN_PREVIOUS ?? env.GUSTWORK_KMS_TOKEN)?.trim(), "GUSTWORK_KMS_TOKEN_PREVIOUS"));
  fromEnv = { sig, keys };
  return keys;
}

/** The master key new data keys are wrapped with. */
export function masterKey(env: Record<string, string | undefined> = process.env): MasterKey {
  return masterKeys(env)[0]!;
}

/** Unwraps with the master key the row names, whichever of this process's keys that is. */
async function unwrapWith(masterKeyId: string, organizationId: string, wrapped: string): Promise<Buffer> {
  const ring = masterKeys();
  // Tests replace the master key wholesale; two Vault transit engines share one id.
  const candidates = override ? ring : ring.filter((k) => k.id === masterKeyId);
  if (!candidates.length) {
    if (masterKeyId.startsWith("local:")) throw new WrongSecretKeyError();
    throw new OrganizationKeyError(
      `A data key of organization ${organizationId} was wrapped by ${masterKeyId}, which this process does not have. Set that key management service as GUSTWORK_KMS_URL (or GUSTWORK_KMS_URL_PREVIOUS) again.`,
    );
  }
  let first: unknown;
  for (const k of candidates) {
    try {
      return await k.unwrap(organizationId, wrapped);
    } catch (e) {
      first ??= e;
    }
  }
  throw first;
}

/** Whether new secrets are written with organization data keys (see the top of this file). */
export function organizationKeysOn(env: Record<string, string | undefined> = process.env): boolean {
  if (env.GUSTWORK_ORGANIZATION_KEYS === "0") return false;
  return !!env.GUSTWORK_KMS_URL?.trim() || env.GUSTWORK_ORGANIZATION_KEYS === "1";
}

// ── Data keys ──────────────────────────────────────────────────────────────

/**
 * Unwrapped data keys, briefly, so a run doesn't ask the key management service for each secret.
 * Only consulted after the key's row was read through the caller's handle (row-level security).
 */
const cache = new Map<string, { key: Buffer; wrapped: string; until: number }>();
const CACHE_MS = 5 * 60_000;
const cacheKey = (org: string, version: number) => `${org}:${version}`;

function remember(org: string, version: number, wrapped: string, key: Buffer): Buffer {
  cache.set(cacheKey(org, version), { key, wrapped, until: Date.now() + CACHE_MS });
  return key;
}

type KeyRow = typeof organizationKeys.$inferSelect;

async function unwrapRow(row: KeyRow): Promise<Buffer> {
  const hit = cache.get(cacheKey(row.organizationId, row.version));
  if (hit && hit.until > Date.now() && hit.wrapped === row.wrappedKey) return hit.key;
  const key = await unwrapWith(row.masterKey, row.organizationId, row.wrappedKey);
  if (key.length !== 32) throw new OrganizationKeyError(`Data key ${row.version} of organization ${row.organizationId} is not 32 bytes.`);
  return remember(row.organizationId, row.version, row.wrappedKey, key);
}

/** One version of an organization's data key. `db` must see the organization's rows. */
async function dataKey(db: Db, organizationId: string, version: number): Promise<Buffer> {
  // Always through `db`, so row-level security decides; only the unwrapping is cached.
  const [row] = await db
    .select()
    .from(organizationKeys)
    .where(and(eq(organizationKeys.organizationId, organizationId), eq(organizationKeys.version, version)));
  if (!row) throw new OrganizationKeyError(`Organization ${organizationId} has no data key ${version} (it was destroyed, or the secret belongs to another organization).`);
  return unwrapRow(row);
}

/** Adds a new version of the organization's data key and returns it. */
async function addKey(db: Db, organizationId: string): Promise<{ version: number; key: Buffer }> {
  const [last] = await db
    .select({ version: organizationKeys.version })
    .from(organizationKeys)
    .where(eq(organizationKeys.organizationId, organizationId))
    .orderBy(desc(organizationKeys.version))
    .limit(1);
  const version = (last?.version ?? 0) + 1;
  const key = randomBytes(32);
  const master = masterKey();
  const wrappedKey = await master.wrap(organizationId, key);
  const inserted = await db
    .insert(organizationKeys)
    .values({ organizationId, version, wrappedKey, masterKey: master.id })
    .onConflictDoNothing()
    .returning({ version: organizationKeys.version });
  if (!inserted.length) return currentKey(db, organizationId); // someone else added it first
  return { version, key: remember(organizationId, version, wrappedKey, key) };
}

/** The organization's newest data key, made on first use. */
async function currentKey(db: Db, organizationId: string): Promise<{ version: number; key: Buffer }> {
  const [row] = await db
    .select()
    .from(organizationKeys)
    .where(eq(organizationKeys.organizationId, organizationId))
    .orderBy(desc(organizationKeys.version))
    .limit(1);
  if (!row) return addKey(db, organizationId);
  return { version: row.version, key: await unwrapRow(row) };
}

const PREFIX = /^k(\d+):([A-Za-z0-9+/=]+)$/;
const aad = (org: string, version: number) => `gustwork:${org}:${version}`;

/** The data key version a stored value was encrypted with; null for the old GUSTWORK_SECRET_KEY format. */
export function secretKeyVersion(payload: string): number | null {
  const m = PREFIX.exec(payload);
  return m ? Number(m[1]) : null;
}

/**
 * Encrypts one of the organization's secrets for storage (a SECRET_COLUMNS value). `db` must see
 * the organization's rows: its scoped handle, or the system handle.
 */
export async function sealSecret(db: Db, organizationId: string, plain: string): Promise<string> {
  if (!organizationKeysOn()) return encryptSecret(plain);
  const { version, key } = await currentKey(db, organizationId);
  return `k${version}:${gcmSeal(key, aad(organizationId, version), Buffer.from(plain, "utf8"))}`;
}

/**
 * A stored secret of the organization exactly as it was saved: the secret, or the reference to
 * one in an external store. Throws when it belongs to another organization or its key was destroyed.
 * `what` says which secret it is, for the error when it was saved with another GUSTWORK_SECRET_KEY.
 */
export async function readStoredSecret(db: Db, organizationId: string, payload: string, what?: string): Promise<string> {
  const m = PREFIX.exec(payload);
  try {
    if (!m) return decryptSecret(payload);
    const version = Number(m[1]);
    const key = await dataKey(db, organizationId, version);
    return gcmOpen(key, aad(organizationId, version), m[2]!).toString("utf8");
  } catch (e) {
    throw e instanceof WrongSecretKeyError ? new WrongSecretKeyError(what) : e;
  }
}

/** A stored secret of the organization, ready to use: a reference to an external store is read there. */
export async function openSecret(db: Db, organizationId: string, payload: string, what?: string): Promise<string> {
  return resolveExternalSecret(await readStoredSecret(db, organizationId, payload, what));
}

/**
 * Destroys every data key of the organization: in the key management service (so backups can't
 * be read either), then the rows. `deleteOrganization` calls it before deleting the organization.
 */
export async function destroyOrganizationKeys(system: Db, organizationId: string): Promise<void> {
  // The master key only holds something for an organization once it wrapped a data key for it.
  const keys = await system.select({ masterKey: organizationKeys.masterKey }).from(organizationKeys).where(eq(organizationKeys.organizationId, organizationId));
  if (!keys.length) return;
  await masterKey().destroy(organizationId);
  await system.delete(organizationKeys).where(eq(organizationKeys.organizationId, organizationId));
  for (const k of cache.keys()) if (k.startsWith(`${organizationId}:`)) cache.delete(k);
}

/**
 * Re-encrypts every stored secret that isn't under its organization's newest data key: values
 * from before data keys (the upgrade), and values under an older version after `rotateOrganizationKey`.
 * Safe to run again and alongside writes: a value changed in the meantime is left for the next run.
 * The worker runs it at start. Returns how many values it re-encrypted.
 */
export async function reencryptSecrets(system: Db, opts: { organizationId?: string; log?: (line: string) => void } = {}): Promise<number> {
  if (!organizationKeysOn()) return 0;
  const current = new Map<string, number>();
  let done = 0;
  const failed: string[] = [];
  for (const { table, column } of SECRET_COLUMNS) {
    const t = sql.identifier(table);
    const c = sql.identifier(column);
    const only = opts.organizationId ? sql` and organization_id = ${opts.organizationId}::uuid` : sql``;
    const { rows } = await system.execute<{ id: string; organization_id: string; value: string }>(
      sql`select id, organization_id, ${c} as value from ${t} where ${c} is not null${only}`,
    );
    for (const row of rows) {
      const org = row.organization_id;
      if (!current.has(org)) current.set(org, (await currentKey(system, org)).version);
      if (secretKeyVersion(row.value) === current.get(org)) continue;
      try {
        const next = await sealSecret(system, org, await readStoredSecret(system, org, row.value));
        const res = await system.execute(sql`update ${t} set ${c} = ${next} where id = ${row.id}::uuid and ${c} = ${row.value}`);
        if ((res as { rowCount?: number | null }).rowCount) done++;
      } catch (e) {
        failed.push(`${table}.${column} ${row.id}: ${(e as Error).message}`);
      }
    }
  }
  if (done) opts.log?.(`[keys] re-encrypted ${done} stored secret${done === 1 ? "" : "s"} with organization data keys`);
  for (const f of failed) opts.log?.(`[keys] could not re-encrypt ${f}`);
  return done;
}

/**
 * Rotates one organization's data key: adds a new version, re-encrypts its secrets with it and
 * marks the older versions retired. Older versions stay, so a value written meanwhile still reads.
 */
export async function rotateOrganizationKey(system: Db, organizationId: string, log?: (line: string) => void): Promise<number> {
  if (!organizationKeysOn()) throw new OrganizationKeyError("Organization data keys are off: set GUSTWORK_ORGANIZATION_KEYS=1 or GUSTWORK_KMS_URL.");
  const { version } = await addKey(system, organizationId);
  const n = await reencryptSecrets(system, { organizationId, log });
  await system
    .update(organizationKeys)
    .set({ retiredAt: new Date() })
    .where(and(eq(organizationKeys.organizationId, organizationId), lt(organizationKeys.version, version), isNull(organizationKeys.retiredAt)));
  return n;
}

// ── Rotation ───────────────────────────────────────────────────────────────

/**
 * Re-wraps data keys that another master key wrapped (a rotated GUSTWORK_SECRET_KEY, or the key
 * management service the install moved away from) with the current one. The data keys themselves
 * don't change, so nothing stored has to be re-encrypted for this. Returns how many it re-wrapped.
 */
export async function rewrapDataKeys(system: Db, opts: { organizationId?: string } = {}): Promise<number> {
  const master = masterKey();
  const rows = await system
    .select()
    .from(organizationKeys)
    .where(opts.organizationId ? eq(organizationKeys.organizationId, opts.organizationId) : undefined);
  let done = 0;
  for (const row of rows) {
    if (row.masterKey === master.id) continue;
    const key = await unwrapWith(row.masterKey, row.organizationId, row.wrappedKey);
    const wrappedKey = await master.wrap(row.organizationId, key);
    const updated = await system
      .update(organizationKeys)
      .set({ wrappedKey, masterKey: master.id })
      .where(and(eq(organizationKeys.id, row.id), eq(organizationKeys.wrappedKey, row.wrappedKey)))
      .returning({ id: organizationKeys.id });
    done += updated.length;
  }
  return done;
}

/**
 * The audit event `rotateSecrets` leaves in every organization it rotated. It is how a rotation
 * shows in every mode: with data keys off (the default without a key management service) a
 * rotation re-encrypts values in place and leaves nothing else behind to date it by.
 */
const ROTATED = "secrets.rotated";

async function lastRecordedRotation(db: Db, organizationId?: string): Promise<Date | null> {
  const [row] = await db
    .select({ at: sql<Date | string | null>`max(${auditEvents.createdAt})` })
    .from(auditEvents)
    .where(organizationId ? and(eq(auditEvents.organizationId, organizationId), eq(auditEvents.action, ROTATED)) : eq(auditEvents.action, ROTATED));
  return row?.at ? new Date(row.at) : null;
}

/** Where the install's stored secrets stand: what `gustwork secrets status` prints and the doctor checks. */
export interface SecretsStatus {
  /** The master key new data keys are wrapped with. */
  masterKey: { id: string; label: string; external: boolean };
  dataKeys: boolean;
  /** Stored secret values, in every organization. */
  secrets: number;
  /** Values under their organization's newest data key. */
  current: number;
  /** Values under an older data key version. */
  olderVersion: number;
  /** Values in the old format, readable with GUSTWORK_SECRET_KEY alone. */
  secretKeyOnly: number;
  /** Of those, values under a key that is being rotated out (GUSTWORK_SECRET_KEY_PREVIOUS). */
  previousSecretKey: number;
  /** Values no key this process has can read. */
  unreadable: number;
  /** Data keys still wrapped by another master key than the current one, by that key's id. */
  otherMasterKeys: Record<string, number>;
  /** Of those master keys, the ones this process does not have, so it can't re-wrap what they wrapped. */
  missingMasterKeys: string[];
  /** When `gustwork secrets rotate` last finished for an organization (or its data key was last rotated); null when never. */
  lastRotation: Date | null;
}

export async function secretsStatus(system: Db): Promise<SecretsStatus> {
  const master = masterKey();
  const keys = await system.select().from(organizationKeys);
  const newest = new Map<string, number>();
  const otherMasterKeys: Record<string, number> = {};
  let lastRotation: Date | null = null;
  for (const k of keys) {
    newest.set(k.organizationId, Math.max(newest.get(k.organizationId) ?? 0, k.version));
    if (k.masterKey !== master.id) otherMasterKeys[k.masterKey] = (otherMasterKeys[k.masterKey] ?? 0) + 1;
    if (k.version > 1 && (!lastRotation || k.createdAt > lastRotation)) lastRotation = k.createdAt;
  }
  // Without data keys there are no versions to tell: the rotation itself is on record.
  const recorded = await lastRecordedRotation(system);
  if (recorded && (!lastRotation || recorded > lastRotation)) lastRotation = recorded;
  const out: SecretsStatus = {
    masterKey: { id: master.id, label: master.label ?? master.id, external: !master.id.startsWith("local:") },
    dataKeys: organizationKeysOn(),
    secrets: 0,
    current: 0,
    olderVersion: 0,
    secretKeyOnly: 0,
    previousSecretKey: 0,
    unreadable: 0,
    otherMasterKeys,
    missingMasterKeys: Object.keys(otherMasterKeys).filter((id) => !override && !masterKeys().some((k) => k.id === id)),
    lastRotation,
  };
  for (const { table, column } of SECRET_COLUMNS) {
    const c = sql.identifier(column);
    const { rows } = await system.execute<{ organization_id: string; value: string }>(sql`select organization_id, ${c} as value from ${sql.identifier(table)} where ${c} is not null`);
    for (const row of rows) {
      out.secrets++;
      const version = secretKeyVersion(row.value);
      if (version !== null) {
        if (version === newest.get(row.organization_id)) out.current++;
        else if (version < (newest.get(row.organization_id) ?? 0)) out.olderVersion++;
        else out.unreadable++; // names a data key that is gone
        continue;
      }
      out.secretKeyOnly++;
      if (underPrimaryKey(row.value)) continue;
      try {
        decryptSecret(row.value);
        out.previousSecretKey++;
      } catch {
        out.unreadable++;
      }
    }
  }
  return out;
}

export interface RotationResult {
  /** Organizations that got a new data key version. */
  organizations: number;
  /** Stored values re-encrypted. */
  secrets: number;
  /** Data keys re-wrapped with the current master key. */
  rewrapped: number;
  /** What could not be moved, in words. Empty when the rotation is complete. */
  problems: string[];
  status: SecretsStatus;
}

/**
 * Rotates the install's keys while it runs (`gustwork secrets rotate`):
 *
 * 1. re-wraps every data key with the current master key, so an older GUSTWORK_SECRET_KEY or key
 *    management service is no longer needed;
 * 2. gives every organization a new data key version, re-encrypts its stored secrets with it and
 *    retires the older versions (they stay, so a value written meanwhile still reads);
 * 3. without data keys (GUSTWORK_ORGANIZATION_KEYS off), re-encrypts values that are under a
 *    previous GUSTWORK_SECRET_KEY with the current one.
 *
 * Safe to run again, and alongside reads and writes: every step only replaces what it read.
 */
export async function rotateSecrets(system: Db, opts: { log?: (line: string) => void } = {}): Promise<RotationResult> {
  const log = opts.log ?? (() => {});
  const problems: string[] = [];
  const note = (line: string) => {
    if (line.startsWith("[keys] could not")) problems.push(line.slice("[keys] ".length));
    else log(line);
  };
  const organizations = new Set<string>();
  for (const k of await system.select({ organizationId: organizationKeys.organizationId }).from(organizationKeys)) organizations.add(k.organizationId);
  for (const { table, column } of SECRET_COLUMNS) {
    const c = sql.identifier(column);
    const { rows } = await system.execute<{ organization_id: string }>(sql`select distinct organization_id from ${sql.identifier(table)} where ${c} is not null`);
    for (const r of rows) organizations.add(r.organization_id);
  }

  let rewrapped = 0;
  let secrets = 0;
  let rotated = 0;
  /** Per organization whose rotation went through: how many of its stored secrets were re-encrypted. */
  const done = new Map<string, number>();
  const failed = new Set<string>();
  for (const org of organizations) {
    const before = problems.length;
    try {
      const wrapped = await rewrapDataKeys(system, { organizationId: org });
      rewrapped += wrapped;
      if (organizationKeysOn()) {
        const n = await rotateOrganizationKey(system, org, note);
        secrets += n;
        rotated++;
        done.set(org, n);
      } else if (wrapped) done.set(org, 0);
    } catch (e) {
      problems.push(`could not rotate the keys of organization ${org}: ${(e as Error).message}`);
    }
    if (problems.length > before) failed.add(org);
  }

  // Values in the old format under a previous GUSTWORK_SECRET_KEY (with data keys on, step 2 moved them already).
  if (!organizationKeysOn()) {
    for (const { table, column } of SECRET_COLUMNS) {
      const t = sql.identifier(table);
      const c = sql.identifier(column);
      const { rows } = await system.execute<{ id: string; organization_id: string; value: string }>(sql`select id, organization_id, ${c} as value from ${t} where ${c} is not null`);
      for (const row of rows) {
        if (secretKeyVersion(row.value) !== null || underPrimaryKey(row.value)) continue;
        try {
          const next = encryptSecret(decryptSecret(row.value));
          const res = await system.execute(sql`update ${t} set ${c} = ${next} where id = ${row.id}::uuid and ${c} = ${row.value}`);
          if ((res as { rowCount?: number | null }).rowCount) {
            secrets++;
            done.set(row.organization_id, (done.get(row.organization_id) ?? 0) + 1);
          }
        } catch (e) {
          problems.push(`could not re-encrypt ${table}.${column} ${row.id}: ${(e as Error).message}`);
          failed.add(row.organization_id);
        }
      }
    }
  }

  // On record in each organization's audit log, which is also where "Last rotation" is read from.
  // A run that found nothing to move (data keys off, everything already under the current key) is
  // not a rotation and leaves no event.
  const events = [...done]
    .filter(([org]) => !failed.has(org))
    // "reencrypted", not "secrets": the audit log redacts values under secret-sounding names.
    .map(([org, n]) => auditEvent({ action: ROTATED, data: { reencrypted: n, dataKeys: organizationKeysOn(), masterKey: masterKey().id } }, { organizationId: org, actor: { ...SYSTEM_ACTOR, name: "Server (gustwork secrets rotate)" }, source: "cli" }));
  if (events.length) await system.insert(auditEvents).values(events);
  return { organizations: rotated, secrets, rewrapped, problems, status: await secretsStatus(system) };
}

/** What is left before the keys that are being rotated out can be removed; empty when nothing is. */
export function rotationLeftovers(status: SecretsStatus): string[] {
  const out: string[] = [];
  const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
  for (const [id, count] of Object.entries(status.otherMasterKeys)) {
    out.push(`${n(count, "data key is", "data keys are")} still wrapped by ${id}${status.missingMasterKeys.includes(id) ? ", a key this process does not have" : ""}`);
  }
  if (status.previousSecretKey) out.push(`${n(status.previousSecretKey, "stored secret is", "stored secrets are")} still encrypted with a previous GUSTWORK_SECRET_KEY`);
  if (status.olderVersion) out.push(`${n(status.olderVersion, "stored secret is", "stored secrets are")} still under an older data key version`);
  if (status.unreadable) out.push(`${n(status.unreadable, "stored secret", "stored secrets")} can't be read with any key this process has`);
  return out;
}

/** What an organization's admin sees about its own key (Admin, Security). `db` is the organization's handle. */
export async function organizationKeyInfo(
  db: Db,
  organizationId: string,
): Promise<{ masterKey: string; external: boolean; dataKeys: boolean; version: number | null; createdAt: Date | null; rotatedAt: Date | null }> {
  const rows = await db.select().from(organizationKeys).where(eq(organizationKeys.organizationId, organizationId)).orderBy(desc(organizationKeys.version));
  const master = masterKey();
  const newest = rows[0];
  // The newer of the data key's last rotation and the last `gustwork secrets rotate` on record.
  const byVersion = newest && newest.version > 1 ? newest.createdAt : null;
  const recorded = await lastRecordedRotation(db, organizationId);
  return {
    masterKey: master.label ?? master.id,
    external: !master.id.startsWith("local:"),
    dataKeys: organizationKeysOn(),
    version: newest?.version ?? null,
    createdAt: rows.at(-1)?.createdAt ?? null,
    rotatedAt: byVersion && recorded ? (recorded > byVersion ? recorded : byVersion) : (recorded ?? byVersion),
  };
}
