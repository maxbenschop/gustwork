import { READINESS_LEVEL_HINT, READINESS_LEVEL_LABEL, type GateStatus, type ReadinessLevel } from "@gustwork/core";
import { RefreshCw, TriangleAlert } from "lucide-react";
import Link from "next/link";
import { refreshReadiness, startReadinessFix } from "@/app/actions";
import { hostTerms } from "@/lib/code-host";
import type { ModelOption } from "@/lib/models";
import type { StoredReadiness } from "@/lib/readiness";
import { ActionForm, SubmitButton } from "./forms";
import { Badge } from "./StatusPill";
import { Time } from "./Time";
import { Unavailable } from "./Unavailable";

const LEVEL_TONE: Record<ReadinessLevel, "ok" | "warn" | "bad"> = { ready: "ok", supervised: "warn", not_ready: "bad" };
const STATUS: Record<GateStatus, { label: string; tone: "ok" | "warn" | "bad" | "neutral" }> = {
  good: { label: "Good", tone: "ok" },
  needs_work: { label: "Needs work", tone: "warn" },
  missing: { label: "Missing", tone: "bad" },
  unknown: { label: "No data", tone: "neutral" },
};

export function ReadinessBadge({ level }: { level: ReadinessLevel }) {
  return <Badge tone={LEVEL_TONE[level]}>{READINESS_LEVEL_LABEL[level]}</Badge>;
}

/** The workspace's Readiness tab: every gate with its number, why it matters, and what to do. */
export function ReadinessPanel(props: {
  workspaceId: string;
  stored: StoredReadiness | null;
  models: ModelOption[];
  noRefresh: string | null;
  noFix: string | null;
}) {
  const { stored } = props;
  const refresh = props.noRefresh ? (
    <Unavailable reason={props.noRefresh} className="btn btn-md">
      <RefreshCw size={14} /> Refresh
    </Unavailable>
  ) : (
    <ActionForm action={refreshReadiness.bind(null, props.workspaceId)} success="Checking the repository. The report updates in about a minute.">
      <SubmitButton className="btn btn-md" pendingLabel="Refreshing…">
        <RefreshCw size={14} /> Refresh
      </SubmitButton>
    </ActionForm>
  );
  if (!stored) {
    return (
      <div className="empty">
        <strong>No readiness report yet</strong>
        <p>Gustwork checks this repository&apos;s gates (local checks, types and lint, CI speed and flakiness, coverage, rules files) every day. Refresh to check now; it takes a minute.</p>
        {refresh}
      </div>
    );
  }
  const { report } = stored;
  return (
    <>
      <div className="row" style={{ justifyContent: "space-between", alignItems: "flex-start", gap: 16, marginBottom: 12 }}>
        <div>
          <div className="row" style={{ gap: 8 }}>
            <strong>Readiness</strong>
            <ReadinessBadge level={report.level} />
          </div>
          <p className="muted" style={{ marginTop: 4 }}>
            {READINESS_LEVEL_HINT[report.level]} Checked <Time date={stored.createdAt} />.{" "}
            <a className="link" href="https://github.com/maxbenschop/gustwork/blob/main/docs/readiness.md" target="_blank" rel="noreferrer">
              Why each gate matters
            </a>
          </p>
        </div>
        {refresh}
      </div>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Gate</th>
              <th>Status</th>
              <th>Measured</th>
              <th>Next step</th>
            </tr>
          </thead>
          <tbody>
            {report.gates.map((g) => (
              <tr key={g.id}>
                <td className="strong" style={{ paddingTop: 8 }}>
                  {g.label}
                  <div className="dim" style={{ fontWeight: 400, fontSize: 12.5, whiteSpace: "normal", maxWidth: 280, paddingBottom: 8 }}>
                    {g.why}
                  </div>
                </td>
                <td>
                  <Badge tone={STATUS[g.status].tone}>{STATUS[g.status].label}</Badge>
                </td>
                <td style={{ whiteSpace: "normal", maxWidth: 320 }}>{g.value}</td>
                <td>
                  {g.action?.kind === "agent" ? (
                    <FixForm workspaceId={props.workspaceId} fix={g.action.fix} label={g.action.label} models={props.models} unavailable={props.noFix} />
                  ) : g.action?.kind === "link" ? (
                    <a className="link" href={g.action.href} target="_blank" rel="noreferrer">
                      {g.action.label}
                    </a>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

async function FixForm(props: { workspaceId: string; fix: string; label: string; models: ModelOption[]; unavailable: string | null }) {
  const t = await hostTerms();
  if (props.unavailable) {
    return (
      <Unavailable reason={props.unavailable}>
        {props.label}
      </Unavailable>
    );
  }
  return (
    <ActionForm action={startReadinessFix.bind(null, props.workspaceId)} className="row" style={{ gap: 6 }}>
      <input type="hidden" name="fix" value={props.fix} />
      <select name="model" defaultValue={props.models[0]?.value} className="select" aria-label="Model" style={{ maxWidth: 160 }}>
        {props.models.map((m) => (
          <option key={m.value} value={m.value}>
            {m.label}
          </option>
        ))}
      </select>
      <SubmitButton className="btn" pendingLabel="Starting…" disabled={props.models.length === 0} title={`Starts an agent run that opens a ${t.change}`}>
        {props.label}
      </SubmitButton>
    </ActionForm>
  );
}

/** Shown before a workspace's first hand-off when its repo isn't ready, so the team knows what agent PRs need. */
export function ReadinessNotice({ workspaceId, level }: { workspaceId: string; level: ReadinessLevel }) {
  if (level === "ready") return null;
  return (
    <div className="banner" data-tone={level === "not_ready" ? "bad" : "warn"} role="status" style={{ margin: "0 0 12px" }}>
      <TriangleAlert size={18} />
      <div>
        <strong>This repository is {READINESS_LEVEL_LABEL[level].toLowerCase()} for agents</strong>
        {READINESS_LEVEL_HINT[level]}{" "}
        <Link href={`/w/${workspaceId}?tab=readiness`} className="link">
          See the readiness report
        </Link>
      </div>
    </div>
  );
}
