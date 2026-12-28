import {
  can,
  check,
  compareOutcomes,
  culpritHunk,
  describePromotion,
  formatRate,
  isCatch,
  outcomeOf,
  OUTCOME_LABEL,
  parseUnifiedDiff,
  smallSetWarning,
  signalAt,
  summarize,
  type Change,
  type Outcome,
} from "@gustwork/core";
import { evalCases, evalResults, evalRuns, evalSets, type EvalComment } from "@gustwork/db";
import { eq } from "drizzle-orm";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AutoRefresh } from "@/components/AutoRefresh";
import { FormDialog } from "@/components/Dialog";
import { NoAccess } from "@/components/NoAccess";
import { PageHeader } from "@/components/PageHeader";
import { Badge } from "@/components/StatusPill";
import { currentUser, denial } from "@/lib/auth";
import { db } from "@/lib/db";
import { evalCasesFor, isRunnable, reviewerVersionList } from "@/lib/reviewer-evals";
import { duration } from "@/lib/time";
import { labelComment, promoteReviewer } from "../../../reviewers/actions";
import { CASE_TYPE, EVAL_STATUS, OUTCOME_TONE, plural } from "../../labels";
import { ActionForm, SubmitButton } from "@/components/forms";
import { hostTerms } from "@/lib/code-host";

export const metadata = { title: "Eval results" };

const UUID = /^[0-9a-f-]{36}$/i;
const FILTERS = ["all", "regressions", "improvements", "missed", "label"] as const;
type Filter = (typeof FILTERS)[number];
const MARK = { add: "+", del: "-", ctx: " " } as const;

export default async function EvalRunPage({ params, searchParams }: { params: Promise<{ runId: string }>; searchParams: Promise<{ filter?: string; case?: string }> }) {
  const ht = await hostTerms();
  const [{ runId }, query, me] = await Promise.all([params, searchParams, currentUser()]);
  if (!can(me, "view_workspaces")) return <NoAccess reason={check(me, "view_workspaces").reason} />;
  if (!UUID.test(runId)) notFound();
  const [run] = await db.select().from(evalRuns).where(eq(evalRuns.id, runId));
  if (!run) notFound();
  const [[set], { cases, hidden }, results, liveVersions, readOnly] = await Promise.all([
    db.select().from(evalSets).where(eq(evalSets.id, run.evalSetId)),
    evalCasesFor(run.evalSetId),
    db.select().from(evalResults).where(eq(evalResults.evalRunId, run.id)),
    reviewerVersionList(run.reviewer),
    denial("manage_reviewers"),
  ]);
  const active = run.status === "queued" || run.status === "running";
  const filter: Filter = FILTERS.find((f) => f === query.filter) ?? "all";
  const versions = run.versions;
  const baseline = versions[0]!;
  const resultOf = (caseId: string, key: string) => results.find((r) => r.evalCaseId === caseId && r.versionKey === key);

  // PRs this run touched, plus the ones it is still going to replay.
  const inRun = (caseId: string, runnable: boolean) => results.some((r) => r.evalCaseId === caseId) || (active && runnable);
  const rows = cases
    .filter((c) => inRun(c.id, isRunnable(c)))
    .map((c) => {
      const outcomes = versions.map((v) => outcomeOf(c.type, resultOf(c.id, v.key)));
      const changes: Change[] = outcomes.map((o) => compareOutcomes(outcomes[0]!, o));
      return { kase: c, outcomes, changes };
    });
  const matches: Record<Filter, (r: (typeof rows)[number]) => boolean> = {
    all: () => true,
    regressions: (r) => r.changes.includes("regression"),
    improvements: (r) => r.changes.includes("improvement"),
    missed: (r) => r.kase.type === "incident" && r.outcomes.every((o) => o === "missed"),
    label: (r) => r.outcomes.includes("needs_label"),
  };
  const chips: { key: Filter; label: string }[] = [
    { key: "all", label: "All" },
    ...(versions.length > 1 ? ([{ key: "regressions", label: "Regressions" }, { key: "improvements", label: "Improvements" }] as const) : []),
    { key: "missed", label: versions.length > 1 ? "Missed by all" : "Missed" },
    { key: "label", label: "Needs label" },
  ];
  const shown = rows.filter(matches[filter]);
  // The figures are the whole eval's; PRs from workspaces this person can't open count in them and are never listed (gustwork#412).
  const outside = hidden.filter((c) => inRun(c.id, c.runnable));
  const scored = [...rows.map((r) => ({ id: r.kase.id, type: r.kase.type })), ...outside];
  const summaries = versions.map((v) => summarize(scored.map((c) => ({ type: c.type, result: resultOf(c.id, v.key) }))));
  const signals = versions.map((v) => signalAt(scored.map((c) => ({ type: c.type, result: resultOf(c.id, v.key) }))));
  const href = (f: Filter, caseId?: string) => `/admin/evals/runs/${run.id}?filter=${f}${caseId ? `&case=${caseId}#pr` : ""}`;
  const warning = smallSetWarning(summaries[0]!.incidents);

  // The version real reviews use now: what a promotion would replace.
  const liveKey = liveVersions?.find((v) => v.live)?.key;
  const liveIndex = versions.findIndex((v) => v.key === liveKey);
  const against = liveIndex >= 0 ? liveIndex : 0;
  const promotable = run.status === "finished" ? versions.map((v, i) => ({ v, i })).filter(({ v }) => v.key !== liveKey && liveVersions?.some((l) => l.key === v.key)) : [];

  const open = rows.find((r) => r.kase.id === query.case);
  const [openCase] = open ? await db.select({ diff: evalCases.diff }).from(evalCases).where(eq(evalCases.id, open.kase.id)) : [];
  const hunk = open?.kase.culprit && openCase?.diff ? culpritHunk(parseUnifiedDiff(openCase.diff), open.kase.culprit) : [];

  return (
    <div className="page">
      <AutoRefresh active={active} />
      <PageHeader
        kicker={<Link href={`/admin/reviewers/${run.reviewer}?tab=evals`}>{run.reviewer} evals</Link>}
        title={
          <span className="row" style={{ gap: 12, flexWrap: "wrap" }}>
            {versions.map((v) => v.label).join(" vs ")}
            <Badge tone={EVAL_STATUS[run.status].tone}>{EVAL_STATUS[run.status].label}</Badge>
          </span>
        }
        description={
          <>
            On <Link href={`/admin/evals/${run.evalSetId}`} className="link">{set?.name ?? "a deleted set"}</Link> with <span className="code">{run.model}</span>
            {run.startedAt && `, ${run.finishedAt ? "took" : "running for"} ${duration(run.startedAt, run.finishedAt)}`}.
            {versions.length > 1 && ` ${baseline.label} is the baseline.`}
          </>
        }
        actions={
          readOnly
            ? promotable.length > 0 && <span className="muted">Ask a workspace admin to promote reviewers.</span>
            : promotable.map(({ v, i }) => (
                <FormDialog
                  key={v.key}
                  trigger={`Promote ${v.label}`}
                  triggerClassName={i === versions.length - 1 ? "btn btn-md btn-primary" : "btn btn-md"}
                  title={`Promote ${v.label} of ${run.reviewer}?`}
                  description={`Compared with ${versions[against]!.label} on this eval set, ${describePromotion(v.label, summaries[against]!, summaries[i]!)} Real reviews use ${v.label} from the next run.`}
                  submitLabel={`Promote ${v.label}`}
                  pendingLabel="Promoting…"
                  successMessage={`${v.label} of ${run.reviewer} is now live`}
                  action={promoteReviewer.bind(null, run.reviewer, v.key)}
                >
                  {null}
                </FormDialog>
              ))
        }
      />

      {active && (
        <p className="banner" data-tone="info">
          {run.status === "queued" ? "Waiting for a worker to pick this up." : `Replaying ${run.done} of ${run.total} reviews.`} You can leave this page; results stay here.
          {/* Announced every 10 reviews, not on every refresh. */}
          <span className="sr-only" role="status">
            {run.status === "running" ? `${Math.floor(run.done / 10) * 10} of ${run.total} reviews replayed` : ""}
          </span>
        </p>
      )}
      {run.status === "failed" && (
        <div className="banner" data-tone="bad">
          <div>
            <strong>This eval stopped before it finished</strong>
            {run.error}
          </div>
        </div>
      )}
      {warning && <p className="warn-note" style={{ marginBottom: 12 }}>{warning}</p>}

      <div className="table-wrap">
        <table className="table matrix">
          <caption className="sr-only">Key figures by version</caption>
          <thead>
            <tr>
              <th scope="col">Version</th>
              <th scope="col">Caught</th>
              <th scope="col">Missed</th>
              <th scope="col">False positives</th>
              <th scope="col">Needs label</th>
              <th scope="col">Errors</th>
            </tr>
          </thead>
          <tbody>
            {versions.map((v, i) => {
              const s = summaries[i]!;
              return (
                <tr key={v.key}>
                  <th scope="row">
                    {v.label}
                    {v.key === liveKey ? " (live)" : ""}
                  </th>
                  <td className="strong">
                    {s.caught} of {s.incidents}
                  </td>
                  <td>{s.missed}</td>
                  <td>{formatRate(s.falsePositivesPerPr)}</td>
                  <td>{s.needsLabel}</td>
                  <td>{s.errors}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <section className="section">
        <h2 className="section-title">As line comments in a real review</h2>
        <p className="muted" style={{ marginBottom: 8 }}>
          With the default review settings, only blocking and should-fix comments become line comments; nits go in a collapsed part of the summary. This is what that keeps and what it hides.
        </p>
        <div className="table-wrap">
          <table className="table matrix">
            <caption className="sr-only">Signal as line comments, by version</caption>
            <thead>
              <tr>
                <th scope="col">Version</th>
                <th scope="col">Line comments</th>
                <th scope="col">Caught in a line comment</th>
                <th scope="col">False positives as line comments</th>
              </tr>
            </thead>
            <tbody>
              {versions.map((v, i) => {
                const s = signals[i]!;
                return (
                  <tr key={v.key}>
                    <th scope="row">
                      {v.label}
                      {v.key === liveKey ? " (live)" : ""}
                    </th>
                    <td>
                      {s.inline} of {s.comments} {s.comments === 1 ? "comment" : "comments"}
                    </td>
                    <td className="strong">
                      {s.caughtInline} of {s.caught} caught
                    </td>
                    <td>{formatRate(s.noiseInlinePerPr)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section className="section">
        <nav className="chips" aria-label={`Filter ${ht.changes}`}>
          {chips.map((c) => (
            <Link key={c.key} href={href(c.key)} className="chip" aria-current={c.key === filter ? "page" : undefined}>
              {c.label} <span className="count">{rows.filter(matches[c.key]).length}</span>
            </Link>
          ))}
        </nav>
        <div className="table-wrap">
          <table className="table">
            <caption className="sr-only">Outcome per {ht.change} and version</caption>
            <thead>
              <tr>
                <th scope="col">{ht.Change}</th>
                <th scope="col">Type</th>
                {versions.map((v) => (
                  <th key={v.key} scope="col">
                    {v.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => (
                <tr key={r.kase.id} aria-current={r.kase.id === query.case ? "true" : undefined}>
                  <th scope="row" className="wrap" style={{ fontWeight: 400 }}>
                    <Link href={href(filter, r.kase.id)} className="cell">
                      {ht.abbr} {r.kase.prNumber}
                    </Link>{" "}
                    <span className="muted">{r.kase.title}</span>
                  </th>
                  <td>
                    <Badge tone={CASE_TYPE[r.kase.type].tone}>{CASE_TYPE[r.kase.type].label}</Badge>
                  </td>
                  {r.outcomes.map((o, i) => (
                    <td key={versions[i]!.key}>
                      <OutcomeCell outcome={o} change={r.changes[i]!} />
                    </td>
                  ))}
                </tr>
              ))}
              {shown.length === 0 && (
                <tr>
                  <td colSpan={versions.length + 2} className="dim">
                    {rows.length > 0 ? `No ${ht.changes} match this filter.` : outside.length > 0 ? `None of its ${ht.changes} are from a workspace you can open.` : `No ${ht.changes} have been replayed yet.`}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {outside.length > 0 && (
          <p className="table-foot">
            {plural(outside.length, `${rows.length ? "more " : ""}${ht.abbr} is`, `${rows.length ? "more " : ""}${ht.abbrs} are`)} from workspaces you can&rsquo;t open. The figures above count {outside.length === 1 ? "it" : "them"}.
          </p>
        )}
      </section>

      {open && (
        <section className="section" id="pr" aria-label={`${ht.abbr} ${open.kase.prNumber}`}>
          <div className="section-head">
            <h2 className="section-sub">
              {ht.abbr} {open.kase.prNumber} {open.kase.title}
            </h2>
            <Link href={href(filter)} className="btn">
              Close
            </Link>
          </div>
          {open.kase.culprit && (
            <div className="stack" style={{ marginBottom: 16 }}>
              <p>
                <strong>Culprit:</strong> {open.kase.culprit.note}{" "}
                <span className="code muted">
                  {open.kase.culprit.path}:{open.kase.culprit.startLine}
                </span>
              </p>
              <div className="diff">
                <div className="diff-lines">
                  {hunk.map((l, i) => (
                    <div key={i} className="diff-line code" data-kind={l.kind} aria-selected={l.line >= open.kase.culprit!.startLine && l.line <= open.kase.culprit!.endLine}>
                      <span className="diff-num">{l.kind === "del" ? "" : l.line}</span>
                      <span className="diff-mark">{MARK[l.kind]}</span>
                      <span className="diff-text">{l.text || " "}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
          <div className="version-cols" style={{ gridTemplateColumns: `repeat(${versions.length}, minmax(0, 1fr))` }}>
            {versions.map((v, i) => {
              const result = resultOf(open.kase.id, v.key);
              return (
                <div key={v.key} className="stack" style={{ alignContent: "start" }}>
                  <h3 className="row">
                    <span className="card-title">{v.label}</span>
                    <OutcomeCell outcome={open.outcomes[i]!} change={open.changes[i]!} />
                  </h3>
                  {!result && <p className="muted">Not replayed yet.</p>}
                  {result?.status === "error" && <p className="warn-note">Couldn&rsquo;t review this {ht.change}: {result.error}</p>}
                  {result?.status === "ok" && result.comments.length === 0 && <p className="muted">No comments.</p>}
                  {result?.comments.map((c, ci) => (
                    <CommentCard key={ci} comment={c} incident={open.kase.type === "incident"} resultId={result.id} index={ci} readOnly={!!readOnly} />
                  ))}
                </div>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}

/** Always text first; the tone and the change note are extras. */
function OutcomeCell({ outcome, change }: { outcome: Outcome; change: Change }) {
  return (
    <span className="row" style={{ gap: 6 }}>
      <Badge tone={OUTCOME_TONE[outcome]}>{OUTCOME_LABEL[outcome]}</Badge>
      {change !== "same" && <span className={change === "regression" ? "diff-del" : "diff-add"}>{change === "regression" ? "Regression" : "Improvement"}</span>}
    </span>
  );
}

const LABELS = [
  { value: "catch", label: "Describes the culprit", incidentOnly: true },
  { value: "valid", label: "Valid", incidentLabel: "Valid, not the culprit" },
  { value: "noise", label: "Noise" },
] as const;

/** One reviewer comment, shown as plain text (never as HTML), with the judge's verdict and a person's label. */
function CommentCard({ comment: c, incident, resultId, index, readOnly }: { comment: EvalComment; incident: boolean; resultId: string; index: number; readOnly: boolean }) {
  const verdict = c.label
    ? `Labelled: ${LABELS.find((l) => l.value === c.label)?.label}`
    : !incident
      ? "Needs a label"
      : isCatch(c)
        ? "Judge: describes the culprit"
        : c.near
          ? "Judge: near the culprit, about something else"
          : "Not near the culprit";
  return (
    <div className="comment">
      <div className="row between" style={{ flexWrap: "wrap" }}>
        <span className="code muted">{c.path ? `${c.path}${c.line === null ? "" : `:${c.line}`}` : "No location"}</span>
        <span className="faint">{c.severity}</span>
      </div>
      {c.quote && <div className="comment-quote code">{c.quote}</div>}
      <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{c.body}</p>
      <div className="row between" style={{ flexWrap: "wrap" }}>
        <span className="muted">{verdict}</span>
        {!readOnly && (
          <span className="row" style={{ flexWrap: "wrap" }}>
            {LABELS.filter((l) => incident || !("incidentOnly" in l)).map((l) => (
              <ActionForm key={l.value} action={labelComment.bind(null, resultId, index, c.label === l.value ? "" : l.value)}>
                <SubmitButton className="btn" aria-pressed={c.label === l.value}>
                  {incident && "incidentLabel" in l ? l.incidentLabel : l.label}
                </SubmitButton>
              </ActionForm>
            ))}
          </span>
        )}
      </div>
    </div>
  );
}

