/**
 * Which organization the worker is working for (docs/hosted.md section 1). The worker's `db`
 * is scoped by `withOrganization` (@gustwork/db), so everything it does for a run or a job only
 * sees that organization's rows.
 *
 * - A run job carries `{ runId }`; the resolver says whose run it is.
 * - Other jobs carry `organizationId` (the web app adds it when it enqueues them).
 * - A job without one (a schedule, or a job queued before this) runs once for every organization:
 *   whatever ids it names exist in only one of them, so it does its work once.
 */
import { isHosted, isUuid, organizations, resolve, soleOrganization, systemDb, withOrganization, type BasePool, type Db } from "@gustwork/db";

export type OrganizationList = () => Promise<string[]>;

/**
 * Every organization's id. Self-hosted: the only one, through the resolver, which works whatever
 * role DATABASE_URL connects as. Hosted: the system handle, which the worker checks at start-up
 * can see every organization (`systemRoleProblem`); listing them is the one thing it does here.
 */
export function organizationList(opts: { system?: () => Db; pool?: BasePool } = {}): OrganizationList {
  return async () => {
    if (!isHosted()) {
      const id = await soleOrganization(opts.pool);
      return id ? [id] : [];
    }
    const system = (opts.system ?? systemDb)();
    return (await system.select({ id: organizations.id }).from(organizations)).map((o) => o.id);
  };
}

export const allOrganizations: OrganizationList = organizationList();

/**
 * A state the install is expected to be in for a while, such as no code host connected yet. Its
 * message says how to fix it; the worker logs it as one line, once, instead of a stack trace every sweep.
 */
export class NotConnected extends Error {
  override name = "NotConnected";
}

/** The `NotConnected` lines already logged, by job, organization and message. */
const said = new Set<string>();

/** How one organization's failure is logged: an expected state once as one line, anything else in full. */
export function logOrganizationFailure(name: string, id: string, err: unknown, log: (...args: unknown[]) => void = console.error): void {
  if (!(err instanceof NotConnected)) return log(`[${name}] organization ${id}:`, err);
  const key = `${name}\0${id}\0${err.message}`;
  if (said.has(key)) return;
  said.add(key);
  log(`[${name}] organization ${id}: ${err.message}`);
}

/** Runs `fn` once per organization, scoped to it. One organization's failure doesn't stop the others. */
export async function forEachOrganization(name: string, fn: () => Promise<unknown>, list: OrganizationList = allOrganizations, log?: (...args: unknown[]) => void): Promise<void> {
  for (const id of await list()) {
    await withOrganization(id, async () => {
      await fn();
    }).catch((err: unknown) => logOrganizationFailure(name, id, err, log));
  }
}

/** Runs `fn` scoped to the organization of run `runId`; does nothing for a run that doesn't exist. */
export async function forRun<T>(runId: string, fn: () => Promise<T>, lookup = (id: string) => resolve("run", id)): Promise<T | undefined> {
  if (!isUuid(runId)) return undefined;
  const found = await lookup(runId);
  if (!found) return undefined;
  return withOrganization(found.organizationId, async () => await fn());
}

/** Runs `fn` for a job: scoped to the organization the job names, else once per organization. */
export async function forJob(name: string, data: unknown, fn: () => Promise<unknown>, list?: OrganizationList): Promise<void> {
  const org = (data as { organizationId?: unknown } | null | undefined)?.organizationId;
  if (isUuid(org)) {
    await withOrganization(org, async () => {
      await fn();
    });
    return;
  }
  await forEachOrganization(name, fn, list);
}

export type { Db };
