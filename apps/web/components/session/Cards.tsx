import { ChevronRight, GitPullRequestClosed } from "lucide-react";
import Link from "next/link";
import type { CodeHostKind } from "@gustwork/core";
import type { AfterCloseChoice } from "@/app/actions";
import { hostTerms } from "@/lib/code-host";
import { AfterCloseChoices, afterCloseLabel } from "../stack/Stack";

export function PlanCard(props: { href: string; title: string; version: number; added?: number; removed?: number; active: boolean; compare?: boolean }) {
  return (
    <Link href={props.href} className={`plan-card${props.active ? " active" : ""}`} scroll={false}>
      <div className="grow">
        <div className="plan-card-kicker">
          {props.version === 1 ? "Created plan" : `Updated plan to version ${props.version}`}
          {props.added ? <span className="diff-add">+{props.added}</span> : null}
          {props.removed ? <span className="diff-del">−{props.removed}</span> : null}
        </div>
        <div className="plan-card-title truncate">{props.title}</div>
        {props.compare && <div className="plan-card-sub">See what changed</div>}
      </div>
      <ChevronRight size={18} className="muted" />
    </Link>
  );
}

/**
 * "PR 2 was closed on GitHub without merging. Do the later steps still apply?", asked when a PR
 * of a stack is closed by hand under open ones. Answered with one of three choices, not text.
 */
export async function ClosedPrQuestion({
  question,
  runId,
  position,
  choice,
  answered,
  withdrawn,
  unavailable,
  host,
}: {
  /** The workspace's code host (gustwork#212). */
  host?: CodeHostKind;
  question: string;
  runId: string;
  position: number;
  choice?: AfterCloseChoice;
  answered: boolean;
  /** Not answered, but nothing is left to decide: the PRs above it closed or merged since. */
  withdrawn: boolean;
  unavailable: string | null;
}) {
  const t = await hostTerms(host);
  return (
    <div className="question-card">
      <div className="row" style={{ gap: 8 }}>
        <GitPullRequestClosed size={16} strokeWidth={2} />
        <strong>{answered || withdrawn ? "The agent asked" : `${t.abbr === "MR" ? "An" : "A"} ${t.abbr} of the stack was closed`}</strong>
      </div>
      <p className="prose" style={{ margin: 0 }}>
        {question}
      </p>
      {answered ? (
        <p className="faint">{choice ? `Answered: ${afterCloseLabel(choice, t)}.` : "Answered."}</p>
      ) : withdrawn ? (
        <p className="faint">No longer needed: the {t.abbrs} above it were closed or merged since.</p>
      ) : (
        <AfterCloseChoices runId={runId} position={position} denied={unavailable} host={host} />
      )}
    </div>
  );
}
