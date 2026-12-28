import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { SEED_FILES, type ForgeWorld } from "@gustwork/forge-conformance";
import { diffLines, GitLabClient, GitLabCodeHost, GitLabForge, projectId } from "../src/index";

const run = promisify(execFile);

/**
 * A `ForgeWorld` on a real GitLab: a throwaway group with a project in a subgroup, a
 * project access token for the forge under test, and the admin token playing "somebody
 * else" (it reviews, comments and merges). See docs/code-hosts.md for how to run it.
 */
export async function realGitLabWorld(opts: { web: string; adminToken: string }): Promise<ForgeWorld> {
  const admin = new GitLabClient({ web: opts.web, token: opts.adminToken });
  const suffix = Date.now().toString(36);
  const group = (await admin.json("", "POST", "/groups", { name: `gustwork-conformance-${suffix}`, path: `gustwork-conformance-${suffix}`, visibility: "private" })) as { id: number; full_path: string };
  const sub = (await admin.json("", "POST", "/groups", { name: "platform", path: "platform", parent_id: group.id, visibility: "private" })) as { id: number };
  const project = (await admin.json("", "POST", "/projects", { name: "api", path: "api", namespace_id: sub.id })) as { id: number; path_with_namespace: string };
  const repo = project.path_with_namespace;
  const base = `/projects/${projectId(repo)}`;
  const expires = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
  const token = (await admin.json(repo, "POST", `${base}/access_tokens`, { name: "gustwork", scopes: ["api", "write_repository"], access_level: 40, expires_at: expires })) as { token: string };
  const client = new GitLabClient({ web: opts.web, token: token.token });
  const forge = new GitLabForge(client);
  const reviewer = await admin.username();

  const exists = async (ref: string, path: string) => (await admin.request("HEAD", `${base}/repository/files/${encodeURIComponent(path)}?ref=${encodeURIComponent(ref)}`)).ok;
  const hasBranch = async (branch: string) => (await admin.request("GET", `${base}/repository/branches/${encodeURIComponent(branch)}`)).ok;
  const push: ForgeWorld["push"] = async (branch, files, from = "main") => {
    const isNew = !(await hasBranch(branch));
    const first = !(await hasBranch("main"));
    const actions = [];
    for (const [file_path, content] of Object.entries(files)) {
      actions.push({ action: !first && (await exists(isNew ? from : branch, file_path)) ? "update" : "create", file_path, content });
    }
    const commit = (await client.json(repo, "POST", `${base}/repository/commits`, { branch, ...(isNew && !first ? { start_branch: from } : {}), commit_message: "change", actions })) as { id: string };
    return commit.id;
  };
  await push("main", { ...SEED_FILES });

  /** Waits until GitLab has worked out whether the merge request can merge. */
  const mergeable = async (pr: number) => {
    for (let i = 0; i < 40; i++) {
      const mr = (await admin.json(repo, "GET", `${base}/merge_requests/${pr}`)) as { detailed_merge_status: string };
      if (!["preparing", "checking", "unchecked", "approvals_syncing"].includes(mr.detailed_merge_status)) return;
      await new Promise((r) => setTimeout(r, 500));
    }
  };

  return {
    forge,
    codeHost: new GitLabCodeHost(client),
    repo,
    base: "main",
    missingRepo: `${group.full_path}/nothing-here`,
    push,
    ci: async (sha, name, state, log) => {
      await admin.json(repo, "POST", `${base}/statuses/${sha}`, { state: state === "passed" ? "success" : state === "failed" ? "failed" : "running", name, ...(log ? { description: log } : {}) });
    },
    review: async (pr, verdict) => {
      if (verdict === "approve") await admin.json(repo, "POST", `${base}/merge_requests/${pr}/approve`);
      else {
        const out = await admin.graphql<{ mergeRequestRequestChanges: { errors: string[] } }>(
          repo,
          "mutation($project: ID!, $iid: String!) { mergeRequestRequestChanges(input: { projectPath: $project, iid: $iid }) { errors } }",
          { project: repo, iid: String(pr) },
        );
        if (out.mergeRequestRequestChanges.errors.length) throw new Error(out.mergeRequestRequestChanges.errors.join("; "));
      }
      return reviewer;
    },
    comment: async (pr, body, on) => {
      const mr = `${base}/merge_requests/${pr}`;
      // A plain comment, as "Comment" in GitLab posts it: a discussion of one note.
      if (!on) {
        await admin.json(repo, "POST", `${mr}/notes`, { body });
        return reviewer;
      }
      // GitLab works the diff out in the background; a comment on a line needs its three commits.
      let refs: { base_sha: string; start_sha: string; head_sha: string } | null | undefined;
      for (let i = 0; i < 40 && !refs; i++) {
        refs = ((await admin.json(repo, "GET", mr)) as { diff_refs?: typeof refs }).diff_refs;
        if (!refs) await new Promise((r) => setTimeout(r, 500));
      }
      if (!refs) throw new Error(`GitLab has no diff for ${repo}!${pr} yet`);
      const files = await admin.all<{ old_path: string; new_path: string; diff: string }>(repo, `${mr}/diffs?per_page=100`, 5);
      const file = files.find((f) => f.new_path === on.path);
      const line = file && diffLines(on.path, file.diff).get(on.line);
      if (!file || !line) throw new Error(`${on.path}:${on.line} is not part of the diff of ${repo}!${pr}`);
      await admin.json(repo, "POST", `${mr}/discussions`, {
        body,
        // An unchanged line needs its old number as well, as in the forge's own review comments.
        position: { position_type: "text", ...refs, old_path: file.old_path, new_path: file.new_path, new_line: on.line, ...(line.oldLine === null ? {} : { old_line: line.oldLine }) },
      });
      return reviewer;
    },
    resolveThread: async (pr, body) => {
      const mr = `${base}/merge_requests/${pr}`;
      const all = await admin.all<{ id: string; notes: { body: string; system: boolean }[] }>(repo, `${mr}/discussions?per_page=100`, 10);
      const thread = all.find((d) => d.notes.find((n) => !n.system)?.body === body);
      if (!thread) throw new Error(`no thread starting with "${body}" on ${repo}!${pr}`);
      await admin.json(repo, "PUT", `${mr}/discussions/${thread.id}`, { resolved: true });
    },
    merge: async (pr) => {
      await mergeable(pr);
      await admin.json(repo, "PUT", `${base}/merge_requests/${pr}/merge`, {});
    },
    isDraft: async (pr) => ((await admin.json(repo, "GET", `${base}/merge_requests/${pr}`)) as { draft: boolean }).draft,
    labels: async (pr) => ((await admin.json(repo, "GET", `${base}/merge_requests/${pr}`)) as { labels: string[] }).labels,
    reviewers: async (pr) => ((await admin.json(repo, "GET", `${base}/merge_requests/${pr}`)) as { reviewers: { username: string }[] }).reviewers.map((r) => r.username),
    person: reviewer,
    reopen: async (pr) => void (await admin.json(repo, "PUT", `${base}/merge_requests/${pr}`, { state_event: "reopen" })),
    deleteBranch: async (branch) => void (await admin.json(repo, "DELETE", `${base}/repository/branches/${encodeURIComponent(branch)}`)),
    // Over git itself, with exactly what the forge hands the git gateway: the credential must work there too.
    resolveRef: async (ref) => {
      const remote = await forge.gitRemote(repo);
      const { stdout } = await run("git", ["-c", `http.extraHeader=authorization: ${remote.headers.authorization}`, "ls-remote", remote.url, ref], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
      return stdout.split("\n").find((l) => l.endsWith(`\t${ref}`))?.split("\t")[0];
    },
    close: async () => void (await admin.json("", "DELETE", `/groups/${group.id}`).catch(() => {})),
  };
}
