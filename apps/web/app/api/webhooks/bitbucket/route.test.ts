/** Like GitHub's webhook, this is a way into Gustwork without a signed-in person: it must refuse anything not signed with the webhook's secret. */
import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const SHA = "0123456789abcdef0123456789abcdef01234567";

const state = vi.hoisted(() => ({
  reviews: [] as { e: unknown; host: unknown }[],
  fixes: [] as unknown[],
  codeJobs: [] as unknown[],
  merges: [] as unknown[],
  hook: { secret: "s3cret", organizationId: null } as { secret: string; organizationId: string | null } | null,
  kind: "bitbucket" as "bitbucket" | "bitbucket-dc",
  /** What Bitbucket answers about the commenter; null refuses the question, as it does for an access token. */
  permission: "write" as string | null,
  lookups: [] as string[],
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
vi.mock("@/lib/feedback", () => ({
  fixFromComment: async (t: unknown, host: string, mayFix: () => Promise<boolean | null>) => {
    const may = await mayFix();
    state.fixes.push({ t, host, may });
    return may ? { started: "address-feedback", runId: "run-2", sessionId: "s-1" } : { ignored: "may not push" };
  },
}));
vi.mock("@/lib/queue", () => ({ enqueueCodeIndex: async (j: unknown) => void state.codeJobs.push(j) }));
vi.mock("@/lib/code-host", async () => {
  const { BitbucketCloudClient, BitbucketDataCenterClient } = await import("@gustwork/forge-bitbucket");
  const fetch = async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    state.lookups.push(url);
    if (url.includes("/permissions") && state.permission === null) return new Response("{}", { status: 403 });
    if (url.includes("/workspaces/acme/permissions/repositories/api?")) return Response.json({ values: [{ permission: state.permission }] });
    if (url.includes("/commit/")) return Response.json({ hash: SHA });
    return new Response("{}", { status: 404 });
  };
  return {
    bitbucketWebhook: async () => state.hook,
    webhookHostScope: async (kind: string) => ({ kind, fallback: kind }),
    bitbucketForWebhook: async () =>
      state.kind === "bitbucket"
        ? { kind: "bitbucket", client: new BitbucketCloudClient({ token: "t", fetch }) }
        : { kind: "bitbucket-dc", client: new BitbucketDataCenterClient({ web: "https://git.acme.test", token: "t", fetch }) },
  };
});

const { POST } = await import("./route");
const { forgetDeliveries } = await import("@/test/fake-deliveries");

const sign = (body: string, secret = "s3cret") => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
const deliver = (event: string, payload: unknown, signature?: string | null) => {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  const headers: Record<string, string> = { "x-event-key": event };
  const sig = signature === undefined ? sign(body) : signature;
  if (sig) headers["x-hub-signature"] = sig;
  return POST(new Request("http://gustwork.test/api/webhooks/bitbucket", { method: "POST", body, headers }));
};

const cloudPr = (over: Record<string, unknown> = {}) => ({
  actor: { type: "user", nickname: "priya", uuid: "{priya}" },
  repository: { full_name: "acme/api" },
  pullrequest: {
    id: 7,
    title: "Add retries",
    state: "OPEN",
    draft: false,
    author: { type: "user", nickname: "priya" },
    source: { branch: { name: "feature/retries" }, commit: { hash: SHA.slice(0, 12) }, repository: { full_name: "acme/api" } },
    destination: { branch: { name: "main" }, commit: { hash: "aaaaaaaaaaaa" }, repository: { full_name: "acme/api" } },
    links: { html: { href: "https://bitbucket.org/acme/api/pull-requests/7" } },
    updated_on: "2026-12-01T10:00:00.000000+00:00",
    ...over,
  },
});
const dcRepo = { slug: "api", project: { key: "PAY" } };
const dcPr = {
  actor: { name: "priya", type: "NORMAL" },
  pullRequest: {
    id: 12,
    state: "OPEN",
    draft: false,
    fromRef: { id: "refs/heads/feature/retries", displayId: "feature/retries", latestCommit: SHA, repository: dcRepo },
    toRef: { id: "refs/heads/main", displayId: "main", latestCommit: SHA, repository: dcRepo },
    author: { user: { name: "priya", type: "NORMAL" } },
    links: { self: [{ href: "https://git.acme.test/projects/PAY/repos/api/pull-requests/12" }] },
  },
};
const cloudFix = { ...cloudPr(), comment: { id: 91, content: { raw: "/gustwork fix keep the old name" }, user: { type: "user", nickname: "priya", uuid: "{priya}" } } };

beforeEach(() => {
  forgetDeliveries();
  Object.assign(state, { reviews: [], fixes: [], codeJobs: [], merges: [], hook: { secret: "s3cret", organizationId: null }, kind: "bitbucket", permission: "write", lookups: [] });
});

describe("POST /api/webhooks/bitbucket", () => {
  it("does nothing for a delivery sent again, told apart by its body (HALL-95)", async () => {
    expect((await deliver("pullrequest:created", cloudPr())).status).toBe(202);
    const again = await deliver("pullrequest:created", cloudPr());
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ok: true, skipped: "already handled" });
    expect(state.reviews).toHaveLength(1);
  });

  it("refuses deliveries without a valid signature", async () => {
    expect((await deliver("pullrequest:created", cloudPr(), null)).status).toBe(401);
    expect((await deliver("pullrequest:created", cloudPr(), sign("{}"))).status).toBe(401);
    expect((await deliver("pullrequest:created", cloudPr(), sign(JSON.stringify(cloudPr()), "other"))).status).toBe(401);
    expect(state.reviews).toEqual([]);
  });

  it("answers 503 while Bitbucket isn't connected", async () => {
    state.hook = null;
    expect((await deliver("pullrequest:created", cloudPr())).status).toBe(503);
  });

  it("refuses a signed body that isn't JSON, and answers Data Center's test ping", async () => {
    expect((await deliver("pullrequest:created", "{")).status).toBe(400);
    expect((await deliver("diagnostics:ping", "")).status).toBe(200);
  });

  it("queues a review for an opened Cloud pull request, with the head commit's full hash", async () => {
    const res = await deliver("pullrequest:created", cloudPr());
    expect(res.status).toBe(202);
    expect(state.reviews).toEqual([{ e: expect.objectContaining({ action: "opened", repo: "acme/api", number: 7, headSha: SHA }), host: "bitbucket" }]);
  });

  it("queues a review for a Data Center pull request, as Data Center's", async () => {
    state.kind = "bitbucket-dc";
    expect((await deliver("pr:opened", dcPr)).status).toBe(202);
    expect(state.reviews).toEqual([{ e: expect.objectContaining({ repo: "PAY/api", number: 12, headSha: SHA }), host: "bitbucket-dc" }]);
  });

  it("records a merge with the full hash and reviews nothing", async () => {
    const merged = cloudPr({ state: "MERGED", merge_commit: { hash: SHA.slice(0, 12) } });
    expect(await (await deliver("pullrequest:fulfilled", merged)).json()).toMatchObject({ ok: true, matchedRun: "run-3" });
    expect(state.merges).toEqual([expect.objectContaining({ repo: "acme/api", number: 7, mergeSha: SHA })]);
    expect(state.reviews).toEqual([]);
  });

  it("re-indexes code search after a push", async () => {
    const push = { actor: { type: "user" }, repository: { full_name: "acme/api" }, push: { changes: [{ new: { type: "branch", name: "main" } }] } };
    expect((await deliver("repo:push", push)).status).toBe(202);
    expect(state.codeJobs).toEqual([{ repo: "acme/api" }]);
  });

  it("asks Bitbucket whether a /gustwork fix comes from someone who may push, and passes on that it won't say (gustwork#393)", async () => {
    expect((await deliver("pullrequest:comment_created", cloudFix)).status).toBe(202);
    expect(state.lookups.some((u) => u.includes("/workspaces/acme/permissions/repositories/api?q=") && decodeURIComponent(u).endsWith('user.uuid="{priya}"'))).toBe(true);
    for (const permission of ["read", null]) {
      state.permission = permission;
      forgetDeliveries();
      expect(await (await deliver("pullrequest:comment_created", cloudFix)).json()).toEqual({ ok: true, skipped: "may not push" });
    }
    const t = { repo: "acme/api", pr: 7, sender: "priya", instructions: "keep the old name", comment: { id: "91", thread: "91" } };
    expect(state.fixes).toEqual([true, false, null].map((may) => ({ t, host: "Bitbucket", may })));
  });

  it("does nothing for an issue event a webhook from before still sends: neither edition has issues (gustwork#394)", async () => {
    const issue = { actor: { type: "user", nickname: "priya", uuid: "{priya}" }, repository: { full_name: "acme/api" }, issue: { id: 3, state: "new", title: "Retries", content: { raw: "Add retries" }, component: { name: "gustwork" } } };
    for (const kind of ["bitbucket", "bitbucket-dc"] as const) {
      state.kind = kind;
      forgetDeliveries();
      const res = await deliver("issue:created", issue);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, skipped: "nothing to do for this event" });
    }
    expect(state.lookups).toEqual([]);
  });
});
