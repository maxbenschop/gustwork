import type { CodeHostTerms, Step } from "@gustwork/core";
import { hostTerms } from "@/lib/code-host";

const stepLabels = (t: CodeHostTerms): Record<Step["kind"], string> => ({
  provision: "Start sandbox",
  clone: "Check out code",
  docs: "Search docs",
  agent: "Agent",
  run: "Run command",
  checks: "Local checks",
  push: "Push branch",
  open_pr: `Open ${t.change}`,
  ci_loop: "Wait for CI",
  stack: `${t.abbr} stack`,
  restack: `Restack open ${t.abbrs}`,
  address: "Address review feedback",
  test_map: "Map tests to files",
  review: "Review",
});

function describe(s: Step, t: CodeHostTerms): string {
  const base = describeStep(s, t);
  const tools = "tools" in s && s.tools.length ? `tools: ${s.tools.map((t) => t.server).join(", ")}` : "";
  return base && tools ? `${base} (${tools})` : base || tools;
}

function describeStep(s: Step, t: CodeHostTerms): string {
  switch (s.kind) {
    case "agent":
      return s.prompt.startsWith("@") ? s.prompt.slice(1) : "inline prompt";
    case "run":
      return s.cmd;
    case "checks":
      return "autofix, checks and the affected tests from .gustwork/config.yml";
    case "test_map":
      return "tests.map from .gustwork/config.yml";
    case "ci_loop":
      return `up to ${s.maxRounds} rounds`;
    case "review":
      return s.reviewers.join(", ");
    case "stack":
      return `one ${t.abbr} per plan step, up to ${s.maxRounds} CI rounds each${s.reviewers.length ? `, reviewed by ${s.reviewers.join(", ")}` : ""}`;
    case "address":
      return `open review threads, new commits on top, up to ${s.maxRounds} CI rounds`;
    case "docs":
      return `up to ${s.limit} pages from connected docs`;
    case "clone":
      return s.createBranch ? "new branch" : "base branch";
    default:
      return "";
  }
}

/** A blueprint's steps, marking which call a model and which are fixed. */
export async function BlueprintSteps({ steps }: { steps: Step[] }) {
  const t = await hostTerms();
  const labels = stepLabels(t);
  return (
    <div className="table-wrap">
      <table className="table blueprint-steps">
        <thead>
          <tr>
            <th>Step</th>
            <th>Action</th>
            <th>Type</th>
            <th>Details</th>
          </tr>
        </thead>
        <tbody>
          {steps.map((s, i) => (
            <tr key={s.id}>
              <td className="dim">{i + 1}</td>
              <td style={{ fontWeight: 500 }}>{labels[s.kind]}</td>
              <td>{s.kind === "agent" || s.kind === "review" || s.kind === "stack" ? <span className="badge" data-tone="info">Model</span> : <span className="badge" data-tone="neutral">Fixed</span>}</td>
              <td className="code dim wrap">{describe(s, t)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
