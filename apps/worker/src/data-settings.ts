import { redactDeep, redactor } from "@gustwork/core";
import { CURRENT_ORGANIZATION, explicitOrganization, organizations, type Db } from "@gustwork/db";
import { eq } from "drizzle-orm";

/**
 * The organization's data settings (Admin → Data, docs/data.md) as the worker applies them when it
 * writes: redaction of messages, run events, model call bodies and gateway errors, and whether
 * model call bodies are kept at all. Read again at most once a minute per organization, so a
 * change applies to running runs within a minute.
 */
export interface DataSettings {
  /** Redacts credentials (always) and the organization's patterns from text. */
  redact: (text: string) => string;
  /** Redacts every string inside a JSON value. */
  redactJson: <T>(value: T) => T;
  storeModelCallBodies: boolean;
}

/** Bytes kept of each model call body when they are stored. */
export const MODEL_BODY_LIMIT = 256 * 1024;

const TTL_MS = 60_000;
const cache = new Map<string, { at: number; settings: DataSettings }>();

/** The settings of the organization `db` is scoped to, or of `organizationId`. */
export async function dataSettings(db: Db, organizationId?: string, now = Date.now()): Promise<DataSettings> {
  const key = organizationId ?? explicitOrganization() ?? "";
  const hit = cache.get(key);
  if (hit && now - hit.at < TTL_MS) return hit.settings;
  const [org] = await db
    .select({ redaction: organizations.redaction, storeModelCallBodies: organizations.storeModelCallBodies })
    .from(organizations)
    .where(key ? eq(organizations.id, key) : eq(organizations.id, CURRENT_ORGANIZATION))
    .limit(1);
  const redact = redactor(org?.redaction);
  const settings: DataSettings = { redact, redactJson: (v) => redactDeep(v, redact), storeModelCallBodies: org?.storeModelCallBodies ?? false };
  cache.set(key, { at: now, settings });
  return settings;
}
