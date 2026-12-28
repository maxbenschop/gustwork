import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { GitLabClient } from "../src/client";
import { ensureWebhook, mayStartWork, parseCodeIndexEvent, parseDeployment, parseFixTrigger, parseIssueTrigger, parseMergedMergeRequest, parseMergeRequestEvent, verifyWebhookToken } from "../src/webhook";

/** Deliveries recorded from GitLab 19.6 (addresses and e-mails replaced). */
const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8")) as Record<string, any>;

describe("the webhook's secret token", () => {
  it("accepts only the exact token", () => {
    expect(verifyWebhookToken("s3cret", "s3cret")).toBe(true);
    expect(verifyWebhookToken("s3cret", "s3cre")).toBe(false);
    expect(verifyWebhookToken("s3cret", "S3CRET")).toBe(false);
    expect(verifyWebhookToken("s3cret", null)).toBe(false);
    expect(verifyWebhookToken("", "")).toBe(false);
  });
});

describe("merge request events", () => {
  it("reads an opened draft from an agent's branch in a subgroup project", () => {
    expect(parseMergeRequestEvent("Merge Request Hook", fixture("mr-open"))).toEqual({
      action: "opened",
      repo: "acme/platform/api",
      number: 2,
      draft: true,
      baseRef: "main",
      headRef: "gustwork/t2",
      headSha: "0e1c9c2824ef530e678e170ece1087542f11b9c3",
      before: undefined,
      fromFork: false,
      authorIsBot: true,
    });
  });

  it("reads a push as new commits, with the head before it", () => {
    expect(parseMergeRequestEvent("Merge Request Hook", fixture("mr-push"))).toMatchObject({
      action: "synchronize",
      headSha: "c096dbf384357ca2b0390925bcf7ed0f05f7e19e",
      before: "0e1c9c2824ef530e678e170ece1087542f11b9c3",
    });
  });

  it("reads leaving draft as ready for review", () => {
    expect(parseMergeRequestEvent("Merge Request Hook", fixture("mr-ready"))).toMatchObject({ action: "ready_for_review", draft: false, authorIsBot: false });
  });

  it("ignores other updates, merges, other events and odd payloads", () => {
    const retitled = fixture("mr-ready");
    delete retitled.changes.draft;
    expect(parseMergeRequestEvent("Merge Request Hook", retitled)).toBeNull();
    expect(parseMergeRequestEvent("Merge Request Hook", fixture("mr-merge"))).toBeNull();
    expect(parseMergeRequestEvent("Push Hook", fixture("mr-open"))).toBeNull();
    expect(parseMergeRequestEvent("Merge Request Hook", { object_attributes: { action: "open" } })).toBeNull();
    expect(parseMergeRequestEvent("Merge Request Hook", null)).toBeNull();
  });

  it("refuses a project path that could not be a GitLab path", () => {
    const evil = fixture("mr-open");
    evil.project.path_with_namespace = "acme/../../etc";
    expect(parseMergeRequestEvent("Merge Request Hook", evil)).toBeNull();
  });

  it("marks a merge request from a fork", () => {
    const fork = fixture("mr-open");
    fork.object_attributes.source_project_id = 99;
    expect(parseMergeRequestEvent("Merge Request Hook", fork)?.fromFork).toBe(true);
    // The fork is named when GitLab sends it (#213).
    fork.object_attributes.source = { path_with_namespace: "acme-bot/api" };
    expect(parseMergeRequestEvent("Merge Request Hook", fork)?.headRepo).toBe("acme-bot/api");
  });

  it("reads a merge with its merge commit", () => {
    expect(parseMergedMergeRequest("Merge Request Hook", fixture("mr-merge"))).toEqual({
      repo: "acme/platform/api",
      number: 2,
      url: "https://gitlab.example.com/acme/platform/api/-/merge_requests/2",
      mergeSha: "3081ee3e3c4003b948c1a3661ef7dd11ec764be2",
      mergedAt: new Date("2026-12-03T18:20:43.495Z"),
    });
    expect(parseMergedMergeRequest("Merge Request Hook", fixture("mr-open"))).toBeNull();
  });

  it("uses the head commit for a fast-forward merge, which has no merge commit", () => {
    const ff = fixture("mr-merge");
    ff.object_attributes.merge_commit_sha = null;
    expect(parseMergedMergeRequest("Merge Request Hook", ff)?.mergeSha).toBe("c096dbf384357ca2b0390925bcf7ed0f05f7e19e");
  });
});

describe("pushes", () => {
  it("re-indexes a project when its default branch is pushed to", () => {
    expect(parseCodeIndexEvent("Push Hook", fixture("push-default"))).toEqual({ repo: "acme/platform/api" });
  });

  it("ignores other branches and deleted branches", () => {
    expect(parseCodeIndexEvent("Push Hook", fixture("push-deleted-branch"))).toBeNull();
    const deleted = fixture("push-default");
    deleted.after = "0".repeat(40);
    expect(parseCodeIndexEvent("Push Hook", deleted)).toBeNull();
    expect(parseCodeIndexEvent("Tag Push Hook", fixture("push-default"))).toBeNull();
  });
});

describe("issues", () => {
  it("starts a plan for an issue opened with the label, and names its author for the role check", () => {
    expect(parseIssueTrigger("Issue Hook", fixture("issue-open-labelled"))).toEqual({
      trigger: {
        command: "plan",
        issue: { tracker: "gitlab", repo: "acme/platform/api", number: 1, url: "https://gitlab.example.com/acme/platform/api/-/work_items/1", title: "Flaky test", body: "It flakes" },
        sender: "root",
        instructions: "",
      },
      check: { user: 1, role: "planner" },
    });
    // A Guest can set labels while opening an issue: an issue without an author to check starts nothing.
    const anonymous = fixture("issue-open-labelled");
    delete anonymous.object_attributes.author_id;
    delete anonymous.user.id;
    expect(parseIssueTrigger("Issue Hook", anonymous)).toEqual({ ignored: "the issue names no author" });
  });

  it("checks nobody when the label is added to an issue that exists: GitLab lets only Planners and above do that", () => {
    expect(parseIssueTrigger("Issue Hook", fixture("issue-labelled"))).not.toHaveProperty("check");
  });

  it("starts the flaky fixer when its label is added, and only for labels added just now", () => {
    expect(parseIssueTrigger("Issue Hook", fixture("issue-labelled"))).toMatchObject({ trigger: { command: "fix-flaky", issue: { number: 2 } } });
    const already = fixture("issue-labelled");
    already.changes.labels.previous = already.changes.labels.current;
    expect(parseIssueTrigger("Issue Hook", already)).toEqual({ ignored: "no label added" });
    const edited = fixture("issue-labelled");
    delete edited.changes.labels;
    expect(parseIssueTrigger("Issue Hook", edited)).toEqual({ ignored: "no label added" });
  });

  it("ignores a closed issue", () => {
    const closed = fixture("issue-labelled");
    closed.object_attributes.state = "closed";
    expect(parseIssueTrigger("Issue Hook", closed)).toEqual({ ignored: "the issue is closed" });
  });

  it("reads a comment command, and names the commenter for the role check", () => {
    expect(parseIssueTrigger("Note Hook", fixture("note-issue"))).toEqual({
      trigger: {
        command: "implement",
        instructions: "more tests please",
        issue: { tracker: "gitlab", repo: "acme/platform/api", number: 2, url: "https://gitlab.example.com/acme/platform/api/-/work_items/2", title: "Plain", body: "d" },
        sender: "root",
      },
      check: { user: 1, role: "developer" },
    });
  });

  it("ignores comments on merge requests, by bots, and without a command", () => {
    expect(parseIssueTrigger("Note Hook", fixture("note-merge-request"))).toEqual({ ignored: "a comment on a mergerequest, not an issue" });
    const bot = fixture("note-issue");
    bot.user.username = "project_7_bot_0123abcd";
    expect(parseIssueTrigger("Note Hook", bot)).toEqual({ ignored: "comment by a bot" });
    const chat = fixture("note-issue");
    chat.object_attributes.note = "looks good";
    expect(parseIssueTrigger("Note Hook", chat)).toEqual({ ignored: "no /gustwork command" });
  });
});

describe("a /gustwork fix comment on a merge request", () => {
  /** The recorded comment on a merge request, on one that is open, saying `text`. */
  const note = (text = "/gustwork fix keep the old name") => {
    const p = fixture("note-merge-request");
    p.merge_request.state = "opened";
    p.object_attributes.note = text;
    return p;
  };

  it("reads the command, with the commenter for the role check", () => {
    expect(parseFixTrigger("Note Hook", note())).toEqual({
      trigger: { repo: "acme/platform/api", pr: 2, sender: "root", instructions: "keep the old name", comment: { id: String(note().object_attributes.id), thread: "ad4445e8455dc071a9c8265ff156b85a82398b76" } },
      check: { user: 1 },
    });
    expect(parseFixTrigger("Note Hook", note("/gustwork fix"))).toMatchObject({ trigger: { instructions: "" } });
  });

  it("reads it on a line of the diff too", () => {
    const p = note();
    p.object_attributes.type = "DiffNote";
    p.object_attributes.position = { new_path: "src/a.txt", new_line: 2 };
    expect(parseFixTrigger("Note Hook", p)).toMatchObject({ trigger: { pr: 2 }, check: { user: 1 } });
  });

  it("ignores merge requests that aren't open", () => {
    expect(parseFixTrigger("Note Hook", { ...note(), merge_request: fixture("note-merge-request").merge_request })).toEqual({ ignored: "the merge request is merged" });
    const closed = note();
    closed.merge_request.state = "closed";
    expect(parseFixTrigger("Note Hook", closed)).toEqual({ ignored: "the merge request is closed" });
    const locked = note();
    locked.merge_request.state = "locked";
    expect(parseFixTrigger("Note Hook", locked)).toEqual({ ignored: "the merge request is closed" });
  });

  it("ignores comments on issues, other commands and plain comments", () => {
    expect(parseFixTrigger("Note Hook", fixture("note-issue"))).toEqual({ ignored: "a comment on a issue, not a merge request" });
    expect(parseFixTrigger("Note Hook", note("/gustwork plan"))).toEqual({ ignored: "no /gustwork fix command" });
    expect(parseFixTrigger("Note Hook", note("/gustwork fix-flaky"))).toEqual({ ignored: "no /gustwork fix command" });
    expect(parseFixTrigger("Note Hook", note("looks good"))).toEqual({ ignored: "no /gustwork fix command" });
  });

  it("ignores bots, system notes and edited comments", () => {
    const bot = note();
    bot.user.username = "project_7_bot_0123abcd";
    expect(parseFixTrigger("Note Hook", bot)).toEqual({ ignored: "comment by a bot" });
    const system = note();
    system.object_attributes.system = true;
    expect(parseFixTrigger("Note Hook", system)).toEqual({ ignored: "comment by a bot" });
    const edited = note();
    edited.object_attributes.action = "update";
    expect(parseFixTrigger("Note Hook", edited)).toEqual({ ignored: "comment update" });
  });

  it("ignores other events and payloads it can't place", () => {
    expect(parseFixTrigger("Merge Request Hook", note())).toEqual({ ignored: "event Merge Request Hook" });
    expect(parseFixTrigger(null, note())).toEqual({ ignored: "event " });
    expect(parseFixTrigger("Note Hook", null)).toEqual({ ignored: "no project" });
    const evil = note();
    evil.project.path_with_namespace = "acme/../../etc";
    expect(parseFixTrigger("Note Hook", evil)).toEqual({ ignored: "no project" });
    const noMr = note();
    delete noMr.merge_request;
    expect(parseFixTrigger("Note Hook", noMr)).toEqual({ ignored: "not a merge request comment" });
    const nobody = note();
    delete nobody.user.id;
    expect(parseFixTrigger("Note Hook", nobody)).toEqual({ ignored: "the comment names no user" });
  });
});

describe("who may start work", () => {
  const client = (member: unknown, status = 200) => new GitLabClient({ token: "t", web: "https://gitlab.test", fetch: (async () => new Response(JSON.stringify(member), { status })) as typeof fetch });

  it("lets Planners and above open an issue with the label, and not Guests", async () => {
    expect(await mayStartWork(client({ access_level: 15, state: "active" }), "acme/api", 5, "planner")).toBe(true);
    expect(await mayStartWork(client({ access_level: 20 }), "acme/api", 5, "planner")).toBe(true);
    expect(await mayStartWork(client({ access_level: 10, state: "active" }), "acme/api", 5, "planner")).toBe(false);
    expect(await mayStartWork(client({ message: "404 Not found" }, 404), "acme/api", 5, "planner")).toBe(false);
  });

  it("lets Developers and above start work with a comment, and nobody else", async () => {
    expect(await mayStartWork(client({ access_level: 30, state: "active" }), "acme/api", 5)).toBe(true);
    expect(await mayStartWork(client({ access_level: 50 }), "acme/api", 5)).toBe(true);
    expect(await mayStartWork(client({ access_level: 20, state: "active" }), "acme/api", 5)).toBe(false);
    expect(await mayStartWork(client({ access_level: 40, state: "blocked" }), "acme/api", 5)).toBe(false);
    expect(await mayStartWork(client({ message: "404 Not found" }, 404), "acme/api", 5)).toBe(false);
  });
});

describe("deployments", () => {
  it("reads a deployment with the full commit from its address", () => {
    expect(parseDeployment("Deployment Hook", fixture("deployment"))).toEqual({
      repo: "acme/platform/api",
      sha: "3081ee3e3c4003b948c1a3661ef7dd11ec764be2",
      environment: "production",
      status: "success",
      url: null,
      logUrl: null,
      description: null,
      externalId: "gitlab:1",
      pr: null,
    });
  });

  it("maps GitLab's states and drops what it can't place", () => {
    const d = (status: string) => parseDeployment("Deployment Hook", { ...fixture("deployment"), status })?.status ?? null;
    expect([d("created"), d("running"), d("failed"), d("canceled"), d("skipped")]).toEqual(["queued", "in_progress", "failure", "failure", null]);
    expect(parseDeployment("Deployment Hook", { ...fixture("deployment"), commit_url: "https://gitlab.example.com/x" })).toBeNull();
  });
});

describe("adding the webhook to a project", () => {
  function recording(existing: { id: number; url: string }[]) {
    const sent: { method: string; path: string; body?: any }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const method = init.method ?? "GET";
      if (method !== "GET") sent.push({ method, path: url.replace("https://gitlab.test/api/v4", ""), body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify(method === "GET" ? existing : {}), { status: 200 });
    }) as typeof fetch;
    return { client: new GitLabClient({ token: "t", web: "https://gitlab.test", fetch: fetchImpl }), sent };
  }

  it("creates it with the events Gustwork reads", async () => {
    const { client, sent } = recording([{ id: 3, url: "https://other.example.com/hook" }]);
    expect(await ensureWebhook(client, "acme/platform/api", "https://gustwork.example.com/api/webhooks/gitlab", "s3cret")).toBe("created");
    expect(sent).toEqual([
      {
        method: "POST",
        path: "/projects/acme%2Fplatform%2Fapi/hooks",
        body: { url: "https://gustwork.example.com/api/webhooks/gitlab", token: "s3cret", enable_ssl_verification: true, name: "Gustwork", push_events: true, merge_requests_events: true, issues_events: true, note_events: true, deployment_events: true },
      },
    ]);
  });

  it("updates the one it added before instead of adding a second", async () => {
    const { client, sent } = recording([{ id: 7, url: "https://gustwork.example.com/api/webhooks/gitlab" }]);
    expect(await ensureWebhook(client, "acme/api", "https://gustwork.example.com/api/webhooks/gitlab", "new")).toBe("updated");
    expect(sent.map((s) => `${s.method} ${s.path}`)).toEqual(["PUT /projects/acme%2Fapi/hooks/7"]);
    expect(sent[0]!.body.token).toBe("new");
  });
});
