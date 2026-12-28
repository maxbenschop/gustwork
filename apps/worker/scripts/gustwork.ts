/**
 * Server-side commands. Run from the repo root with `pnpm gustwork <command>`, or in Docker with
 * `docker compose exec worker gustwork <command>`.
 *
 *   backup [--out <dir>] [--local]
 *                       Backs up the database (docs/backup-and-restore.md). Run it from the checkout on
 *                       the Docker host, or with --local where pg_dump and DATABASE_URL are available.
 *   restore <dir> [--force] [--ignore-key-mismatch] [--local]
 *                       Replaces the database with a backup, in one transaction.
 *   auth link <email>   Prints a one-time sign-in link for someone in the organization.
 *                       The break-glass path: works without SMTP and when the identity provider is down.
 *   url [<address>]     Shows the address people open Gustwork at, or saves another one: the way back
 *                       in when the saved one doesn't work (docs/sign-in.md, "The Gustwork URL").
 *   doctor              Checks everything the install depends on and prints a fix for each failure
 *                       (docs/install.md). Exits 1 when a check fails. Run it where the worker runs:
 *                       it uses the worker's Docker access and reaches the worker's egress proxy.
 *   check egress        Starts a sandbox and confirms it reaches only what it may (docs/security.md,
 *                       "Sandbox network"). Exits 1 when a check fails. Run it where the worker runs.
 *   check agents [--image <image>] [--claude-code <version>] [--codex <version>]
 *                       Runs the agent CLIs of a sandbox image against a stand-in model and confirms
 *                       Gustwork can still work with them (docs/releases.md, "Agent CLIs"). Exits 1 when
 *                       a check fails. Needs Docker and the image, nothing else.
 *   migrate             Applies pending database migrations (docs/upgrading.md).
 *   migrate status      Lists applied and pending migrations; exits 1 if any are pending.
 *   secrets status      Shows the key that protects stored secrets and whether anything still
 *                       depends on a key that is being rotated out. Exits 1 if something does.
 *   secrets rotate      Rotates the keys on a running install (docs/security.md, "Rotating keys"):
 *                       re-wraps every data key with the current master key, gives every organization
 *                       a new data key and re-encrypts its stored secrets. Safe to run again.
 */
import { installOrganization, issueServerSignInLink, organizationRow, SIGN_IN_LINK_MINUTES } from "@gustwork/auth";
import { auditEvent, SYSTEM_ACTOR } from "@gustwork/core";
import { auditEvents, createDb, isHosted, MIGRATIONS, orgDb, resolverDb, rotateSecrets, rotationLeftovers, schemaAheadWarning, schemaProblem, schemaStatus, secretsStatus, systemDb, type SecretsStatus } from "@gustwork/db";
import { migrate } from "@gustwork/db/migrate";
import { formatReport, summarize } from "@gustwork/doctor";
import { userInfo } from "node:os";
import { saveAddress, showAddress, signInLinkText } from "../src/address";
import { checkSystem } from "../src/doctor";

const USAGE = "Usage: pnpm gustwork backup|restore ... (pnpm gustwork backup --help)\n       pnpm gustwork auth link <email>\n       pnpm gustwork url [<address>]\n       pnpm gustwork doctor\n       pnpm gustwork check egress\n       pnpm gustwork check agents [--image <image>] [--claude-code <version>] [--codex <version>]\n       pnpm gustwork migrate [status]\n       pnpm gustwork secrets status|rotate";
const args = process.argv.slice(2).filter((a) => a !== "--");
const [group, command, email] = args;

if (group === "backup" || group === "restore") {
  // backup-cli parses process.argv itself; drop pnpm's "--" so flags stay flags.
  process.argv = [...process.argv.slice(0, 2), ...args];
  await import("@gustwork/db/backup-cli");
  process.exit(process.exitCode ?? 0);
}

if (group === "migrate") process.exit(await migrateCommand(command));

if (group === "secrets") process.exit(await secretsCommand(command));

if (group === "check" && command === "egress") {
  // Prints its own report and exits with the verdict.
  await import("./check-egress");
}

if (group === "check" && command === "agents") {
  // Prints its own report and exits with the verdict; reads its options from process.argv.
  await import("./check-agents");
}

if (group === "doctor") {
  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL is not set");
    process.exit(1);
  }
  const checks = await checkSystem(createDb());
  console.log(formatReport(checks));
  process.exit(summarize(checks).status === "fail" ? 1 : 0);
}

const address = group === "url";
if (!address && (group !== "auth" || command !== "link" || !email)) {
  console.error(USAGE);
  process.exit(1);
}

// Self-hosted only: the install's one organization, and a handle scoped to it.
if (isHosted()) {
  console.error(`gustwork ${address ? "url" : "auth link"} is for self-hosted installs. On hosted Gustwork, use the operator console.`);
  process.exit(1);
}
const orgId = await installOrganization(resolverDb());
const db = orgId ? orgDb(orgId) : createDb();
const org = await organizationRow(db, orgId);
if (!org?.setupCompletedAt) {
  console.error("Gustwork isn't set up yet. Open /setup and use the setup code from the web server's log.");
  process.exit(1);
}
if (address) {
  const r = command ? await saveAddress(db, org, command, userInfo().username) : { ok: true, lines: showAddress(org, process.env) };
  for (const line of r.lines) (r.ok ? console.log : console.error)(line);
  process.exit(r.ok ? 0 : 1);
}
const link = await issueServerSignInLink(db, org.id, email!);
if (!link.ok) {
  console.error(`Nobody active in ${org.name} has the email ${email}. Add them in Settings, People first.`);
  process.exit(1);
}
// Break-glass use is recorded in the audit log (Sign-in, source CLI), with the server account that ran it.
await db.insert(auditEvents).values(
  auditEvent(
    { action: "sign_in.link_issued", target: { type: "person", id: link.user.id, name: link.user.name }, data: { email: link.user.email, serverUser: userInfo().username } },
    { organizationId: org.id, actor: { ...SYSTEM_ACTOR, name: "Server (gustwork auth link)" }, source: "cli" },
  ),
);
console.log(`Sign-in link for ${link.user.name} <${link.user.email}>, valid ${SIGN_IN_LINK_MINUTES} minutes, once:\n\n${signInLinkText(org, process.env, link.token).join("\n")}\n`);
process.exit(0);

async function migrateCommand(sub: string | undefined): Promise<number> {
  const url = process.env.DATABASE_URL;
  if (!url) return (console.error("DATABASE_URL is not set"), 1);
  try {
    if (sub === undefined || sub === "up") {
      await migrate(url);
      return 0;
    }
    if (sub !== "status") return (console.error(USAGE), 1);
    const db = createDb(url);
    const status = await schemaStatus(db.$client).finally(() => db.$client.end());
    console.log(`${status.applied.length} of ${MIGRATIONS.length} migrations applied${status.applied.length ? `, at ${status.applied.at(-1)}` : ""}`);
    for (const t of status.pending) console.log(`  pending  ${t}`);
    const ahead = schemaAheadWarning(status);
    if (ahead) console.log(ahead);
    const problem = schemaProblem(status);
    if (problem) console.error(problem);
    return problem ? 1 : 0;
  } catch (e) {
    console.error(`[migrate] ${e instanceof Error ? e.message : e}`);
    return 1;
  }
}

function printSecretsStatus(status: SecretsStatus): string[] {
  console.log(`Master key:      ${status.masterKey.label}${status.masterKey.external ? "" : " (in the environment)"}`);
  console.log(`Data keys:       ${status.dataKeys ? "a data key per organization" : "off (GUSTWORK_ORGANIZATION_KEYS); secrets are encrypted with GUSTWORK_SECRET_KEY directly"}`);
  console.log(`Stored secrets:  ${status.secrets}${status.dataKeys ? `, ${status.current} under their organization's newest data key` : ""}`);
  console.log(`Last rotation:   ${status.lastRotation ? status.lastRotation.toISOString() : "never"}`);
  if (status.masterKey.external && status.secretKeyOnly) {
    console.log(`\n${status.secretKeyOnly} stored secret${status.secretKeyOnly === 1 ? " is" : "s are"} still readable with GUSTWORK_SECRET_KEY alone. Run \`gustwork secrets rotate\` to move ${status.secretKeyOnly === 1 ? "it" : "them"} under the key management service.`);
  }
  const left = rotationLeftovers(status);
  if (left.length) console.log(`\nNot finished:\n${left.map((l) => `  - ${l}`).join("\n")}`);
  return left;
}

async function secretsCommand(sub: string | undefined): Promise<number> {
  if (sub !== "status" && sub !== "rotate") return (console.error(USAGE), 1);
  if (!process.env.DATABASE_URL) return (console.error("DATABASE_URL is not set"), 1);
  // Across every organization, so on the system handle (as the worker re-encrypts at start).
  const system = systemDb();
  try {
    if (sub === "status") {
      const left = printSecretsStatus(await secretsStatus(system));
      const waiting = [process.env.GUSTWORK_SECRET_KEY_PREVIOUS && "GUSTWORK_SECRET_KEY_PREVIOUS", process.env.GUSTWORK_KMS_URL_PREVIOUS && "GUSTWORK_KMS_URL_PREVIOUS"].filter(Boolean);
      if (!left.length && waiting.length) console.log(`\nNothing depends on ${waiting.join(" or ")} any more: remove ${waiting.length === 1 ? "it" : "them"} at the next restart.`);
      if (left.length) console.log("\nRun `gustwork secrets rotate`.");
      return left.length ? 1 : 0;
    }
    if (process.env.GUSTWORK_SECRET_KEY_NEXT) {
      console.error("GUSTWORK_SECRET_KEY_NEXT is set, so this install still writes with the old key. Swap first: put the new key in GUSTWORK_SECRET_KEY and the old one in GUSTWORK_SECRET_KEY_PREVIOUS, restart web and worker, then run this again (docs/security.md, \"Rotating keys\").");
      return 1;
    }
    console.log("Rotating keys. Gustwork keeps running; secrets stay readable throughout.");
    const result = await rotateSecrets(system, { log: (line) => console.log(line) });
    console.log(`\nRe-wrapped ${result.rewrapped} data key${result.rewrapped === 1 ? "" : "s"}, rotated the data key of ${result.organizations} organization${result.organizations === 1 ? "" : "s"}, re-encrypted ${result.secrets} stored secret${result.secrets === 1 ? "" : "s"}.\n`);
    const left = printSecretsStatus(result.status);
    for (const p of result.problems) console.error(`  ! ${p}`);
    if (left.length || result.problems.length) {
      console.error("\nThe rotation is not complete. Keep the previous key in place, fix the above and run `gustwork secrets rotate` again.");
      return 1;
    }
    console.log("\nDone. Nothing depends on a previous key any more: GUSTWORK_SECRET_KEY_PREVIOUS and GUSTWORK_KMS_URL_PREVIOUS can be removed at the next restart.");
    return 0;
  } catch (e) {
    console.error(`[secrets] ${e instanceof Error ? e.message : e}`);
    return 1;
  } finally {
    await system.$client.end().catch(() => {});
  }
}
