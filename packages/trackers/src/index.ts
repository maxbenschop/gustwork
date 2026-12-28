export * from "./linear";
export * from "./jira";
export * from "./adf";

import { JiraTracker, jiraConfig } from "./jira";
import { LinearTracker, linearConfig } from "./linear";

/** The Linear or Jira tracker configured in the environment, or null when it isn't connected. */
export function ticketTracker(kind: "linear" | "jira", env: Record<string, string | undefined> = process.env): LinearTracker | JiraTracker | null {
  if (kind === "linear") {
    const c = linearConfig(env);
    return c && new LinearTracker({ apiKey: c.apiKey });
  }
  const c = jiraConfig(env);
  return c && new JiraTracker(c);
}
