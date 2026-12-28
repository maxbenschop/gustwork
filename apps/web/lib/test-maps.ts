import "server-only";
import { assertAllowed, check, parseTestMap, type AuditInput } from "@gustwork/core";
import { saveTestMap } from "@gustwork/db";
import { ApiError } from "./api";
import { audit } from "./audit";
import type { CurrentUser } from "./auth";
import { findWorkspace, matchWorkspace } from "./cli";
import { db } from "./db";
import { auditService, serviceWorkspaces, type ServiceCaller } from "./service-accounts";

/**
 * `gustwork tests upload`: stores a coverage map a team's CI built, for the workspace's repository
 * at `commit` (docs/test-selection.md). Needs Manage workspaces (or a service account token with
 * `test-maps:write`): the map decides which tests agents run before they push, for everyone
 * working in the repository.
 */
export async function uploadTestMap(actor: CurrentUser, input: TestMapInput) {
  assertAllowed(check(actor, "manage_workspaces"));
  const ws = await findWorkspace(actor, typeof input.workspace === "string" ? input.workspace : undefined);
  return storeTestMap(ws, input, actor.id, (event, tx) => audit(actor, event, tx, "cli"));
}

/** The same for a service account token with `test-maps:write`, in a workspace the token reaches. */
export async function uploadTestMapForService(caller: ServiceCaller, input: TestMapInput) {
  const ws = await matchWorkspace(() => serviceWorkspaces(caller), typeof input.workspace === "string" ? input.workspace : undefined);
  return storeTestMap(ws, input, null, (event, tx) => auditService(caller, event, tx));
}

type TestMapInput = { workspace?: unknown; commit?: unknown; map?: unknown };
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function storeTestMap(ws: { id: string; name: string; repo: string }, input: TestMapInput, uploadedBy: string | null, record: (event: AuditInput, tx: Tx) => Promise<void>) {
  const commit = typeof input.commit === "string" ? input.commit.trim().toLowerCase() : "";
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new ApiError(400, "commit must be a full 40-character commit SHA (git rev-parse HEAD).", "invalid");
  let map;
  try {
    map = parseTestMap(input.map);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new ApiError(400, `That is not a valid coverage map: ${why.slice(0, 1500)}`, "invalid");
  }
  const row = await db.transaction(async (tx) => {
    const saved = await saveTestMap(tx, { repo: ws.repo, commit, map, source: "upload", uploadedBy: uploadedBy ?? undefined });
    await record({ action: "workspace.test_map_uploaded", target: { type: "workspace", id: ws.id, name: ws.name }, data: { repo: ws.repo, commit, tests: saved.tests, files: saved.files } }, tx);
    return saved;
  });
  return { workspace: { id: ws.id, name: ws.name, repo: ws.repo }, commit, tests: row.tests, files: row.files };
}
