import "server-only";
import { authSessions, businessUnitAdmins, dropQueuedMessages, messages, notifySession, runs, sandboxSessions, startNextTurn, takeovers, teamMembers, users } from "@gustwork/db";
import { and, eq, gt, inArray, isNull, or } from "drizzle-orm";
import { db } from "./db";
import { enqueueRun } from "./queue";
import { revokeCliAccess } from "./tokens";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface DeprovisionOptions {
  /** "cancel" cancels their queued and running runs; "keep" lets them finish. */
  runs: "keep" | "cancel";
  /** Who to name in a cancelled run's message: "Ana Lima", "Okta (SCIM)". */
  by: string;
  /** The person removing them, when it is a person. */
  removedBy: string | null;
  /** SCIM deprovisioning also takes them out of every team and drops their business unit admin flags; removal by hand keeps both for a restore. */
  leaveTeams: boolean;
}

export interface Deprovisioned {
  sessions: number;
  cliLogins: number;
  sandboxAccess: number;
  teams: number;
  unitAdmins: number;
  cancelled: { id: string; sessionId: string | null }[];
  dropped: { sessionId: string }[];
  /** Runs they had taken over, handed back to the agent. */
  handedBack: { runId: string }[];
}

/** Revokes someone's sandbox terminal and SSH credentials; the worker closes connections still open with them within a second. Returns how many. */
export async function revokeSandboxAccess(tx: Tx, userId: string, now = new Date()): Promise<number> {
  const revoked = await tx
    .update(sandboxSessions)
    .set({ revokedAt: now })
    .where(and(eq(sandboxSessions.userId, userId), isNull(sandboxSessions.revokedAt), or(gt(sandboxSessions.expiresAt, now), isNull(sandboxSessions.endedAt))))
    .returning({ id: sandboxSessions.id });
  return revoked.length;
}

/**
 * Takes someone's access away at once, inside the caller's transaction (docs/sign-in.md,
 * "Deprovisioning"): marks them removed, ends their browser sessions, revokes their CLI and API
 * tokens and pending CLI logins, revokes their sandbox terminal and SSH credentials, hands back the
 * runs they had taken over, takes back the messages they had queued for an agent, and cancels their runs when asked. Call `afterDeprovision` once the
 * transaction has committed.
 */
export async function deprovision(tx: Tx, userId: string, opts: DeprovisionOptions): Promise<Deprovisioned> {
  const now = new Date();
  const [target] = await tx.update(users).set({ status: "removed", removedAt: now, removedBy: opts.removedBy }).where(eq(users.id, userId)).returning({ name: users.name });
  if (!target) throw new Error("person not found");
  const sessions = (await tx.delete(authSessions).where(eq(authSessions.userId, userId)).returning({ id: authSessions.id })).length;
  const cliLogins = await revokeCliAccess(tx, userId, now);
  const sandboxAccess = await revokeSandboxAccess(tx, userId, now);
  const teams = opts.leaveTeams ? (await tx.delete(teamMembers).where(eq(teamMembers.userId, userId)).returning({ teamId: teamMembers.teamId })).length : 0;
  // A unit admin flag is access too: left in place, a SCIM reactivation would bring it back although the IdP granted nothing.
  const unitAdmins = opts.leaveTeams ? (await tx.delete(businessUnitAdmins).where(eq(businessUnitAdmins.userId, userId)).returning({ unitId: businessUnitAdmins.unitId })).length : 0;
  // A take-over of theirs would keep the agent waiting, holding a worker and a sandbox, for a hand-back
  // only someone with "Take over anyone's runs" could give. The worker sees the hand-back within a
  // second and the agent continues, told this note; a run cancelled below ends instead.
  const handedBack = await tx
    .update(takeovers)
    .set({ handedBackAt: now, note: `Handed back automatically: ${target.name} was removed from the organization by ${opts.by}. What they changed in the sandbox may be unfinished.` })
    .where(and(eq(takeovers.userId, userId), isNull(takeovers.handedBackAt), isNull(takeovers.endedAt)))
    .returning({ runId: takeovers.runId });
  // Before the runs: a message of theirs that became a run a moment ago is cancelled with the rest.
  const dropped = await dropQueuedMessages(tx, userId);
  const cancelled =
    opts.runs === "cancel"
      ? await tx
          .update(runs)
          .set({ status: "cancelled", finishedAt: now, error: `Cancelled by ${opts.by} when ${target.name} was removed from the organization.` })
          .where(and(eq(runs.createdBy, userId), inArray(runs.status, ["queued", "running", "taken_over"])))
          .returning({ id: runs.id, sessionId: runs.sessionId })
      : [];
  const told = cancelled.flatMap((r) => (r.sessionId ? [{ sessionId: r.sessionId, role: "assistant" as const, kind: "event" as const, content: `${opts.by} cancelled this run when ${target.name} was removed from the organization.`, runId: r.id }] : []));
  if (told.length) await tx.insert(messages).values(told);
  return { sessions, cliLogins, sandboxAccess, teams, unitAdmins, cancelled, dropped, handedBack };
}

/**
 * For someone who comes back by any way other than "Restore": an invitation, an approved join request
 * or SCIM. Removal by hand keeps their teams and business unit admin flags so that Restore can bring
 * them back as they were; anyone else letting them in grants only what they chose to grant, so the
 * old teams (team lead included) and flags go first. Call before adding the new teams.
 */
export async function dropFormerAccess(tx: Tx, userId: string): Promise<{ teams: number; unitAdmins: number }> {
  const teams = (await tx.delete(teamMembers).where(eq(teamMembers.userId, userId)).returning({ teamId: teamMembers.teamId })).length;
  const unitAdmins = (await tx.delete(businessUnitAdmins).where(eq(businessUnitAdmins.userId, userId)).returning({ unitId: businessUnitAdmins.unitId })).length;
  return { teams, unitAdmins };
}

/** After the transaction: a cancelled turn frees the agent for messages others queued behind it, and sessions hear about dropped messages. */
export async function afterDeprovision(d: Pick<Deprovisioned, "cancelled" | "dropped">) {
  const freed = new Set(d.cancelled.flatMap((r) => (r.sessionId ? [r.sessionId] : [])));
  for (const sessionId of freed) {
    await startNextTurn(db, sessionId, enqueueRun).catch((err) => console.error("[turns] could not start the next turn", err));
    await notifySession(db, sessionId);
  }
  for (const sessionId of new Set(d.dropped.map((m) => m.sessionId))) {
    if (!freed.has(sessionId)) await notifySession(db, sessionId);
  }
}
