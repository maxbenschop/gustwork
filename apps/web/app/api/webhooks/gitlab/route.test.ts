/** Like GitHub's webhook, this is a way into Gustwork without a signed-in person: it must refuse anything without the webhook's secret token. */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  reviews: [] as { e: unknown; host: unknown }[],
  issues: [] as unknown[],
  codeJobs: [] as unknown[],
  merges: [] as unknown[],
  deploys: [] as { d: unknown; source: string }[],
  hook: { secret: "s3cret", organizationId: null } as { secret: string; organizationId: string | null } | null,
  accessLevel: 30,
  memberLookups: [] as string[],
  issueError: null as Error | null,
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@gustwork/db", async (orig) => ({ ...(await orig<typeof import("@gustwork/db")>()), ...(await import("@/test/fake-deliveries")) }));
vi.mock("@/lib/deploys", () => ({
  recordMerge: async (m: unknown) => {
    state.merges.push(m);
    return { runId: "run-3" };
  },
  recordDeployment: async (d: unknown, source: string) => {
    state.deploys.push({ d, source });
    return { recorded: true, deploymentId: "dep-1", runId: "run-3" };
  },
}));
vi.mock("@/lib/auto-review", () => ({
  queueAutoReview: async (e: unknown, host: unknown) => {
    state.reviews.push({ e, host });
    return { queued: "run-1" };
  },
}));
vi.mock("@/lib/issues", () => ({
  startFromIssue: async (t: unknown) => {
    if (state.issueError) throw state.issueError;
    state.issues.push(t);
    return { started: "plan", runId: "run-2", sessionId: "s-1" };
  },
}));
vi.mock("@/lib/queue", () => ({ enqueueCodeIndex: async (j: unknown) => void state.codeJobs.push(j) }));
vi.mock("@/lib/code-host", () => ({
  gitlabWebhook: async () => state.hook,
  webhookHostScope: async (kind: string) => ({ kind, fallback: kind }),
  gitlabForWebhook: async () => ({
    client: {
      request: async (_method: string, path: string) => {
        state.memberLookups.push(path);
        return Response.json({ access_level: state.accessLevel, state: "active" });
      },
    },
  }),
}));

const { POST } = await import("./route");
const { forgetDeliveries } = await import("@/test/fake-deliveries");

const fixture = (name: string) => readFileSync(new URL(`../../../../../../packages/forge-gitlab/test/fixtures/${name}.json`, import.meta.url), "utf8");
const deliver = (event: string, body: string, headers: Record<string, string> = { "x-gitlab-token": "s3cret" }) =>
  POST(new Request("http://gustwork.test/api/webhooks/gitlab", { method: "POST", body, headers: { "x-gitlab-event": event, ...headers } }));

beforeEach(() => {
  forgetDeliveries();
  Object.assign(state, { reviews: [], issues: [], codeJobs: [], merges: [], deploys: [], hook: { secret: "s3cret", organizationId: null }, accessLevel: 30, memberLookups: [], issueError: null });
});
afterEach(() => vi.unstubAllEnvs());

describe("POST /api/webhooks/gitlab", () => {
  it("refuses deliveries without the webhook's secret token, before reading the body", async () => {
    expect((await deliver("Merge Request Hook", fixture("mr-open"), {})).status).toBe(401);
    expect((await deliver("Merge Request Hook", fixture("mr-open"), { "x-gitlab-token": "wrong" })).status).toBe(401);
    expect(state.reviews).toEqual([]);
  });

  it("answers 503 while GitLab isn't connected", async () => {
    state.hook = null;
    expect((await deliver("Merge Request Hook", fixture("mr-open"))).status).toBe(503);
  });

  it("refuses a body that isn't JSON", async () => {
    expect((await deliver("Merge Request Hook", "{")).status).toBe(400);
  });

  it("queues a review for an opened merge request, as a GitLab one", async () => {
    const res = await deliver("Merge Request Hook", fixture("mr-open"));
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ ok: true, queued: "run-1" });
    expect(state.reviews).toEqual([{ e: expect.objectContaining({ action: "opened", number: expect.any(Number) }), host: "gitlab" }]);
  });

  it("records a merge and reviews nothing", async () => {
    const res = await deliver("Merge Request Hook", fixture("mr-merge"));
    expect(await res.json()).toMatchObject({ ok: true, matchedRun: "run-3" });
    expect(state.merges).toHaveLength(1);
    expect(state.reviews).toEqual([]);
  });

  it("re-indexes code search after a push to the default branch, not after a deleted branch", async () => {
    expect((await deliver("Push Hook", fixture("push-default"))).status).toBe(202);
    expect(state.codeJobs).toHaveLength(1);
    await deliver("Push Hook", fixture("push-deleted-branch"));
    expect(state.codeJobs).toHaveLength(1);
  });

  it("records a deployment as GitLab's", async () => {
    const res = await deliver("Deployment Hook", fixture("deployment"));
    expect(await res.json()).toMatchObject({ ok: true, deployment: "dep-1" });
    expect(state.deploys.map((d) => d.source)).toEqual(["gitlab"]);
  });

  it("starts work from an issue opened with the label only when a Planner or above opened it", async () => {
    state.accessLevel = 15;
    const res = await deliver("Issue Hook", fixture("issue-open-labelled"));
    expect(res.status).toBe(202);
    expect(state.issues).toHaveLength(1);
    expect(state.memberLookups).toEqual([expect.stringMatching(/\/members\/all\/1$/)]);
  });

  it("starts nothing when a Guest opens an issue with the label: they may set labels then, and can't read the code", async () => {
    state.accessLevel = 10;
    const res = await deliver("Issue Hook", fixture("issue-open-labelled"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, skipped: expect.stringContaining("Planners") });
    expect(state.issues).toEqual([]);
    expect(state.memberLookups).toHaveLength(1);
  });

  it("starts work when the label is added to an existing issue, without a role check", async () => {
    state.accessLevel = 10;
    expect((await deliver("Issue Hook", fixture("issue-labelled"))).status).toBe(202);
    expect(state.issues).toHaveLength(1);
    expect(state.memberLookups).toEqual([]);
  });

  it("starts work from a comment only when a Developer or above wrote it", async () => {
    expect((await deliver("Note Hook", fixture("note-issue"))).status).toBe(202);
    expect(state.issues).toHaveLength(1);
    expect(state.memberLookups).toHaveLength(1);
    state.accessLevel = 20;
    forgetDeliveries();
    const res = await deliver("Note Hook", fixture("note-issue"));
    expect(await res.json()).toMatchObject({ ok: true, skipped: expect.stringContaining("Developers") });
    expect(state.issues).toHaveLength(1);
  });

  describe("redeliveries (HALL-95)", () => {
    const TOKEN = { "x-gitlab-token": "s3cret" };

    it("does nothing for a delivery with an Idempotency-Key it has handled, and answers 200", async () => {
      const headers = { ...TOKEN, "idempotency-key": "f5e5f430-f57b-4e6e-9fac-d9128cd7232f" };
      expect((await deliver("Issue Hook", fixture("issue-labelled"), headers)).status).toBe(202);
      const again = await deliver("Issue Hook", fixture("issue-labelled"), headers);
      expect(again.status).toBe(200);
      expect(await again.json()).toEqual({ ok: true, skipped: "already handled" });
      expect(state.issues).toHaveLength(1);
    });

    it("acts on two different events for the same issue", async () => {
      expect((await deliver("Issue Hook", fixture("issue-labelled"), { ...TOKEN, "idempotency-key": "key-1" })).status).toBe(202);
      expect((await deliver("Note Hook", fixture("note-issue"), { ...TOKEN, "idempotency-key": "key-2" })).status).toBe(202);
      // The same body under a new key is a new event, not a retry.
      expect((await deliver("Issue Hook", fixture("issue-labelled"), { ...TOKEN, "idempotency-key": "key-3" })).status).toBe(202);
      expect(state.issues).toHaveLength(3);
    });

    it("tells deliveries apart by their body when GitLab sends no Idempotency-Key (before 17.4)", async () => {
      expect((await deliver("Issue Hook", fixture("issue-labelled"))).status).toBe(202);
      expect(await (await deliver("Issue Hook", fixture("issue-labelled"))).json()).toEqual({ ok: true, skipped: "already handled" });
      expect((await deliver("Note Hook", fixture("note-issue"))).status).toBe(202);
      expect(state.issues).toHaveLength(2);
    });

    it("doesn't record a delivery without the secret token, so it can't use up a real one's key", async () => {
      const key = { "idempotency-key": "key-9" };
      expect((await deliver("Issue Hook", fixture("issue-labelled"), { ...key, "x-gitlab-token": "wrong" })).status).toBe(401);
      expect((await deliver("Issue Hook", fixture("issue-labelled"), { ...key, ...TOKEN })).status).toBe(202);
    });

    it("handles the retry of a delivery whose handling failed", async () => {
      const headers = { ...TOKEN, "idempotency-key": "key-5" };
      state.issueError = new Error("database is down");
      await expect(deliver("Issue Hook", fixture("issue-labelled"), headers)).rejects.toThrow("database is down");
      state.issueError = null;
      expect((await deliver("Issue Hook", fixture("issue-labelled"), headers)).status).toBe(202);
      expect(state.issues).toHaveLength(1);
    });
  });

  it("says so when an event has nothing to do", async () => {
    const res = await deliver("Pipeline Hook", "{}");
    expect(await res.json()).toEqual({ ok: true, skipped: "nothing to do for this event" });
  });
});
