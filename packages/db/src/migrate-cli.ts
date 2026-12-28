/**
 * `pnpm db:migrate [status]`, `pnpm gustwork migrate [status]`, and the Compose `migrate`
 * service and Helm hook (`node --import tsx src/migrate-cli.ts` in packages/db).
 * Exits 1 if a migration fails, or for `status` if the database is behind the code.
 */
import pg from "pg";
import { migrate } from "./migrate";
import { schemaAheadWarning, schemaProblem, schemaStatus } from "./migrations";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("[migrate] DATABASE_URL is not set");
  process.exit(1);
}
const command = process.argv.slice(2).find((a) => a !== "--") ?? "up";

try {
  if (command === "status") {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    const status = await schemaStatus(client).finally(() => client.end());
    console.log(`applied: ${status.applied.length ? status.applied.join(", ") : "(none)"}`);
    console.log(`pending: ${status.pending.length ? status.pending.join(", ") : "(none)"}`);
    const ahead = schemaAheadWarning(status);
    if (ahead) console.log(ahead);
    process.exit(schemaProblem(status) ? 1 : 0);
  } else if (command === "up") {
    await migrate(url);
    process.exit(0);
  } else {
    console.error("Usage: migrate [up|status]");
    process.exit(2);
  }
} catch (e) {
  console.error(`[migrate] ${e instanceof Error ? e.message : e}`);
  process.exit(1);
}
