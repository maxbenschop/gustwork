/** Azure DevOps service hooks are a way into Gustwork without a signed-in person: they must carry the secret, and work items need a role check. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  reviews: [] as { e: unknown; host: unknown }[],
  issues: [] as unknown[],
  codeJobs: [] as unknown[],
  merges: [] as unknown[],
  hook: { secret: "s3cret", organizationId: null } as { secret: string; organizationId: string | null } | null,
  allowed: true,
  checks: [] as unknown[],
  workspaceRepo: { repo: "acme/Payments/api" } as { repo: string } | { ignored: string },
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@gustwork/db", async (orig) => ({ ...(await orig<typeof import("@gustwork/db")>()), ...(await import("@/test/fake-deliveries")) }));
vi.mock("@/lib/deploys", () => ({
  recordMerge: async (m: unknown) => {
    state.merges.push(m);
    return { runId: "run-3" };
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
    state.issues.push(t);
    return { started: "plan", runId: "run-2", sessionId: "s-1" };
  },
  workspaceRepoInProject: async () => state.workspaceRepo,
}));
vi.mock("@/lib/queue", () => ({ enqueueCodeIndex: async (j: unknown) => void state.codeJobs.push(j) }));
vi.mock("@/lib/code-host", () => ({
  azureDevOpsWebhook: async () => state.hook,
  webhookHostScope: async (kind: string) => ({ kind, fallback: kind }),
  azureDevOpsForWebhook: async () => ({ client: {} }),
}));
vi.mock("@gustwork/forge-azure-devops/webhook", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@gustwork/forge-azure-devops/webhook")>()),
  mayStartWork: async (_client: unknown, project: string, check: unknown) => {
    state.checks.push({ project, check });
    return state.allowed;
  },
}));

const { POST } = await import("./route");
const { forgetDeliveries } = await import("@/test/fake-deliveries");

const SHA = "a".repeat(40);
const repository = { id: "r1", remoteUrl: "https://acme@dev.azure.com/acme/Payments/_git/api", defaultBranch: "refs/heads/main" };
const pr = (over: Record<string, unknown> = {}) => ({
  pullRequestId: 7,
  status: "active",
  isDraft: false,
  sourceRefName: "refs/heads/feature/x",
  targetRefName: "refs/heads/main",
  lastMergeSourceCommit: { commitId: SHA },
  createdBy: { displayName: "Priya Patel", uniqueName: "priya@acme.com" },
  repository,
  ...over,
});
const workItem = {
  eventType: "workitem.created",
  resource: { id: 5, rev: 1, url: "https://dev.azure.com/acme/_apis/wit/workItems/5", fields: { "System.TeamProject": "Payments", "System.State": "New", "System.Title": "Retry payouts", "System.Tags": "gustwork", "System.ChangedBy": "Priya Patel <priya@acme.com>" } },
};
const basic = (password: string) => `Basic ${Buffer.from(`gustwork:${password}`).toString("base64")}`;
const deliver = (payload: unknown, authorization: string | null = basic("s3cret")) =>
  POST(new Request("http://gustwork.test/api/webhooks/azure-devops", { method: "POST", body: typeof payload === "string" ? payload : JSON.stringify(payload), headers: authorization ? { authorization } : {} }));

beforeEach(() => {
  forgetDeliveries();
  Object.assign(state, { reviews: [], issues: [], codeJobs: [], merges: [], hook: { secret: "s3cret", organizationId: null }, allowed: true, checks: [], workspaceRepo: { repo: "acme/Payments/api" } });
});

describe("POST /api/webhooks/azure-devops", () => {
  it("refuses deliveries without the secret", async () => {
    expect((await deliver({ eventType: "git.pullrequest.created", resource: pr() }, null)).status).toBe(401);
    expect((await deliver({ eventType: "git.pullrequest.created", resource: pr() }, basic("wrong"))).status).toBe(401);
    expect(state.reviews).toEqual([]);
  });

  it("answers 503 while Azure DevOps isn't connected, and 400 for a body that isn't JSON", async () => {
    expect((await deliver("{")).status).toBe(400);
    state.hook = null;
    expect((await deliver({})).status).toBe(503);
  });

  it("queues a review for a pull request, as an Azure DevOps one", async () => {
    const res = await deliver({ eventType: "git.pullrequest.created", resource: pr() });
    expect(res.status).toBe(202);
    expect(state.reviews).toEqual([{ e: expect.objectContaining({ action: "opened", repo: "acme/Payments/api", number: 7, headSha: SHA }), host: "azure-devops" }]);
  });

  it("records a completed pull request's merge, and re-indexes the default branch on a push", async () => {
    await deliver({ eventType: "git.pullrequest.updated", resource: pr({ status: "completed", lastMergeCommit: { commitId: "b".repeat(40) } }) });
    expect(state.merges).toEqual([expect.objectContaining({ repo: "acme/payments/api", number: 7 })]);
    expect((await deliver({ eventType: "git.push", resource: { repository, refUpdates: [{ name: "refs/heads/main", newObjectId: SHA }] } })).status).toBe(202);
    expect(state.codeJobs).toEqual([{ repo: "acme/Payments/api" }]);
  });

  it("starts work from a tagged work item in the project's workspace, after the role check", async () => {
    const res = await deliver(workItem);
    expect(res.status).toBe(202);
    expect(state.checks).toEqual([{ project: "acme/Payments", check: { workItem: 5, rev: 1 } }]);
    expect(state.issues).toEqual([expect.objectContaining({ command: "plan", issue: expect.objectContaining({ tracker: "azure-devops", repo: "acme/Payments/api", number: 5 }) })]);
  });

  it("does nothing for a delivery sent again, told apart by its body (HALL-95)", async () => {
    expect((await deliver(workItem)).status).toBe(202);
    const again = await deliver(workItem);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ok: true, skipped: "already handled" });
    expect(state.issues).toHaveLength(1);
  });

  it("starts nothing for someone who isn't a contributor, or a project without a workspace", async () => {
    state.allowed = false;
    expect(await (await deliver(workItem)).json()).toMatchObject({ skipped: expect.stringMatching(/Contributors/) });
    state.allowed = true;
    state.workspaceRepo = { ignored: "no workspace for acme/Payments" };
    expect(await (await deliver(workItem)).json()).toMatchObject({ skipped: "no workspace for acme/Payments" });
    expect(state.issues).toEqual([]);
  });
});
