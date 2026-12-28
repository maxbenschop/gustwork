/**
 * The comment Gustwork posts back on the issue a session was started from
 * (docs/issue-trackers.md). It holds only text Gustwork writes itself plus
 * links: agent output (errors, questions, plan text) can carry injected
 * content and stays in Gustwork, behind its permissions.
 */

export interface IssueReportInput {
  blueprint: string;
  status: "succeeded" | "failed" | "needs_human";
  /** The agent paused to ask something. */
  question?: boolean;
  prs: { number: number; url: string }[];
  /** Title of the plan this run wrote, if it wrote one. */
  planTitle?: string;
  /**
   * With `planTitle`, for a plan asked for with `/gustwork fix`: it was handed off at once, or the
   * reason it stays a plan (Gustwork's own words: the approval rule, never agent output).
   */
  shortPath?: { handedOff: true } | { note: string };
  /** Gustwork's own pages, when Gustwork's address is configured. */
  sessionUrl?: string;
  runUrl?: string;
}

/** Plan titles come from the agent: no mentions, links, markup or line breaks on GitHub. */
export function plainText(s: string, max = 120): string {
  const flat = s.replace(/\s+/g, " ").trim();
  const cut = flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
  return cut.replace(/[\\`*_[\]<>#|~!]/g, (c) => `\\${c}`).replace(/@/g, "@​").replace(/:\/\//g, ":​//");
}

const link = (text: string, url?: string) => (url ? `[${text}](${url})` : text);

/** Null when there is nothing worth telling the issue about. */
export function issueReport(r: IssueReportInput): string | null {
  // Questions in the session stay in Gustwork.
  if (r.blueprint === "research") return null;
  const where = r.sessionUrl ? `in ${link("Gustwork", r.sessionUrl)}` : "in Gustwork";

  if (r.status === "needs_human") {
    const why = r.question ? "The agent has a question" : "The run needs a human";
    const prs = r.prs.length ? ` It got as far as ${r.prs.map((p) => `#${p.number}`).join(", ")}.` : "";
    return `${why}: answer or take over ${where}${r.runUrl ? ` (${link("run", r.runUrl)})` : ""}.${prs}`;
  }
  if (r.status === "failed") {
    return `Gustwork's ${r.blueprint} run failed. Details ${where}${r.runUrl ? ` (${link("run", r.runUrl)})` : ""}.`;
  }
  if (r.planTitle !== undefined) {
    const title = plainText(r.planTitle) || "Untitled plan";
    if (r.shortPath && "handedOff" in r.shortPath) {
      return `Gustwork wrote a short plan for this issue, **${link(title, r.sessionUrl)}**, and handed it off to an agent as one pull request: plans in this workspace need no approval. The pull request will follow here.`;
    }
    return [
      `Gustwork wrote a plan for this issue: **${link(title, r.sessionUrl)}**.`,
      "",
      ...(r.shortPath ? [r.shortPath.note, ""] : []),
      `Review it and comment on it ${where}, then hand it off there or comment \`/gustwork implement\` here.`,
    ].join("\n");
  }
  if (r.prs.length) {
    const lines = r.prs.map((p) => `- ${p.url || `#${p.number}`}`);
    const what = r.blueprint === "fix-flaky-test" ? "a fix for the flaky test" : "the plan";
    return [`Gustwork implemented ${what} in ${r.prs.length === 1 ? "a draft pull request" : `${r.prs.length} stacked draft pull requests`}:`, "", ...lines].join("\n");
  }
  return null;
}
