"use server";

import { apiTokens, slackChannels, trackerProjects, type TrackerStatuses } from "@gustwork/db";
import { and, eq, isNull } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { assertWorkspace } from "@/lib/access";
import { withAudit } from "@/lib/audit";
import { authorize } from "@/lib/auth";
import { db } from "@/lib/db";
import { type ActionResult, attempt } from "@/lib/result";

const field = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();

/** Maps a Slack channel to the workspace its sessions run in. Mapping channels is part of managing workspaces. */
export async function mapSlackChannel(fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("manage_workspaces");
    const channelId = field(fd, "channelId").toUpperCase();
    if (!/^[CG][A-Z0-9]{6,}$/.test(channelId)) throw new Error("Channel ID looks like C0123ABCD. In Slack: open the channel, click its name, and copy the ID at the bottom.");
    const ws = await assertWorkspace(actor, field(fd, "workspaceId"));
    const defaultMode = field(fd, "defaultMode") === "implement" ? "implement" : "plan";
    const name = field(fd, "name").replace(/^#/, "") || channelId;
    const [before] = await db.select().from(slackChannels).where(eq(slackChannels.channelId, channelId));
    await withAudit(
      actor,
      (tx) =>
        tx
          .insert(slackChannels)
          .values({ channelId, name, workspaceId: ws.id, defaultMode })
          .onConflictDoUpdate({ target: [slackChannels.organizationId, slackChannels.channelId], set: { name, workspaceId: ws.id, defaultMode } }),
      {
        action: "slack.channel_mapped",
        target: { type: "slack_channel", id: channelId, name },
        data: { workspace: ws.name, workspaceId: ws.id, defaultMode },
        changes: before
          ? [
              { field: "Workspace", before: before.workspaceId, after: ws.id },
              { field: "Default", before: before.defaultMode, after: defaultMode },
            ].filter((c) => c.before !== c.after)
          : [],
      },
    );
    revalidatePath("/admin/integrations");
  });
}

export async function unmapSlackChannel(channelId: string) {
  return attempt(async () => {
    const actor = await authorize("manage_workspaces");
    await withAudit(
      actor,
      (tx) => tx.delete(slackChannels).where(eq(slackChannels.channelId, channelId)).returning({ name: slackChannels.name }),
      (deleted) => (deleted[0] ? { action: "slack.channel_unmapped", target: { type: "slack_channel", id: channelId, name: deleted[0].name } } : null),
    );
    revalidatePath("/admin/integrations");
  });
}

const trackerKind = (v: string) => {
  if (v !== "linear" && v !== "jira") throw new Error("Pick Linear or Jira.");
  return v;
};

/**
 * Maps a Linear team or Jira project to the workspace its issues start work in, with the workflow
 * states Gustwork moves its issues to. Like Slack channels, this is part of managing workspaces.
 */
export async function mapTrackerProject(fd: FormData) {
  const actor = await authorize("manage_workspaces");
  const tracker = trackerKind(field(fd, "tracker"));
  const project = field(fd, "project").toUpperCase();
  if (!/^[A-Z][A-Z0-9_]{0,19}$/.test(project)) throw new Error(tracker === "linear" ? "A Linear team key looks like ENG: it starts the team's issue keys (ENG-123)." : "A Jira project key looks like PAY: it starts the project's issue keys (PAY-456).");
  const ws = await assertWorkspace(actor, field(fd, "workspaceId"));
  const statuses: TrackerStatuses = {};
  for (const k of ["in_progress", "in_review", "done"] as const) {
    const v = field(fd, k).slice(0, 80);
    if (v) statuses[k] = v;
  }
  const [before] = await db.select().from(trackerProjects).where(and(eq(trackerProjects.tracker, tracker), eq(trackerProjects.project, project)));
  await withAudit(
    actor,
    (tx) =>
      tx
        .insert(trackerProjects)
        .values({ tracker, project, workspaceId: ws.id, statuses })
        .onConflictDoUpdate({ target: [trackerProjects.organizationId, trackerProjects.tracker, trackerProjects.project], set: { workspaceId: ws.id, statuses } }),
    {
      action: "tracker.project_mapped",
      target: { type: "tracker_project", id: `${tracker}:${project}`, name: project },
      data: { tracker, workspace: ws.name, workspaceId: ws.id, statuses },
      changes: before
        ? [
            { field: "Workspace", before: before.workspaceId, after: ws.id },
            { field: "Statuses", before: JSON.stringify(before.statuses), after: JSON.stringify(statuses) },
          ].filter((c) => c.before !== c.after)
        : [],
    },
  );
  revalidatePath("/admin/integrations");
}

export async function unmapTrackerProject(tracker: string, project: string) {
  const actor = await authorize("manage_workspaces");
  const kind = trackerKind(tracker);
  await withAudit(
    actor,
    (tx) => tx.delete(trackerProjects).where(and(eq(trackerProjects.tracker, kind), eq(trackerProjects.project, project))).returning({ project: trackerProjects.project }),
    (deleted) => (deleted[0] ? { action: "tracker.project_unmapped", target: { type: "tracker_project", id: `${kind}:${project}`, name: project }, data: { tracker: kind } } : null),
  );
  revalidatePath("/admin/integrations");
}

/** Revokes one of your own CLI tokens. */
export async function revokeApiToken(tokenId: string) {
  return attempt(async () => {
    const actor = await authorize("view_workspaces");
    await withAudit(
      actor,
      (tx) =>
        tx
          .update(apiTokens)
          .set({ revokedAt: new Date() })
          .where(and(eq(apiTokens.id, tokenId), eq(apiTokens.userId, actor.id), isNull(apiTokens.revokedAt)))
          .returning({ id: apiTokens.id, name: apiTokens.name }),
      (revoked) => (revoked[0] ? { action: "cli.token_revoked", target: { type: "api_token", id: revoked[0].id, name: revoked[0].name } } : null),
    );
    revalidatePath("/admin/integrations");
  });
}
