import Link from "next/link";
import { notFound } from "next/navigation";
import { startSession } from "@/app/actions";
import { ActionForm, SubmitButton } from "@/components/forms";
import { ModelSelect } from "@/components/ModelSelect";
import { NoAccess } from "@/components/NoAccess";
import { PageHeader } from "@/components/PageHeader";
import { Unavailable } from "@/components/Unavailable";
import { workspaceForPage } from "@/lib/access";
import { ruleInputs } from "@/lib/approvals";
import { currentUser, denial } from "@/lib/auth";
import { hostTerms, notConnected } from "@/lib/code-host";
import { budgetBlock, modelOptions } from "@/lib/policy";

export const metadata = { title: "New session" };

export default async function NewSessionPage({ params }: { params: Promise<{ workspaceId: string }> }) {
  const blocked = await denial("view_workspaces");
  if (blocked) return <NoAccess reason={blocked} />;
  const { workspaceId } = await params;
  const found = await workspaceForPage(workspaceId);
  if (!found) notFound();
  if (found.denied) return <NoAccess reason={found.denied} />;
  const { ws } = found;
  const me = await currentUser();
  const [{ options: models, restricted }, noPermission, noPlans, noHandoff, unconnected, noConnect, paused, { rule }] = await Promise.all([
    modelOptions(me, ws),
    denial("start_sessions"),
    denial("write_plans"),
    denial("hand_off"),
    notConnected(ws),
    denial("manage_github"),
    budgetBlock(ws, me.id),
    ruleInputs(ws),
  ]);
  // Without its code host no run can start, so startSessionFor refuses too (gustwork#340).
  const noHost = unconnected && (
    <>
      {unconnected}
      {!noConnect && (
        <>
          {" "}
          <Link href="/admin/setup#github" className="link">
            Connect {(await hostTerms(ws)).name}
          </Link>
        </>
      )}
    </>
  );
  const noSessions = noPermission ?? noHost ?? paused;
  // What "Make this change" does here (gustwork#195): the same decision startSessionFor makes.
  const shortPath = rule.required > 0
    ? `Make this change: plans here need ${rule.required === 1 ? "1 approval" : `${rule.required} approvals`}, so it stops at a short plan for review.`
    : noHandoff
      ? "Make this change: you can't hand off plans, so it stops at a short plan for someone who can."
      : "Make this change: a short plan, then one pull request straight away, without review of the plan.";
  const hints = [noPlans && !noSessions ? "no-plans" : null, noPlans ? null : "short-path"].filter(Boolean).join(" ") || undefined;

  return (
    <div className="page page-form">
      <PageHeader kicker={<Link href={`/w/${ws.id}`}>{ws.name}</Link>} title="New session" description="Ask how something works, describe a change and get a plan your team can review before any code is written, or hand a small change straight to an agent." />
      <ActionForm action={startSession.bind(null, ws.id)} inlineError className="stack">
        <label className="field">
          What do you want to know or change?
          <textarea name="question" required rows={6} className="textarea" autoFocus placeholder={`Add SEPA payouts to the bill payment product, as a stack of small ${(await hostTerms(ws)).changes}.`} />
        </label>
        <div className="form-grid">
          <label className="field">
            Type
            <select name="mode" defaultValue={noPlans ? "research" : "plan"} className="select" aria-describedby={hints}>
              <option value="plan" disabled={!!noPlans}>
                Write a plan
              </option>
              <option value="change" disabled={!!noPlans}>
                Make this change
              </option>
              <option value="research">Ask a question</option>
            </select>
            {noPlans && !noSessions && (
              <span id="no-plans" className="hint">
                {noPlans}
              </span>
            )}
            {!noPlans && (
              <span id="short-path" className="hint">
                {shortPath}
              </span>
            )}
          </label>
          <div className="field">
            <span>Model</span>
            <ModelSelect options={models} restricted={restricted} />
          </div>
        </div>
        <div className="form-actions">
          {noSessions ? (
            <Unavailable reason={noSessions} className="btn btn-primary btn-md" inline>
              Start session
            </Unavailable>
          ) : (
            <SubmitButton pendingLabel="Starting…" disabled={models.length === 0}>
              Start session
            </SubmitButton>
          )}
          <Link href={`/w/${ws.id}`} className="btn btn-md">
            Cancel
          </Link>
        </div>
      </ActionForm>
    </div>
  );
}
