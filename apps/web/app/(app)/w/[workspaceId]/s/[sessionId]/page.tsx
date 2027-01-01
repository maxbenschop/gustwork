import { can, heldSentence, changeOf, checkWorkspaceAccess, planLegs, approverShortage, checkApprove, describeRunCaps, issueName, parsePrStack, checkHandOffOverride, evaluateApproval, liveInProduction, newestRunByBranch, planReviewBadge, reviewCounts, stackStillSyncing, summarizeDeploys, TURN_BLUEPRINTS, type DeployStatus, type CodeHostTerms } from "@gustwork/core";
import { sessionHold, linkedWorkspacesOf, comments, deployments, messages, planVersions, plans, pullRequests, runEvents, runs, runsAhead, sessions, stackItems, teams, users, waitingView, workspaces, type WaitingView } from "@gustwork/db";
import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { ChevronRight, FileText, Trash2, GitCompareArrows, Maximize2, Minimize2, PanelRightClose, PanelRightOpen } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import Markdown from "react-markdown";
import { MarkdownLink } from "@/components/SourceIcon";
import { Badge, DeployPill } from "@/components/StatusPill";
import { deleteSession, revisePlan } from "@/app/actions";
import { WaitingForReview } from "@/components/WaitingForReview";
import { AutoRefresh } from "@/components/AutoRefresh";
import { Avatar } from "@/components/Avatar";
import { ConfirmDialog } from "@/components/Dialog";
import type { Shortage } from "@/components/session/ApproverShortage";
import { HandoffDialog, type HandoffGate } from "@/components/HandoffDialog";
import { NoAccess } from "@/components/NoAccess";
import { PlanDoc } from "@/components/PlanDoc";
import { ReadinessNotice } from "@/components/Readiness";
import type { PlanThread } from "@/components/threads/types";
import { ActivityTrail } from "@/components/session/ActivityTrail";
import { trailByRun } from "@/lib/trail";
import { waitingNoticeAt } from "@/lib/waiting-notice";
import { ClosedPrQuestion, PlanCard } from "@/components/session/Cards";
import { Composer } from "@/components/session/Composer";
import { HandoffNotice, LiveBanner, LiveSession, PresenceStack } from "@/components/session/Live";
import { PlanCompare, type CompareNote } from "@/components/session/PlanCompare";
import { ArtifactsMenu, CopyLinkItem, CopyMarkdown, CopyMarkdownItem, DownloadMarkdown, DownloadMarkdownItem, MoreMenu, ReviseItem, ShareButton, VersionSelect } from "@/components/session/PlanControls";
import { QuestionCard } from "@/components/session/QuestionCard";
import { QueuedMessage } from "@/components/session/QueuedMessage";
import { NO_REVIEW_ACCESS, PlanBadge, RequestReviewDialog, ReviewerCard, ReviewStrip, type Candidate, type ReviewView } from "@/components/session/Reviews";
import { ScrollToEnd } from "@/components/session/ScrollToEnd";
import { SessionShell } from "@/components/session/SessionShell";
import { StatusWord } from "@/components/session/StatusWord";
import { WaitingForAgent } from "@/components/session/WaitingForAgent";
import { PlanChange, StackCard, StackSkeleton, type StackRow } from "@/components/stack/Stack";
import { isUuid, visibleWorkspaceIds, workDenial, workspaceForPage, workspacePeople } from "@/lib/access";
import { approvalFloorFor, asReviewInput, members, reviewsFor, ruleFor } from "@/lib/approvals";
import { currentUser, denial, denialIn, organization } from "@/lib/auth";
import { orgRunCaps } from "@/lib/run-cap";
import { hostTerms, onHostOf, workspaceHostKind } from "@/lib/code-host";
import { db } from "@/lib/db";
import { budgetBlock, costEstimate, environmentOptions, modelOptions, teamDefaultsOf } from "@/lib/policy";
import { changeFor, diffPlans, type PlanDiff } from "@/lib/plan-diff";
import { latestReadiness } from "@/lib/readiness";
import { expectedSteps, planChangeFor, STACK_BLUEPRINTS, type PlanChangeView } from "@/lib/stack";
import { isLive } from "@/lib/labels";
import { Time } from "@/components/Time";

type Search = { plan?: string; v?: string; panel?: string; focus?: string; thread?: string; compare?: string };

const tips = (t: CodeHostTerms) => [
  "Tip: Workspaces share context across sessions. The agent can see plans from other sessions in this workspace.",
  "Tip: Select any text in the plan to comment on it, strike it, or ask the agent about it.",
  `Tip: Hand off as ${t.abbr === "MR" ? "an" : "a"} ${t.abbr} stack to get one small, reviewable ${t.change} per step of the plan.`,
];

/** The session's title in the browser tab, for people who may open its workspace. */
export async function generateMetadata({ params }: { params: Promise<{ workspaceId: string; sessionId: string }> }): Promise<Metadata> {
  if (await denial("view_workspaces")) return {};
  const { workspaceId, sessionId } = await params;
  try {
    const found = await workspaceForPage(workspaceId);
    if (!found || found.denied) return {};
    const [s] = await db.select({ title: sessions.title }).from(sessions).where(and(eq(sessions.id, sessionId), eq(sessions.workspaceId, found.ws.id)));
    return s ? { title: s.title } : {};
  } catch {
    return {};
  }
}

export default async function SessionPage({ params, searchParams }: { params: Promise<{ workspaceId: string; sessionId: string }>; searchParams: Promise<Search> }) {
  const blocked = await denial("view_workspaces");
  if (blocked) return <NoAccess reason={blocked} />;
  const { workspaceId, sessionId } = await params;
  const sp = await searchParams;
  const found = await workspaceForPage(workspaceId);
  if (!found) notFound();
  if (found.denied) return <NoAccess reason={found.denied} />;
  const { ws } = found;
  // The workspace's own code host (gustwork#212), for its words on stacks and questions.
  const host = await workspaceHostKind(ws);
  const [session] = await db.select().from(sessions).where(and(eq(sessions.id, sessionId), eq(sessions.workspaceId, ws.id)));
  if (!session) {
    // A run of a change across repositories is in another workspace than its session (gustwork#213):
    // links built from the run land here, and the session's own page checks who may see it.
    const [elsewhere] = isUuid(sessionId) ? await db.select({ workspaceId: sessions.workspaceId }).from(sessions).where(eq(sessions.id, sessionId)) : [];
    if (elsewhere && elsewhere.workspaceId !== ws.id) redirect(`/w/${elsewhere.workspaceId}/s/${sessionId}`);
    notFound();
  }
  const [askDenied, plansDenied, handoffDenied, noComment, paused, me, org, noManage] = await Promise.all([
    workDenial("start_sessions", ws),
    workDenial("write_plans", ws),
    workDenial("hand_off", ws),
    denial("comment"),
    currentUser().then((u) => budgetBlock(ws, u.id)),
    currentUser(),
    organization(),
    denialIn("manage_workspaces", { teamId: ws.teamId }),
  ]);
  // A used-up blocking budget pauses new work the same way a missing permission does, with its own reason.
  const [noAsk, noPlans, noHandoff] = [askDenied ?? paused, plansDenied ?? paused, handoffDenied ?? paused];

  const [allMsgs, allRuns, planRows, { options: models, restricted }, envs, names, people, estimate, readiness, [priorHandoff], visible] = await Promise.all([
    db.select().from(messages).where(eq(messages.sessionId, session.id)).orderBy(asc(messages.createdAt), asc(messages.id)),
    db.select().from(runs).where(eq(runs.sessionId, session.id)).orderBy(asc(runs.createdAt)),
    db.select().from(plans).where(eq(plans.sessionId, session.id)).orderBy(desc(plans.createdAt)),
    modelOptions(me, ws),
    environmentOptions(me, ws),
    db.select({ id: users.id, name: users.name }).from(users).where(eq(users.organizationId, me.organizationId)),
    members(ws),
    costEstimate(["implement-plan", "implement-stack"]),
    latestReadiness(ws.id),
    // Any earlier hand-off in this workspace: the readiness notice is only shown before the first one.
    db.select({ id: runs.id }).from(runs).where(and(eq(runs.workspaceId, ws.id), inArray(runs.blueprint, ["implement-plan", "implement-stack"]))).limit(1),
    visibleWorkspaceIds(),
  ]);
  const nameOf = new Map(names.map((u) => [u.id, u.name]));
  // A change across repositories has runs in other workspaces than this one (gustwork#213). What they
  // do and say is only for people who can open those: everyone else reads that there is work there.
  const closed = new Map(allRuns.filter((r) => visible && !visible.includes(r.workspaceId)).map((r) => [r.id, r.workspaceId]));
  const sessionRuns = allRuns.filter((r) => !closed.has(r.id));
  const closedTo = new Map(
    closed.size
      ? (await db.select({ id: workspaces.id, repo: workspaces.repo, teamId: workspaces.teamId, teamName: teams.name }).from(workspaces).leftJoin(teams, eq(workspaces.teamId, teams.id)).where(inArray(workspaces.id, [...new Set(closed.values())]))).map((w) => [w.id, w])
      : [],
  );
  // Messages waiting for the agent are not part of the conversation yet: they show below it, as a queue.
  const sent = allMsgs.filter((m) => m.status === "sent");
  const msgs = sent.filter((m) => !m.runId || !closed.has(m.runId));
  const queued = allMsgs.filter((m) => m.status === "queued");
  const rule = ruleFor(ws, people.length, await approvalFloorFor(ws), (await organization()).planApprovals);
  const runIds = sessionRuns.map((r) => r.id);
  const planIds = planRows.map((p) => p.id);
  const [events, allVersions, stackRows] = await Promise.all([
    runIds.length
      ? db
          .select()
          .from(runEvents)
          .where(and(inArray(runEvents.runId, runIds), sql`${runEvents.event}->>'type' in ('agent.activity', 'egress.blocked', 'tool.call', 'tool.result')`))
          .orderBy(asc(runEvents.id))
      : Promise.resolve([]),
    planIds.length ? db.select().from(planVersions).where(inArray(planVersions.planId, planIds)).orderBy(asc(planVersions.version)) : Promise.resolve([]),
    runIds.length ? db.select().from(stackItems).where(inArray(stackItems.runId, runIds)).orderBy(asc(stackItems.position)) : Promise.resolve([]),
  ]);

  const runById = new Map(sessionRuns.map((r) => [r.id, r]));
  const activityByRun = trailByRun(events);
  const versionById = new Map(allVersions.map((v) => [v.id, v]));
  const live = sessionRuns.filter((r) => isLive(r.status));
  // Hand-offs waiting for review capacity (gustwork#214): queued, but nothing works on them yet.
  const waitingFor = new Map<string, WaitingView>();
  for (const r of live) {
    const view = await waitingView(db, r);
    if (view) waitingFor.set(r.id, view);
  }
  const working = live.filter((r) => !waitingFor.has(r.id));
  // Every agent is busy (gustwork#24): the session's oldest queued run, while none of its runs has started.
  const inQueue = working.every((r) => r.status === "queued") ? working[0] : undefined;
  const ahead = inQueue ? await runsAhead(db, inQueue.id) : null;
  const noOverride = waitingFor.size ? await denial("hand_off_over_review_cap") : null;
  // The notice stands in for the run's latest event message (the one saying it waits) while it still waits.
  const lastOfRun = waitingNoticeAt(msgs, waitingFor);
  // The agent answers one turn at a time; implementation runs work in the background and don't hold the turn.
  const turn = allRuns.find((r) => isLive(r.status) && (TURN_BLUEPRINTS as readonly string[]).includes(r.blueprint));
  const stackByRun = new Map<string, StackRow[]>();
  for (const i of stackRows) stackByRun.set(i.runId, [...(stackByRun.get(i.runId) ?? []), i]);
  // Answering the agent's question continues the branch in a newer run, which reports the stack again.
  const newestOnBranch = newestRunByBranch(sessionRuns);
  // Finished stacks still move as people review and merge on GitHub; the worker syncs them.
  const syncing = stackRows.some((i) => {
    const r = runById.get(i.runId)!;
    return stackStillSyncing(i, { ...r, superseded: newestOnBranch.get(r.id)!.id !== r.id });
  });

  // Current plan and version from the URL, defaulting to the newest plan and its latest version.
  const plan = planRows.find((p) => p.id === sp.plan) ?? planRows[0];
  const versions = plan ? allVersions.filter((v) => v.planId === plan.id) : [];
  const shipped = plan ? await planShipping(versions.map((v) => v.id), sessionRuns) : null;
  const latest = versions.at(-1);
  const current = versions.find((x) => String(x.version) === sp.v) ?? latest;
  // Threads on this version, plus (on the latest version) threads left behind as outdated on earlier ones.
  const isLatest = !!current && current.id === latest?.id;
  const earlier = isLatest ? versions.filter((v) => v.id !== current.id).map((v) => v.id) : [];
  const [commentRows, mentionable] = await Promise.all([
    current
      ? db
          .select()
          .from(comments)
          .where(earlier.length ? or(eq(comments.planVersionId, current.id), inArray(comments.planVersionId, earlier)) : eq(comments.planVersionId, current.id))
          .orderBy(asc(comments.createdAt))
      : Promise.resolve([]),
    // Only people who can open this workspace can be mentioned (and so notified).
    workspacePeople(ws),
  ]);
  const versionNumber = new Map(versions.map((v) => [v.id, v.version]));
  const threads: PlanThread[] = commentRows
    .filter((c) => !c.parentId && (c.planVersionId === current?.id || c.anchor === "outdated"))
    .map((t) => ({
      id: t.id,
      kind: t.kind,
      quote: t.quote,
      resolved: t.resolved,
      resolvedBy: t.resolvedBy ? nameOf.get(t.resolvedBy) ?? "someone" : null,
      anchor: t.anchor,
      version: versionNumber.get(t.planVersionId) ?? current!.version,
      originVersion: t.originVersion,
      comments: [t, ...commentRows.filter((r) => r.parentId === t.id)].map((c) => ({
        id: c.id,
        author: c.authorId ? nameOf.get(c.authorId) ?? c.author : c.author,
        agent: !c.authorId && c.author === "Agent",
        mine: !!c.authorId && c.authorId === me.id,
        body: c.body,
        createdAt: c.createdAt.toISOString(),
        edited: !!c.editedAt,
        deleted: !!c.deletedAt,
      })),
    }));
  const openNotes = threads.filter((t) => !t.resolved && t.anchor !== "outdated" && t.version === current?.version).length;

  // Approvals: reviews belong to one version; earlier versions' reviews show as outdated.
  const allReviews = await reviewsFor(versions.map((x) => x.id), people);
  const versionNo = new Map(versions.map((x) => [x.id, x.version]));
  const currentReviews = current ? allReviews.filter((r) => r.planVersionId === current.id) : [];
  const approval = current ? evaluateApproval(rule, { number: current.version, authorId: current.createdBy }, currentReviews.map(asReviewInput)) : null;
  const reviewViews: ReviewView[] = currentReviews.map((r) => ({ id: r.id, reviewerId: r.reviewerId, name: r.reviewerName, state: r.state, counts: reviewCounts(rule, current!.createdBy, asReviewInput(r)), body: r.body }));
  const reviewedNow = new Set(currentReviews.map((r) => r.reviewerId));
  const outdatedByReviewer = new Map<string, ReviewView & { version: number }>();
  for (const r of allReviews) {
    const n = versionNo.get(r.planVersionId) ?? 0;
    if (!current || n >= current.version || !r.reviewerId || reviewedNow.has(r.reviewerId) || r.state === "requested") continue;
    const prev = outdatedByReviewer.get(r.reviewerId);
    if (!prev || prev.version < n) outdatedByReviewer.set(r.reviewerId, { id: r.id, reviewerId: r.reviewerId, name: r.reviewerName, state: r.state, counts: r.canApprove, body: r.body, version: n });
  }
  const outdated = [...outdatedByReviewer.values()];
  const candidates: Candidate[] = people
    .filter((p) => p.canApprove && p.id !== me.id && (rule.authorCanApprove || p.id !== current?.createdBy))
    .map((p) => ({ id: p.id, name: p.name, state: currentReviews.find((r) => r.reviewerId === p.id)?.state }));
  // Nobody could approve this version (gustwork#315): the strip and the hand-off dialog say so, and link whoever can fix it there.
  const short = approval && approverShortage(approval, people.filter((p) => p.canApprove && (rule.authorCanApprove || p.id !== current?.createdBy)).length, ws);
  const cantFix = short && (await (short.fix === "assign_team" ? denial("manage_workspaces") : denial("manage_members")));
  const shortage: Shortage | null = short && {
    reason: short.reason,
    fix: cantFix ? null : short.fix === "assign_team" ? { href: `/w/${ws.id}?tab=settings#ws-team-title`, label: "Choose a team" } : { href: `/admin/people/teams/${ws.teamId}`, label: "Add people to the team" },
  };
  const approveCheck = current ? checkApprove(me, rule, current.createdBy) : null;
  const mine = currentReviews.find((r) => r.reviewerId === me.id);
  const requester = mine?.requestedBy ? nameOf.get(mine.requestedBy) ?? null : null;
  const firstReviewAt = currentReviews.reduce<Date | null>((m, r) => (!m || r.createdAt < m ? r.createdAt : m), null);
  const ruleChanged = rule.updatedAt && firstReviewAt && rule.updatedAt > firstReviewAt ? `Rule changed to ${rule.required} ${rule.required === 1 ? "approval" : "approvals"}` : null;
  const showStrip = rule.required > 0 || currentReviews.length > 0 || outdated.length > 0;
  const handedOffVersion = current ? allRuns.some((r) => r.planVersionId === current.id && r.blueprint.startsWith("implement") && r.status !== "failed" && r.status !== "cancelled") : false;
  const badge = approval ? planReviewBadge(plan?.status === "handed_off" && handedOffVersion, approval, currentReviews.map(asReviewInput)) : "draft";
  const gate: HandoffGate | undefined = approval
    ? {
        met: approval.met,
        title: approval.title,
        detail: approval.detail,
        shortage,
        canOverride: checkHandOffOverride(me, rule).allowed,
        latestVersion: latest && current && latest.id !== current.id ? latest.version : undefined,
      }
    : undefined;
  // The plan reads as a live checklist: each "PR n" heading of the version a stack implements carries its state.
  const checklistRun = current ? sessionRuns.filter((r) => r.planVersionId === current.id && stackByRun.has(r.id)).at(-1) : undefined;
  const checklistRows = checklistRun && (stackByRun.get(newestOnBranch.get(checklistRun.id)!.id) ?? stackByRun.get(checklistRun.id)!);
  const checklist = checklistRows && Object.fromEntries(checklistRows.map((i) => [i.number, i.state]));
  const planHidden = sp.panel === "hidden" || !current;
  const focus = sp.focus === "plan" && !planHidden;
  // Compare mode: ?compare=<version> beside ?v=<version>. The older one is always shown as removed.
  const other = current && versions.find((x) => String(x.version) === sp.compare && x.id !== current.id);
  const [base, target] = other && current ? (other.version < current.version ? [other, current] : [current, other]) : [];
  const comparing = !!(base && target);
  // Default pair: the version being read against the latest, or the previous version against the latest.
  const comparePair = latest && versions.length > 1 ? (current && current.id !== latest.id ? current.version : versions.at(-2)!.version) : null;
  const qs = (patch: Partial<Search>) => {
    const next = new URLSearchParams(Object.entries({ plan: plan?.id, v: current ? String(current.version) : undefined, compare: comparing ? sp.compare : undefined, ...patch }).filter((e): e is [string, string] => !!e[1]));
    return `?${next.toString()}`;
  };

  // Chat timeline: messages in order, with each run's activity trail placed where the work happened.
  const shown = new Set<string>();
  const trail = (runId: string) => {
    const r = runById.get(runId);
    const acts = activityByRun.get(runId);
    if (!r || shown.has(runId)) return null;
    shown.add(runId);
    return acts?.length ? <ActivityTrail key={`t-${runId}`} activities={acts} live={r.status === "running"} /> : null;
  };
  // "Plan changed" on each finished stack that still owns its branch.
  const owners = [...new Set(newestOnBranch.values())].filter((r) => stackByRun.has(r.id) && !isLive(r.status));
  const changes = new Map<string, PlanChangeView>();
  for (const r of owners) {
    const change = await planChangeFor(r, stackByRun.get(r.id)!, ws);
    if (change) changes.set(r.id, change);
  }
  // One PR stack card per branch, under the message that handed it off, always showing the newest
  // run's stack: a run continued after a question, a retry or a restack doesn't leave a stale card behind.
  const stackShown = new Set<string>();
  const stackCard = (runId: string) => {
    const newest = newestOnBranch.get(runId);
    if (!newest || stackShown.has(newest.id)) return null;
    // The newest run with a stack: the newest run itself once it has reported one.
    const reported = sessionRuns.filter((r) => newestOnBranch.get(r.id) === newest && stackByRun.has(r.id)).at(-1);
    const starting = isLive(newest.status) && !waitingFor.has(newest.id) && STACK_BLUEPRINTS.has(newest.blueprint);
    if (!reported) {
      if (!starting) return null;
      stackShown.add(newest.id);
      return <StackSkeleton key={`s-${newest.id}`} count={expectedSteps(newest)} compact host={host} />;
    }
    stackShown.add(newest.id);
    const change = changes.get(reported.id);
    // One change across repositories (gustwork#213): each repository's stack says where it sits in it.
    const across = changeOf(newest.inputs);
    const startedLegs = across ? new Set(allRuns.map((r) => changeOf(r.inputs)).filter((c) => c?.id === across.id).map((c) => c!.leg)) : undefined;
    return (
      <StackCard
        key={`s-${newest.id}`}
        items={stackByRun.get(reported.id)!}
        runId={reported.id}
        continuedIn={reported.id === newest.id ? undefined : newest.id}
        notice={change && <PlanChange runId={reported.id} {...change} compact host={host} />}
        host={host}
        change={across && { repo: across.legs[across.leg]!.repo, position: across.leg + 1, of: across.legs.length, next: startedLegs!.has(across.leg + 1) ? undefined : across.legs[across.leg + 1]?.repo }}
      />
    );
  };
  const timeline: React.ReactNode[] = [];
  for (const m of sent) {
    const elsewhere = m.runId && closed.get(m.runId);
    if (elsewhere) {
      // Said once per repository, where its first message would be.
      const w = closedTo.get(elsewhere);
      closedTo.delete(elsewhere);
      if (w) {
        timeline.push(
          <p key={`c-${w.id}`} className="msg-event">
            {`What the agent does in ${w.repo} isn't shown to you. ${checkWorkspaceAccess(me, w).reason}`} <Time date={m.createdAt} className="faint" />
          </p>,
        );
      }
      continue;
    }
    const run = m.runId ? runById.get(m.runId) : undefined;
    const before = run && m.createdAt > (run.startedAt ?? run.createdAt);
    if (run && before) timeline.push(stackCard(run.id), trail(run.id));
    timeline.push(renderMessage(m));
    if (run && !before) timeline.push(stackCard(run.id), trail(run.id));
  }
  for (const r of live) timeline.push(stackCard(r.id), trail(r.id));
  // A waiting hand-off without its event message in the session still shows the notice, after the conversation.
  for (const [runId, view] of waitingFor) if (!lastOfRun.has(runId)) timeline.push(<WaitingForReview key={`w-${runId}`} runId={runId} view={view} denied={noOverride} compact />);

  function renderMessage(m: (typeof msgs)[number]) {
    const waiting = m.runId && lastOfRun.get(m.runId) === m.id ? waitingFor.get(m.runId) : undefined;
    if (waiting && m.kind === "event") return <WaitingForReview key={m.id} runId={m.runId!} view={waiting} denied={noOverride} compact />;
    if (m.kind === "event") {
      return (
        <p key={m.id} className="msg-event">
          {m.content} <Time date={m.createdAt} className="faint" />
        </p>
      );
    }
    if (m.role === "user") {
      const author = m.authorId ? nameOf.get(m.authorId) : undefined;
      return (
        <div key={m.id} className="msg-user-wrap">
          {author && (
            <div className="msg-meta">
              <Avatar id={m.authorId!} name={author} size={20} />
              <strong>{m.authorId === me.id ? "You" : author}</strong>
              <Time date={m.createdAt} />
            </div>
          )}
          <div className="msg-user">{m.content}</div>
        </div>
      );
    }
    if (m.kind === "plan" && m.planVersionId) {
      const v = versionById.get(m.planVersionId);
      if (!v) return null;
      return (
        <PlanCard
          key={m.id}
          href={v.version > 1 ? `?plan=${v.planId}&v=${v.version}&compare=${v.version - 1}` : `?plan=${v.planId}&v=${v.version}`}
          title={m.content}
          version={v.version}
          added={m.meta.added}
          removed={m.meta.removed}
          active={current?.id === v.id && !planHidden}
          compare={v.version > 1}
        />
      );
    }
    if (m.kind === "question") {
      // Answering continues the run that asked, so it needs the permission that run needed.
      const asker = m.runId ? runById.get(m.runId) : undefined;
      const research = asker?.blueprint === "research" || asker?.blueprint === "plan";
      // A stack that moved on (a restack, a retry) is answered through its newest run, once that run stops.
      const owner = asker && STACK_BLUEPRINTS.has(asker.blueprint) ? newestOnBranch.get(asker.id) : undefined;
      const busy = owner && owner.id !== asker!.id && isLive(owner.status) ? "A newer run is working on this stack. Answer once it stops." : null;
      if (m.meta.closedStep && m.runId) {
        const running = owner && isLive(owner.status) ? "A run is working on this stack. Answer once it stops." : null;
        // Still waiting in the stack as it stands (the newest run that reported it)? The PRs above may
        // have closed or merged since, or another answer closed them: then there is nothing to decide.
        const rows = (owner && stackByRun.get(owner.id)) ?? stackByRun.get(m.runId);
        const pending = rows?.find((i) => i.position === m.meta.closedStep)?.afterClose === "ask";
        return (
          <ClosedPrQuestion
            key={m.id}
            host={host}
            question={m.content}
            runId={m.runId}
            position={m.meta.closedStep}
            choice={m.meta.choice}
            answered={!!m.meta.answeredBy}
            withdrawn={!m.meta.answeredBy && !pending}
            unavailable={noHandoff ?? running}
          />
        );
      }
      const answerer = m.meta.answeredById ? nameOf.get(m.meta.answeredById) : undefined;
      return (
        <QuestionCard
          key={m.id}
          id={m.id}
          answered={!!(m.meta.answeredBy || m.meta.answeredById)}
          approval={!!m.meta.toolCalls?.length}
          answeredBy={answerer ? (m.meta.answeredById === me.id ? "you" : answerer) : null}
          // Answered, but the agent is still on another turn: the answer waits in the queue below.
          waiting={!m.meta.answeredBy}
          unavailable={research ? (asker?.blueprint === "plan" ? noPlans : noAsk) : (noHandoff ?? busy)}
        >
          <Markdown>{m.content}</Markdown>
        </QuestionCard>
      );
    }
    const run = m.runId ? runById.get(m.runId) : undefined;
    return (
      <div key={m.id} className="msg-agent">
        <div className="msg-meta">
          <strong>Agent</strong>
          {run && <span className="model-chip">{run.model}</span>}
          <Time date={m.createdAt} />
          {m.runId && (
            <Link href={`/runs/${m.runId}`} className="link">
              View run
            </Link>
          )}
        </div>
        <div className="prose">
          <Markdown components={{ a: MarkdownLink }}>{m.content}</Markdown>
        </div>
      </div>
    );
  }

  let diff: PlanDiff | null = null;
  let notes: CompareNote[] = [];
  let agentSummary: string | null = null;
  if (base && target) {
    try {
      diff = diffPlans(base.content, target.content);
    } catch (err) {
      console.error("plan diff failed", err);
    }
    // Review threads each revision in between was asked to address, linked to the change that touched their passage.
    const between = new Set(versions.filter((x) => x.version > base.version && x.version <= target.version).map((x) => x.id));
    const threadIds = msgs
      .filter((m) => m.kind === "plan" && m.planVersionId && between.has(m.planVersionId) && m.runId)
      .flatMap((m) => (runById.get(m.runId!)?.inputs as { threadIds?: unknown } | undefined)?.threadIds ?? [])
      .filter((id): id is string => typeof id === "string");
    const included = threadIds.length ? await db.select().from(comments).where(and(inArray(comments.id, threadIds), isNull(comments.deletedAt))).orderBy(asc(comments.createdAt)) : [];
    notes = included.map((c) => ({ kind: c.kind, quote: c.quote, body: c.body, change: diff ? changeFor(diff, c.quote) : null, href: qs({ v: latest ? String(latest.version) : undefined, compare: undefined, thread: c.id }) }));
    const runId = msgs.find((m) => m.kind === "plan" && m.planVersionId === target.id)?.runId;
    agentSummary = (runId && msgs.filter((m) => m.runId === runId && m.role === "assistant" && m.kind === "text").at(-1)?.content) || null;
  }

  const runCap = describeRunCaps(orgRunCaps(org));
  // A plan with steps in linked repositories is handed off as one stack per repository (gustwork#213).
  const legs = current ? planLegs(parsePrStack(current.content), ws.repo, (await onHostOf(ws, await linkedWorkspacesOf(db, ws))).map((w) => w.repo), await hostTerms(ws)) : undefined;
  const across = !legs ? undefined : "problem" in legs ? { problem: legs.problem } : legs.legs.some((l) => l.repo.toLowerCase() !== ws.repo.toLowerCase()) ? { repos: legs.legs.map((l) => l.repo) } : undefined;
  // The team's default hand-off blueprint (gustwork#220): a stack or one pull request.
  const teamExecution = (await teamDefaultsOf(ws.teamId)).defaults.execution;
  const handoff = current ? (variant: "primary" | "outline") => (
        <HandoffDialog across={across} repo={ws.repo} versionId={current.id} version={current.version} workspaceId={ws.id} codeHost={ws.codeHost} baseBranch={ws.baseBranch} askedBase={msgs.find((m) => m.kind === "plan" && m.planVersionId === current.id)?.meta.base} models={models} environments={envs} estimate={estimate} cap={runCap} variant={variant} unavailable={noHandoff} gate={gate} steps={parsePrStack(current.content).length} execution={teamExecution} />
      ) : null;

  const downloadName = current && plan ? `${plan.title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-v${current.version}.md` : "plan.md";

  const share = (variant: "icon" | "primary") => (
    <ShareButton icon={variant === "icon"} primary={variant === "primary"} orgName={org.name} owner={session.createdBy ? nameOf.get(session.createdBy) : null} />
  );

  // "Delete session" (gustwork#223), for workspace managers: refused under a legal hold or while a run is going.
  const hold = noManage ? null : await sessionHold(db, me.organizationId, session.id);
  const going = allRuns.filter((r) => r.status === "queued" || r.status === "running" || r.status === "taken_over").length;
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const deleteItem = noManage ? null : (
    <ConfirmDialog
      trigger={
        <>
          <Trash2 size={14} /> Delete session
        </>
      }
      triggerClassName="menu-item"
      unavailable={hold ? heldSentence("This session", hold, { details: can(me, "manage_organization") }) : going ? `${plural(going, "run is", "runs are")} still queued or running in this session. Wait for them to finish or cancel them first.` : null}
      title={`Delete ${session.title}?`}
      consequences={
        <>
          <p>
            This permanently deletes {plural(allMsgs.length, "message", "messages")}, {plural(planRows.length, "plan", "plans")} with their versions and comments, and{" "}
            {plural(allRuns.length, "run", "runs")} with their logs. The rest of {ws.name} is not touched.
          </p>
          <p>Branches and pull requests agents opened stay on the code host. The audit log records the deletion with the session&apos;s title.</p>
        </>
      }
      confirmLabel="Delete session"
      pendingLabel="Deleting…"
      successMessage="Session deleted"
      action={deleteSession.bind(null, session.id)}
    />
  );

  return (
    <LiveSession sessionId={session.id} me={{ id: me.id, name: me.name }} working={working.length > 0}>
    <SessionShell
      className={`session${planHidden ? " solo" : ""}${focus ? " focus" : ""}`}
      switchable={!planHidden && !focus && !!plan}
      planFocused={!!(sp.focus || sp.thread || sp.compare || sp.v || sp.plan)}
      linkKey={JSON.stringify(sp)}
    >
      {/* Everything Gustwork writes arrives live (LiveSession). GitHub's side of a finished stack is polled by the worker; this slow refresh only keeps its "synced" times and errors current. Other sessions' runs move this one up the queue without an event here, so a waiting run asks more often. */}
      <AutoRefresh active={syncing || !!inQueue} everyMs={inQueue ? 10_000 : 30_000} />

      {!focus && (
        <section className="pane" aria-label="Conversation">
          <div className="pane-head">
            <div className="grow row" style={{ gap: 6 }}>
              <div className="crumbs">
                <span className="crumb">
                  <Link href={`/w/${ws.id}`}>{ws.name}</Link>
                </span>
                <ChevronRight size={14} className="crumb-sep" aria-hidden />
                <h1 className="crumb crumb-current truncate" title={session.title}>
                  {session.title}
                </h1>
              </div>
              <MoreMenu>
                <Link href={`/w/${ws.id}`} className="menu-item">
                  Open {ws.name}
                </Link>
                {session.issue?.url.startsWith("https://") && (
                  <a href={session.issue.url} className="menu-item" target="_blank" rel="noreferrer">
                    Open issue {issueName(session.issue)}
                  </a>
                )}
                <CopyLinkItem />
                {deleteItem}
              </MoreMenu>
            </div>
            {(planHidden || !plan) && handoff?.("outline")}
            <PresenceStack />
            {share("icon")}
            {planHidden && current && (
              <Link href={qs({ panel: undefined })} className="btn btn-ghost btn-icon" title="Show plan" aria-label="Show plan" scroll={false}>
                <PanelRightOpen size={16} />
              </Link>
            )}
          </div>
          <LiveBanner />
          <div className="pane-body messages">
            {timeline}
            {working.some((r) => r.status === "running") && <StatusWord />}
            {inQueue && <WaitingForAgent key={inQueue.id} ahead={ahead} waitedMs={Date.now() - inQueue.createdAt.getTime()} />}
            {queued.map((m) => (
              <QueuedMessage
                key={m.id}
                id={m.id}
                content={m.content}
                author={m.authorId && nameOf.has(m.authorId) ? { id: m.authorId, name: nameOf.get(m.authorId)! } : null}
                mine={m.authorId === me.id}
                editable={!m.meta.queued?.prompt && !m.meta.queued?.address && !askDenied}
              />
            ))}
            <p className="tip">{tips(await hostTerms(ws))[msgs.length % 3]}</p>
            <ScrollToEnd count={allMsgs.length + events.length} />
          </div>
          <Composer sessionId={session.id} models={models} restricted={restricted} defaultMode={plan || noPlans ? "research" : "plan"} denied={{ ask: noAsk, plans: noPlans }} working={!!turn} starting={turn?.status === "queued"} />
        </section>
      )}

      {!planHidden && plan && current && (
        <section className="pane plan-pane" aria-label="Plan">
          <div className="plan-tabs">
            <ArtifactsMenu
              plans={planRows.map((p) => ({ id: p.id, title: p.title, status: p.status, versions: allVersions.filter((v) => v.planId === p.id).length }))}
              currentId={plan.id}
            />
            <span className="artifact-chip truncate">
              <FileText size={14} /> {plan.title}
            </span>
            <span className="grow" />
            <Link href={qs({ focus: focus ? undefined : "plan" })} className="btn btn-ghost btn-icon" title={focus ? "Show conversation" : "Expand plan"} aria-label={focus ? "Show conversation" : "Expand plan"} scroll={false}>
              {focus ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
            </Link>
            <Link href={qs({ panel: "hidden", focus: undefined })} className="btn btn-ghost btn-icon" title="Close plan" aria-label="Close plan" scroll={false}>
              <PanelRightClose size={16} />
            </Link>
          </div>
          <div className="plan-head">
            <div className="row" style={{ gap: 10 }}>
              <h2 className="pane-title truncate">{plan.title}</h2>
              <Time date={current.createdAt} className="faint" />
              <PlanBadge badge={badge} />
              {shipped === "live" ? <Badge tone="ok">Live in production</Badge> : shipped && shipped !== "success" && <DeployPill status={shipped} />}
              <HandoffNotice />
            </div>
            <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
              {!comparing && <VersionSelect versions={versions.map((x) => x.version)} current={current.version} />}
              {!comparing && comparePair !== null && (
                <Link href={qs({ v: String(latest!.version), compare: String(comparePair) })} className="btn plan-secondary" scroll={false}>
                  <GitCompareArrows size={14} /> Compare
                </Link>
              )}
              <CopyMarkdown content={current.content} className="plan-secondary" />
              <DownloadMarkdown content={current.content} filename={downloadName} className="plan-secondary" />
              <span className="grow" />
              {handoff?.("primary")}
              {focus && <PresenceStack />}
              {share("primary")}
              <MoreMenu>
                {!comparing && comparePair !== null && (
                  <Link href={qs({ v: String(latest!.version), compare: String(comparePair) })} className="menu-item plan-menu-narrow" scroll={false}>
                    <GitCompareArrows size={14} /> Compare versions
                  </Link>
                )}
                <CopyMarkdownItem content={current.content} />
                <DownloadMarkdownItem content={current.content} filename={downloadName} />
                {current.id === latest?.id && models[0] && noPlans && (
                  <button type="button" className="menu-item" aria-disabled="true" title={noPlans} aria-description={noPlans}>
                    Revise plan
                  </button>
                )}
                {current.id === latest?.id && models[0] && !noPlans && (
                  <ReviseItem
                    action={revisePlan.bind(null, plan.id)}
                    model={models[0].value}
                    label={openNotes ? `Revise plan with ${openNotes} open ${openNotes === 1 ? "thread" : "threads"}` : "Revise plan"}
                  />
                )}
                {!showStrip && <RequestReviewDialog versionId={current.id} version={current.version} candidates={candidates} unavailable={noPlans} className="menu-item" />}
                <CopyLinkItem />
              </MoreMenu>
            </div>
            {showStrip && approval && (
              <ReviewStrip
                versionId={current.id}
                version={current.version}
                required={approval.required}
                approvals={approval.approvals}
                reviews={reviewViews}
                outdated={outdated}
                candidates={candidates}
                shortage={shortage}
                requestDenied={noPlans}
                approveNote={approveCheck && !approveCheck.allowed && rule.required > 0 ? (me.role.permissions.has("approve_plans") ? approveCheck.reason : NO_REVIEW_ACCESS) : null}
                ruleChanged={ruleChanged}
              />
            )}
          </div>
          {!priorHandoff && readiness && <ReadinessNotice workspaceId={ws.id} level={readiness.report.level} />}
          {approveCheck?.allowed && mine?.state !== "approved" && (showStrip || mine) && !(plan.status === "handed_off" && handedOffVersion) && (
            <ReviewerCard versionId={current.id} version={current.version} requestedBy={requester} mine={mine?.state} />
          )}
          {base && target ? (
            <PlanCompare
              diff={diff}
              base={base.version}
              target={target.version}
              versions={versions.map((x) => x.version)}
              swapped={!!other && !!current && other.version > current.version}
              notes={notes}
              agentSummary={agentSummary}
              doneHref={qs({ v: latest ? String(latest.version) : undefined, compare: undefined })}
              targetHref={qs({ v: String(target.version), compare: undefined })}
              expanded={focus}
            />
          ) : (
            <PlanDoc
              key={current.id}
              versionId={current.id}
              version={current.version}
              content={current.content}
              threads={threads}
              people={mentionable}
              focusThread={sp.thread}
              sessionId={session.id}
              modelValue={models[0]?.value}
              editable={isLatest}
              denied={{ comment: noComment, ask: noAsk }}
              stack={checklist}
            />
          )}
        </section>
      )}
    </SessionShell>
    </LiveSession>
  );
}

/**
 * Where a plan's latest hand-off stands after merge (docs/deploys.md): "live" once every pull
 * request it opened is deployed to production, otherwise what its deploys add up to, or null
 * before anything was deployed.
 */
async function planShipping(versionIds: string[], sessionRuns: (typeof runs.$inferSelect)[]): Promise<"live" | DeployStatus | null> {
  const handoff = sessionRuns.filter((r) => r.planVersionId && versionIds.includes(r.planVersionId) && r.blueprint.startsWith("implement")).at(-1);
  if (!handoff) return null;
  const [prs, deploys] = await Promise.all([
    db.select({ id: pullRequests.id }).from(pullRequests).where(eq(pullRequests.runId, handoff.id)),
    db.select().from(deployments).where(eq(deployments.runId, handoff.id)),
  ]);
  if (liveInProduction(prs.map((pr) => ({ deploys: deploys.filter((d) => d.pullRequestId === pr.id) })))) return "live";
  return summarizeDeploys(deploys);
}
