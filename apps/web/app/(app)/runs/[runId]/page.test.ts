/**
 * What a run page says about work that isn't finished (gustwork#372), about pull requests CI didn't
 * check (gustwork#381, gustwork#383), about AI reviews that aren't complete (gustwork#400) and about a
 * budget that stopped a run (gustwork#398), rendered to the text it would send (test/page-text.ts).
 */
import { noPriceReason, type RunEvent } from "@gustwork/core";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/headers", async () => (await import("@/test/admin-actions")).nextHeaders());
vi.mock("next/navigation", async () => ({ ...(await import("@/test/admin-actions")).nextNavigation(), usePathname: () => "/", useRouter: () => ({ refresh: () => {} }), useSearchParams: () => new URLSearchParams() }));
vi.mock("@/lib/db", async () => (await import("@/test/admin-actions")).requestDb());
vi.mock("@/lib/queue", () => ({ enqueueRun: async () => {} }));

const { resetDb, s, signInAs, startDb, system } = await import("@/test/admin-actions");
const { pageText } = await import("@/test/page-text");
const { default: RunPage } = await import("./page");

const branch = "gustwork/add-app";
let organizationId: string;
let workspaceId: string;

beforeAll(startDb, 120_000);
beforeEach(async () => {
  const { acme } = await resetDb();
  organizationId = acme.org.id;
  const [ws] = await system().insert(s.workspaces).values({ organizationId, name: "Shop", repo: "acme/shop" }).returning();
  workspaceId = ws!.id;
  await signInAs(acme.admin);
});

/** The page of a finished run with these events, as text on one line. */
async function page(run: Partial<typeof s.runs.$inferInsert>, events: RunEvent[]) {
  const [row] = await system().insert(s.runs).values({ organizationId, workspaceId, model: "m", harness: "auto", status: "succeeded", branch, finishedAt: new Date(), blueprint: "implement-plan", ...run }).returning();
  for (const event of events) await system().insert(s.runEvents).values({ organizationId, runId: row!.id, event });
  return (await pageText(await RunPage({ params: Promise.resolve({ runId: row!.id }), searchParams: Promise.resolve({}) }))).replace(/\s+/g, " ");
}

describe("run page", { timeout: 30_000 }, () => {
  it("shows where a failed run left its agent's work, and that it's unfinished", async () => {
    const error = `[implement] codex exited 1: API Error: 529 overloaded\n\nThe agent's work so far is on the branch ${branch}, unfinished. Hand off the plan again to continue from there.`;
    const text = await page({ status: "failed", error }, [{ type: "work.unfinished", step: "implement", branch, commit: "a".repeat(40) }]);
    expect(text).toContain("Pushed the agent's unfinished work");
    expect(text).toContain(`What it had done when the run failed is on the branch ${branch}.`);
    expect(text).toContain(`https://github.com/acme/shop/tree/${branch}`);
    expect(text).toContain("View branch");
    expect(text).toContain("Hand off the plan again to continue from there.");
  });

  it("links to the fork when that is where the workspace pushes", async () => {
    await system().update(s.workspaces).set({ pushFork: "gustwork-bot/shop" });
    expect(await page({ status: "failed" }, [{ type: "work.unfinished", step: "implement", branch, commit: "a".repeat(40) }])).toContain(`https://github.com/gustwork-bot/shop/tree/${branch}`);
  });

  it("doesn't call a budget spent that stopped a model without a price (gustwork#398)", async () => {
    const reason = noPriceReason("qwen3-coder", "this run's cap of $5");
    const text = await page({ status: "failed", error: reason }, [{ type: "budget.exceeded", reason }]);
    expect(text).toContain(`Stopped by its model budget`);
    expect(text).toContain("qwen3-coder has no price, so this run's cap of $5 can't count it or stop it.");
    expect(text).not.toContain("budget spent");
  });

  it("says that a review is incomplete, never only that it has 0 issues (gustwork#400)", async () => {
    const review = { type: "review.posted" as const, number: 7, findings: 0, blocking: 0, body: "" };
    const none = await page({}, [{ ...review, incomplete: true }]);
    expect(none).toContain("Posted an incomplete AI review on PR #7");
    expect(none).toContain("A reviewer's answer was cut off, empty or unreadable. The review says which one.");
    expect(none).not.toContain("0 issues");
    expect(await page({}, [{ ...review, findings: 1, incomplete: true }])).toContain("1 issue so far. A reviewer's answer was cut off");

    const complete = await page({}, [review]);
    expect(complete).toContain("Posted the AI review on PR #7");
    expect(complete).toContain("0 issues");
    expect(complete).not.toContain("incomplete");
  });

  it("says why CI didn't check a pull request, never that it passed", async () => {
    const result = (pr: number, outcome: "passed" | "not_run" | "skipped") => ({ type: "ci.result" as const, step: "stack", pr, outcome, fixesUsed: 0 });
    const some = await page({ blueprint: "implement-stack" }, [result(7, "passed"), result(8, "not_run"), result(9, "not_run")]);
    expect(some).toContain("CI passed on PR #7");
    expect(some).toContain("Not checked by CI on PR #8");
    expect(some).toContain("No workflow ran for this PR within a few minutes.");
    expect(some).not.toContain("CI passed on PR #8");
    expect(some).toContain("2 PRs not checked: no workflow ran");

    const skipped = await page({}, [{ ...result(7, "skipped"), ignored: [{ name: "coverage", state: "failed", why: "ignored" }] }]);
    expect(skipped).toContain("Not checked by CI on PR #7");
    expect(skipped).toContain("Every check that counts was skipped, as jobs that leave out drafts are, so nothing was tested. Left out: coverage");
    expect(skipped).toContain("Not checked: every check that counts was skipped");
    expect(skipped).not.toContain("CI passed");
  });
});
