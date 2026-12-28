import { ACTIVE_STACK_STATES, codeHostTerms, describeStack, ipAllowListRefusal, type CodeHostKind, type CodeHostTerms, type StackState } from "@gustwork/core";
import type { stackItems } from "@gustwork/db";
import { ArrowRightLeft, ChevronRight, CircleAlert, CircleX, GitPullRequest, GitPullRequestClosed, ListPlus, Lock, MessageSquareReply, RefreshCw, RotateCcw } from "lucide-react";
import Link from "next/link";
import { acceptPlanChange, addressFeedback, chooseAfterClose, ignorePlanChange, retryStackStep, type AfterCloseChoice } from "@/app/actions";
import { ActionForm, SubmitButton } from "@/components/forms";
import { LoadingStatus, SkeletonList } from "@/components/Skeleton";
import { Time } from "@/components/Time";
import { Unavailable } from "@/components/Unavailable";
import { MarkReady, type ReadyState } from "@/components/reviews/MarkReady";
import { codeHost, hostTerms } from "@/lib/code-host";
import { STACK_STATE } from "@/lib/labels";
import { Badge } from "@/components/StatusPill";
import { StackBadge } from "./StackBadge";

export { StackBadge };

export type StackRow = typeof stackItems.$inferSelect;

const label = (s: StackState) => STACK_STATE[s].label;

/** The PR agents are working on now: the one to highlight and announce. */
const activeOf = (items: StackRow[]) => items.find((i) => ACTIVE_STACK_STATES.includes(i.state));

/** A step's branch is only on GitHub once the agent first pushes it, after implementing. */
const branchPushed = (i: StackRow) => !!i.prNumber || (i.state !== "waiting" && i.state !== "implementing");

/** An open PR the code host says conflicts with its base. A step that already stopped says why in its own banner. */
const conflicts = (i: StackRow) => i.conflicting && !!i.prNumber && !["merged", "skipped", "needs_you", "failed"].includes(i.state);

/** "2 of 6 merged". */
export function stackProgress(items: StackRow[]): string {
  return `${items.filter((i) => i.state === "merged").length} of ${items.length} merged`;
}

/** One segment per PR, colored by state. */
export function StackBar({ items, terms }: { items: StackRow[]; terms?: CodeHostTerms }) {
  return (
    <span className="stack-bar" role="img" aria-label={describeStack(items.map((i) => i.state), label, terms)}>
      {items.map((i) => (
        <span key={i.position} data-tone={STACK_STATE[i.state].tone} data-state={i.state} />
      ))}
    </span>
  );
}

/** GitHub refused to show the repository on the last try: links would lead to a 404. */
const unreachable = (items: StackRow[]) => items.some((i) => i.noAccessAt);

function PrTitle({ item, link }: { item: StackRow; link: boolean }) {
  return item.prUrl && link ? (
    <a href={item.prUrl} target="_blank" rel="noreferrer" className="cell">
      {item.title}
    </a>
  ) : (
    <span className="cell">{item.title}</span>
  );
}

/** Polite announcement of the active PR only, so a refresh doesn't read the whole table again. */
function Announce({ items }: { items: StackRow[] }) {
  const a = activeOf(items);
  return (
    <p className="sr-only" aria-live="polite">
      {a ? `Step ${a.position}: ${label(a.state)}${a.detail ? `, ${a.detail}` : ""}` : ""}
    </p>
  );
}

const CHOICES: { choice: AfterCloseChoice; label: (t: CodeHostTerms) => string; what: (pr: number, t: CodeHostTerms) => string }[] = [
  { choice: "drop", label: () => "Drop its changes", what: (pr, t) => `Restacks the ${t.abbrs} above onto the ${t.abbr} below ${t.abbr} ${pr}, without its commits. A conflict stops at that ${t.abbr}.` },
  { choice: "keep", label: () => "Keep its changes", what: (pr, t) => `Points the next ${t.abbr} at the ${t.abbr} below ${t.abbr} ${pr}, so that ${t.abbr} carries ${t.abbr} ${pr}'s changes from now on.` },
  { choice: "close", label: (t) => `Close the later ${t.abbrs}`, what: (pr, t) => `Closes every open ${t.abbr} above ${t.abbr} ${pr} on ${t.name} and leaves out the steps that never opened one.` },
];

/**
 * The three answers to "PR n was closed on GitHub without merging. Do the later steps still
 * apply?". `runId` is any run of the stack; the stack's newest run carries the answer out.
 */
export async function AfterCloseChoices({ runId, position, denied, host }: { runId: string; position: number; denied: string | null; host?: CodeHostKind }) {
  const t = await hostTerms(host);
  return (
    <div className="row stack-why-actions">
      {CHOICES.map((c, i) =>
        denied ? (
          <Unavailable key={c.choice} reason={denied} className={`btn btn-md${i === 0 ? " btn-primary" : ""}`}>
            {c.label(t)}
          </Unavailable>
        ) : (
          <ActionForm key={c.choice} action={chooseAfterClose.bind(null, runId, position, c.choice)}>
            <SubmitButton className={`btn btn-md${i === 0 ? " btn-primary" : ""}`} title={c.what(position, t)}>
              {c.label(t)}
            </SubmitButton>
          </ActionForm>
        ),
      )}
    </div>
  );
}

/** What was chosen, for an answered question. */
export const afterCloseLabel = (choice: AfterCloseChoice, t: CodeHostTerms = codeHostTerms()) => CHOICES.find((c) => c.choice === choice)!.label(t);

/**
 * "Gustwork's GitHub App can't reach acme/api": shown instead of PR links while GitHub refuses the repository.
 * `why` is what to do about it, when the refusal said (an IP allow list).
 */
async function NoAccess({ repo, since, host, why }: { repo?: string; since: Date | null; host?: CodeHostKind; why?: string }) {
  const t = await hostTerms(host);
  const gitlab = t.name === "GitLab";
  const bitbucket = t.name === "Bitbucket";
  const azure = t.name === "Azure DevOps";
  return (
    <div className="banner" data-tone="warn" role="status">
      <Lock size={18} />
      <div>
        <strong>
          Gustwork&apos;s {t.credential} can&apos;t reach {repo ?? "this repository"}
        </strong>
        <p className="stack-change-what">
          {why ??
            (gitlab
              ? "GitLab stopped showing it to Gustwork: the token lost access or ran out, or the project was deleted."
              : bitbucket
                ? "Bitbucket stopped showing it to Gustwork: the token lost access or ran out, or the repository was deleted."
                : azure
                  ? "Azure DevOps stopped showing it to Gustwork: its identity lost access or its credential ran out, or the repository was deleted."
                  : "GitHub stopped showing it to Gustwork: the App was uninstalled or lost access, or the repository was deleted.")}{" "}
          These {t.abbrs} stop updating
          {since && (
            <>
              ; showing their states from <Time date={since} />
            </>
          )}
          . Gustwork tries again every 30 minutes.
        </p>
      </div>
    </div>
  );
}

/** The newer run that took a stack over: after a merge (a restack), or a question, a retry or a plan change. */
export type Continuation = { runId: string; restack: boolean };

/** What the run page lets someone do to a finished stack that is still the branch's newest. */
/** Steps whose pull request is open and with its reviewers: feedback on it can go to the agent. */
const ADDRESSABLE: readonly StackState[] = ["in_review", "changes_requested", "approved"];

export type StackActions = { runId: string; denied: string | null };

/**
 * The stack's pull requests the code host still holds as drafts, by number, and why this person
 * can't mark them ready (no "Hand off to agents"), if they can't.
 */
export type StackDrafts = { prs: Map<number, ReadyState>; denied: string | null };

/**
 * The run page's stack: one row per PR with its state, checks, review and size.
 * `continuedIn` is the newer run that took this stack over: then these rows are
 * history, so nothing is highlighted or flagged and nothing can be retried.
 */
export async function StackTable({
  items,
  repo,
  continuedIn,
  actions,
  drafts,
  notice,
  host,
}: {
  /** The workspace's code host (gustwork#212); the install's default when absent. */
  host?: CodeHostKind;
  items: StackRow[];
  repo: string;
  continuedIn?: Continuation;
  actions?: StackActions;
  /** Left out on a stack a newer run took over: its rows are history. */
  drafts?: StackDrafts;
  /** Shown above the table, e.g. "Plan changed". */
  notice?: React.ReactNode;
}) {
  const active = continuedIn ? undefined : activeOf(items);
  const staleSince = items.some((i) => i.syncError) ? items.reduce<Date | null>((min, i) => (i.syncedAt && (!min || i.syncedAt < min) ? i.syncedAt : min), null) : undefined;
  const noAccess = unreachable(items);
  const allWaiting = items.every((i) => i.state === "waiting");
  const { terms: t, links } = await codeHost(host);
  return (
    <section aria-labelledby="stack-heading" className="stack-section">
      <h2 id="stack-heading" className="section-sub" style={{ marginBottom: 4 }}>
        Stack
      </h2>
      {!continuedIn && <Announce items={items} />}
      {continuedIn && (
        <div className="banner" data-tone="neutral" role="status">
          <ArrowRightLeft size={18} />
          <div>
            {continuedIn.restack ? "Restacked after a merge in a newer run" : "Continued in a newer run"}, which shows this stack&apos;s current state.{" "}
            <Link href={`/runs/${continuedIn.runId}`} className="link">
              Open the current run
            </Link>
          </div>
        </div>
      )}
      {!continuedIn && notice}
      {noAccess && !continuedIn && <NoAccess repo={repo} since={staleSince ?? null} host={host} why={items.map((i) => ipAllowListRefusal(i.syncError)).find(Boolean)} />}
      {staleSince !== undefined && !noAccess && !continuedIn && (
        <div className="banner" data-tone="warn" role="status">
          <RefreshCw size={18} />
          <div>
            Couldn&apos;t refresh {t.abbr} states from {t.name}.{" "}
            {staleSince ? (
              <>
                Showing states from <Time date={staleSince} />.
              </>
            ) : (
              "Showing the states the run left."
            )}
          </div>
        </div>
      )}
      <div className="table-wrap">
        <table className="table stack-table">
          <thead>
            <tr>
              <th scope="col" className="num">
                Step
              </th>
              <th scope="col">{t.Change}</th>
              <th scope="col">State</th>
              <th scope="col">Checks</th>
              <th scope="col">Review</th>
              <th scope="col" className="num">
                Lines
              </th>
              <th scope="col">Updated</th>
            </tr>
          </thead>
          <tbody>
            {items.map((item) => {
              const stuck = !continuedIn && (item.state === "needs_you" || item.state === "failed");
              const asking = !continuedIn && item.state === "skipped" && item.afterClose === "ask";
              const draft = !continuedIn && item.prNumber && item.state !== "merged" && item.state !== "skipped" ? drafts?.prs.get(item.prNumber) : undefined;
              return [
                <tr key={item.position} className={item === active ? "stack-active" : undefined} aria-current={item === active ? "step" : undefined}>
                  <td className="num">{item.position}</td>
                  <td className="stack-title">
                    <PrTitle item={item} link={!noAccess} />
                    <div className="stack-sub code">
                      {item.prNumber && (
                        <>
                          {t.sigil}
                          {item.prNumber}{" "}
                        </>
                      )}
                      {branchPushed(item) && !noAccess ? (
                        <a href={links.branch(repo, item.branch)} target="_blank" rel="noreferrer" className="stack-branch">
                          {item.branch}
                        </a>
                      ) : (
                        <span title={`Pushed to ${t.name} once this step is implemented`}>{item.branch}</span>
                      )}
                    </div>
                  </td>
                  <td>
                    <StackBadge state={item.state} />
                    {item.detail && !stuck && !asking && <div className="stack-sub">{item.detail}</div>}
                    {draft && (
                      <div className="stack-sub">
                        <span title={`${t.name} holds this ${t.abbr} as a draft: its reviewers aren't asked yet${t.abbr === "MR" ? ", and it can't merge" : ""}.`}>
                          <Badge tone="neutral">Draft</Badge>
                        </span>
                      </div>
                    )}
                    {conflicts(item) && !continuedIn && (
                      <div className="stack-sub">
                        <span title={`${t.name} reports conflicts with the branch this ${t.abbr} merges into. It can't merge until they are resolved.`}>
                          <Badge tone="warn">Conflicts</Badge>
                        </span>
                      </div>
                    )}
                  </td>
                  <td>
                    {item.ci === "unchecked" ? (
                      <span className="dim">Not checked by CI</span>
                    ) : item.checksTotal ? (
                      `${item.checksPassed} of ${item.checksTotal} passed${item.ci === "not_fixed" ? ", not fixed" : ""}`
                    ) : (
                      <span className="dim">—</span>
                    )}
                  </td>
                  <td>
                    {item.review ?? <span className="dim">—</span>}
                    {draft && drafts && !noAccess && (
                      <div className="stack-sub">
                        <MarkReady pr={draft} denied={drafts.denied} what={`Takes this ${t.change} out of draft on ${t.name}, so its reviewers are asked. The other steps stay drafts.`} />
                      </div>
                    )}
                    {actions && !continuedIn && !noAccess && item.prNumber && ADDRESSABLE.includes(item.state) && (
                      <div className="stack-sub">
                        {actions.denied ? (
                          <Unavailable reason={actions.denied} className="btn btn-md">
                            <MessageSquareReply size={14} strokeWidth={2.25} /> Address feedback
                          </Unavailable>
                        ) : (
                          <ActionForm action={addressFeedback.bind(null, actions.runId, item.position)}>
                            <SubmitButton
                              className="btn btn-md"
                              pendingLabel="Asking…"
                              title={`Asks the agent to work through the open review comments on this ${t.change}. It adds commits to the branch and replies to each comment.`}
                            >
                              <MessageSquareReply size={14} strokeWidth={2.25} /> Address feedback
                            </SubmitButton>
                          </ActionForm>
                        )}
                      </div>
                    )}
                  </td>
                  <td className="num">
                    {item.added !== null ? (
                      <>
                        <span className="diff-add">+{item.added}</span> <span className="diff-del">−{item.removed}</span>
                      </>
                    ) : (
                      <span className="dim">—</span>
                    )}
                  </td>
                  <td className="dim">{item.state !== "waiting" && <Time date={item.updatedAt} />}</td>
                </tr>,
                stuck && (
                  <tr key={`${item.position}-why`} className="stack-why">
                    <td />
                    <td colSpan={6}>
                      <div className="banner" data-tone={item.state === "failed" ? "bad" : "warn"} role="alert">
                        {item.state === "failed" ? <CircleX size={18} /> : <CircleAlert size={18} />}
                        <div>
                          <strong>{item.state === "failed" ? `Step ${item.position} failed` : `Step ${item.position} needs you`}</strong>
                          {item.detail && <pre>{item.detail}</pre>}
                          <div className="row stack-why-actions">
                            {actions &&
                              (actions.denied ? (
                                <Unavailable reason={actions.denied} className="btn btn-md">
                                  <RotateCcw size={14} strokeWidth={2.25} /> Retry step
                                </Unavailable>
                              ) : (
                                <ActionForm action={retryStackStep.bind(null, actions.runId, item.position)}>
                                  <SubmitButton className="btn btn-md" pendingLabel="Starting…" title={`Runs this step again on its branch, reusing its ${t.change}. Steps that are done stay as they are.`}>
                                    <RotateCcw size={14} strokeWidth={2.25} /> Retry step
                                  </SubmitButton>
                                </ActionForm>
                              ))}
                            {item.prUrl && !noAccess && (
                              <a href={item.prUrl} target="_blank" rel="noreferrer" className="btn btn-md">
                                <GitPullRequest size={14} strokeWidth={2.25} /> Open {t.change}
                              </a>
                            )}
                          </div>
                        </div>
                      </div>
                    </td>
                  </tr>
                ),
                asking && (
                  <tr key={`${item.position}-closed`} className="stack-why">
                    <td />
                    <td colSpan={6}>
                      <div className="banner" data-tone="info" role="status">
                        <GitPullRequestClosed size={18} />
                        <div>
                          <strong>
                            Step {item.position} was closed on {t.name} without merging
                          </strong>
                          <p className="stack-change-what">The {t.abbrs} above it are built on its commits. Do the later steps still apply?</p>
                          {actions && <AfterCloseChoices runId={actions.runId} position={item.position} denied={actions.denied} host={host} />}
                        </div>
                      </div>
                    </td>
                  </tr>
                ),
              ];
            })}
          </tbody>
        </table>
      </div>
      {allWaiting && <p className="table-foot">{t.abbrs} open one at a time as each step is implemented.</p>}
    </section>
  );
}

/**
 * The session's compact stack: a card under the hand-off message, updated in
 * place. `continuedIn` is set while a newer run on the branch (after an
 * answered question) hasn't reported the stack yet.
 */
/** Where a stack sits in a change across repositories (gustwork#213): its repository, and which one follows. */
export interface StackChange {
  repo: string;
  position: number;
  of: number;
  /** The repository whose steps start once this stack is in review, while they haven't. */
  next?: string;
}

export async function StackCard({ items, runId, continuedIn, notice, change, host }: { items: StackRow[]; runId: string; continuedIn?: string; notice?: React.ReactNode; change?: StackChange; host?: CodeHostKind }) {
  const t = await hostTerms(host);
  const active = continuedIn ? undefined : activeOf(items);
  const noAccess = unreachable(items);
  return (
    <details className="stack-card" open>
      <summary>
        <ChevronRight size={16} className="trail-chev" />
        <strong className="grow truncate">
          {change ? `${change.repo}: ` : ""}
          {t.abbr} stack, {items.length} {items.length === 1 ? t.abbr : t.abbrs}
        </strong>
        <span className="faint">{stackProgress(items)}</span>
        <StackBar items={items} terms={t} />
      </summary>
      {change && change.of > 1 && (
        <p className="stack-card-note">
          Repository {change.position} of {change.of} in this change.{change.next ? ` ${change.next} starts when ${items.length === 1 ? `this ${t.abbr} is` : `these ${t.abbrs} are`} in review.` : ""}
        </p>
      )}
      {!continuedIn && <Announce items={items} />}
      {continuedIn && <p className="stack-card-note">Continuing in a new run.</p>}
      {!continuedIn && notice}
      {!continuedIn && noAccess && (
        <p className="stack-card-note">
          <Lock size={12} /> Gustwork&apos;s {t.credential} can&apos;t reach this repository, so these {t.abbrs} stopped updating.
        </p>
      )}
      <ol className="stack-rows">
        {items.map((item) => (
          <li key={item.position} className={item === active ? "stack-active" : undefined} aria-current={item === active ? "step" : undefined}>
            <span className="faint stack-pos">{item.position}</span>
            <span className="grow truncate">
              {item.prUrl && !noAccess ? (
                <a href={item.prUrl} target="_blank" rel="noreferrer" className="link">
                  {item.title}
                </a>
              ) : (
                item.title
              )}
              {item.prNumber && <span className="faint"> {t.sigil}{item.prNumber}</span>}
              {item.detail && <span className="stack-sub"> {item.detail}</span>}
              {conflicts(item) && !continuedIn && <span className="stack-sub"> Conflicts with its base</span>}
            </span>
            <StackBadge state={item.state} />
          </li>
        ))}
      </ol>
      <Link href={`/runs/${continuedIn ?? runId}`} className="link stack-card-foot">
        View run
      </Link>
    </details>
  );
}

/** Placeholder rows while a stacked run starts, one per planned step, so nothing jumps when the real rows arrive. */
export async function StackSkeleton({ count, compact = false, host }: { count: number; compact?: boolean; host?: CodeHostKind }) {
  const t = await hostTerms(host);
  const rows = Math.max(1, Math.min(count, 12));
  if (compact) {
    return (
      <div className="stack-card" aria-busy="true">
        <LoadingStatus>Loading the {t.abbr} stack</LoadingStatus>
        <div style={{ padding: "0 14px" }}>
          <SkeletonList rows={rows} detail={false} dense />
        </div>
      </div>
    );
  }
  return (
    <section aria-labelledby="stack-heading" aria-busy="true" className="stack-section">
      <h2 id="stack-heading" className="section-sub" style={{ marginBottom: 4 }}>
        Stack
      </h2>
      <LoadingStatus>Loading the {t.abbr} stack</LoadingStatus>
      <SkeletonList rows={rows} dense />
    </section>
  );
}

/**
 * "Plan changed: 1 step added", when the plan gained steps after it was handed off.
 * Accept implements them on top of the stack; Ignore keeps the stack on its version.
 */
export async function PlanChange({
  runId,
  versionId,
  version,
  from,
  added,
  acceptDenied,
  ignoreDenied,
  compact = false,
  host,
}: {
  /** The workspace's code host (gustwork#212); the install's default when absent. */
  host?: CodeHostKind;

  runId: string;
  versionId: string;
  version: number;
  from: number;
  added: { number: number; title: string }[];
  /** Why this person can't accept: no permission, or the version isn't approved. */
  acceptDenied: string | null;
  /** Why this person can't ignore it: no permission to hand off. */
  ignoreDenied: string | null;
  compact?: boolean;
}) {
  const n = `${added.length} ${added.length === 1 ? "step" : "steps"}`;
  const t = await hostTerms(host);
  const which = added.map((a) => `${t.abbr} ${a.number}, “${a.title}”`).join("; ");
  return (
    <div className={`banner${compact ? " stack-card-banner" : ""}`} data-tone="info" role="status">
      <ListPlus size={18} />
      <div>
        <strong>Plan changed: {n} added</strong>
        <p className="stack-change-what">
          Version {version} adds {which}. Accept to build {added.length === 1 ? "it" : "them"} on top of this stack, or ignore to keep the stack on version {from}.
        </p>
        <div className="row stack-why-actions">
          {acceptDenied ? (
            <Unavailable reason={acceptDenied} className="btn btn-primary btn-md">
              Accept
            </Unavailable>
          ) : (
            <ActionForm action={acceptPlanChange.bind(null, runId, versionId)}>
              <SubmitButton pendingLabel="Starting…">Accept</SubmitButton>
            </ActionForm>
          )}
          {ignoreDenied ? (
            <Unavailable reason={ignoreDenied} className="btn btn-md">
              Ignore
            </Unavailable>
          ) : (
            <ActionForm action={ignorePlanChange.bind(null, runId, versionId)} success={`Kept the stack on version ${from}`}>
              <SubmitButton className="btn btn-md">Ignore</SubmitButton>
            </ActionForm>
          )}
        </div>
      </div>
    </div>
  );
}
