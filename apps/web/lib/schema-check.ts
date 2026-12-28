import { assertSchemaCurrent, connectionRoleProblem, hostedSettingProblems, isHosted, resolverDb, SchemaBehindError } from "@gustwork/db";

/**
 * On boot: refuse to serve against a database that is behind this code (docs/upgrading.md),
 * and on hosted, with database credentials that could see past row-level security or with a
 * setting a shared service must not have (hostedSettingProblems).
 * Returns false if the check couldn't run (the database may not be up yet); pages then
 * report their own errors.
 */
export async function checkSchemaOrExit(): Promise<boolean> {
  const refused = hostedSettingProblems();
  if (refused.length) {
    for (const problem of refused) console.error(`[web] GUSTWORK_HOSTED=1 refuses to start: ${problem}`);
    process.exit(1);
  }
  const db = resolverDb();
  try {
    await assertSchemaCurrent(db);
    if (isHosted()) {
      const problem = await connectionRoleProblem(db);
      if (problem) {
        console.error(`[web] ${problem}`);
        process.exit(1);
      }
    }
    return true;
  } catch (e) {
    if (e instanceof SchemaBehindError) {
      console.error(`[web] ${e.message}`);
      process.exit(1);
    }
    console.error(`Gustwork couldn't check the database schema: ${e instanceof Error ? e.message : e}`);
    return false;
  }
}
