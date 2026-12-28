/**
 * HALL-50: on hosted, one public App sends every organization's events to this one URL. Each is
 * handled for the organization that claimed its installation, never by host, and dropped when no
 * organization holds the installation (unknown, unclaimed, suspended).
 */
import { createHmac } from "node:crypto";
import { explicitOrganization } from "@gustwork/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ORG_A = "00000000-0000-4000-8000-00000000000a";
const ORG_B = "00000000-0000-4000-8000-00000000000b";

const state = vi.hoisted(() => ({
  reviews: [] as { org: string | null | undefined; repo: string }[],
  recorded: [] as unknown[],
  removed: [] as number[],
  suspended: [] as [number, Date | null][],
  /** installation id → organization holding it (claimed, not suspended). */
  routes: new Map<number, string>(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@gustwork/db", async (orig) => ({
  ...(await orig<typeof import("@gustwork/db")>()),
  ...(await import("@/test/fake-deliveries")),
  installationRoute: async (_db: unknown, id: number) => state.routes.get(id) ?? null,
  recordInstallation: async (_db: unknown, i: unknown) => void state.recorded.push(i),
  removeInstallation: async (_db: unknown, id: number) => void state.removed.push(id),
  setInstallationSuspended: async (_db: unknown, id: number, at: Date | null) => void state.suspended.push([id, at]),
}));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/auto-review", () => ({
  queueAutoReview: async (e: { repo: string }) => {
    const { explicitOrganization: current } = await import("@gustwork/db");
    state.reviews.push({ org: current(), repo: e.repo });
    return { queued: "run-1" };
  },
}));
vi.mock("@/lib/issues", () => ({ startFromIssue: async () => ({ ignored: "test" }) }));
vi.mock("@/lib/deploys", () => ({ recordMerge: async () => ({ runId: null }), recordDeployment: async () => ({ recorded: false, reason: "test" }) }));
vi.mock("@/lib/queue", () => ({ enqueueCodeIndex: async () => {} }));
vi.mock("@/lib/github", () => ({ githubWebhookSecret: async () => process.env.GITHUB_WEBHOOK_SECRET}));

const { POST } = await import("./route");
const { forgetDeliveries } = await import("@/test/fake-deliveries");

const SECRET = "hosted-secret";
const SHA = "b".repeat(40);
const prOn = (repo: string, installation?: number) => ({
  action: "opened",
  ...(installation ? { installation: { id: installation } } : {}),
  repository: { full_name: repo },
  pull_request: { number: 1, draft: false, user: { type: "User" }, head: { ref: "x", sha: SHA, repo: { full_name: repo } }, base: { ref: "main" } },
});
const deliver = (event: string, payload: unknown, host = "gustwork.test") => {
  const body = JSON.stringify(payload);
  const sig = `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`;
  return POST(new Request(`https://${host}/api/webhooks/github`, { method: "POST", body, headers: { "x-github-event": event, "x-hub-signature-256": sig } }));
};

beforeEach(() => {
  forgetDeliveries();
  vi.stubEnv("GUSTWORK_HOSTED", "1");
  vi.stubEnv("GITHUB_WEBHOOK_SECRET", SECRET);
  state.reviews = [];
  state.recorded = [];
  state.removed = [];
  state.suspended = [];
  state.routes = new Map([[2, ORG_B]]);
});
afterEach(() => vi.unstubAllEnvs());

describe("hosted GitHub webhooks", () => {
  it("handles an event for the organization holding its installation, whatever host it arrived on", async () => {
    expect((await deliver("pull_request", prOn("y-corp/web", 2), "orga.gustwork.test")).status).toBe(202);
    expect(state.reviews).toEqual([{ org: ORG_B, repo: "y-corp/web" }]);
    expect(explicitOrganization()).toBeUndefined();
  });

  it("organization A receives nothing for a repository only organization B's installation covers", async () => {
    // Even claiming the repository by name, or arriving at A's address, doesn't route it to A.
    await deliver("pull_request", prOn("y-corp/web", 2), "orga.gustwork.test");
    expect(state.reviews.some((r) => r.org === ORG_A)).toBe(false);
  });

  it("drops events for unknown, unclaimed or suspended installations, and events without one", async () => {
    for (const payload of [prOn("x-corp/api", 1), prOn("x-corp/api")]) {
      const res = await deliver("pull_request", payload);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ skipped: "no organization holds this installation" });
    }
    expect(state.reviews).toEqual([]);
  });

  it("records installations, suspensions and removals", async () => {
    const inst = (action: string) => ({ action, installation: { id: 3, account: { id: 900, login: "x-corp", type: "Organization" } }, sender: { id: 1, login: "dev" } });
    await deliver("installation", inst("created"));
    expect(state.recorded).toMatchObject([{ installationId: 3, account: { login: "x-corp" }, sender: { login: "dev" } }]);
    await deliver("installation", inst("suspend"));
    expect(state.suspended[0]![0]).toBe(3);
    expect(state.suspended[0]![1]).toBeInstanceOf(Date);
    await deliver("installation", inst("deleted"));
    expect(state.removed).toEqual([3]);
  });
});
