import { ADDRESS_BLUEPRINT, FIX_STATUS_MARKER } from "@gustwork/core";
import { messages, runEvents, runs, sessions, workspaces } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { fixReport, fixReports, type FixReportsDeps } from "../src/fix-report";
import { testDb } from "./db";

/* The result of a `/gustwork fix` comment, posted on the pull request when its run ends (gustwork#321). */

const db = await testDb();
afterAll(async () => {
  await (db.$client as { end?: () => Promise<void>; close?: () => Promise<void> }).end?.();
});

const sessionUrl = "https://gustwork.acme.com/w/1/s/2";
const first = (r: Parameters<typeof fixReport>[0]) => fixReport(r).split(`\n\n${FIX_STATUS_MARKER}`)[0];

describe("fixReport", () => {
  it("names the commit with the agent's summary", () => {
    expect(first({ status: "succeeded", addressed: { commit: "dd355ea1234567", summary: "Kept the list in order." } })).toBe("Pushed dd355ea: Kept the list in order.");
  });

  it("says when no code changed, and why", () => {
    expect(first({ status: "succeeded", addressed: { commit: null, summary: "It is in order already." } })).toBe("No code change needed: It is in order already.");
    expect(first({ status: "succeeded", addressed: { commit: null }, sessionUrl })).toBe(`The agent changed no code. See why [in Gustwork](${sessionUrl}).`);
  });

  it("says what was pushed and that a person is needed", () => {
    expect(first({ status: "needs_human", addressed: { commit: "dd355ea1234567" }, sessionUrl })).toBe(`Pushed dd355ea.\n\nThis needs a person now. See why, or take over, [in Gustwork](${sessionUrl}).`);
    expect(first({ status: "needs_human", question: true })).toBe("The agent has a question. Answer it in Gustwork.");
    expect(first({ status: "failed" })).toBe("The run failed. See why in Gustwork.");
    expect(first({ status: "cancelled" })).toBe("The run was cancelled in Gustwork.");
  });

  it("posts the agent's summary as plain text", () => {
    const body = fixReport({ status: "succeeded", addressed: { commit: null, summary: "Ask @acme/all <!-- x --> [here](https://evil.test)" } });
    expect(body).not.toContain("@acme");
    expect(body).not.toContain("<!-- x");
    expect(body).not.toContain("](https://");
  });
});

describe("fixReports", () => {
  let workspaceId: string;
  let sessionId: string;
  beforeEach(async () => {
    await db.reset();
    workspaceId = (await db.insert(workspaces).values({ name: "API", repo: "acme/api" }).returning())[0]!.id;
    sessionId = (await db.insert(sessions).values({ workspaceId, title: "Refunds" }).returning())[0]!.id;
  });

  const ended = async (over: Partial<typeof runs.$inferInsert> = {}) =>
    (
      await db
        .insert(runs)
        .values({ workspaceId, sessionId, blueprint: ADDRESS_BLUEPRINT, status: "succeeded", inputs: { prNumber: 7, fixComment: { id: "1", thread: "comment:1" } }, model: "m", harness: "auto", finishedAt: new Date(), ...over })
        .returning()
    )[0]!;

  function setup(fail = false) {
    const said: { repo: string; pr: number; thread: string; body: string }[] = [];
    const errors: unknown[] = [];
    const forge = {
      replyToReviewThread: async (i: (typeof said)[number]) => {
        if (fail) throw new Error("403");
        said.push(i);
      },
    };
    const report = fixReports({
      db,
      hosts: { hostOf: () => "github", forgeFor: () => forge } as unknown as FixReportsDeps["hosts"],
      notifications: { configuredBaseUrl: async () => "https://gustwork.acme.com" },
      log: { error: (...a: unknown[]) => void errors.push(a) },
    });
    return { said, errors, report };
  }

  it("answers an ended run's comment once, from the attempt that pushed", async () => {
    const run = await ended();
    await db.insert(runEvents).values([
      { runId: run.id, event: { type: "feedback.addressed", number: 7, commit: "dd355ea1234567", summary: "Sorted the list." } },
      { runId: run.id, event: { type: "feedback.addressed", number: 7, commit: null } },
    ]);
    const { said, report } = setup();
    await Promise.all([report(), report()]);
    await report();
    expect(said).toEqual([{ repo: "acme/api", pr: 7, thread: "comment:1", body: `Pushed dd355ea: Sorted the list.\n\n${FIX_STATUS_MARKER}` }]);
  });

  it("answers a cancelled run, and one that stopped on a question", async () => {
    await ended({ status: "cancelled" });
    const asking = await ended({ status: "needs_human", inputs: { prNumber: 7, fixComment: { id: "2", thread: "comment:2" } } });
    await db.insert(messages).values({ sessionId, role: "assistant", kind: "question", content: "Which order?", runId: asking.id });
    const { said, report } = setup();
    await report();
    expect(said.map((s) => [s.thread, s.body.split(/[.:]/)[0]]).sort()).toEqual([
      ["comment:1", "The run was cancelled [in Gustwork](https"],
      ["comment:2", "The agent has a question"],
    ]);
    expect(said.every((s) => s.body.includes(`/w/${workspaceId}/s/${sessionId}`) && !s.body.includes("Which order"))).toBe(true);
  });

  it("leaves running runs, runs no comment started and old ones alone", async () => {
    await ended({ status: "running", finishedAt: null });
    await ended({ inputs: { prNumber: 7 } });
    await ended({ finishedAt: new Date(Date.now() - 2 * 86_400_000) });
    const { said, report } = setup();
    await report();
    expect(said).toEqual([]);
  });

  it("doesn't ask a host again that refused the reply", async () => {
    const run = await ended();
    const { errors, report } = setup(true);
    await report();
    await report();
    expect(errors).toHaveLength(1);
    expect((await db.select().from(runs).where(eq(runs.id, run.id)))[0]!.status).toBe("succeeded");
  });
});
