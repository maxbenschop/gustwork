/**
 * The worker's jobs over every organization (reaper, notify, pool, syncs, schedules) start from
 * `organizationList`. On a self-hosted install whose role owns the tables without being a
 * superuser (managed Postgres), or that connects as gustwork_app, it must still find the
 * organization, or that work stops with no error.
 */
import { organizations } from "@gustwork/db";
import { makeTableOwner, migratedPglite, pgliteDb, pglitePool } from "@gustwork/db/testing";
import type { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { forEachOrganization, logOrganizationFailure, NotConnected, organizationList } from "../src/scope";

describe("listing organizations for the worker's jobs", { timeout: 60_000 }, () => {
  let pg: PGlite;
  let role: string;
  let org: string;
  beforeAll(async () => {
    pg = await migratedPglite();
    role = await makeTableOwner(pg);
    org = (await pgliteDb(pg, { role }).insert(organizations).values({ name: "Solo" }).returning())[0]!.id;
    // Migrating PGlite takes longer than the default 10 s when the whole repository's tests run at once.
  }, 60_000);
  afterEach(() => {
    delete process.env.GUSTWORK_HOSTED;
  });

  it("self-hosted: finds the organization as a non-superuser owner and as gustwork_app", async () => {
    for (const r of [role, "gustwork_app"]) {
      const list = organizationList({ pool: pglitePool(pg, { role: r }), system: () => pgliteDb(pg, { role: r }) });
      expect(await list()).toEqual([org]);
      const seen: string[] = [];
      await forEachOrganization("test", async () => void seen.push("ran"), list);
      expect(seen).toEqual(["ran"]);
    }
  });

  it("hosted: lists through the system handle, which sees every organization as the owner", async () => {
    process.env.GUSTWORK_HOSTED = "1";
    expect(await organizationList({ system: () => pgliteDb(pg, { role }) })()).toEqual([org]);
  });
});

describe("logging one organization's failure", () => {
  it("says a code host that isn't connected once, as one line, and anything else in full", () => {
    const lines: unknown[][] = [];
    const log = (...args: unknown[]) => void lines.push(args);
    const err = new NotConnected("GitHub isn't connected. An owner can connect it under Admin → Setup.");
    for (let i = 0; i < 3; i++) logOrganizationFailure("code-search-once", "org-1", err, log);
    expect(lines).toEqual([["[code-search-once] organization org-1: GitHub isn't connected. An owner can connect it under Admin → Setup."]]);
    const boom = new Error("boom");
    logOrganizationFailure("code-search-once", "org-1", boom, log);
    expect(lines[1]).toEqual(["[code-search-once] organization org-1:", boom]);
  });
});
