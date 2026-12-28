import { codeHostScopePath } from "@gustwork/core";

/**
 * The scope the connect form named (HALL-128): a GitLab group, a Bitbucket workspace/project or an
 * Azure DevOps project. Empty, or no field: the connection for every repository.
 */
export const formScopePath = (fd: FormData): string => codeHostScopePath(String(fd.get("scope") ?? ""));

/**
 * Runs the connect route's upsert. Connections are upserted on (organization, scope), but this
 * release still keeps the previous release's unique organization, so an organization has one
 * connection per host until the next release drops it (docs/upgrading.md). Connecting with another
 * scope than the stored connection's then fails on that constraint: say so plainly.
 */
export async function saveConnection<T>(host: string, save: () => Promise<T>): Promise<T> {
  try {
    return await save();
  } catch (err) {
    if (organizationTaken(err)) throw new Error(`${host} is already connected with another scope. This version keeps one ${host} connection: disconnect it first.`);
    throw err;
  }
}

function organizationTaken(e: unknown): boolean {
  for (let x = e as { code?: unknown; constraint?: unknown; cause?: unknown } | undefined, i = 0; x && i < 4; x = x.cause as typeof x, i++) {
    if (x.code === "23505" && typeof x.constraint === "string" && x.constraint.endsWith("_organization_id_unique")) return true;
  }
  return false;
}
