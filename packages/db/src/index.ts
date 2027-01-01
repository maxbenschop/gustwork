import { drizzle } from "drizzle-orm/node-postgres";
import { schemaAheadWarning, schemaProblem, schemaStatus } from "./migrations";
import { openPool } from "./outage";
import * as schema from "./schema";
import { poolMax } from "./tenancy";

export * from "./schema";
export { schema };
export { encryptSecret, decryptSecret, secretKey, secretKeys, WRONG_SECRET_KEY, WrongSecretKeyError } from "./crypto";
export { externalSecretPrefixes, isSecretRef, resolveExternalSecret, secretInputProblem, SecretStoreError, setSecretResolver, SLACK_WEBHOOK, slackWebhookProblem } from "./external";
export {
  cloudMasterKey,
  destroyOrganizationKeys,
  localMasterKey,
  masterKey,
  masterKeys,
  openSecret,
  organizationKeyInfo,
  OrganizationKeyError,
  organizationKeysOn,
  readStoredSecret,
  reencryptSecrets,
  rewrapDataKeys,
  rotateOrganizationKey,
  rotateSecrets,
  rotationLeftovers,
  sealSecret,
  SECRET_COLUMNS,
  secretKeyVersion,
  secretsStatus,
  setMasterKey,
  vaultTransitMasterKey,
  type MasterKey,
  type RotationResult,
  type SecretsStatus,
} from "./keys";
export { carryThread, carryThreads, type Exec } from "./threads";
export * from "./policy";
export { chargebackSnapshot, closeEndedMonth, closedMonths, closeMonth, isMonth, monthOf, monthState, reopenMonth, type ChargedTo, type MonthState } from "./chargeback";
export * from "./turns";
export { HANDOFF_BLUEPRINTS, holdForReviewCap, releaseHeldHandoffs, reviewCapHold, reviewCapScopes, reviewLoad, startHeldHandoff, waitingView, type CapScope, type ReleasedHandoff, type ReviewHold, type WaitingView } from "./review-cap";
export * from "./access";
export * from "./guests";
export { defaultEnvironmentId } from "./environments";
export { handOffShortPlan, type ShortPathOutcome } from "./short-path";
export { linkChange, linkedWorkspacesOf, relatedPullRequests, startNextLeg, type ChangePullRequest } from "./change";
export { addressHold, addressRounds, queueAddress, settleAddressSteps, stackStepOfPr, trackAddressRun, type AddressOutcome, type AddressRequest } from "./feedback";
export { setCodeRepoExcluded } from "./code-search";
export { ERASED_CONTENT, erasable, erasedEmail, erasedName, erasePersonalData, ErasureError, erasureEvent, exportPersonalData, purgeExpiredData, type ErasureResult, type PurgeResult } from "./data";
export { activeSessionRuns, deleteSessionData, holdsOf, personHold, sessionHold, workspaceHold, type DeletedSession } from "./holds";
export { listen } from "./listen";
export { answeredWithin, connectionLost, queueConnection, RIDE_OUT_MS, rideOut, ridingOut } from "./outage";
export { KEEP_TEST_MAPS, pgTestMaps, saveTestMap } from "./test-maps";
export { requestReviews, type ReviewRequestResult } from "./reviews";
export { recordDeployment, recordMerge, refreshRunDeploys, type RecordResult, type RunDeployChange } from "./deploys";
export * from "./code-host";
export * from "./github-installations";
export * from "./webhook-deliveries";
export { planProblem, startTrial, trialOf, trialProblem, TRIAL_NEEDS_GITHUB, type StartTrialResult, type Trial } from "./trial";
export {
  atConcurrencyLimit,
  claimableRuns,
  claimNextRun,
  codeSearchRepoLimit,
  DEFAULT_PLAN,
  LIMIT_KEYS,
  LIMIT_LABELS,
  periodStart,
  planOf,
  sandboxHoursProblem,
  sandboxSecondsSince,
  seatProblem,
  type LimitKey,
  type OrganizationPlan,
  type PlanLimits,
} from "./limits";
export { BILLING_CATCH_UP_DAYS, dailyUsage, recordSandboxTime, reportDailyUsage, reportUnsentUsage, sampleUsage, storageBytes, usageTotals, type UsageTotals } from "./usage";
export { carryOutReady, READY_REQUEST_STALE_MS, recordAiReview, recordFixRound, recordPullRequest, recordReadyByRun, requestReady, requestReadyReviewers, rerouteFrom, routePullRequest, routingContext, type PrFacts } from "./pr-reviews";

export type Db = ReturnType<typeof createDb>;

/**
 * An unscoped handle on its own pool. Tenant rows are only visible through it when the role it
 * connects as bypasses row-level security, so app code uses `orgDb`, `contextDb` or `scopedDb`
 * (./tenancy.ts) instead; this is for migrations, scripts and tests.
 */
export function createDb(url = process.env.DATABASE_URL) {
  if (!url) throw new Error("DATABASE_URL is not set");
  return drizzle(openPool(url, poolMax()), { schema });
}

export {
  basePool,
  poolMax,
  connectionRoleProblem,
  systemRoleProblem,
  contextDb,
  createOrganization,
  DEFINER_FUNCTIONS,
  explicitOrganization,
  INSTALL_TABLES,
  hostedSettingProblems,
  hostedWorkerProblems,
  isHosted,
  isUuid,
  ORGANIZATION_SETTING,
  orgDb,
  resolve,
  resolverDb,
  ScopedPool,
  scopedDb,
  soleOrganization,
  systemDb,
  withOrganization,
  hostedTerms,
  hostedTermsProblem,
  type HostedTerms,
  type BaseClient,
  type BasePool,
  type OrganizationSource,
  type Resolved,
  type ResolveKind,
} from "./tenancy";

export { runStats, type RunStats, unitRunStats, type UnitRunStats } from "./status";
export { MIGRATIONS, MIGRATE_HINT, schemaAheadWarning, schemaProblem, schemaStatus, type SchemaStatus } from "./migrations";

/**
 * Called by web and worker at startup: throws (with the command to run) when the database
 * is behind this code, and warns when it is ahead (a newer release migrated it).
 */
export async function assertSchemaCurrent(db: Db, warn: (line: string) => void = console.warn): Promise<void> {
  const status = await schemaStatus(db.$client);
  const ahead = schemaAheadWarning(status);
  if (ahead) warn(ahead);
  const problem = schemaProblem(status);
  if (problem) throw new SchemaBehindError(problem);
}

export class SchemaBehindError extends Error {
  override name = "SchemaBehindError";
}

export {
  activeGrant,
  blockMessage,
  cancelDeletion,
  deleteOrganization,
  DELETION_GRACE_DAYS,
  endSupportGrant,
  exportOrganization,
  grantsOf,
  openSupportGrant,
  operatorActor,
  planOverview,
  setOrganizationPlan,
  organizationBlock,
  organizationState,
  purgeDueOrganizations,
  requestDeletion,
  DeletionHeldError,
  heldOrganizationSentence,
  resumeOrganization,
  rowsOf,
  runProblem,
  SUPPORT_GRANT_DEFAULT_HOURS,
  SUPPORT_GRANT_MAX_HOURS,
  SupportAccessError,
  suspendOrganization,
  withSupportAccess,
  type OpenGrant,
  type OrganizationExport,
  type OrganizationState,
  type PlanChange,
  type PlanOverview,
  type SupportGrant,
} from "./operations";
export { loadInsightsData, loadReviewBacklog, type InsightsQuery } from "./insights";
