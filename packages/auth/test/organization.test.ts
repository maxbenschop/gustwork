/**
 * HALL-49: on hosted, an organization's address and its sessions belong together. A session made
 * for one organization is refused at another's address, and session cookies never name the parent
 * domain. Runs as gustwork_app, as the hosted web app does.
 */
import { scopedDb } from "@gustwork/db";
import { migratedPglite, pglitePool } from "@gustwork/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthDb } from "../src/db";
import { hostSlug, organizationFor } from "../src/organization";
import { createSession, validateSession } from "../src/sessions";
import { completeSignUp, requestSignUp } from "../src/signup";

const pg = await migratedPglite();
const app = scopedDb(pglitePool(pg), () => null) as unknown as AuthDb;
const opts = { region: "eu", orgUrl: (slug: string) => `https://${slug}.gustwork.test` };

async function signUp(slug: string, email: string, ip: string) {
  const r = await requestSignUp(app, { ownerName: "Owner", email, orgName: slug, slug }, { ip });
  if (!r.ok) throw new Error(r.message);
  const done = await completeSignUp(app, { token: r.token }, opts);
  if (!done.ok) throw new Error(done.message);
  return done;
}

let acme: { organizationId: string; userId: string };
let globex: { organizationId: string; userId: string };
let acmeToken: string;

beforeAll(async () => {
  process.env.GUSTWORK_HOSTED = "1";
  process.env.GUSTWORK_HOSTED_DOMAIN = "gustwork.test";
  acme = await signUp("acme", "ana@acme.com", "203.0.113.1");
  globex = await signUp("globex", "gus@globex.com", "203.0.113.2");
  acmeToken = (await createSession(scopedDb(pglitePool(pg), () => acme.organizationId) as unknown as AuthDb, acme.userId)).token;
});
afterAll(() => {
  delete process.env.GUSTWORK_HOSTED;
  delete process.env.GUSTWORK_HOSTED_DOMAIN;
});

describe("hosted addresses", () => {
  it("find the organization from the host name", async () => {
    expect(hostSlug("acme.gustwork.test", "gustwork.test")).toBe("acme");
    expect(hostSlug("ACME.gustwork.test:443", "gustwork.test")).toBe("acme");
    expect(hostSlug("gustwork.test", "gustwork.test")).toBeNull();
    expect(hostSlug("x.acme.gustwork.test", "gustwork.test")).toBeNull();
    expect(await organizationFor(app, { host: "acme.gustwork.test" })).toBe(acme.organizationId);
    expect(await organizationFor(app, { host: "globex.gustwork.test" })).toBe(globex.organizationId);
    // The sign-up domain itself has no organization.
    expect(await organizationFor(app, { host: "gustwork.test" })).toBeNull();
  });

  it("accept a session at its own organization's address", async () => {
    expect(await organizationFor(app, { host: "acme.gustwork.test", sessionToken: acmeToken })).toBe(acme.organizationId);
    const scoped = scopedDb(pglitePool(pg), () => acme.organizationId) as unknown as AuthDb;
    expect(await validateSession(scoped, acmeToken)).toMatchObject({ userId: acme.userId, organizationId: acme.organizationId });
  });

  it("refuse a session from organization A at organization B's address", async () => {
    // The request belongs to nobody, so the proxy answers 404 and every tenant query finds nothing.
    expect(await organizationFor(app, { host: "globex.gustwork.test", sessionToken: acmeToken })).toBeNull();
    // Even scoped to B, A's session doesn't validate: row-level security hides A's session row.
    const asGlobex = scopedDb(pglitePool(pg), () => globex.organizationId) as unknown as AuthDb;
    expect(await validateSession(asGlobex, acmeToken)).toBeNull();
  });
});
