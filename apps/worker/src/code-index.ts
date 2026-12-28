import { BLUEPRINT_SYNC_QUEUE, CODE_INDEX_QUEUE, codeHostTerms, codeIndexJobKey, isBitbucket, storedWorkspaceCodeHost, workspaceCodeHost, type CodeHostKind, type CodeIndexJob } from "@gustwork/core";
import { codeRepos, codeSearchRepoLimit, explicitOrganization, onCodeHost, workspaces, type Db } from "@gustwork/db";
import { eq } from "drizzle-orm";
import type { CodeHosts } from "./code-hosts";
import { discoverCodeRepos, forgetUnreachedHosts, indexCodeRepo } from "./code-search";
import { applyOwnershipRules } from "./ownership";

/** What this module needs of pg-boss. */
export type Send = (queue: string, data: object, options: { singletonKey: string }) => Promise<unknown>;

export interface CodeIndexDeps {
  db: Db;
  hosts: Pick<CodeHosts, "kind" | "kinds" | "connected" | "codeHost">;
  send: Send;
  log?: Pick<Console, "log" | "warn">;
}

export type CodeIndex = ReturnType<typeof codeIndex>;

/*
 * Code search (#71, docs/code-search.md). The worker indexes the default branch of
 * every repository the GitHub App can read (only workspace repositories with a
 * personal token) and serves the index to agents as the `code_search` tool server.
 * Pushes and installation changes queue jobs from the web app's webhook; a sweep catches the rest.
 */
export function codeIndex({ db, hosts, send, log = console }: CodeIndexDeps) {
  /** True once the worker said no code host is connected, until one is. */
  let idleSaid = false;
  /** Repositories an ownership rule skipped that were already logged, by organization, repository, rule and reason. */
  const ownershipSkipsLogged = new Set<string>();

  /** Queued for the organization being worked for: two organizations may index the same repository. */
  const enqueue = async (job: CodeIndexJob) => {
    const organizationId = explicitOrganization() ?? undefined;
    await send(CODE_INDEX_QUEUE, { ...job, organizationId }, { singletonKey: `${organizationId ?? ""}:${codeIndexJobKey(job)}` });
  };

  /** Asks for a workspace's blueprints to be read, as the web app does when it creates one. */
  const enqueueBlueprintSync = async (workspaceId: string) => {
    await send(BLUEPRINT_SYNC_QUEUE, { workspaceId, organizationId: explicitOrganization() ?? undefined }, { singletonKey: workspaceId });
  };

  /**
   * Every code host the install reaches (gustwork#212), the default first: a path on two hosts stays with
   * the one that found it, unless a workspace on the other host uses it. One host that can't be read
   * leaves the others' index alone.
   */
  async function discover() {
    const limit = await codeSearchRepoLimit(db);
    const reached: CodeHostKind[] = [];
    let failed: unknown = null;
    for (const kind of hosts.kinds()) {
      if (!hosts.connected(kind)) continue;
      reached.push(kind);
      const on = { kind, isDefault: kind === hosts.kind() };
      try {
        const wsRepos = (await db.selectDistinct({ repo: workspaces.repo }).from(workspaces).where(onCodeHost({ kind, fallback: hosts.kind() })).orderBy(workspaces.repo)).map((w) => w.repo);
        const { added, removed, reachable } = await discoverCodeRepos(db, hosts.codeHost(kind, wsRepos), wsRepos, enqueue, { limit, on });
        if (added || removed) log.log(`[code-search] ${codeHostTerms(kind).name}: ${added} new and ${removed} removed repositories`);
        // Ownership rules (gustwork#218) follow what the GitHub App can read: new matching repositories get a workspace.
        if (kind === "github" && reachable) {
          const rules = await applyOwnershipRules(db, reachable, { codeHost: storedWorkspaceCodeHost(kind, hosts.kinds()), enqueueBlueprintSync });
          for (const c of rules.created) log.log(`[ownership] ${c.repo}: workspace created by rule ${c.rule}`);
          // Each sync finds the same skipped repositories again: say so once per worker, not every few minutes.
          for (const s of rules.skipped) {
            const key = `${explicitOrganization() ?? ""}:${s.repo}:${s.rule}:${s.reason}`;
            if (ownershipSkipsLogged.has(key)) continue;
            ownershipSkipsLogged.add(key);
            log.warn(`[ownership] ${s.repo}: rule ${s.rule} skipped it. ${s.reason}`);
          }
        }
      } catch (err) {
        log.warn(`[code-search] ${codeHostTerms(kind).name}:`, err);
        failed ??= err;
      }
    }
    // Expected on a fresh install: say it once per start, then wait for a host (every sweep checks again).
    if (!reached.length && !idleSaid) log.log("[code-search] no code host is connected: code search starts once an owner connects one under Admin → Setup.");
    idleSaid = !reached.length;
    const gone = await forgetUnreachedHosts(db, reached);
    if (gone) log.log(`[code-search] ${gone} repositories removed from hosts no longer connected`);
    if (failed) throw failed;
  }

  async function handle(job: CodeIndexJob) {
    if ("discover" in job) return discover();
    // The row says which host found the repository; none is the default.
    const [row] = await db.select({ codeHost: codeRepos.codeHost }).from(codeRepos).where(eq(codeRepos.repo, job.repo));
    const kind = workspaceCodeHost(row?.codeHost, hosts.kind());
    // Queued before its host was disconnected: the next sweep after it reconnects queues it again.
    if (!hosts.connected(kind)) return;
    if (!row || hosts.kinds().some((k) => k === kind || (isBitbucket(k) && isBitbucket(kind)))) {
      const result = await indexCodeRepo(db, hosts.codeHost(kind), job.repo, { force: job.force });
      if (result !== "unchanged") log.log(`[code-search] ${job.repo}: ${result}`);
    }
  }

  return { handle, enqueue, enqueueBlueprintSync };
}
