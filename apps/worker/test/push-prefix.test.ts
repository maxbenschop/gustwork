import { runs, sessions, workspaces } from "@gustwork/db";
import { isPushableBranch } from "@gustwork/egress";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { pushPrefixOf } from "../src/push-prefix";
import { testDb } from "./db";

/* Which prefix the git gateway holds a run to (#183), against a real Postgres (PGlite by default, see ./db.ts). */

const db = await testDb();
afterAll(async () => {
  await (db.$client as { end?: () => Promise<void>; close?: () => Promise<void> }).end?.();
});

let workspaceId: string;
let sessionId: string;
beforeEach(async () => {
  await db.reset();
  const [ws] = await db.insert(workspaces).values({ name: "Gustwork", repo: "acme/gustwork", branchPattern: "team/{slug}" }).returning();
  workspaceId = ws!.id;
  const [s] = await db.insert(sessions).values({ workspaceId, title: "Stack" }).returning();
  sessionId = s!.id;
});

const insertRun = async (branch: string | null, branchPrefix: string | null, blueprint = "implement-stack") =>
  (await db.insert(runs).values({ workspaceId, sessionId, blueprint, model: "m", harness: "auto", branch, branchPrefix }).returning())[0]!;

describe("pushPrefixOf", () => {
  it("uses the run's own prefix", async () => {
    const run = await insertRun("bot/ENG-12-fix-login-3fa9c1", "bot/");
    expect(await pushPrefixOf(db, run)).toBe("bot/");
    expect(isPushableBranch(run.branch!, await pushPrefixOf(db, run))).toBe(true);
  });

  it("gives a run that carries on a branch the prefix of the run that made it, after the pattern changed", async () => {
    await insertRun("bot/fix-3fa9c1", "bot/");
    // A round of addressing review feedback on the stack's second pull request, queued without a prefix.
    const address = await insertRun("bot/fix-3fa9c1/pr-2", null, "address-feedback");
    expect(await pushPrefixOf(db, address)).toBe("bot/");
    expect(isPushableBranch(address.branch!, await pushPrefixOf(db, address))).toBe(true);
  });

  it("keeps runs from before branch patterns on gustwork/", async () => {
    const old = await insertRun("gustwork/fix-1a2b3c", null);
    expect(await pushPrefixOf(db, old)).toBe("gustwork/");
    expect(await pushPrefixOf(db, await insertRun(null, null, "research"))).toBe("gustwork/");
  });

  it("never borrows a prefix from a look-alike branch or another workspace", async () => {
    await insertRun("bot/fix", "bot/");
    expect(await pushPrefixOf(db, await insertRun("bot/fix-other", null))).toBe("gustwork/");
    const [other] = await db.insert(workspaces).values({ name: "Other", repo: "acme/other" }).returning();
    const elsewhere = (await db.insert(runs).values({ workspaceId: other!.id, blueprint: "implement-stack", model: "m", harness: "auto", branch: "bot/fix/pr-1" }).returning())[0]!;
    expect(await pushPrefixOf(db, elsewhere)).toBe("gustwork/");
    // gustwork/ doesn't cover bot/: the gateway grants no push.
    expect(isPushableBranch(elsewhere.branch!, await pushPrefixOf(db, elsewhere))).toBe(false);
  });
});
