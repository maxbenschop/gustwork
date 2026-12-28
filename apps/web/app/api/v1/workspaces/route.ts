import { api, json } from "@/lib/api";
import { visibleWorkspaces } from "@/lib/cli";

/** `gustwork workspaces`: the workspaces you may see. */
export const GET = api(async (actor) => {
  const rows = await visibleWorkspaces(actor);
  return json(rows.sort((a, b) => a.name.localeCompare(b.name)).map((w) => ({ id: w.id, name: w.name, repo: w.repo, baseBranch: w.baseBranch })));
});
