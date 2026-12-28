import { ForbiddenError } from "@gustwork/core";
import { unstable_rethrow } from "next/navigation";

/**
 * What a server action tells the form that called it. Actions return this instead of throwing,
 * because Next.js hides thrown messages in production and replaces the page with a crash screen.
 * `field` names the input the error belongs to, so the form can mark it.
 */
export type ActionResult<T = void> = { ok: true; data: T } | ActionFailure;
export type ActionFailure = { ok: false; error: string; field?: string; forbidden?: boolean };

/** An error whose message is written for the person using the app, optionally about one field. */
export class UserError extends Error {
  constructor(
    message: string,
    readonly field?: string,
  ) {
    super(message);
    this.name = "UserError";
  }
}

/** The Postgres error behind a failed query, if there is one. */
function pgCode(e: unknown): string | undefined {
  for (let x = e as { code?: unknown; cause?: unknown } | undefined, i = 0; x && i < 4; x = x.cause as typeof x, i++) {
    if (typeof x.code === "string" && /^[0-9A-Z]{5}$/.test(x.code)) return x.code;
  }
  return undefined;
}

/** A message for the person, never a raw SQL error or stack. */
export function describeError(e: unknown): Omit<ActionFailure, "ok"> {
  if (e instanceof ForbiddenError) return { error: e.message, forbidden: true };
  if (e instanceof UserError) return { error: e.message, field: e.field };
  const code = pgCode(e);
  if (code === "23505") return { error: "That name is already in use. Pick another one." };
  if (code === "23503") return { error: "Something else still uses this, so it can't be changed." };
  if (code) return { error: "The database couldn't save that. Try again in a moment." };
  if (e instanceof Error && e.message && !/^Failed query/.test(e.message)) return { error: e.message };
  return { error: "That didn't work. Try again in a moment." };
}

/**
 * Runs an action body and turns any failure into an ActionResult. Next.js redirects and
 * not-found signals pass through. Whatever `fn` returns becomes `data`.
 */
export async function attempt<T>(fn: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    return { ok: true, data: await fn() };
  } catch (e) {
    unstable_rethrow(e);
    if (!(e instanceof ForbiddenError) && !(e instanceof UserError)) console.error(e);
    return { ok: false, ...describeError(e) };
  }
}
