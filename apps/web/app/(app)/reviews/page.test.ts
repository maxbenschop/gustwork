/** What the review inbox says about an AI review, rendered to the text it would send (test/page-text.ts). */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/headers", async () => (await import("@/test/admin-actions")).nextHeaders());
vi.mock("next/navigation", async () => ({ ...(await import("@/test/admin-actions")).nextNavigation(), usePathname: () => "/", useRouter: () => ({ refresh: () => {} }), useSearchParams: () => new URLSearchParams() }));
vi.mock("@/lib/db", async () => (await import("@/test/admin-actions")).requestDb());
vi.mock("@/lib/queue", () => ({ enqueueRun: async () => {} }));

const { resetDb, s, signInAs, startDb, system } = await import("@/test/admin-actions");
const { pageText } = await import("@/test/page-text");
const { default: ReviewsPage } = await import("./page");

let pr: string;

beforeAll(startDb, 120_000);
beforeEach(async () => {
  const { acme } = await resetDb();
  const organizationId = acme.org.id;
  const [ws] = await system().insert(s.workspaces).values({ organizationId, name: "Shop", repo: "acme/shop" }).returning();
  const [run] = await system().insert(s.runs).values({ organizationId, workspaceId: ws!.id, model: "m", harness: "auto", status: "succeeded", blueprint: "implement-plan" }).returning();
  const [row] = await system()
    .insert(s.pullRequests)
    .values({ organizationId, runId: run!.id, workspaceId: ws!.id, repo: "acme/shop", number: 7, url: "https://github.com/acme/shop/pull/7", title: "Add refunds", base: "main", head: "gustwork/refunds", files: ["src/a.ts", "src/a.test.ts"], reviewerId: acme.admin.id })
    .returning();
  pr = row!.id;
  await signInAs(acme.admin);
});

/** The inbox with the pull request's panel open, as text on one line. */
async function page(review: Partial<typeof s.pullRequests.$inferInsert>) {
  await system().update(s.pullRequests).set(review);
  return (await pageText(await ReviewsPage({ searchParams: Promise.resolve({ pr }) }))).replace(/\s+/g, " ");
}

describe("review inbox", { timeout: 30_000 }, () => {
  it("tells an incomplete AI review from one that found nothing, and from one that isn't posted (gustwork#400)", async () => {
    const waiting = await page({ aiFindings: null, aiBlocking: null, aiReview: null });
    expect(waiting).toContain("Pending");
    expect(waiting).toContain("The AI review hasn't been posted yet.");

    const incomplete = await page({ aiFindings: null, aiBlocking: 0, aiReview: "**Review incomplete.** This is not an approval." });
    expect(incomplete).toContain("Incomplete");
    expect(incomplete).toContain("AI review is incomplete");
    expect(incomplete).toContain("This is not an approval.");
    expect(incomplete).not.toMatch(/Pending|No issues|0 issues|hasn't been posted/);

    expect(await page({ aiFindings: null, aiBlocking: 2, aiReview: "**Review incomplete.**" })).toMatch(/Incomplete \(2 blocking\)/);

    const clean = await page({ aiFindings: 0, aiBlocking: 0, aiReview: "No findings from security." });
    expect(clean).toContain("No issues");
    expect(clean).not.toMatch(/incomplete/i);
  });
});
