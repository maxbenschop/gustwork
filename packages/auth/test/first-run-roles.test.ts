/**
 * The first-run check (`isSetUp`, apps/web/lib/first-run.ts) on an unscoped connection, as the
 * roles a self-hosted install can connect as: the tables' owner that is not a superuser (managed
 * Postgres), and a member of gustwork_app. Row-level security must not make it think a set-up
 * install still needs its setup code.
 */
import { organizations } from "@gustwork/db";
import { makeTableOwner, migratedPglite, pgliteDb } from "@gustwork/db/testing";
import { describe, expect, it } from "vitest";
import type { AuthDb } from "../src/db";
import { isSetUp, setupFromEnvironment } from "../src/install";

const input = { ownerName: "Ana Ruiz", ownerEmail: "ana@acme.com", orgName: "Acme", baseUrl: "https://gustwork.acme.internal" };

describe("first run on a connection row-level security applies to", { timeout: 60_000 }, () => {
  it("sees an install as set up, connected as a non-superuser owner or as gustwork_app", async () => {
    const pg = await migratedPglite();
    const role = await makeTableOwner(pg);
    const owner = pgliteDb(pg, { role }) as unknown as AuthDb;
    const app = pgliteDb(pg) as unknown as AuthDb;
    expect(await isSetUp(app)).toBe(false);
    expect(await setupFromEnvironment(app, input)).toMatchObject({ ok: true });
    expect(await isSetUp(owner)).toBe(true);
    expect(await isSetUp(app)).toBe(true);
    // The transaction's scope did not stay on the connection.
    expect(await app.select().from(organizations)).toEqual([]);
  });
});
