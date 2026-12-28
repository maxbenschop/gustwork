"use server";

import { CODE_SEARCH_SERVER, codeSearchConfig, codeSearchConfigSchema, type CodeSearchConfig } from "@gustwork/core";
import { codeRepos, mcpServers, organizations, setCodeRepoExcluded } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { withAudit } from "@/lib/audit";
import { authorize } from "@/lib/auth";
import { db } from "@/lib/db";
import { enqueueCodeIndex } from "@/lib/queue";
import { type ActionResult, attempt } from "@/lib/result";

/*
 * Admin → Code search (#71). Code search is a tool agents use, so managing it
 * takes the same permission as the Tools page. The web app only queues work:
 * the worker reads repositories and writes the index.
 */

const PATH = "/admin/code-search";
const field = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();

async function repoOf(id: string) {
  const [r] = await db.select().from(codeRepos).where(eq(codeRepos.id, id));
  if (!r) throw new Error("repository not found; the code host may have stopped showing it to Gustwork");
  return r;
}

/** Re-indexes one repository now, even if its branch has not moved. */
export async function reindexCodeRepo(id: string) {
  return attempt(async () => {
    await authorize("manage_tools");
    const r = await repoOf(id);
    if (r.excluded) throw new Error(`${r.repo} is excluded from code search. Include it first.`);
    await db.update(codeRepos).set({ status: "queued", error: null }).where(eq(codeRepos.id, id));
    await enqueueCodeIndex({ repo: r.repo, force: true });
    revalidatePath(PATH);
  });
}

/** Re-reads which repositories the GitHub App can reach, and re-indexes the ones that moved. */
export async function refreshCodeRepos() {
  return attempt(async () => {
    await authorize("manage_tools");
    await enqueueCodeIndex({ discover: true });
    revalidatePath(PATH);
  });
}

/** Excluding deletes the repository's index at once; agents can no longer find or read it. */
export async function setCodeRepoExclusion(id: string, excluded: boolean) {
  return attempt(async () => {
    const actor = await authorize("manage_tools");
    const r = await repoOf(id);
    await withAudit(actor, (tx) => setCodeRepoExcluded(tx, id, excluded), {
      action: excluded ? "code_search.repo_excluded" : "code_search.repo_included",
      target: { type: "repository", id, name: r.repo },
    });
    if (!excluded) await enqueueCodeIndex({ repo: r.repo, force: true });
    revalidatePath(PATH);
  });
}

const describeBackend = (c: CodeSearchConfig) => (c.backend === "builtin" ? "Gustwork's index" : `the ${c.server} server`);

/** Gustwork's own index, or a registered MCP server (such as Sourcegraph's) whose tools take our tool names. */
export async function setCodeSearchBackend(fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("manage_tools");
    let next: CodeSearchConfig;
    if (field(fd, "backend") === "mcp") {
      const server = field(fd, "server");
      if (!server || server === CODE_SEARCH_SERVER) throw new Error("Choose a registered tool server.");
      const [row] = await db.select({ name: mcpServers.name }).from(mcpServers).where(eq(mcpServers.name, server));
      if (!row) throw new Error(`No tool server named ${server}. Register it on the Tools page first.`);
      const tool = (k: string) => field(fd, k) || undefined;
      const parsed = codeSearchConfigSchema.safeParse({ backend: "mcp", server, tools: { code_search: tool("code_search"), read_file: tool("read_file"), find_symbol: tool("find_symbol") } });
      if (!parsed.success) throw new Error("Name the server's tool that searches code; reading files and finding symbols are optional.");
      next = parsed.data;
    } else {
      next = { backend: "builtin" };
    }
    const [org] = await db.select({ id: organizations.id, codeSearch: organizations.codeSearch }).from(organizations).where(eq(organizations.id, actor.organizationId));
    if (!org) throw new Error("finish setup first");
    const before = codeSearchConfig(org.codeSearch);
    await withAudit(actor, (tx) => tx.update(organizations).set({ codeSearch: next }).where(eq(organizations.id, org.id)), {
      action: "code_search.backend_changed",
      target: { type: "settings", id: org.id, name: describeBackend(next) },
      data: next.backend === "mcp" ? { server: next.server, tools: next.tools } : {},
      changes: [{ field: "Backend", before: describeBackend(before), after: describeBackend(next) }],
    });
    revalidatePath(PATH);
  });
}
