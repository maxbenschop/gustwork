import { aiReviewIncomplete, codeHostTerms, ipAllowListRefusal, type CodeHostTerms } from "@gustwork/core";
import { planVersions, plans, runs, users } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { ExternalLink, GitMerge, GitPullRequest, Layers, TriangleAlert, X } from "lucide-react";
import Link from "next/link";
import ReactMarkdown from "react-markdown";
import { AutoRefresh } from "@/components/AutoRefresh";
import { ActionForm, SubmitButton } from "@/components/forms";
import { NoAccess } from "@/components/NoAccess";
import { PageHeader } from "@/components/PageHeader";
import { MarkReady } from "@/components/reviews/MarkReady";
import { ReviewKeys } from "@/components/reviews/ReviewKeys";
import { Badge, StatusPill } from "@/components/StatusPill";
import { Time } from "@/components/Time";
import { Unavailable } from "@/components/Unavailable";
import { workDenial, workspaceForPage, workspacePeople } from "@/lib/access";
import { currentUser, denial } from "@/lib/auth";
import { codeHostKinds, hostTerms, listTerms, workspaceHosts } from "@/lib/code-host";
import { db } from "@/lib/db";
import { fixRoundLine } from "@/lib/fix-round";
import { blueprintLabel, isLive } from "@/lib/labels";
import { runStages } from "@/lib/run-progress";
import { loadInbox, slaMs, VIEWS, type InboxItem, type View } from "@/lib/reviews";
import { duration } from "@/lib/time";
import { assignReview, saveReviewSettings, snoozeReview } from "./actions";
import { planLimitHeld } from "@/lib/policy";

export const metadata = { title: "Reviews" };

const RISK_TONE = { low: "neutral", medium: "warn", high: "bad" } as const;
const RISK_LABEL = { low: "Low", medium: "Medium", high: "High" } as const;
const CODEOWNERS_DOCS = "https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners";

const empty = (t: CodeHostTerms): Record<View, { title: string; body: string }> => ({
  mine: { title: "No reviews waiting on you", body: `Agent ${t.abbrs} in areas you own will show up here.` },
  team: { title: "Your team's queue is clear", body: `Agent ${t.abbrs} routed to anyone on your teams show up here.` },
  author: { title: "Nothing waiting on an author", body: `${t.abbrs} where a reviewer asked for changes show up here until the author pushes.` },
  approved: { title: "Nothing approved yet", body: `${t.abbrs} you approved show up here until they merge.` },
  done: { title: "Nothing done in the last two weeks", body: `Merged and closed ${t.abbrs} you reviewed or handed off show up here.` },
});

const hoursText = (ms: number) => {
  const h = ms / 3_600_000;
  return h < 1 ? `${Math.max(1, Math.round(ms / 60_000))}m` : h < 48 ? `${Math.floor(h)}h` : `${Math.floor(h / 24)}d`;
};

export default async function ReviewsPage({ searchParams }: { searchParams: Promise<{ view?: string; pr?: string }> }) {
  const blocked = await denial("view_workspaces");
  if (blocked) return <NoAccess reason={blocked} />;
  // The inbox mixes workspaces: its words cover every host, and each row takes its own (gustwork#212).
  const [t, hostOf, kinds] = await Promise.all([listTerms(), workspaceHosts(), codeHostKinds()]);
  const several = kinds.length > 1;
  const rowTerms = (x: { workspaceId: string }) => codeHostTerms(hostOf(x.workspaceId));
  const EMPTY = empty(t);
  const sp = await searchParams;
  const me = await currentUser();
  const [{ items, views, snoozed }, noReview, [meRow]] = await Promise.all([
    loadInbox(me),
    denial("comment"),
    db.select({ githubLogin: users.githubLogin, awayUntil: users.awayUntil }).from(users).where(eq(users.id, me.id)),
  ]);
  const view: View = VIEWS.some((v) => v.key === sp.view) ? (sp.view as View) : "mine";
  const rows = views[view];
  const open = sp.pr ? items.find((x) => x.id === sp.pr) : undefined;
  const href = (o: { view?: View; pr?: string }) => {
    const q = new URLSearchParams();
    const v = o.view ?? view;
    if (v !== "mine") q.set("view", v);
    if (o.pr) q.set("pr", o.pr);
    const s = q.toString();
    return s ? `/reviews?${s}` : "/reviews";
  };
  const failing = items.filter((x) => x.syncError && x.status !== "done");
  const syncErrors = failing.length;
  // The host that failed, when it is one: its own words and its own advice.
  const failedHosts = [...new Set(failing.map((x) => rowTerms(x).name))];
  const ft = failedHosts.length === 1 ? rowTerms(failing[0]!) : t;
  // An organization's IP allow list: nothing is wrong with the credentials, and what to do is known.
  const keptOut = failing.map((x) => ipAllowListRefusal(x.syncError)).find(Boolean);
  const away = meRow?.awayUntil && meRow.awayUntil.getTime() > Date.now() ? meRow.awayUntil : null;

  const settings = <ReviewSettings githubLogin={meRow?.githubLogin ?? ""} awayUntil={away} noReview={noReview} />;
  const list = (
    <>
      {rows.length === 0 ? (
        <div className="empty">
          <GitPullRequest size={20} />
          <strong>{EMPTY[view].title}</strong>
          <p>{EMPTY[view].body}</p>
          {view === "mine" && (
            <a className="btn btn-md" href={CODEOWNERS_DOCS} target="_blank" rel="noreferrer">
              Set up code owners <ExternalLink size={14} />
            </a>
          )}
          {view === "mine" && snoozed > 0 && <p className="faint">{snoozed === 1 ? "1 review is snoozed until tomorrow." : `${snoozed} reviews are snoozed until tomorrow.`}</p>}
        </div>
      ) : (
        <>
          {view !== "done" && (
            <p className="faint" style={{ marginBottom: 8 }}>
              Sorted by priority: {t.abbrs} that block a stack, then over the {hoursText(slaMs())} SLA, then high risk, then small {t.abbrs}. Open a row to see why it ranks where it does.
            </p>
          )}
          <div className="table-wrap">
            <table className="table reviews-table">
              <thead>
                <tr>
                  <th>{t.Change}</th>
                  <th>Requested because</th>
                  <th>Size</th>
                  <th>Risk</th>
                  <th>AI review</th>
                  <th>Stack</th>
                  <th className="num">{view === "done" ? "Closed" : "Waiting"}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((x) => (
                  <tr key={x.id} data-review={x.id} data-url={x.url} aria-selected={x.id === open?.id || undefined}>
                    <td className="review-title-cell">
                      <div className="review-title">
                        <Link href={href({ pr: x.id })} className="cell" data-review-link={x.id}>
                          {x.title}
                        </Link>
                        <span className="code dim">
                          {x.repo}{rowTerms(x).sigil}{x.number}
                          {several && ` (${rowTerms(x).name})`}
                        </span>
                        {(x.status === "re_review" || x.conflicting || x.draft) && (
                          <span className="review-flags">
                            {x.draft && (
                              <span title={`${rowTerms(x).name} holds it as a draft: its reviewers aren't asked there yet`}>
                                <Badge tone="neutral">Draft</Badge>
                              </span>
                            )}
                            {x.status === "re_review" && <Badge tone="info">Re-review</Badge>}
                            {x.conflicting && (
                              <span title={`Conflicts with ${x.base}: it can't merge until the conflicts are resolved`}>
                                <Badge tone="warn">Conflicts</Badge>
                              </span>
                            )}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="truncate" style={{ maxWidth: 240 }}>
                      {x.requestedBecause}
                      {view !== "mine" && x.reviewer && <span className="dim"> for {x.reviewer.id === me.id ? "you" : x.reviewer.name}</span>}
                    </td>
                    <td>
                      <SizeCell item={x} />
                    </td>
                    <td>
                      <RiskBadge item={x} />
                    </td>
                    <td>
                      <AiCell item={x} />
                    </td>
                    <td className="dim">{x.stack.total > 1 ? `${x.stack.position} of ${x.stack.total}` : "None"}</td>
                    <td className="num">
                      {view === "done" ? (
                        <Time date={x.closedAt} className="dim" />
                      ) : x.overSla ? (
                        <Badge tone="bad">Over SLA, {hoursText(x.waitingMs)}</Badge>
                      ) : (
                        <span className="dim">{hoursText(x.waitingMs)}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="table-foot">{rows.length === 1 ? "1 result" : `${rows.length} results`}</p>
        </>
      )}
    </>
  );

  return (
    <div className="page">
      <AutoRefresh active everyMs={30_000} />
      <ReviewKeys openId={open?.id ?? null} />
      <PageHeader title="Reviews" />
      {syncErrors > 0 && (
        <div className="banner" data-tone="bad" role="alert">
          <TriangleAlert size={18} />
          <div>
            <strong>Couldn't load review requests from {failedHosts.length === 1 ? ft.name : failedHosts.join(" and ")}</strong>
            {syncErrors === 1 ? `1 ${ft.change}` : `${syncErrors} ${ft.changes}`} may be out of date.{" "}
            {failedHosts.length > 1
              ? "A code host's credentials may have lost access to the repository or run out. Check each connection under Admin → Setup."
              : ft.name === "GitLab"
                ? "The GitLab token may have lost access to the project or run out. Check the connection under Admin → Setup."
                : ft.name === "Bitbucket"
                  ? "The Bitbucket token may have lost access to the repository or run out. Check the connection under Admin → Setup."
                  : ft.name === "Azure DevOps"
                    ? "Gustwork's Azure DevOps identity may have lost access to the project, or its credential may have expired. Check the connection under Admin → Setup."
                    : (keptOut ?? "The GitHub App may have lost access to the repository or its key may have expired. Check the worker's GitHub settings.")}
          </div>
        </div>
      )}
      {away && (
        <div className="banner" data-tone="warn" role="status">
          <TriangleAlert size={18} />
          <div>
            <strong>You're away until {away.toLocaleDateString("en", { weekday: "short", month: "short", day: "numeric" })}</strong>
            New reviews go to someone else, and the ones waiting on you were re-routed. Clear the date under Review settings when you're back.
          </div>
        </div>
      )}
      <nav className="chips" aria-label="Review queues">
        {VIEWS.map((v) => (
          <Link key={v.key} href={href({ view: v.key })} className="chip" aria-current={v.key === view ? "page" : undefined}>
            {v.label}
            <span className="count">{views[v.key].length}</span>
          </Link>
        ))}
      </nav>

      {open ? (
        <div className="reviews-layout with-panel">
          <div>
            {list}
            {settings}
          </div>
          <Panel
            item={open}
            stack={items.filter((x) => x.runId === open.runId && open.stack.total > 1).sort((a, b) => a.stack.position - b.stack.position)}
            me={me.id}
            closeHref={href({})}
            noReview={noReview}
          />
        </div>
      ) : (
        <>
          {list}
          {settings}
        </>
      )}
    </div>
  );
}

function SizeCell({ item }: { item: InboxItem }) {
  return (
    <span className="row" style={{ gap: 6 }}>
      <Badge tone={item.tooLarge ? "bad" : "neutral"}>{item.size}</Badge>
      <span className="code dim">
        +{item.additions} −{item.deletions}
      </span>
    </span>
  );
}

/** Risk as a word; focusing or hovering it lists the reasons. */
function RiskBadge({ item }: { item: InboxItem }) {
  const id = `risk-${item.id}`;
  return (
    <span className="risk-tip-wrap">
      <button type="button" className="badge badge-btn" data-tone={RISK_TONE[item.risk.level]} aria-describedby={id}>
        {RISK_LABEL[item.risk.level]}
      </button>
      <span id={id} role="tooltip" className="risk-tip">
        <strong>{RISK_LABEL[item.risk.level]} risk</strong>
        <ul>
          {item.risk.reasons.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      </span>
    </span>
  );
}

/** What the AI review came to, or null while there is none. */
const aiOutcome = (item: InboxItem) => (aiReviewIncomplete(item) ? "Incomplete" : item.aiFindings === null ? null : item.aiFindings === 1 ? "1 issue" : `${item.aiFindings} issues`);

function AiCell({ item }: { item: InboxItem }) {
  const outcome = aiOutcome(item);
  if (!outcome) return <span className="dim">Pending</span>;
  if (item.aiFindings === 0) return <span className="dim">No issues</span>;
  return (
    <span className={item.aiBlocking ? "text-bad" : undefined}>
      {outcome}
      {item.aiBlocking ? ` (${item.aiBlocking} blocking)` : ""}
    </span>
  );
}

const STATUS_TEXT: Record<InboxItem["status"], { tone: "ok" | "bad" | "warn" | "info" | "neutral"; label: string }> = {
  needs_review: { tone: "warn", label: "Needs review" },
  re_review: { tone: "info", label: "Re-review" },
  waiting_on_author: { tone: "neutral", label: "Waiting on author" },
  approved: { tone: "ok", label: "Approved" },
  done: { tone: "neutral", label: "Done" },
};

/** The right panel: what the agent did, why the PR is here, and the actions. */
async function Panel({ item, stack: siblings, me, closeHref, noReview }: { item: InboxItem; stack: InboxItem[]; me: string; closeHref: string; noReview: string | null }) {
  const held = await planLimitHeld();
  // The panel is about one change: its own host's words.
  const t = codeHostTerms((await workspaceHosts())(item.workspaceId));
  const [[run], found] = await Promise.all([db.select().from(runs).where(eq(runs.id, item.runId)), workspaceForPage(item.workspaceId)]);
  const noHandoff = item.draft && found ? await workDenial("hand_off", found.ws) : null;
  // Only people who can open the workspace can be asked to review.
  const people = found ? await workspacePeople(found.ws) : [];
  const [plan] = run?.planVersionId
    ? await db
        .select({ planId: plans.id, sessionId: plans.sessionId, title: plans.title, version: planVersions.version })
        .from(planVersions)
        .innerJoin(plans, eq(planVersions.planId, plans.id))
        .where(eq(planVersions.id, run.planVersionId))
    : [];
  const stage = run ? (await runStages([run])).get(run.id) : undefined;
  const status = STATUS_TEXT[item.status];

  return (
    <aside id="review-panel" className="review-panel" aria-labelledby="review-panel-title">
      <div className="row between" style={{ alignItems: "flex-start" }}>
        <div className="grow">
          <div className="page-kicker">
            <span className="code">
              {item.repo}{t.sigil}{item.number}
            </span>
          </div>
          <h2 id="review-panel-title" className="section-sub" tabIndex={-1}>
            {item.title}
          </h2>
        </div>
        <Link href={closeHref} className="btn btn-ghost btn-icon" aria-label="Close panel" data-shortcut="close">
          <X size={16} />
        </Link>
      </div>
      <div className="row" style={{ flexWrap: "wrap" }}>
        <Badge tone={status.tone}>{status.label}</Badge>
        {item.draft && <Badge tone="neutral">Draft</Badge>}
        <Badge tone={RISK_TONE[item.risk.level]}>{RISK_LABEL[item.risk.level]} risk</Badge>
        <SizeCell item={item} />
      </div>

      {item.status === "re_review" && <p className="muted">Re-review: new commits were pushed since the approval.</p>}
      {item.conflicting && (
        <div className="banner" data-tone="warn" role="status" style={{ marginBottom: 0 }}>
          <GitMerge size={18} />
          <div>
            <strong>
              Conflicts with <span className="code">{item.base}</span>
            </strong>
            It can&apos;t merge until the conflicts are resolved on its branch. A review now may need another look after that.
          </div>
        </div>
      )}
      {item.tooLarge && (
        <div className="banner" data-tone="warn" role="status" style={{ marginBottom: 0 }}>
          <TriangleAlert size={18} />
          <div>
            <strong>Too large to review well</strong>
            {(item.additions + item.deletions).toLocaleString("en")} lines changed. Consider asking for the plan to be handed off again as {t.abbr === "MR" ? "an" : "a"} {t.abbr} stack.
          </div>
        </div>
      )}

      <div className="row" style={{ flexWrap: "wrap" }}>
        <a className="btn btn-primary btn-md" href={item.url} target="_blank" rel="noreferrer" data-shortcut="open">
          Open in {t.name} <ExternalLink size={14} />
        </a>
        {item.draft && (
          <MarkReady
            pr={{ id: item.id, pending: item.readyPending, error: item.readyError }}
            denied={noHandoff}
            what={`Takes this ${t.change} out of draft on ${t.name}, so its reviewers are asked.${item.stack.total > 1 ? ` The other ${t.abbrs} of its stack stay drafts.` : ""}`}
          />
        )}
        {noReview ? (
          <Unavailable reason={noReview} className="btn btn-md">
            Assign to me
          </Unavailable>
        ) : (
          <>
            {item.reviewer?.id !== me && (
              <ActionForm action={assignReview.bind(null, item.id)} success="Assigned to you">
                <SubmitButton className="btn btn-md" data-shortcut="assign">
                  Assign to me
                </SubmitButton>
              </ActionForm>
            )}
            {item.reviewer?.id === me && !item.snoozedUntil && (
              <ActionForm action={snoozeReview.bind(null, item.id)} success="Snoozed until tomorrow">
                <SubmitButton className="btn btn-md" data-shortcut="snooze">
                  Snooze until tomorrow
                </SubmitButton>
              </ActionForm>
            )}
          </>
        )}
      </div>

      <dl className="details">
        <div>
          <dt>Reviewer</dt>
          <dd>
            {item.reviewer ? (item.reviewer.id === me ? `You (${item.reviewer.name})` : item.reviewer.name) : "Unassigned"}
            <span className="muted" style={{ display: "block" }}>
              {item.requestedBecause}
            </span>
          </dd>
        </div>
        <div>
          <dt>Handed off by</dt>
          <dd>{item.author?.name ?? "Unknown"}</dd>
        </div>
        <div>
          <dt>Why it ranks here</dt>
          <dd>
            <ul className="review-list">
              {item.priority.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          </dd>
        </div>
        <div>
          <dt>Risk reasons</dt>
          <dd>
            <ul className="review-list">
              {item.risk.reasons.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          </dd>
        </div>
        <div>
          <dt>Plan</dt>
          <dd>
            {plan ? (
              <Link className="link" href={`/w/${item.workspaceId}/s/${plan.sessionId}?plan=${plan.planId}&v=${plan.version}`}>
                {plan.title}, version {plan.version}
              </Link>
            ) : (
              <span className="muted">No plan: this run didn't start from one</span>
            )}
          </dd>
        </div>
        <div>
          <dt>What the agent ran</dt>
          <dd>
            {run ? (
              <span className="row" style={{ flexWrap: "wrap" }}>
                <Link className="link" href={`/runs/${run.id}`}>
                  {blueprintLabel(run.blueprint, t)}
                </Link>
                <StatusPill status={run.status} stage={stage} held={held} />
                <span className="code muted">{run.model}</span>
                {run.startedAt && <span className="muted">{duration(run.startedAt, run.finishedAt)}</span>}
              </span>
            ) : (
              <span className="muted">The run was deleted</span>
            )}
          </dd>
        </div>
        {item.stack.total > 1 && (
          <div>
            <dt>
              <span className="row" style={{ gap: 6 }}>
                <Layers size={13} /> Stack
              </span>
            </dt>
            <dd>
              <ol className="review-list">
                {siblings.map((s) => (
                  <li key={s.id}>
                    {s.id === item.id ? <strong>{s.title}</strong> : s.title}
                    <span className="muted">
                      , {STATUS_TEXT[s.status].label.toLowerCase()}
                      {s.conflicting ? `, conflicts with ${s.base}` : ""}
                    </span>
                  </li>
                ))}
                {siblings.length < item.stack.total && <li className="muted">{item.stack.total - siblings.length} more not opened yet</li>}
              </ol>
            </dd>
          </div>
        )}
      </dl>

      <section aria-labelledby="ai-review-title" className="stack" style={{ gap: 8 }}>
        <h3 id="ai-review-title" className="card-title">
          AI review{" "}
          {aiOutcome(item) && (
            <span className="muted" style={{ fontWeight: 400, marginLeft: 4 }}>
              {aiOutcome(item)}
            </span>
          )}
        </h3>
        {item.aiFixRound && <p className="muted">{fixRoundLine(item.aiFixRound, !!run && isLive(run.status))}</p>}
        {item.aiReview ? (
          <div className="prose ai-review">
            <ReactMarkdown>{item.aiReview}</ReactMarkdown>
          </div>
        ) : item.aiFindings !== null ? (
          <p className="muted">The AI review found no issues.</p>
        ) : (
          <p className="muted">The AI review hasn't been posted yet. It runs after CI passes.</p>
        )}
      </section>

      {!noReview && (
        <ActionForm action={assignReview.bind(null, item.id)} success="Reviewer changed" keepValues className="row" style={{ flexWrap: "wrap" }}>
          <label className="sr-only" htmlFor="reassign">
            Reassign to
          </label>
          <select id="reassign" name="userId" className="select" defaultValue={item.reviewer?.id ?? ""} required>
            <option value="" disabled>
              Choose a reviewer
            </option>
            {people
              .filter((p) => p.id !== item.author?.id)
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
          </select>
          <SubmitButton className="btn btn-md">Reassign</SubmitButton>
        </ActionForm>
      )}
    </aside>
  );
}

/** Your GitHub username for CODEOWNERS matching, and "Away until". */
async function ReviewSettings({ githubLogin, awayUntil, noReview }: { githubLogin: string; awayUntil: Date | null; noReview: string | null }) {
  if (noReview) return null;
  // The username is the default host's, as before (gustwork#212).
  const t = await hostTerms();
  const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return (
    <details className="review-settings">
      <summary>Review settings</summary>
      <ActionForm action={saveReviewSettings} success="Review settings saved" keepValues inlineError className="stack" style={{ gap: 12, marginTop: 12, maxWidth: 420 }}>
        <label className="field">
          Your {t.name} username
          <input className="input" name="githubLogin" defaultValue={githubLogin} placeholder="octocat" autoComplete="off" />
          <span className="hint">
            {t.abbrs} touching code that CODEOWNERS gives to @{githubLogin || "you"} are routed to you.</span>
        </label>
        <label className="field">
          Away until
          <input className="input" type="date" name="awayUntil" defaultValue={awayUntil ? iso(awayUntil) : ""} />
          <span className="hint">While you're away, new reviews go to someone else and the ones waiting on you are re-routed. Leave empty when you're here.</span>
        </label>
        <div>
          <SubmitButton className="btn btn-md" pendingLabel="Saving…">
            Save review settings
          </SubmitButton>
        </div>
      </ActionForm>
    </details>
  );
}
