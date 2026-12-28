import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { SEED_FILES, type ForgeWorld } from "@gustwork/forge-conformance";
import { BitbucketCloudClient, BitbucketCloudCodeHost, BitbucketCloudForge, BitbucketDataCenterClient, BitbucketDataCenterCodeHost, BitbucketDataCenterForge, encodePath } from "../src/index";

const run = promisify(execFile);

/** Over git itself, with exactly what the forge hands the git gateway: the credential must work there too. */
async function lsRemote(forge: BitbucketCloudForge | BitbucketDataCenterForge, repo: string, ref: string) {
  const remote = await forge.gitRemote(repo);
  const { stdout } = await run("git", ["-c", `http.extraHeader=authorization: ${remote.headers.authorization}`, "ls-remote", remote.url, ref], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  return stdout.split("\n").find((l) => l.endsWith(`\t${ref}`))?.split("\t")[0];
}

/**
 * A `ForgeWorld` on Bitbucket Cloud: a throwaway repository in `workspace`, the forge under
 * test on `token` (a workspace access token), and `adminToken` playing "somebody else": a
 * person's API access, who reviews, comments and merges. See docs/code-hosts.md.
 */
export async function realCloudWorld(opts: { workspace: string; token: string; adminToken: string }): Promise<ForgeWorld> {
  const admin = new BitbucketCloudClient({ token: opts.adminToken });
  const slug = `gustwork-conformance-${Date.now().toString(36)}`;
  const repo = `${opts.workspace}/${slug}`;
  await admin.json(repo, "POST", admin.repoPath(repo), { scm: "git", is_private: true });
  const client = new BitbucketCloudClient({ token: opts.token });
  const forge = new BitbucketCloudForge(client);
  const reviewer = await admin.user();
  const base = admin.repoPath(repo);
  const push: ForgeWorld["push"] = async (branch, files, from = "main") => {
    const exists = (await admin.request("GET", `${base}/refs/branches/${encodePath(branch)}`)).ok;
    const parent = exists ? undefined : ((await admin.json(repo, "GET", `${base}/refs/branches/${encodePath(from)}`).catch(() => null)) as { target?: { hash?: string } } | null)?.target?.hash;
    await admin.form(repo, "POST", `${base}/src`, { branch, message: "change", ...(parent ? { parents: parent } : {}), ...files });
    return ((await admin.json(repo, "GET", `${base}/refs/branches/${encodePath(branch)}`)) as { target: { hash: string } }).target.hash;
  };
  await push("main", { ...SEED_FILES });
  /** The comments `comment` made, by pull request and body: what `resolveThread` resolves. */
  const started = new Map<string, number>();
  return {
    forge,
    codeHost: new BitbucketCloudCodeHost(client, [opts.workspace]),
    repo,
    base: "main",
    missingRepo: `${opts.workspace}/nothing-here-${slug}`,
    push,
    ci: async (sha, name, state, log) =>
      void (await admin.json(repo, "POST", `${base}/commit/${sha}/statuses/build`, { key: name, name, state: state === "passed" ? "SUCCESSFUL" : state === "failed" ? "FAILED" : "INPROGRESS", description: log ?? "", url: "https://ci.example.com/build" })),
    review: async (pr, verdict) => {
      await admin.json(repo, "POST", `${base}/pullrequests/${pr}/${verdict === "approve" ? "approve" : "request-changes"}`);
      return reviewer.nickname || reviewer.display_name || "";
    },
    comment: async (pr, body, on) => {
      const made = (await admin.json(repo, "POST", `${base}/pullrequests/${pr}/comments`, { content: { raw: body }, ...(on ? { inline: { path: on.path, to: on.line } } : {}) })) as { id: number };
      started.set(`${pr}\0${body}`, made.id);
      return reviewer.nickname || reviewer.display_name || "";
    },
    resolveThread: async (pr, body) => {
      const id = started.get(`${pr}\0${body}`);
      if (id === undefined) throw new Error(`no thread starting with "${body}" on pull request ${pr}`);
      await admin.json(repo, "POST", `${base}/pullrequests/${pr}/comments/${id}/resolve`);
    },
    merge: async (pr) => void (await admin.json(repo, "POST", `${base}/pullrequests/${pr}/merge`, { merge_strategy: "merge_commit", close_source_branch: false })),
    isDraft: async (pr) => ((await admin.json(repo, "GET", `${base}/pullrequests/${pr}`)) as { draft?: boolean }).draft === true,
    deleteBranch: async (branch) => void (await admin.json(repo, "DELETE", `${base}/refs/branches/${encodePath(branch)}`)),
    resolveRef: (ref) => lsRemote(forge, repo, ref),
    close: async () => void (await admin.request("DELETE", base).catch(() => {})),
  };
}

/**
 * A `ForgeWorld` on Bitbucket Data Center: a throwaway project and repository made with
 * `adminToken` (a system administrator's personal HTTP access token), a repository access token
 * with write permission for the forge under test, and the administrator playing "somebody else".
 */
export async function realDataCenterWorld(opts: { web: string; adminToken: string }): Promise<ForgeWorld> {
  const admin = new BitbucketDataCenterClient({ web: opts.web, token: opts.adminToken });
  const key = `GWC${Date.now().toString(36).toUpperCase().slice(-6)}`;
  await admin.json("", "POST", "/projects", { key, name: `Gustwork conformance ${key}` });
  const repo = `${key}/api`;
  await admin.json(repo, "POST", `/projects/${key}/repos`, { name: "api", scmId: "git" });
  const base = admin.repoPath(repo);
  const minted = (await admin.json(repo, "PUT", `${opts.web}/rest/access-tokens/latest/projects/${key}/repos/api`, { name: "gustwork", permissions: ["REPO_ADMIN"], expiryDays: 1 })) as { token: string };
  const client = new BitbucketDataCenterClient({ web: opts.web, token: minted.token });
  const forge = new BitbucketDataCenterForge(client);
  const reviewer = await admin.user();
  const push: ForgeWorld["push"] = async (branch, files, from = "main") => {
    for (const [path, content] of Object.entries(files)) {
      const head = await forge.branchHead({ repo, branch }).catch(() => undefined);
      const fromHead = head ? undefined : await forge.branchHead({ repo, branch: from }).catch(() => undefined);
      const exists = (await admin.request("GET", `${base}/raw/${encodePath(path)}?at=${encodeURIComponent(`refs/heads/${head ? branch : from}`)}`)).ok;
      await admin.form(repo, "PUT", `${base}/browse/${encodePath(path)}`, {
        branch,
        content,
        message: "change",
        ...(exists ? { sourceCommitId: head ?? fromHead ?? "" } : {}),
        ...(!head && fromHead ? { sourceBranch: from } : {}),
      });
    }
    return forge.branchHead({ repo, branch });
  };
  await push("main", { ...SEED_FILES });
  /** The comments `comment` made, by pull request and body: what `resolveThread` resolves. */
  const started = new Map<string, number>();
  return {
    forge,
    codeHost: new BitbucketDataCenterCodeHost(client),
    repo,
    base: "main",
    missingRepo: `${key}/nothing-here`,
    push,
    ci: async (sha, name, state, log) =>
      void (await admin.json(repo, "POST", `${opts.web}/rest/build-status/1.0/commits/${sha}`, { key: name, name, state: state === "passed" ? "SUCCESSFUL" : state === "failed" ? "FAILED" : "INPROGRESS", description: log ?? "", url: "https://ci.example.com/build" })),
    review: async (pr, verdict) => {
      await admin.json(repo, "PUT", `${base}/pull-requests/${pr}/participants/${encodeURIComponent(reviewer.slug)}`, { user: { name: reviewer.name }, status: verdict === "approve" ? "APPROVED" : "NEEDS_WORK" });
      return reviewer.name;
    },
    comment: async (pr, text, on) => {
      // The suite comments on files its pull request adds, so the line is an added one.
      const anchor = on ? { path: on.path, line: on.line, lineType: "ADDED", fileType: "TO", diffType: "EFFECTIVE" } : undefined;
      const made = (await admin.json(repo, "POST", `${base}/pull-requests/${pr}/comments`, { text, ...(anchor ? { anchor } : {}) })) as { id: number };
      started.set(`${pr}\0${text}`, made.id);
      return reviewer.name;
    },
    resolveThread: async (pr, text) => {
      const id = started.get(`${pr}\0${text}`);
      if (id === undefined) throw new Error(`no thread starting with "${text}" on pull request ${pr}`);
      // A comment changes only with its current version. `threadResolved` is Data Center 8.9 and later.
      const comment = (await admin.json(repo, "GET", `${base}/pull-requests/${pr}/comments/${id}`)) as { version: number };
      await admin.json(repo, "PUT", `${base}/pull-requests/${pr}/comments/${id}`, { version: comment.version, threadResolved: true });
    },
    merge: async (pr) => {
      const p = (await admin.json(repo, "GET", `${base}/pull-requests/${pr}`)) as { version: number };
      await admin.json(repo, "POST", `${base}/pull-requests/${pr}/merge?version=${p.version}`, {});
    },
    isDraft: async (pr) => ((await admin.json(repo, "GET", `${base}/pull-requests/${pr}`)) as { draft?: boolean }).draft === true,
    reopen: async (pr) => {
      const p = (await admin.json(repo, "GET", `${base}/pull-requests/${pr}`)) as { version: number };
      await admin.json(repo, "POST", `${base}/pull-requests/${pr}/reopen?version=${p.version}`, {});
    },
    deleteBranch: async (branch) => void (await admin.json(repo, "DELETE", `${opts.web}/rest/branch-utils/latest${base}/branches`, { name: `refs/heads/${branch}` })),
    resolveRef: (ref) => lsRemote(forge, repo, ref),
    close: async () => {
      await admin.request("DELETE", base).catch(() => {});
      await admin.request("DELETE", `/projects/${key}`).catch(() => {});
    },
  };
}
