/**
 * References to secrets in an external store, used in place of a stored value (HALL-67):
 * `vault://`, `aws-sm://` and `gcp-sm://` (@gustwork/secrets). The reference is what Gustwork
 * stores, encrypted like any secret; the secret itself is read from its store when it is used,
 * by the web app and the worker alike, and kept in memory for a minute.
 *
 * References are read with the server's own identity, so they are an operator's decision:
 * GUSTWORK_EXTERNAL_SECRETS lists the prefixes a reference may start with, and with none listed a
 * reference is refused. Hosted never follows one: the identity there is ours, not the tenant's.
 */
import { allowedPrefixes, isSecretRef, secretRefProblem, secretResolver, SecretStoreError, systemDeps, type SecretResolver } from "@gustwork/secrets";

type Env = Record<string, string | undefined>;

export { isSecretRef, SecretStoreError };

/** The prefixes references may start with; empty when references are off. */
export function externalSecretPrefixes(env: Env = process.env): string[] {
  if (env.GUSTWORK_HOSTED === "1") return [];
  return allowedPrefixes(env.GUSTWORK_EXTERNAL_SECRETS);
}

let override: SecretResolver | null = null;
let fromEnv: { sig: string; resolver: SecretResolver } | null = null;

/** Replaces the resolver (tests); null goes back to the settings. */
export function setSecretResolver(resolver: SecretResolver | null): void {
  override = resolver;
  fromEnv = null;
}

function resolver(env: Env): SecretResolver {
  if (override) return override;
  const sig = `${env.GUSTWORK_HOSTED ?? ""}|${env.GUSTWORK_EXTERNAL_SECRETS ?? ""}`;
  if (fromEnv?.sig !== sig) fromEnv = { sig, resolver: secretResolver(systemDeps(env), { allowed: externalSecretPrefixes(env) }) };
  return fromEnv.resolver;
}

/** The secret behind a stored value: the value itself, or what its reference names in the external store. */
export async function resolveExternalSecret(stored: string, env: Env = process.env): Promise<string> {
  if (!isSecretRef(stored)) return stored;
  return resolver(env).resolve(stored);
}

/**
 * For a value someone is about to save: null when it is an ordinary secret, or a reference that
 * is allowed and can be read right now; otherwise what is wrong, in words for the form.
 */
export async function secretInputProblem(value: string, env: Env = process.env): Promise<string | null> {
  if (!isSecretRef(value)) return null;
  if (env.GUSTWORK_HOSTED === "1") return "References to an external secret store are not available on hosted Gustwork. Enter the secret itself.";
  const problem = secretRefProblem(value, externalSecretPrefixes(env));
  if (problem) return problem;
  try {
    await resolver(env).resolve(value);
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** A Slack incoming webhook: the only place a budget alert may be posted to. */
export const SLACK_WEBHOOK = /^https:\/\/hooks\.slack\.com\/[\w/-]+$/;

/**
 * For a budget's Slack webhook someone is about to save: null when it is a Slack webhook URL, or
 * a reference whose secret is one right now; otherwise what is wrong. Never repeats the value: a
 * reference may name another secret by mistake.
 */
export async function slackWebhookProblem(value: string, env: Env = process.env): Promise<string | null> {
  if (!isSecretRef(value)) return SLACK_WEBHOOK.test(value) ? null : "The Slack webhook must start with https://hooks.slack.com/";
  const problem = await secretInputProblem(value, env);
  if (problem) return problem;
  return SLACK_WEBHOOK.test(await resolveExternalSecret(value, env)) ? null : "The secret this reference names is not a Slack webhook (https://hooks.slack.com/…). Check the path and the field after #.";
}
