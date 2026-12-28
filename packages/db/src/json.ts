import { cleanJson } from "@gustwork/core";
import { customType } from "drizzle-orm/pg-core";

/**
 * A `jsonb` column. Unlike drizzle's own, it leaves out what Postgres refuses in a document, so no text
 * from a sandbox, a model or a code host can fail the write it is in (gustwork#454).
 */
export const jsonb = customType<{ data: unknown; driverData: string }>({
  dataType: () => "jsonb",
  toDriver: cleanJson,
});
