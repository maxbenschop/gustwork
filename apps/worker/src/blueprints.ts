import { cleanText, parseBlueprint, readCodeowners, readRepoBlueprints, REPO_BLUEPRINT_PREFIX, type Blueprint, type Forge } from "@gustwork/core";
import { runs, workspaceBlueprints, workspaces, type Db } from "@gustwork/db";
import { eq } from "drizzle-orm";

/**
 * Server blueprints by name; a repo's own (`repo:<name>`) from the copy the web
 * app saved on the run, so the run follows the version its starter saw.
 */
export function resolveBlueprint(blueprints: Map<string, Blueprint>, run: Pick<typeof runs.$inferSelect, "blueprint" | "inputs">): Blueprint {
  if (run.blueprint.startsWith(REPO_BLUEPRINT_PREFIX)) {
    const source = run.inputs.blueprintSource;
    if (typeof source !== "string" || !source) throw new Error(`run of ${run.blueprint} has no blueprint source`);
    return parseBlueprint(source, { origin: "repo" });
  }
  const bp = blueprints.get(run.blueprint);
  if (!bp) throw new Error(`unknown blueprint "${run.blueprint}"`);
  return bp;
}

/** Re-reads `.gustwork/blueprints/` on the workspace's base branch and replaces the stored copies. */
export async function syncBlueprints(db: Db, workspaceId: string, forgeOf: (ws: typeof workspaces.$inferSelect) => Forge): Promise<void> {
  const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId));
  if (!ws) return;
  try {
    const forge = forgeOf(ws);
    const files = await readRepoBlueprints(forge, ws.repo, ws.baseBranch);
    // CODEOWNERS, to suggest guest teams (gustwork#221). Not finding it, or failing to read it, changes nothing else.
    const codeowners = await readCodeowners(forge, ws.repo, ws.baseBranch).catch(() => undefined);
    if (codeowners !== undefined) await db.update(workspaces).set({ codeowners: codeowners && cleanText(codeowners) }).where(eq(workspaces.id, ws.id));
    await db.transaction(async (tx) => {
      await tx.delete(workspaceBlueprints).where(eq(workspaceBlueprints.workspaceId, ws.id));
      if (files.length) {
        await tx.insert(workspaceBlueprints).values(files.map((f) => ({ workspaceId: ws.id, path: f.path, name: f.name ?? null, source: cleanText(f.source), problems: f.problems })));
      }
      await tx.update(workspaces).set({ blueprintsSyncedAt: new Date(), blueprintsSyncError: null }).where(eq(workspaces.id, ws.id));
    });
  } catch (err) {
    // Keep the last good copies; say why they may be stale.
    const message = err instanceof Error ? err.message : String(err);
    await db.update(workspaces).set({ blueprintsSyncedAt: new Date(), blueprintsSyncError: message.slice(0, 1000) }).where(eq(workspaces.id, ws.id));
  }
}
