import "server-only";
import { redactDeep, redactor } from "@gustwork/core";
import { CURRENT_ORGANIZATION, organizations } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { db } from "./db";

/**
 * Redaction of what people type before it is stored (HALL-68, docs/data.md): credentials always,
 * plus the organization's card number and pattern settings (Admin → Data). The worker does the
 * same for what agents write. Read from the organization the request is scoped to.
 */
export async function redaction(): Promise<{ text: (s: string) => string; json: <T>(v: T) => T }> {
  const [org] = await db.select({ redaction: organizations.redaction }).from(organizations).where(eq(organizations.id, CURRENT_ORGANIZATION));
  const text = redactor(org?.redaction);
  return { text, json: (v) => redactDeep(v, text) };
}
