import { isBitbucket, type CodeHostKind } from "@gustwork/core";
import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import type { Db } from "./index";
import { CURRENT_ORGANIZATION, organizations, workspaces } from "./schema";

/**
 * Which code host a webhook or an issue came from, and the install's default host: the workspaces it
 * may be about are the ones on that host (gustwork#212). A workspace without `code_host` is on the default.
 */
export interface HostScope {
  kind: CodeHostKind;
  fallback: CodeHostKind;
}

/** Bitbucket Cloud and Data Center share one connection, so a workspace on either answers to both. */
const family = (kind: CodeHostKind): CodeHostKind[] => (isBitbucket(kind) ? ["bitbucket", "bitbucket-dc"] : [kind]);

/**
 * Workspaces on `scope.kind`: the ones that name it, and the ones that name none while it is the
 * default. Two workspaces with the same repository path on two hosts are two repositories.
 */
export function onCodeHost(scope: HostScope): SQL {
  const kinds = family(scope.kind);
  const list = sql.join(
    kinds.map((k) => sql`${k}`),
    sql`, `,
  );
  return sql`coalesce(${workspaces.codeHost}, ${scope.fallback}) in (${list})`;
}

/** `onCodeHost` for a table that names a workspace: its `workspace_id` is one of those workspaces. */
export const inWorkspacesOnCodeHost = (workspaceId: SQL | { name: string }, scope: HostScope): SQL => sql`${workspaceId} in (select ${workspaces.id} from ${workspaces} where ${onCodeHost(scope)})`;

/** The organization's recorded default code host (`organizations.default_code_host`), or null. */
export async function recordedCodeHost(db: Db): Promise<CodeHostKind | null> {
  const [org] = await db.select({ kind: organizations.defaultCodeHost }).from(organizations).where(eq(organizations.id, CURRENT_ORGANIZATION));
  return org?.kind ?? null;
}

/**
 * Records `kind` as the organization's default code host (gustwork#212). When the install reaches
 * more than one host (`several`), the workspaces that name none are pinned to it as well, so nothing
 * that later changes the default (GUSTWORK_CODE_HOST, its connection going away) moves them.
 * Returns how many workspaces were pinned.
 */
export async function recordDefaultCodeHost(db: Db, kind: CodeHostKind | null, pin: CodeHostKind | null): Promise<number> {
  if (kind) await db.update(organizations).set({ defaultCodeHost: kind }).where(eq(organizations.id, CURRENT_ORGANIZATION));
  if (!pin) return 0;
  const pinned = await db
    .update(workspaces)
    .set({ codeHost: pin })
    .where(and(eq(workspaces.organizationId, CURRENT_ORGANIZATION), isNull(workspaces.codeHost)))
    .returning({ id: workspaces.id });
  return pinned.length;
}
