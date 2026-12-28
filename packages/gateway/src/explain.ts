import type { CallRecord } from "./gateway";

/** The endpoints an agent can't do without. Listing models or counting tokens can fail and stop nothing. */
const MODEL_CALLS = new Set(["/v1/messages", "/responses", "/chat/completions"]);

/**
 * What providers call an empty account, whatever status they send with it. A rate limit is not that,
 * even when its message links to a billing page.
 * https://developers.openai.com/api/docs/guides/error-codes, https://platform.claude.com/docs/en/api/errors
 */
export const NO_CREDIT = /insufficient[_ ](quota|credits?|balance|funds)|credit[_ ]balance|exceeded your current quota|(spend|usage)_limit_exceeded|billing_error|quota exceeded\. check your plan/i;

/**
 * A run's latest model call, for as long as it stands as a failure: usually why an agent gives up
 * (gustwork#406). The agent's own words aren't enough: Codex reports every 429 as "too many requests",
 * so only the gateway knows whether the account is out of credit or calling too fast.
 */
export class LatestFailure {
  private failed?: Pick<CallRecord, "model" | "path" | "status" | "attempt"> & { provider: string; error: string };

  /** Takes in one recorded call; `provider` is its name under Admin → Models. */
  saw(call: CallRecord, provider: string) {
    // A client that hangs up was stopped, or stopped listening: that says nothing about the provider.
    if (!MODEL_CALLS.has(call.path) || call.error?.startsWith("client disconnected")) return;
    const { model, path, status, attempt, error = "" } = call;
    this.failed = status === 0 || status >= 300 ? { model, path, status, attempt, provider, error } : undefined;
  }

  /** What went wrong and what to do about it, in a line, or undefined when the latest call worked. `said` is what the agent printed. */
  explain(said: string): string | undefined {
    if (!this.failed) return undefined;
    const { model, path, status, attempt, provider, error } = this.failed;
    if (attempt === 0) return `Gustwork refused the agent's last model call: ${error}.`;
    if (status === 402 || NO_CREDIT.test(`${error}\n${said}`)) return `${provider} says this account has no credit or quota left. Add credit or raise the limit there, then start the run again.`;
    if (status === 0) {
      return error.startsWith("no credentials")
        ? `Gustwork has ${sentence(error)} Check how it signs in under Admin → Models.`
        : `Gustwork ${sentence(error)} Check its base URL under Admin → Models, and that the worker can reach it.`;
    }
    if (status < 400) return `${provider} redirects to another address (HTTP ${status}), which Gustwork doesn't follow. Use that address as the base URL under Admin → Models.`;
    if (status === 401) return `${provider} refused the key or credentials Gustwork uses for it (HTTP 401). Check them under Admin → Models, then start the run again.`;
    if (status === 403) return `${provider} doesn't let the key Gustwork uses call ${model} (HTTP 403). Give the key access there, or pick another model.`;
    if (status === 404) {
      const codex = path === "/responses" ? " Codex also needs a server with OpenAI's Responses API." : "";
      return `${provider} has no ${model} at the address Gustwork uses (HTTP 404). Check the model's name and the base URL or location under Admin → Models.${codex}`;
    }
    const fallback = "or add a fallback model under Admin → Models → Routing.";
    if (status === 429) return `${provider} is limiting how much this account may use ${model} (HTTP 429). Start the run again in a few minutes, ${fallback}`;
    if (status === 408 || status >= 500) return `${provider} couldn't answer (HTTP ${status}). Start the run again later, ${fallback}`;
    return `${provider} refused the agent's request to ${model} (HTTP ${status}).`;
  }
}

/** The gateway's own words, cut to a line that ends in a full stop. */
const sentence = (s: string) => `${s.replace(/\s+/g, " ").trim().slice(0, 300).replace(/[.\s]+$/, "")}.`;
