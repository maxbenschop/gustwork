/** Adding GitLab's webhook can fail without the workspace failing: the caller must be able to tell, and say why (HALL-69). */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ refuse: [] as string[], calls: [] as { repo: string; url: string; secret: string }[], connected: true, secret: true }));

vi.mock("server-only", () => ({}));
vi.mock("./code-host", () => ({
  gitlabConnection: async () => (state.connected ? { client: {} } : null),
  gitlabWebhook: async () => (state.connected && state.secret ? { secret: "s3cret", organizationId: null } : null),
}));
vi.mock("@gustwork/forge-gitlab", () => ({
  ensureWebhook: async (_client: unknown, repo: string, url: string, secret: string) => {
    state.calls.push({ repo, url, secret });
    if (state.refuse.includes(repo)) throw new Error("GitLab POST /projects/x/hooks: 403 Forbidden");
    return "created";
  },
}));

const { addGitLabWebhooks, WEBHOOK_FAILURES } = await import("./gitlab-webhooks");

beforeEach(() => Object.assign(state, { refuse: [], calls: [], connected: true, secret: true }));

describe("addGitLabWebhooks", () => {
  it("adds the webhook at Gustwork's public address, with nothing to report", async () => {
    expect(await addGitLabWebhooks(["acme/api"], "https://gustwork.acme.com/")).toEqual({ added: ["acme/api"], failed: [], reason: "", cause: null });
    expect(state.calls).toEqual([{ repo: "acme/api", url: "https://gustwork.acme.com/api/webhooks/gitlab", secret: "s3cret" }]);
  });

  it("says GitLab refused, naming the projects and its reason", async () => {
    state.refuse = ["acme/api"];
    expect(await addGitLabWebhooks(["acme/api", "acme/web"], "https://gustwork.acme.com")).toEqual({
      added: ["acme/web"],
      failed: ["acme/api"],
      reason: expect.stringContaining("403 Forbidden"),
      cause: "refused",
    });
  });

  it.each(["http://localhost:3000", "http://127.0.0.1:3000", "", "  "])("asks GitLab nothing when Gustwork's address is %j, which GitLab can't reach", async (base) => {
    expect(await addGitLabWebhooks(["acme/api"], base)).toMatchObject({ added: [], failed: ["acme/api"], cause: "local", reason: expect.stringContaining("public address") });
    expect(state.calls).toEqual([]);
  });

  it("reports nothing when GitLab isn't connected: there is no webhook to add", async () => {
    state.connected = false;
    expect(await addGitLabWebhooks(["acme/api"], "")).toEqual({ added: [], failed: [], reason: "", cause: null });
  });

  it("says the secret is missing when GitLab comes from the environment without GITLAB_WEBHOOK_SECRET, and asks GitLab nothing", async () => {
    state.secret = false;
    expect(await addGitLabWebhooks(["acme/api"], "https://gustwork.acme.com")).toEqual({ added: [], failed: ["acme/api"], cause: "no-secret", reason: expect.stringContaining("GITLAB_WEBHOOK_SECRET") });
    expect(state.calls).toEqual([]);
    expect(WEBHOOK_FAILURES["no-secret"]).toContain("GITLAB_WEBHOOK_SECRET");
  });

  it("has something to show for every cause", () => {
    expect(Object.keys(WEBHOOK_FAILURES).sort()).toEqual(["local", "no-secret", "refused"]);
  });
});
