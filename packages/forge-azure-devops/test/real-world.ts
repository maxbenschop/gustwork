import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { SEED_FILES, type ForgeWorld } from "@gustwork/forge-conformance";
import { AzureDevOpsClient, AzureDevOpsCodeHost, AzureDevOpsForge } from "../src/index";

const run = promisify(execFile);
const ZERO = "0".repeat(40);
const enc = encodeURIComponent;

/**
 * A `ForgeWorld` on a real Azure DevOps organization: a throwaway repository in an existing
 * project, the forge under test signed in with `token`, and a second account (`reviewerToken`)
 * playing "somebody else": it reviews, comments and completes pull requests. See docs/code-hosts.md.
 */
export async function realAzureDevOpsWorld(opts: { web?: string; org: string; project: string; token: string; reviewerToken: string }): Promise<ForgeWorld> {
  const client = new AzureDevOpsClient({ web: opts.web, organization: opts.org, auth: { kind: "pat", token: opts.token } });
  const other = new AzureDevOpsClient({ web: opts.web, organization: opts.org, auth: { kind: "pat", token: opts.reviewerToken } });
  const projectBase = `/${enc(opts.org)}/${enc(opts.project)}/_apis`;
  const project = (await client.json("", "GET", `/${enc(opts.org)}/_apis/projects/${enc(opts.project)}`)) as { id: string };
  const name = `gustwork-conformance-${Date.now().toString(36)}`;
  const created = (await client.json("", "POST", `${projectBase}/git/repositories`, { name, project: { id: project.id } })) as { id: string };
  const repo = `${opts.org}/${opts.project}/${name}`;
  const base = `${projectBase}/git/repositories/${created.id}`;
  const forge = new AzureDevOpsForge(client);

  const head = async (branch: string) => ((await client.json(repo, "GET", `${base}/refs?filter=${enc(`heads/${branch}`)}`)) as { value: { name: string; objectId: string }[] }).value.find((r) => r.name === `refs/heads/${branch}`)?.objectId;
  const exists = async (sha: string, path: string) => (await client.request("GET", `${base}/items?path=${enc(path)}&versionDescriptor.version=${sha}&versionDescriptor.versionType=commit&api-version=7.1`)).ok;

  const push: ForgeWorld["push"] = async (branch, files, from = "main") => {
    const current = await head(branch);
    const start = current ?? (await head(from));
    const changes = [];
    for (const [path, content] of Object.entries(files)) {
      changes.push({ changeType: start && (await exists(start, `/${path}`)) ? "edit" : "add", item: { path: `/${path}` }, newContent: { content, contentType: "rawtext" } });
    }
    // A new branch starts at `from`: push its commit's parent as that head, to a ref that doesn't exist yet.
    const body = { refUpdates: [{ name: `refs/heads/${branch}`, oldObjectId: current ?? ZERO }], commits: [{ comment: "change", changes, ...(current || !start ? {} : { parents: [start] }) }] };
    const out = (await client.json(repo, "POST", `${base}/pushes`, body)) as { commits: { commitId: string }[] };
    return out.commits.at(-1)!.commitId;
  };
  await push("main", { ...SEED_FILES });

  const pullRequest = (pr: number) => client.json(repo, "GET", `${base}/pullrequests/${pr}`) as Promise<{ status: string; isDraft: boolean; lastMergeSourceCommit: { commitId: string }; mergeStatus?: string }>;

  return {
    forge,
    codeHost: new AzureDevOpsCodeHost(client),
    repo,
    base: "main",
    missingRepo: `${opts.org}/${opts.project}/nothing-here`,
    push,
    ci: async (sha, name, state, log) => {
      await client.json(repo, "POST", `${base}/commits/${sha}/statuses`, { state: state === "passed" ? "succeeded" : state === "failed" ? "failed" : "pending", context: { name, genre: "conformance" }, ...(log ? { description: log } : {}) });
    },
    review: async (pr, verdict) => {
      const me = await other.identity();
      await other.json(repo, "PUT", `${base}/pullRequests/${pr}/reviewers/${me.id}`, { vote: verdict === "approve" ? 10 : -5 });
      const reviewers = ((await other.json(repo, "GET", `${base}/pullRequests/${pr}/reviewers`)) as { value: { id: string; uniqueName?: string; displayName?: string }[] }).value;
      const r = reviewers.find((x) => x.id.toLowerCase() === me.id);
      return r?.uniqueName || r?.displayName || me.name;
    },
    comment: async (pr, body, on) => {
      // On a line of the new version of the file (the right side of the diff), or on the pull request as a whole.
      const threadContext = on ? { filePath: `/${on.path}`, rightFileStart: { line: on.line, offset: 1 }, rightFileEnd: { line: on.line, offset: 1 } } : undefined;
      const created = (await other.json(repo, "POST", `${base}/pullRequests/${pr}/threads`, { comments: [{ parentCommentId: 0, content: body, commentType: 1 }], status: 1, ...(threadContext ? { threadContext } : {}) })) as {
        comments?: { author?: { uniqueName?: string; displayName?: string } }[];
      };
      const author = created.comments?.[0]?.author;
      return author?.uniqueName || author?.displayName || (await other.identity()).name;
    },
    resolveThread: async (pr, body) => {
      const threads = ((await other.json(repo, "GET", `${base}/pullRequests/${pr}/threads`)) as { value: { id: number; isDeleted?: boolean; comments?: { id: number; content?: string; isDeleted?: boolean }[] }[] }).value;
      const thread = threads.find((t) => !t.isDeleted && [...(t.comments ?? [])].sort((a, b) => a.id - b.id).find((c) => !c.isDeleted)?.content === body);
      if (!thread) throw new Error(`no thread starting with "${body}" on pull request ${pr}`);
      await other.json(repo, "PATCH", `${base}/pullRequests/${pr}/threads/${thread.id}`, { status: "fixed" });
    },
    merge: async (pr) => {
      let p = await pullRequest(pr);
      if (p.isDraft) await other.json(repo, "PATCH", `${base}/pullrequests/${pr}`, { isDraft: false });
      for (let i = 0; i < 40 && p.mergeStatus !== "succeeded"; i++) {
        await new Promise((r) => setTimeout(r, 500));
        p = await pullRequest(pr);
      }
      await other.json(repo, "PATCH", `${base}/pullrequests/${pr}`, { status: "completed", lastMergeSourceCommit: { commitId: p.lastMergeSourceCommit.commitId }, completionOptions: { mergeStrategy: "noFastForward", bypassPolicy: false } });
      for (let i = 0; i < 40 && (await pullRequest(pr)).status !== "completed"; i++) await new Promise((r) => setTimeout(r, 500));
    },
    isDraft: async (pr) => (await pullRequest(pr)).isDraft,
    labels: async (pr) => ((await client.json(repo, "GET", `${base}/pullrequests/${pr}/labels`)) as { value: { name: string }[] }).value.map((l) => l.name),
    reopen: async (pr) => void (await other.json(repo, "PATCH", `${base}/pullrequests/${pr}`, { status: "active" })),
    deleteBranch: async (branch) => {
      const sha = await head(branch);
      if (sha) await client.json(repo, "POST", `${base}/refs`, [{ name: `refs/heads/${branch}`, oldObjectId: sha, newObjectId: ZERO }]);
    },
    // Over git itself, with exactly what the forge hands the git gateway: the credential must work there too.
    resolveRef: async (ref) => {
      const remote = await forge.gitRemote(repo);
      const { stdout } = await run("git", ["-c", `http.extraHeader=authorization: ${remote.headers.authorization}`, "ls-remote", remote.url, ref], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
      return stdout.split("\n").find((l) => l.endsWith(`\t${ref}`))?.split("\t")[0];
    },
    parents: async (sha) => ((await client.json(repo, "GET", `${base}/commits/${sha}`)) as { parents?: string[] }).parents ?? [],
    close: async () => void (await client.json("", "DELETE", `${projectBase}/git/repositories/${created.id}`).catch(() => {})),
  };
}
