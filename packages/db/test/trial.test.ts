/**
 * HALL-56: a hosted trial needs a proved GitHub account, and one GitHub account starts at most one
 * trial. On PGlite with the real migrations, connected as gustwork_app as web and worker are on hosted.
 */
import type { PGlite } from "@electric-sql/pglite";
import { eq, sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import * as schema from "../src/schema";
import { scopedDb } from "../src/tenancy";
import { migratedPglite, pgliteDb, pglitePool, pgliteSystemDb } from "../src/testing";
import { startTrial, trialOf, trialProblem, TRIAL_NEEDS_GITHUB } from "../src/trial";
import type { Db } from "../src/index";

/** Resolves when `p` fails with a database error matching `re` (drizzle wraps it in "Failed query"). */
async function failsWith(p: PromiseLike<unknown>, re: RegExp) {
  const err = await Promise.resolve(p).then(() => null, (e: unknown) => e as Error & { cause?: Error });
  expect(err, `expected a failure matching ${re}`).not.toBeNull();
  expect(`${err!.message} ${err!.cause?.message ?? ""}`).toMatch(re);
}

describe("hosted trials (Postgres)", { timeout: 60_000 }, () => {
  let pg: PGlite;
  let system: Db;
  const as = (org: string | null) => scopedDb(pglitePool(pg), () => org);
  const org = async (name: string) => (await system.insert(schema.organizations).values({ name, slug: name.toLowerCase() }).returning())[0]!.id;
  const owner = async (organizationId: string, email: string) =>
    (await system.insert(schema.users).values({ organizationId, name: email, email, role: "owner" }).returning())[0]!.id;
  const ada = { id: 1001, login: "ada" };

  beforeAll(async () => {
    pg = await migratedPglite();
    system = pgliteSystemDb(pg);
  });

  it("a new organization has no trial and can't run until a GitHub account starts one", async () => {
    const acme = await org("Acme");
    expect(await trialOf(as(acme))).toBeNull();
    expect(await trialProblem(as(acme), true)).toBe(TRIAL_NEEDS_GITHUB);
    // A self-hosted install never needs one.
    expect(await trialProblem(as(acme), false)).toBeNull();

    const by = await owner(acme, "ada@acme.com");
    expect(await startTrial(as(acme), ada, by)).toBe("started");
    expect(await trialOf(as(acme))).toMatchObject({ githubLogin: "ada" });
    expect(await trialProblem(as(acme), true)).toBeNull();
    const [row] = await system.select().from(schema.githubTrials).where(eq(schema.githubTrials.githubUserId, ada.id));
    expect(row).toMatchObject({ organizationId: acme, startedBy: by });
  });

  it("the same GitHub account can't start a second organization's trial, even under a new login", async () => {
    const globex = await org("Globex");
    expect(await startTrial(as(globex), ada, null)).toBe("used");
    expect(await startTrial(as(globex), { id: ada.id, login: "ada-renamed" }, null)).toBe("used");
    expect(await trialOf(as(globex))).toBeNull();
    // Another account can.
    expect(await startTrial(as(globex), { id: 2002, login: "grace" }, null)).toBe("started");
  });

  it("an organization starts one trial: proving a second account changes nothing and doesn't use it up", async () => {
    const initech = await org("Initech");
    expect(await startTrial(as(initech), { id: 3003, login: "peter" }, null)).toBe("started");
    expect(await startTrial(as(initech), { id: 4004, login: "milton" }, null)).toBe("already");
    expect(await startTrial(as(initech), { id: 3003, login: "peter" }, null)).toBe("already");
    expect(await trialOf(as(initech))).toMatchObject({ githubLogin: "peter" });
    const hooli = await org("Hooli");
    expect(await startTrial(as(hooli), { id: 4004, login: "milton" }, null)).toBe("started");
  });

  it("deleting the organization keeps the account used, so signing up again gives no new trial", async () => {
    const umbrella = await org("Umbrella");
    expect(await startTrial(as(umbrella), { id: 5005, login: "alice" }, null)).toBe("started");
    await system.delete(schema.organizations).where(eq(schema.organizations.id, umbrella));
    const [row] = await system.select().from(schema.githubTrials).where(eq(schema.githubTrials.githubUserId, 5005));
    expect(row?.organizationId).toBeNull();
    const again = await org("Umbrella2");
    expect(await startTrial(as(again), { id: 5005, login: "alice" }, null)).toBe("used");
  });

  it("records the starter only when they belong to the organization", async () => {
    const a = await org("Soylent");
    const b = await org("Tyrell");
    const stranger = await owner(b, "roy@tyrell.com");
    expect(await startTrial(as(a), { id: 6006, login: "sol" }, stranger)).toBe("started");
    const [row] = await system.select().from(schema.githubTrials).where(eq(schema.githubTrials.githubUserId, 6006));
    expect(row?.startedBy).toBeNull();
  });

  it("needs an organization in scope", async () => {
    await failsWith(startTrial(as(null), { id: 7007, login: "x" }, null), /no organization in scope/);
    expect(await trialOf(as(null))).toBeNull();
  });

  it("gustwork_app can't read or write github_trials directly", async () => {
    const app = pgliteDb(pg);
    await failsWith(app.select().from(schema.githubTrials), /permission denied/);
    await failsWith(app.execute(sql`insert into github_trials (github_user_id, github_login) values (8008, 'mallory')`), /permission denied/);
    const acme = (await system.select().from(schema.organizations).where(eq(schema.organizations.slug, "acme")))[0]!.id;
    await failsWith(as(acme).execute(sql`delete from github_trials`), /permission denied/);
  });
});
