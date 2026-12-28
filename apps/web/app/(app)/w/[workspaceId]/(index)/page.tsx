import { heldSentence, RETENTION_KINDS, scopedRetentionDays, type RetentionKind, can, canIn, checkWorkspaceWork, describeScopes, GUEST_LEVEL_LABELS, effectiveReviewers, eligibleReviewerCount, explainApprovalRule, isBitbucket, managedByRuleNote, MAX_REQUIRED_APPROVALS, MAX_REVIEW_COMMENTS, reviewLimits, type WorkspaceGuest } from "@gustwork/core";
import { workspaceHold, businessUnits, organizations, ownershipRules, planVersions, plans, runs, sessions, teams, users, type workspaces } from "@gustwork/db";
import { and, asc, count, desc, eq, inArray, max } from "drizzle-orm";
import { GitPullRequest, SquarePen, TriangleAlert } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { branchSuggestions, deleteWorkspace, reviewPullRequest, setApprovalRule, setWorkspaceRetention, setWorkspaceTeam, updateReviewSettings, updateWorkspace } from "@/app/actions";
import { AutoReviewSettings } from "@/components/AutoReviewCard";
import { CheckoutSettings } from "@/components/CheckoutSettings";
import { RepositorySettings } from "@/components/RepositorySettings";
import { CiSettings } from "@/components/CiSettings";
import { ReadySettings } from "@/components/ReadySettings";
import { ReviewCapSettings } from "@/components/ReviewCapSettings";
import { IssueStarterSettings } from "@/components/IssueStarterSettings";
import { RestackSettings } from "@/components/RestackSettings";
import { ScopeRetentionSettings } from "@/components/ScopeRetention";
import { CommitSettings } from "@/components/CommitSettings";
import { FormDialog } from "@/components/Dialog";
import { GuestTeamsSettings } from "@/components/GuestTeams";
import { ActionForm, SubmitButton } from "@/components/forms";
import { ModelSelect } from "@/components/ModelSelect";
import { NoAccess } from "@/components/NoAccess";
import { PageHeader } from "@/components/PageHeader";
import { ReadinessBadge, ReadinessPanel } from "@/components/Readiness";
import { Badge, StatusPill } from "@/components/StatusPill";
import { Time } from "@/components/Time";
import { Unavailable } from "@/components/Unavailable";
import { DeleteWorkspace, WorkspaceSettingsForm } from "@/components/WorkspaceSettings";
import { workspaceForPage } from "@/lib/access";
import { ruleInputs } from "@/lib/approvals";
import { type CurrentUser, currentUser, denial, denialIn } from "@/lib/auth";
import { organizationBranchPattern } from "@/lib/branches";
import { db } from "@/lib/db";
import { hostTerms, hostWebhookReady, workspaceHostKind } from "@/lib/code-host";
import { githubPolls } from "@/lib/github-poll";
import { BITBUCKET_WEBHOOK_FAILURES } from "@/lib/bitbucket-webhooks";
import { WEBHOOK_FAILURES, type WebhookFailure } from "@/lib/gitlab-webhooks";
import { AZURE_WEBHOOK_FAILURES } from "@/lib/azure-devops-webhooks";
import { blueprintLabel } from "@/lib/labels";
import { runStages } from "@/lib/run-progress";
import type { ModelOption } from "@/lib/models";
import { actingScope, budgetBlock, modelOptions, planLimitHeld, teamDefaultsOf } from "@/lib/policy";
import { githubWebhookSecret } from "@/lib/github";
import { latestReadiness } from "@/lib/readiness";
import { DEFAULT_REVIEWERS, reviewerChoices, reviewersFor } from "@/lib/reviewers";
import { BlueprintsTab } from "../BlueprintsTab";
import { DocsSources } from "../DocsSources";

type Workspace = typeof workspaces.$inferSelect & { teamName?: string | null; guests?: readonly WorkspaceGuest[] };
const TABS = ["sessions", "runs", "blueprints", "docs", "readiness", "settings"] as const;

/** The workspace's name in the browser tab, for people who may see it. */
export async function generateMetadata({ params }: { params: Promise<{ workspaceId: string }> }): Promise<Metadata> {
  if (await denial("view_workspaces")) return {};
  const found = await workspaceForPage((await params).workspaceId).catch(() => null);
  return found && !found.denied ? { title: found.ws.name } : {};
}

export default async function WorkspacePage({ params, searchParams }: { params: Promise<{ workspaceId: string }>; searchParams: Promise<{ tab?: string; connect?: string; webhook?: string }> }) {
  const blocked = await denial("view_workspaces");
  if (blocked) return <NoAccess reason={blocked} />;
  const { workspaceId } = await params;
  const sp = await searchParams;
  // Anything unknown is the Sessions tab, so one tab is always marked current.
  const tab = TABS.find((t) => t === sp.tab) ?? "sessions";
  const found = await workspaceForPage(workspaceId);
  if (!found) notFound();
  if (found.denied) return <NoAccess reason={found.denied} />;
  const { ws } = found;
  // The workspace's own code host (gustwork#212): its words, and what its webhook failure means.
  const kind = await workspaceHostKind(ws);
  const terms = await hostTerms(kind);
  const failures = isBitbucket(kind) ? BITBUCKET_WEBHOOK_FAILURES : kind === "azure-devops" ? AZURE_WEBHOOK_FAILURES : WEBHOOK_FAILURES;
  const webhookFailure = sp.webhook && Object.hasOwn(failures, sp.webhook) ? failures[sp.webhook as WebhookFailure] : null;
  const me = await currentUser();
  // Someone who works here through a guest team works as that team: its budget, its paths (gustwork#221).
  const acting = await actingScope(me, ws);
  const [noSessionPermission, noReviewPermission, noHandoffPermission, noManage, paused] = await Promise.all([
    denial("start_sessions"),
    denial("review_pull_requests"),
    denial("hand_off"),
    denialIn("manage_workspaces", { teamId: ws.teamId }),
    budgetBlock(acting, me.id),
  ]);
  // A guest team at the View level reads and comments only.
  const work = checkWorkspaceWork(me, ws);
  const viewOnly = work.allowed ? null : work.reason;
  // A used-up blocking budget pauses new work the same way a missing permission does, with its own reason.
  const noSessions = noSessionPermission ?? viewOnly ?? paused;
  const noReviews = noReviewPermission ?? viewOnly ?? paused;
  const noHandoff = noHandoffPermission ?? viewOnly ?? paused;

  // Reviews also run on models agents can't use, so they have a list of their own.
  const [{ options: models }, forReviews, readiness] = await Promise.all([modelOptions(me, ws), modelOptions(me, ws, "review"), latestReadiness(ws.id)]);
  // The workspace's own reviewers, else its team's default (gustwork#220), else the blueprint's.
  const team = await teamDefaultsOf(ws.teamId);
  const chosen = effectiveReviewers(ws.review.reviewers, team.defaults.reviewers, await reviewerChoices(), team.unitId);
  const reviewers = chosen.length ? chosen : DEFAULT_REVIEWERS;
  const reviewersFrom = ws.review.reviewers?.length || !chosen.length ? null : team.name;
  const newSession = (label: React.ReactNode, inline = false) =>
    noSessions ? (
      <Unavailable reason={noSessions} className="btn btn-primary btn-md" inline={inline}>
        {label}
      </Unavailable>
    ) : (
      <Link href={`/w/${ws.id}/new`} className="btn btn-primary btn-md">
        {label}
      </Link>
    );

  return (
    <div className="page">
      <PageHeader
        kicker={<Link href="/">Workspaces</Link>}
        title={ws.name}
        actions={
          <>
            <FormDialog
              trigger={
                <>
                  <GitPullRequest size={14} strokeWidth={2.25} /> Review {terms.change}
                </>
              }
              triggerClassName="btn btn-md"
              unavailable={noReviews}
              title={`Review a ${terms.change}`}
              description={`Runs the ${reviewers.join(", ")} ${reviewers.length === 1 ? "reviewer" : "reviewers"} and posts their findings as line comments with a severity. Re-running a review skips findings it already posted.`}
              submitLabel="Start review"
              pendingLabel="Starting…"
              submitDisabled={forReviews.options.length === 0}
              action={reviewPullRequest.bind(null, ws.id)}
            >
              <label className="field">
                {terms.Change} number
                <input name="prNumber" type="number" min={1} placeholder="482" required className="input" />
              </label>
              <div className="field">
                <span>Model</span>
                <ModelSelect options={forReviews.options} restricted={forReviews.restricted} />
              </div>
            </FormDialog>
            {newSession(
              <>
                <SquarePen size={14} strokeWidth={2.25} /> New session
              </>,
            )}
          </>
        }
      />
      {/* Set once, by createWorkspace, when GitLab wouldn't take Gustwork's webhook. A keyword, never text from the address. */}
      {webhookFailure && (
        <div className="banner" data-tone="warn" role="alert">
          <TriangleAlert size={18} />
          <div>
            <strong>
              The workspace was created, but {terms.changes} aren't reviewed automatically and issues don't start work yet
            </strong>
            {webhookFailure}
          </div>
        </div>
      )}
      <dl className="summary">
        <div>
          <dt>Repository</dt>
          <dd className="code">{ws.repo}</dd>
        </div>
        <div>
          <dt>Base branch</dt>
          <dd className="code">{ws.baseBranch}</dd>
        </div>
        {ws.paths.length > 0 && (
          <div>
            <dt>Directories</dt>
            <dd className="code">{ws.paths.join(", ")}</dd>
          </div>
        )}
        {ws.submoduleRepos.length > 0 && (
          <div>
            <dt>Submodule repositories</dt>
            <dd className="code">{ws.submoduleRepos.join(", ")}</dd>
          </div>
        )}
        <div>
          <dt>Team</dt>
          <dd>{ws.teamName ?? "None, only admins can see it"}</dd>
        </div>
        {ws.guests.length > 0 && (
          <div>
            <dt>Guest teams</dt>
            <dd>{ws.guests.map((g) => `${g.teamName} (${GUEST_LEVEL_LABELS[g.level]})`).join(", ")}</dd>
          </div>
        )}
      </dl>
      {/* About the viewer, not the workspace: a line under the facts, so it never wraps into their row. */}
      {acting.guest && (
        <p className="muted" style={{ margin: "-12px 0 24px", fontSize: 13 }}>
          You work here as {acting.guest.teamName}, with its models and budget
          {acting.guest.paths.length > 0 && (
            <>
              . Your changes are limited to <span className="code">{describeScopes(acting.guest.paths)}</span>
            </>
          )}
          .
        </p>
      )}
      <nav className="tabs" aria-label="Workspace">
        <Link href="?tab=sessions" className="tab" aria-current={tab === "sessions" ? "page" : undefined}>
          Sessions
        </Link>
        <Link href="?tab=runs" className="tab" aria-current={tab === "runs" ? "page" : undefined}>
          Runs
        </Link>
        <Link href="?tab=blueprints" className="tab" aria-current={tab === "blueprints" ? "page" : undefined}>
          Blueprints
        </Link>
        <Link href="?tab=docs" className="tab" aria-current={tab === "docs" ? "page" : undefined}>
          Docs
        </Link>
        <Link href="?tab=readiness" className="tab" aria-current={tab === "readiness" ? "page" : undefined}>
          Readiness {readiness && <ReadinessBadge level={readiness.report.level} />}
        </Link>
        <Link href="?tab=settings" className="tab" aria-current={tab === "settings" ? "page" : undefined}>
          Settings
        </Link>
      </nav>

      {tab === "sessions" && <SessionsTab ws={ws} newSession={newSession("New session", true)} />}
      {tab === "runs" && <RunsTab ws={ws} />}
      {tab === "blueprints" && <BlueprintsTab ws={ws} models={models} reviewModels={forReviews.options} />}
      {tab === "docs" && <DocsSources workspaceId={ws.id} denied={noManage} connectFailed={sp.connect === "failed"} />}
      {tab === "readiness" && <ReadinessPanel workspaceId={ws.id} stored={readiness} models={models} noRefresh={noSessions} noFix={noHandoff} />}
      {tab === "settings" && <SettingsTab ws={ws} me={me} denied={noManage} reviewModels={forReviews.options} reviewers={reviewers} reviewersFrom={reviewersFrom} unitId={team.unitId} />}
    </div>
  );
}

async function SessionsTab({ ws, newSession }: { ws: Workspace; newSession: React.ReactNode }) {
  const [sessionRows, planRows] = await Promise.all([
    db
      .select({ s: sessions, by: users.name })
      .from(sessions)
      .leftJoin(users, eq(sessions.createdBy, users.id))
      .where(eq(sessions.workspaceId, ws.id))
      .orderBy(desc(sessions.createdAt))
      .then((rows) => rows.map((r) => ({ ...r.s, by: r.by }))),
    db
      .select({ sessionId: plans.sessionId, title: plans.title, status: plans.status, version: max(planVersions.version) })
      .from(plans)
      .innerJoin(sessions, eq(plans.sessionId, sessions.id))
      .leftJoin(planVersions, eq(planVersions.planId, plans.id))
      .where(eq(sessions.workspaceId, ws.id))
      .groupBy(plans.id),
  ]);
  const planBySession = new Map(planRows.map((p) => [p.sessionId, p]));
  if (sessionRows.length === 0) {
    return (
      <div className="empty">
        <strong>No sessions yet</strong>
        <p>Start a session to ask about the code or to plan a change with your team.</p>
        {newSession}
      </div>
    );
  }
  return (
    <>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Session</th>
              <th>Started by</th>
              <th>Plan</th>
              <th className="num">Started</th>
            </tr>
          </thead>
          <tbody>
            {sessionRows.map((s) => {
              const p = planBySession.get(s.id);
              return (
                <tr key={s.id}>
                  <td>
                    <Link href={`/w/${ws.id}/s/${s.id}`} className="cell">
                      <span className="cell-clip" style={{ "--clip": "520px" } as React.CSSProperties} title={s.title}>
                        {s.title}
                      </span>
                    </Link>
                  </td>
                  <td className="muted">{s.by ?? <span className="dim">Unknown</span>}</td>
                  <td>
                    {p ? (
                      <span className="row">
                        <Badge tone={p.status === "handed_off" ? "info" : "neutral"}>{p.status === "handed_off" ? "Handed off" : "Draft"}</Badge>
                        <span className="dim">Version {p.version}</span>
                      </span>
                    ) : (
                      <span className="dim">None</span>
                    )}
                  </td>
                  <td className="num dim">
                    <Time date={s.createdAt} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="table-foot">{sessionRows.length === 1 ? "1 session" : `${sessionRows.length} sessions`}</p>
    </>
  );
}

const RUN_LIMIT = 100;

async function RunsTab({ ws }: { ws: Workspace }) {
  const terms = await hostTerms(ws);
  const held = await planLimitHeld();
  const runRows = await db
    .select({ r: runs, by: users.name })
    .from(runs)
    .leftJoin(users, eq(runs.createdBy, users.id))
    .where(eq(runs.workspaceId, ws.id))
    .orderBy(desc(runs.createdAt))
    .limit(RUN_LIMIT)
    .then((rows) => rows.map((x) => ({ ...x.r, by: x.by })));
  const stages = await runStages(runRows);
  if (runRows.length === 0) {
    return (
      <div className="empty">
        <strong>No runs in this workspace yet</strong>
        <p>Runs appear here when someone asks a question, writes a plan, hands one off or reviews a {terms.change}.</p>
      </div>
    );
  }
  return (
    <>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Run</th>
              <th>Status</th>
              <th>Started by</th>
              <th>Model</th>
              <th className="num">Started</th>
            </tr>
          </thead>
          <tbody>
            {runRows.map((r) => (
              <tr key={r.id}>
                <td>
                  <Link href={`/runs/${r.id}`} className="cell">
                    {blueprintLabel(r.blueprint, terms)}
                  </Link>
                </td>
                <td style={{ width: 130 }}>
                  <StatusPill status={r.status} stage={stages.get(r.id)} held={held} reviewHeld={!!r.heldForReviewAt} />
                </td>
                <td className="muted">{r.by ?? <span className="dim">Unknown</span>}</td>
                <td className="code">{r.model}</td>
                <td className="num dim">
                  <Time date={r.createdAt} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="table-foot">{runRows.length === RUN_LIMIT ? `Newest ${RUN_LIMIT} runs` : runRows.length === 1 ? "1 run" : `${runRows.length} runs`}</p>
    </>
  );
}

function SettingsSection({ id, title, description, children }: { id: string; title: string; description?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="section" aria-labelledby={id}>
      <h2 className="section-title" id={id}>
        {title}
      </h2>
      {description && <p className="section-desc">{description}</p>}
      {children}
    </section>
  );
}

/** Everything a workspace manager can change. Others see the values, with the reason they can't save. */
async function SettingsTab({ ws, me, denied, reviewModels, reviewers, reviewersFrom, unitId }: { ws: Workspace; me: CurrentUser; denied: string | null; reviewModels: ModelOption[]; reviewers: string[]; reviewersFrom: string | null; unitId: string | null }) {
  const terms = await hostTerms(ws);
  const limits = reviewLimits(ws.review);
  const [allTeams, presets, [s], [r], [a], orgBranches, [rule]] = await Promise.all([
    denied ? Promise.resolve([]) : db.select({ id: teams.id, name: teams.name }).from(teams).where(eq(teams.organizationId, me.organizationId)).orderBy(asc(teams.name)),
    // The organization's reviewers and the workspace's own business unit's (gustwork#220).
    reviewersFor(unitId).then((all) => all.map((r) => r.name)),
    db.select({ n: count() }).from(sessions).where(eq(sessions.workspaceId, ws.id)),
    db.select({ n: count() }).from(runs).where(eq(runs.workspaceId, ws.id)),
    // The same states deleteWorkspace refuses on.
    db
      .select({ n: count() })
      .from(runs)
      .where(and(eq(runs.workspaceId, ws.id), inArray(runs.status, ["queued", "running", "taken_over"]))),
    organizationBranchPattern(ws.organizationId),
    ws.managedByRule ? db.select({ name: ownershipRules.name }).from(ownershipRules).where(eq(ownershipRules.id, ws.managedByRule)) : Promise.resolve([]),
  ]);
  // Legal holds (gustwork#223): the same refusal deleteWorkspace makes.
  const hold = denied ? null : await workspaceHold(db, ws.organizationId, ws.id);
  // An ownership rule decides the team of a workspace it made (gustwork#218): it can't be moved or deleted by hand.
  const managed = rule ? managedByRuleNote(rule.name) : null;
  // A business unit's admin moves a workspace between their unit's teams only.
  const teamRows = allTeams.filter((t) => canIn(me, "manage_workspaces", { teamId: t.id }));
  const noTeam = can(me, "manage_workspaces");
  return (
    <div className="settings-sections page-read">
      <SettingsSection id="ws-general" title="General">
        <WorkspaceSettingsForm workspace={{ name: ws.name, repo: ws.repo, baseBranch: ws.baseBranch, branchPattern: ws.branchPattern }} branches={orgBranches} update={updateWorkspace.bind(null, ws.id)} suggestBranches={branchSuggestions.bind(null, ws.id)} readOnly={denied} />
      </SettingsSection>

      {!denied && (
        <SettingsSection id="ws-team-title" title="Team" description="Only the team's members, its guest teams and admins see this workspace and its sessions, plans and runs.">
          {managed && (
            <p className="banner" data-tone="info" role="note" id="ws-team-managed" style={{ marginBottom: 12 }}>
              {managed}
            </p>
          )}
          <ActionForm action={setWorkspaceTeam.bind(null, ws.id)} success="Team saved" keepValues className="row" style={{ flexWrap: "wrap" }}>
            <label className="sr-only" htmlFor="ws-team">
              Team
            </label>
            <select id="ws-team" name="teamId" className="select" defaultValue={ws.teamId ?? ""} disabled={!!managed} aria-describedby={managed ? "ws-team-managed" : undefined}>
              {(noTeam || !ws.teamId) && <option value="">No team (admins only)</option>}
              {teamRows.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
            <SubmitButton className="btn btn-md" pendingLabel="Saving…" disabled={!!managed}>
              Save team
            </SubmitButton>
          </ActionForm>
        </SettingsSection>
      )}

      <GuestTeamsSettings ws={ws} me={me} blocked={denied} />

      <ApprovalSettings ws={ws} denied={denied} />

      <SettingsSection id="ws-review-settings" title="Review settings" description={`Applies to every AI review of this repository's ${terms.changes}, including the ones agents open.`}>
        <ActionForm action={updateReviewSettings.bind(null, ws.id)} success="Review settings saved" keepValues inlineError className="stack" style={{ gap: 12 }}>
          <fieldset className="stack" style={{ gap: 6, border: 0, padding: 0, margin: 0 }} disabled={!!denied}>
            <legend className="field" style={{ marginBottom: 6 }}>
              Reviewers
            </legend>
            {presets.map((p) => (
              <label key={p} className="row" style={{ gap: 6 }}>
                <input type="checkbox" name="reviewers" value={p} defaultChecked={reviewers.includes(p)} /> {p}
              </label>
            ))}
            {reviewersFrom && <span className="hint">Checked from {reviewersFrom}&rsquo;s defaults. Save to choose this workspace&rsquo;s own.</span>}
            <label className="row" style={{ gap: 6, marginTop: 6 }}>
              <input type="checkbox" name="requestChanges" defaultChecked={!!ws.review.requestChanges} /> Request changes when a finding is blocking
            </label>
          </fieldset>
          {/* Outside the fieldset: its legend, "Reviewers", would otherwise be announced as the group of these two fields. */}
          <label className="field">
            Post line comments for
            <select name="minSeverity" className="select" defaultValue={limits.minSeverity} aria-describedby="ws-review-threshold-hint" style={{ maxWidth: 360 }} disabled={!!denied}>
              <option value="blocking">Blocking findings only</option>
              <option value="should_fix">Blocking and should-fix findings</option>
              <option value="nit">Every finding, nits included</option>
            </select>
            <span id="ws-review-threshold-hint" className="hint">
              Findings below this are listed once in a collapsed part of the review summary.
            </span>
          </label>
          <label className="field">
            Line comments per review
            <input name="maxComments" type="number" min={0} max={MAX_REVIEW_COMMENTS} step={1} required defaultValue={limits.maxComments} className="input" aria-describedby="ws-review-cap-hint" style={{ maxWidth: 120 }} disabled={!!denied} />
            <span id="ws-review-cap-hint" className="hint">
              From 0 to {MAX_REVIEW_COMMENTS}. The most severe findings get the line comments; the rest are listed in the summary. With 0, a review is a summary only.
            </span>
          </label>
          <div className="row">
            {denied ? (
              <Unavailable reason={denied} className="btn btn-md" inline>
                Save review settings
              </Unavailable>
            ) : (
              <SubmitButton className="btn btn-md" pendingLabel="Saving…">
                Save review settings
              </SubmitButton>
            )}
          </div>
        </ActionForm>
      </SettingsSection>

      <AutoReviewSettings ws={ws} models={reviewModels} blocked={denied} connected={await hostWebhookReady(await workspaceHostKind(ws), async () => (await githubWebhookSecret()) || (await githubPolls()))} />

      <CheckoutSettings ws={ws} blocked={denied} />

      <RepositorySettings ws={ws} blocked={denied} />

      <CiSettings ws={ws} blocked={denied} />

      <ReadySettings ws={ws} blocked={denied} />

      <ReviewCapSettings ws={ws} blocked={denied} />

      <RestackSettings ws={ws} blocked={denied} />

      <IssueStarterSettings ws={ws} blocked={denied} />

      <CommitSettings ws={ws} blocked={denied} />

      <WorkspaceRetention ws={ws} unitId={unitId} denied={denied} />

      <DeleteWorkspace name={ws.name} counts={{ sessions: s?.n ?? 0, runs: r?.n ?? 0, active: a?.n ?? 0 }} remove={deleteWorkspace.bind(null, ws.id)} unavailable={denied ?? managed ?? (hold ? heldSentence("This workspace", hold, { details: can(me, "manage_organization") }) : null)} />
    </div>
  );
}

/** "Retention" (gustwork#223): the workspace's own periods, within its unit's and the organization's. */
async function WorkspaceRetention({ ws, unitId, denied }: { ws: Workspace; unitId: string | null; denied: string | null }) {
  const [[org], [unit]] = await Promise.all([
    db.select({ retention: organizations.retention, longer: organizations.retentionScopesLonger }).from(organizations).where(eq(organizations.id, ws.organizationId)),
    unitId ? db.select({ name: businessUnits.name, retention: businessUnits.retention }).from(businessUnits).where(eq(businessUnits.id, unitId)) : Promise.resolve([]),
  ]);
  const longer = org?.longer ?? false;
  const inherited = Object.fromEntries(RETENTION_KINDS.map((k) => [k, scopedRetentionDays(org?.retention, longer, [unit?.retention], k)])) as Record<RetentionKind, number | null>;
  const unitSets = !!unit?.retention && Object.keys(unit.retention).length > 0;
  return (
    <ScopeRetentionSettings
      id="ws-retention"
      title="Retention"
      description="How long Gustwork keeps this workspace's sessions, messages, run logs, model call bodies and docs page copies. Shorter periods apply at the next nightly purge."
      own={ws.retention}
      inherited={inherited}
      from={unitSets ? `${unit!.name} and the organization` : "the organization"}
      allowLonger={longer}
      action={setWorkspaceRetention.bind(null, ws.id)}
      blocked={denied}
    />
  );
}

async function ApprovalSettings({ ws, denied }: { ws: Workspace; denied: string | null }) {
  const { people, floor, orgDefault, rule } = await ruleInputs(ws);
  const eligible = eligibleReviewerCount(people.filter((p) => p.canApprove).length, rule);
  // What Automatic means here: the organization's setup answer, or before that the member count.
  const automaticNow = explainApprovalRule(null, people.length, orgDefault).required;
  const automatic = `Automatic (now ${automaticNow === 0 ? "none" : automaticNow})`;
  return (
    <SettingsSection id="plan-approvals" title="Plan approvals" description="How many teammates must approve a plan version before anyone can hand it off. A new version starts with no approvals.">
      <ActionForm action={setApprovalRule.bind(null, ws.id)} success="Plan approvals saved" keepValues inlineError className="stack" style={{ gap: 14 }}>
        <p className="row" style={{ gap: 8, alignItems: "baseline" }}>
          <Badge tone={rule.required === 0 ? "neutral" : "info"}>{rule.required === 0 ? "No approval needed" : rule.required === 1 ? "1 approval needed" : `${rule.required} approvals needed`}</Badge>
          <span className="muted">
            {rule.why}
            {rule.source === "organization" || (rule.source === "members" && people.length > 1) ? (
              <>
                {" "}
                <Link href="/admin/setup#approvals" className="link">
                  {rule.source === "organization" ? "Change the organization's answer" : "Choose for the organization"}
                </Link>
              </>
            ) : null}
          </span>
        </p>
        <label className="field">
          Required approvals before hand-off
          <select name="requiredApprovals" defaultValue={rule.setting === null ? "auto" : String(rule.setting)} className="select" disabled={!!denied}>
            <option value="auto">{automatic}</option>
            <option value="0" disabled={floor > 0}>
              None
            </option>
            {Array.from({ length: MAX_REQUIRED_APPROVALS }, (_, i) => (
              <option key={i + 1} value={String(i + 1)} disabled={i + 1 < floor}>
                {i + 1}
              </option>
            ))}
          </select>
          <span className="hint">
            {floor > 0
              ? `The organization requires at least ${floor} ${floor === 1 ? "approval" : "approvals"} in its business units' workspaces (Minimum plan approvals), and Automatic is raised to that.`
              : orgDefault !== null
                ? `Automatic follows the organization's answer in setup: ${orgDefault === 0 ? "no approval" : "a teammate's approval"} before an agent starts.`
                : "Automatic needs none while you are the only member, and 1 once a second person joins, until the organization chooses in setup."}
          </span>
        </label>
        {rule.required > eligible && (
          <p className="warn-note" role="status">
            This workspace has {eligible === 1 ? "1 eligible reviewer" : `${eligible} eligible reviewers`}, so plans can&apos;t reach {rule.required} {rule.required === 1 ? "approval" : "approvals"}. Give more people the Approve plans permission, or lower the number.
          </p>
        )}
        <label className="choice-row">
          <input type="checkbox" name="allowApprovalOverride" defaultChecked={rule.allowOverride} disabled={!!denied || floor > 0} />
          <span>
            <strong>Admins can hand off without approval</strong>
            <span className="hint">People with the Hand off without approval permission give a reason, which goes to the audit log and the run&apos;s timeline.</span>
          </span>
        </label>
        <label className="choice-row">
          <input type="checkbox" name="authorCanApprove" defaultChecked={rule.authorCanApprove} disabled={!!denied} />
          <span>
            <strong>Authors can approve their own plan versions</strong>
            <span className="hint">Off by default: whoever started a version needs someone else to approve it.</span>
          </span>
        </label>
        <div className="row">
          {denied ? (
            <Unavailable reason={denied} className="btn btn-md" inline>
              Save plan approvals
            </Unavailable>
          ) : (
            <SubmitButton className="btn btn-md" pendingLabel="Saving…">
              Save plan approvals
            </SubmitButton>
          )}
        </div>
      </ActionForm>
    </SettingsSection>
  );
}
