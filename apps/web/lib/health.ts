import "server-only";
import { resolverDb, schemaProblem, schemaStatus } from "@gustwork/db";
import { runChecks } from "@gustwork/telemetry";
import { sql } from "drizzle-orm";
import { log, metrics } from "./telemetry";

/**
 * Readiness: the database answers and has every migration this build expects. Runs before any
 * organization is known (a probe has no session), so it uses the resolver's handle and reads
 * nothing but the migrations table.
 */
export async function readiness() {
  const db = resolverDb();
  const r = await runChecks({
    database: async () => void (await db.execute(sql`select 1`)),
    migrations: async () => {
      const status = await schemaStatus(db.$client);
      if (schemaProblem(status)) {
        // The probe is unauthenticated: it gets a count, the names go to the log (and Admin > System).
        log.warn("database schema is behind", { pending: status.pending.slice(0, 20) });
        throw new Error(`database schema is behind: ${status.pending.length} migrations not applied`);
      }
      return `${status.applied.length} migrations`;
    },
  });
  for (const [name, c] of Object.entries(r.checks)) metrics.checkUp.set({ check: name }, c.ok ? 1 : 0);
  return r;
}
