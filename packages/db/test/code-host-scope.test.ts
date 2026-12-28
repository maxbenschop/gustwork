/**
 * HALL-128, release N (expand): code host connections get a scope, upserted on (organization,
 * scope), while the previous release's upsert on the organization alone keeps working. On PGlite
 * with the real migrations.
 */
import type { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import * as schema from "../src/schema";
import { migratedPglite, pgliteSystemDb } from "../src/testing";
import type { Db } from "../src/index";

const { gitlabConnections: gl } = schema;

describe("code host connection scopes (Postgres)", { timeout: 60_000 }, () => {
  let pg: PGlite;
  let db: Db;
  let org: string;
  const row = (username: string) => ({ organizationId: org, webUrl: "https://gitlab.example", username, tokenEnc: "t", webhookSecretEnc: "w" });
  /** The previous release's upsert: no scope, conflict on the organization alone. */
  const oldConnect = (username: string) => db.insert(gl).values(row(username)).onConflictDoUpdate({ target: gl.organizationId, set: row(username) });
  /** This release's upsert. */
  const connect = (username: string, scopePath = "") => {
    const values = { ...row(username), scopePath };
    return db.insert(gl).values(values).onConflictDoUpdate({ target: [gl.organizationId, gl.scopePath], set: values });
  };
  const stored = () => db.select({ username: gl.username, scopePath: gl.scopePath }).from(gl).where(eq(gl.organizationId, org));

  beforeAll(async () => {
    pg = await migratedPglite();
    db = pgliteSystemDb(pg);
    org = (await db.insert(schema.organizations).values({ name: "Acme", slug: "acme" }).returning())[0]!.id;
  });

  it("lets the previous release connect and reconnect: its row has the empty scope", async () => {
    await oldConnect("bot-1");
    await oldConnect("bot-2");
    expect(await stored()).toEqual([{ username: "bot-2", scopePath: "" }]);
  });

  it("replaces that connection from this release, and the previous release still replaces this release's", async () => {
    await connect("bot-3");
    expect(await stored()).toEqual([{ username: "bot-3", scopePath: "" }]);
    await oldConnect("bot-4");
    expect(await stored()).toEqual([{ username: "bot-4", scopePath: "" }]);
  });

  it("keeps one connection per host in this release: another scope fails on the organization", async () => {
    const err = await connect("bot-5", "acme/payments").then(() => null, (e: unknown) => e);
    const causes: { code?: string; constraint?: string }[] = [];
    for (let x = err as { cause?: unknown } | null; x; x = x.cause as typeof x) causes.push(x as never);
    expect(causes.some((c) => c.code === "23505" && c.constraint === "gitlab_connections_organization_id_unique")).toBe(true);
    expect(await stored()).toEqual([{ username: "bot-4", scopePath: "" }]);
  });

  it("stores a scope on a fresh connection, and updates it in place", async () => {
    await db.delete(gl).where(eq(gl.organizationId, org));
    await connect("bot-6", "acme/payments");
    await connect("bot-7", "acme/payments");
    expect(await stored()).toEqual([{ username: "bot-7", scopePath: "acme/payments" }]);
  });

  it("has the (organization, scope) index on all three hosts", async () => {
    const { rows } = await pg.query<{ indexname: string }>(`select indexname from pg_indexes where indexname like '%_org_scope' order by 1`);
    expect(rows.map((r) => r.indexname)).toEqual(["azure_devops_connections_org_scope", "bitbucket_connections_org_scope", "gitlab_connections_org_scope"]);
  });
});
