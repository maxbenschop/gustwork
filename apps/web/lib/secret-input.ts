import { daysLeft, expiryDate } from "@gustwork/core";
import { isSecretRef, resolveExternalSecret, secretInputProblem, sealSecret } from "@gustwork/db";
import { db } from "@/lib/db";
import { UserError } from "@/lib/result";

/**
 * Encrypts a secret someone typed, for storage. A reference to an external secret store
 * (vault://, aws-sm://, gcp-sm://) is checked first: it must be allowed on this install and
 * readable right now, so a typo shows on the form instead of in a failed run.
 */
export async function sealInput(organizationId: string, value: string, field: string): Promise<string> {
  const problem = await secretInputProblem(value);
  if (problem) throw new UserError(problem, field);
  return sealSecret(db, organizationId, value);
}

/**
 * The secret to try out for a value someone typed but has not saved ("Test connection"): the
 * value itself, or what its reference names, under the same checks as saving it. Without this a
 * typed reference would be sent to the provider as if it were the key.
 */
export async function typedSecret(value: string, field: string): Promise<string> {
  if (!isSecretRef(value)) return value;
  const problem = await secretInputProblem(value);
  if (problem) throw new UserError(problem, field);
  return resolveExternalSecret(value.trim());
}

/**
 * The expiry date someone typed beside a code host credential (gustwork#209): a calendar date, or
 * null when left empty (unknown, or it never expires). A date already past is refused, since the
 * credential would not work.
 */
export function typedExpiry(value: FormDataEntryValue | null, field = "expiresAt"): string | null {
  let on: string | null;
  try {
    on = expiryDate(typeof value === "string" ? value : "");
  } catch (err) {
    throw new UserError(err instanceof Error ? err.message : String(err), field);
  }
  if (on && daysLeft(on) < 0) throw new UserError(`That credential expired on ${on}. Create a new one and paste it here.`, field);
  return on;
}
