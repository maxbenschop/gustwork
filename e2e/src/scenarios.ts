/**
 * Every scenario the suite runs, in report order. The report lists one that produced no result
 * as "did not run", so a scenario can't drop out of the nightly without anyone seeing it.
 * `id` is the spec's file name in tests/.
 */
export const SCENARIOS = [
  { id: "00-setup", title: "Fresh install: setup, GitHub, model, repository, teammate" },
  { id: "10-plan-to-pr", title: "Research, plan, comment, revise, approve, hand off, one pull request, human merge" },
  { id: "20-pr-stack", title: "Plan handed off as a stack of pull requests" },
  { id: "30-question", title: "Agent asks a question and continues on the same branch" },
  { id: "40-ci-fix", title: "CI fails once and the agent fixes it" },
  { id: "50-cancel", title: "Cancel a run while the agent is working" },
  { id: "60-take-over", title: "Take over the sandbox and hand back" },
  { id: "70-github-issue", title: "Started from a GitHub issue" },
  { id: "80-slack", title: "Started from Slack (mocked)" },
] as const;
