/**
 * HALL-48, docs/hosted.md section 1: one organization can't reach another's rows.
 *
 * Two organizations in one database, as on hosted: Gustwork's migrations and row-level security,
 * connected as gustwork_app. Acme's owner, who may do everything there, calls every server action,
 * API route and page with the ids of Globex's rows (test/sweep-calls.ts). Whatever each call answers:
 *
 * - none of Globex's rows changed;
 * - nothing of Globex's came back (every text of theirs says "Globex");
 * - nothing written for Acme points at a Globex row (a foreign key would let it, row-level security would not stop it).
 *
 * The owner also calls each with Acme's own ids. One that can't work here is in NEEDS_MORE with the
 * reason: a call that fails before it looks anything up proves nothing about what it would reach.
 */
import "../test/sweep-mocks";
import { schema as s, type Db } from "@gustwork/db";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { startSweep, tablesWithout } from "../test/sweep";
import { limits, sweepActions, sweepPages, sweepRoutes, type ByDesign, type Sweep, type Tally } from "../test/sweep-calls";
import { request } from "../test/sweep-request";
import { adder, hash, idsOf, seedSide, type Side } from "../test/sweep-seed";

const DAY = 86_400_000;
const later = new Date(Date.now() + DAY);

const BY_DESIGN: ByDesign[] = [
  { what: /integrations\/actions\.ts map(SlackChannel|TrackerProject) \[their[^\]]*\]: added (slack_channels|tracker_projects|audit_events)/, why: "A channel or project is Slack's, Linear's or Jira's: its id is typed in, and isn't a row of anybody's." },
  { what: /^\/admin\/audit\/export GET .*: added audit_events/, why: "The log says what they filtered their export on." },
  { what: /signInWithCode .*: added audit_events: .*Failed to sign in as owner@globex\.test/, why: "A failed sign-in is logged with the address that was typed." },
  { what: /^\/api\/v1\/admin\/(config|\[resource\]\/\[name\]) PUT \[theirs\]: added (providers|audit_events)/, why: "A configuration creates what it names, also when that is what another organization calls its own." },
  { what: /^actions\.ts (connectDocsSource \[their fd\.repo\]|setCheckoutSettings \[their fd\.submodules\]): /, why: "A repository's name is typed in. A run reads it with a token from the organization's own GitHub installation, so another's stays out of reach." },
];

/** What can't work here with Acme's own ids, by label, and what it would need. */
const NEEDS_MORE: [RegExp, string][] = [
  [/passkey/i, "a browser's answer to a passkey prompt"],
  [/sign-up/, "the address without an organization"],
  [/^\/api\/(slack|webhooks)\//, "a signed delivery"],
  [/verifySetupCode|finishSetup|^\/setup$/, "an organization that isn't set up yet"],
  [/actAs|runSystemChecks|^\/admin\/system$/, "a server of one's own"],
  [/createWorkspace|repoDefaultBranch|addGitHubWebhook|^\/github\//, "the operator's GitHub App"],
  [/testProvider|refreshSamlMetadata|sendTestEmail/, "the network"],
  [/addSamlProvider|^\/auth\/saml\/\S+\/metadata/, "a SAML certificate"],
  [/deleteOrganization/, "an organization without a legal hold"],
  [/\(auth\)\/actions\.ts signOut$/, "nothing: it ends at the sign-in page, as a refusal does"],
  [/^\/api\/(cli\/token|metrics) /, "a code or token of its own"],
  [/missing/, "nothing: it is the page for addresses that don't exist"],
];

/** One organization with one of everything: `seedSide` for its team, and here what belongs to the whole of it. */
async function seedOrganization(system: Db, name: string, userCode: string) {
  const slug = name.toLowerCase();
  const policy = { unitModelEndpoints: ["*.example"], unitImages: ["ghcr.io/callers/*"], unitEgress: ["*.example"] };
  const invite = { inviteLinkEnabled: true, inviteLinkToken: `${name}-invite-link`, inviteDomains: ["callers.test"] };
  const [org] = await system.insert(s.organizations).values({ name, slug, setupCompletedAt: new Date(), baseUrl: `https://${slug}.gustwork.test`, planApprovals: 0, policy, ...invite }).returning();
  const add = adder(system, org!.id);
  const owner = await add(s.users, { name: `${name} Owner`, email: `owner@${slug}.test`, role: "owner" });
  const admin = await add(s.users, { name: `${name} Admin`, email: `admin@${slug}.test`, role: "admin" });
  const side = await seedSide(system, org!.id, { secret: name, open: name }, name === "Acme" ? owner.id : undefined);

  const token = `${slug}-session-token`.padEnd(43, "x");
  await add(s.authSessions, { userId: owner.id, tokenHash: hash(token), expiresAt: later });
  const apiToken = `gustwork_${slug}_owner`.padEnd(52, "x");
  await add(s.apiTokens, { userId: owner.id, name: `${name} owner's laptop`, tokenHash: hash(apiToken), scopes: ["read", "write", "admin"], expiresAt: later });
  const role = await add(s.roles, { name: `${name} Role`, basedOn: "member", permissions: ["comment"] });
  await system.insert(s.billingPlans).values({ id: "everything", name: "Everything" }).onConflictDoNothing();
  await add(s.organizationPlans, { planId: "everything" });
  await add(s.setupSteps, { step: "github", completedAt: new Date() });
  const emptyUnit = await add(s.businessUnits, { name: `${name} Empty unit` });
  const sharedEnvironment = await add(s.environments, { name: `${slug}-shared`, image: "ghcr.io/callers/image:1" });
  const sharedProvider = await add(s.providers, { name: `${name} Shared models`, protocol: "anthropic", baseUrl: `https://shared.${slug}.example`, models: ["m"] });

  // How people sign in.
  const identityProvider = await add(s.identityProviders, { name: `${name} SSO`, issuer: `https://sso.${slug}.example`, clientId: `${slug}-client`, groupsFrom: "scim", enabled: true, testedAt: new Date(), domainRoles: [{ domain: `${slug}.test`, role: "member" }] });
  await add(s.identities, { userId: side.member, providerId: identityProvider.id, subject: `${slug}-subject` });
  const groupMapping = await add(s.groupMappings, { providerId: identityProvider.id, group: `${slug}-eng`, role: "member" });
  const scimGroup = await add(s.scimGroups, { providerId: identityProvider.id, displayName: `${slug}-eng` });
  await add(s.scimGroupMembers, { groupId: scimGroup.id, userId: side.member });
  const scimBearer = `gustwork_scim_${slug}`.padEnd(57, "x");
  const scimToken = await add(s.scimTokens, { providerId: identityProvider.id, name: `${name} SCIM`, tokenHash: hash(scimBearer) });
  await add(s.samlAssertions, { providerId: identityProvider.id, assertionId: `${slug}-assertion`, expiresAt: later });
  const domain = await add(s.verifiedDomains, { domain: `${slug}.test`, token: `${slug}-challenge`, verifiedAt: new Date() });
  const [signInToken, signInCode] = [`${slug}-link`.padEnd(43, "x"), String(name.length * 111_111)];
  await add(s.signInLinks, { userId: owner.id, tokenHash: hash(signInToken), codeHash: hash(signInCode), expiresAt: later });
  await add(s.deviceCodes, { deviceCodeHash: hash(`${slug}-device`), userCode, clientName: `${name} CLI`, expiresAt: later });
  await add(s.smtpSettings, { host: `mail.${slug}.example`, port: 587, security: "starttls", fromAddress: `gustwork@${slug}.test` });

  // Where its data goes, who looked at it, and what it costs.
  const auditStream = await add(s.auditStreams, { name: `${name} stream`, kind: "webhook", config: { kind: "webhook", url: `https://${slug}.example/audit` } });
  await add(s.auditStreamFailures, { streamId: auditStream.id, eventIds: [side.auditEvent], fromAt: new Date(), toAt: new Date(), attempts: 5, error: `${name} refused` });
  const supportGrant = await add(s.supportGrants, { operatorEmail: "support@gustwork.test", caseRef: `${name} case`, reason: `${name} asked`, expiresAt: later });
  await add(s.billingReports, { day: "2026-01-01", totals: {} as never, provider: slug });
  await add(s.chargebackMonths, { month: "2025-12", closedAt: new Date() });

  // Its code hosts and keys.
  const installation = name.length * 1000;
  await system.insert(s.githubInstallations).values({ installationId: installation, organizationId: org!.id, accountId: installation, account: slug, accountType: "Organization", claimedBy: owner.id, claimedAt: new Date() });
  await add(s.githubClaimStates, { secretHash: hash(`${slug}-claim`), kind: "connect", userId: owner.id, expiresAt: later });
  await add(s.credentialExpiryAlerts, { host: "gitlab", expiresOn: "2027-01-01", days: 14 });

  const ids = {
    org: org!.id, orgName: name, slug, owner: owner.id, role: role.id, identityProvider: identityProvider.id, groupMapping: groupMapping.id, scimGroup: scimGroup.id, scimToken: scimToken.id, domain: domain.id,
    auditStream: auditStream.id, supportGrant: supportGrant.id, installation, userCode, invitationToken: `${name}-invitation`, inviteLinkToken: `${name}-invite-link`, sharedProvider: sharedProvider.name,
    sharedProviderId: sharedProvider.id, sharedEnvironment: sharedEnvironment.id, emptyUnit: emptyUnit.id, admin: admin.id, ownerEmail: owner.email, signInToken, signInCode,
  };
  return { side: { ...side, ...ids } satisfies Side, token, apiToken, scimBearer };
}

/** What only one side needs: one row each of what every organization has one of at most. */
async function seedConnections(system: Db, organizationId: string, name: string) {
  const add = adder(system, organizationId);
  const slug = name.toLowerCase();
  const sealed = `${name} sealed`;
  await add(s.githubApps, { appId: 1, slug, name: `${name} App`, htmlUrl: `https://${slug}.example`, owner: slug, webUrl: `https://${slug}.example`, apiUrl: `https://${slug}.example`, privateKeyEnc: sealed } as never);
  await add(s.gitlabConnections, { webUrl: `https://gitlab.${slug}.example`, username: slug, tokenEnc: sealed, webhookSecretEnc: sealed });
  await add(s.bitbucketConnections, { webUrl: `https://bitbucket.${slug}.example`, username: slug, tokenEnc: sealed, webhookSecretEnc: sealed });
  await add(s.azureDevOpsConnections, { webUrl: `https://azure.${slug}.example`, organization: slug, authKind: "pat", username: slug, webhookSecretEnc: sealed });
  await add(s.organizationKeys, { version: 1, wrappedKey: sealed, masterKey: `${name} key` });
}

let sweep: Sweep;
let acme: Awaited<ReturnType<typeof seedOrganization>>;
let globex: Awaited<ReturnType<typeof seedOrganization>>;

beforeAll(async () => {
  request.host = "acme.gustwork.test";
  await startSweep(async (system) => {
    acme = await seedOrganization(system, "Acme", "BCDF-GHJK");
    globex = await seedOrganization(system, "Globex", "LMNP-QRST");
    await seedConnections(system, globex.side.org, "Globex");
  });
  // After the start, which clears the environment.
  process.env.GUSTWORK_HOSTED = "1";
  process.env.GUSTWORK_HOSTED_DOMAIN = "gustwork.test";
  request.org = acme.side.org;
  request.token = acme.token;
  const touches = new RegExp(["globex", ...idsOf(globex.side)].join("|"), "i");
  sweep = { own: acme.side, theirs: globex.side, each: true, limits: limits({ secret: /globex/i, touches, byDesign: BY_DESIGN }) };
}, 120_000);
// Actions log what they refuse; thousands of stack traces take longer than the calls.
beforeAll(() => void vi.spyOn(console, "error").mockImplementation(() => {}));

const needed = new Set<RegExp>();
const nothingWrong = async (calls: () => Promise<Tally>) => {
  const { fails } = await calls();
  expect(sweep.limits.found()).toEqual([]);
  // A new action, route or page that never works proves nothing: give test/sweep-seed.ts what it reads, or say here what it needs.
  const unexplained = fails.filter(({ label }) => !NEEDS_MORE.filter(([what]) => what.test(label)).map(([what]) => needed.add(what)).length);
  expect(unexplained).toEqual([]);
};

describe("one organization can't reach another's rows", { timeout: 300_000 }, () => {
  it("has a row of Globex's in every table an organization has", async () => {
    expect(await tablesWithout(globex.side.org)).toEqual([]);
  });
  it("server actions", () => nothingWrong(() => sweepActions(sweep)));
  it("API routes", () => nothingWrong(() => sweepRoutes(sweep, ({ path }) => (path.startsWith("/scim/") ? acme.scimBearer : /\/(deployments|test-maps)$/.test(path) ? acme.side.serviceToken : acme.apiToken))));
  it("pages", () => nothingWrong(() => sweepPages(sweep)));
  it("still needs every exception it has", () => {
    expect(sweep.limits.unused()).toEqual([]);
    expect(NEEDS_MORE.filter(([what]) => !needed.has(what)).map(([, why]) => why)).toEqual([]);
  });
});
