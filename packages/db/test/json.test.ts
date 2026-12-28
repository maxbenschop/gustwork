import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditEvents, organizations, runEvents, runs, workspaces } from "../src/schema";
import { migratedPglite, pgliteSystemDb } from "../src/testing";
import type { Db } from "../src/index";

/** gustwork#454: Postgres refuses a JSON document with a NUL character or half an emoji in it, and the run whose event it was failed. */
describe("jsonb columns", () => {
  let db: Db;
  let close: () => Promise<void>;
  let organizationId: string;
  beforeAll(async () => {
    const pg = await migratedPglite();
    db = pgliteSystemDb(pg);
    close = () => pg.close();
    organizationId = (await db.insert(organizations).values({ name: "Acme" }).returning())[0]!.id;
  }, 60_000);
  afterAll(() => close());

  it("store what a command printed, whatever it is", async () => {
    const [ws] = await db.insert(workspaces).values({ name: "API", repo: "acme/api", baseBranch: "main" }).returning();
    const [run] = await db.insert(runs).values({ workspaceId: ws!.id, blueprint: "implement", model: "m", harness: "auto", inputs: { history: "…🚀 shipped".slice(0, 2) } }).returning();
    expect(run!.inputs).toEqual({ history: "…�" });
    const [event] = await db.insert(runEvents).values({ runId: run!.id, event: { type: "log", message: "\0binary\0 📦".slice(0, 10), "k\0": 1 } }).returning();
    expect(event!.event).toEqual({ type: "log", message: "binary �", k: 1 });
  });

  it("still take their defaults, and arrays and nested values", async () => {
    const [event] = await db.insert(auditEvents).values({ organizationId, action: "x", category: "runs", summary: "x", actorName: "Ana", actorKind: "person", targetType: "run", data: { title: "Ship 🚀".slice(0, 6), list: [1, { a: null }] } }).returning();
    expect(event).toMatchObject({ changes: [], data: { title: "Ship �", list: [1, { a: null }] } });
  });
});
