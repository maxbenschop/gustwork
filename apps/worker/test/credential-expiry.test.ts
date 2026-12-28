/** gustwork#209: owners hear 30, 14 and 3 days before the code host's credential expires. */
import { azureDevOpsConnections, bitbucketConnections, credentialExpiryAlerts, gitlabConnections, notifications, organizations, users, workspaces, type Db } from "@gustwork/db";
import { sql } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CredentialExpiry } from "@gustwork/core";
import { credentialExpiries, currentCredentialExpiry, sendCredentialExpiryAlerts } from "../src/credential-expiry";
import { testDb } from "./db";

// Lets a test make the next notify() fail, as a database error would.
const failNotify = vi.hoisted(() => ({ once: false }));
vi.mock("@gustwork/notify", async (actual) => {
  const real = await actual<typeof import("@gustwork/notify")>();
  return {
    ...real,
    notify: (...args: Parameters<typeof real.notify>) => {
      if (failNotify.once) {
        failNotify.once = false;
        return Promise.reject(new Error("connection reset"));
      }
      return real.notify(...args);
    },
  };
});

const now = new Date("2026-12-10T08:00:00Z");
const NONE = { email: false, slack: false };
const bitbucket = (expiresOn: string): CredentialExpiry => ({ host: "bitbucket", name: "Bitbucket", what: "access token", expiresOn, source: "database" });

describe("code host credential expiry", () => {
  let db: Db;
  let organizationId: string;
  let owner: string;

  beforeAll(async () => {
    db = await testDb();
    const [org] = await db.select({ id: organizations.id }).from(organizations).limit(1);
    organizationId = org!.id;
    const [o] = await db
      .insert(users)
      .values([
        { organizationId, name: "Olga", email: "olga@example.com", role: "owner" },
        { organizationId, name: "Ada", email: "ada@example.com", role: "admin" },
        { organizationId, name: "Gone", email: "gone@example.com", role: "owner", status: "removed" },
      ])
      .returning();
    owner = o!.id;
  }, 60_000);

  beforeEach(async () => {
    await db.execute(sql`truncate workspaces, credential_expiry_alerts, notifications, gitlab_connections, bitbucket_connections, azure_devops_connections cascade`);
  });

  const inbox = () => db.select().from(notifications);
  const workspace = () => db.insert(workspaces).values({ name: "API", repo: "acme/api" });

  it("tells active owners once per level, and records the levels already passed", async () => {
    await workspace();
    expect(await sendCredentialExpiryAlerts(db, bitbucket("2027-01-30"), { channels: NONE, now })).toBeNull(); // 51 days out
    expect(await sendCredentialExpiryAlerts(db, bitbucket("2026-12-20"), { channels: NONE, now })).toBe(14); // 10 days out
    expect(await sendCredentialExpiryAlerts(db, bitbucket("2026-12-20"), { channels: NONE, now })).toBeNull();
    const items = await inbox();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ userId: owner, event: "credential_expiring", href: "/admin/setup#github", title: "Bitbucket access token" });
    expect(items[0]!.latest).toContain("expires in 10 days (2026-12-20)");
    expect((await db.select().from(credentialExpiryAlerts)).map((a) => a.days).sort()).toEqual([14, 30]);
    // Three days out, the last level.
    expect(await sendCredentialExpiryAlerts(db, bitbucket("2026-12-20"), { channels: NONE, now: new Date("2026-12-17T08:00:00Z") })).toBe(3);
    // A replaced token has a new date and starts over.
    expect(await sendCredentialExpiryAlerts(db, bitbucket("2027-01-05"), { channels: NONE, now })).toBe(30);
  });

  it("keeps no marker when notify fails, so the next run sends the level", async () => {
    await workspace();
    failNotify.once = true;
    await expect(sendCredentialExpiryAlerts(db, bitbucket("2026-12-20"), { channels: NONE, now })).rejects.toThrow("connection reset");
    expect(await db.select().from(credentialExpiryAlerts)).toHaveLength(0);
    expect(await sendCredentialExpiryAlerts(db, bitbucket("2026-12-20"), { channels: NONE, now })).toBe(14);
    expect(await inbox()).toHaveLength(1);
  });

  it("waits for a workspace, and says nothing once the credential has run out", async () => {
    expect(await sendCredentialExpiryAlerts(db, bitbucket("2026-12-12"), { channels: NONE, now })).toBeNull();
    expect(await db.select().from(credentialExpiryAlerts)).toHaveLength(0);
    await workspace();
    expect(await sendCredentialExpiryAlerts(db, bitbucket("2026-12-09"), { channels: NONE, now })).toBeNull();
    expect(await sendCredentialExpiryAlerts(db, bitbucket("2026-12-12"), { channels: NONE, now })).toBe(3);
  });

  it("reads the expiry stored at connect time, or from the environment", async () => {
    expect(await currentCredentialExpiry(db, {})).toBeNull();
    await db.insert(bitbucketConnections).values({ organizationId, webUrl: "https://bitbucket.org", username: "bot", tokenEnc: "x", webhookSecretEnc: "x", tokenExpiresAt: "2027-02-01" });
    expect(await currentCredentialExpiry(db, {})).toMatchObject({ host: "bitbucket", expiresOn: "2027-02-01", source: "database" });
    expect(await currentCredentialExpiry(db, { BITBUCKET_TOKEN: "t", BITBUCKET_TOKEN_EXPIRES_AT: "2027-03-01" })).toMatchObject({ host: "bitbucket", expiresOn: "2027-03-01", source: "env" });
    expect(await currentCredentialExpiry(db, { BITBUCKET_TOKEN: "t", BITBUCKET_TOKEN_EXPIRES_AT: "soon" })).toBeNull();
    await db.execute(sql`truncate bitbucket_connections`);

    await db.insert(azureDevOpsConnections).values({ organizationId, webUrl: "https://dev.azure.com", organization: "acme", authKind: "pat", secretEnc: "x", username: "bot", webhookSecretEnc: "x", secretExpiresAt: "2027-01-15" });
    expect(await currentCredentialExpiry(db, {})).toMatchObject({ host: "azure-devops", what: "personal access token", expiresOn: "2027-01-15" });
    await db.update(azureDevOpsConnections).set({ authKind: "managed-identity" });
    expect(await currentCredentialExpiry(db, {})).toBeNull();
    await db.execute(sql`truncate azure_devops_connections`);

    await db.insert(gitlabConnections).values({ organizationId, webUrl: "https://gitlab.com", username: "bot", tokenEnc: "x", webhookSecretEnc: "x", tokenExpiresAt: "2027-04-01" });
    expect(await currentCredentialExpiry(db, {})).toMatchObject({ host: "gitlab", expiresOn: "2027-04-01" });
    expect(await currentCredentialExpiry(db, { GITLAB_TOKEN: "t" }, async () => "2027-05-01")).toMatchObject({ host: "gitlab", expiresOn: "2027-05-01", source: "env" });
    expect(await currentCredentialExpiry(db, { GITLAB_TOKEN: "t", GUSTWORK_HOSTED: "1" })).toBeNull();
  });

  it("reads every connected host's credential, the default first (gustwork#212)", async () => {
    await db.execute(sql`truncate gitlab_connections, bitbucket_connections, azure_devops_connections`);
    await db.insert(gitlabConnections).values({ organizationId, webUrl: "https://gitlab.com", username: "bot", tokenEnc: "x", webhookSecretEnc: "x", tokenExpiresAt: "2027-04-01" });
    await db.insert(bitbucketConnections).values({ organizationId, webUrl: "https://bitbucket.org", username: "bot", tokenEnc: "x", webhookSecretEnc: "x", tokenExpiresAt: "2027-02-01" });
    const all = await credentialExpiries(db, { GITHUB_APP_ID: "1" });
    expect(all.map((e) => [e.host, e.expiresOn])).toEqual([
      ["gitlab", "2027-04-01"],
      ["bitbucket", "2027-02-01"],
    ]);
    // The connection stored first stays the default when GitHub is added in .env: GitLab's token is the default's.
    expect(await currentCredentialExpiry(db, { GITHUB_APP_ID: "1" })).toMatchObject({ host: "gitlab", expiresOn: "2027-04-01" });
    // GUSTWORK_CODE_HOST still moves the default, and GitHub's App has no expiry.
    expect(await currentCredentialExpiry(db, { GITHUB_APP_ID: "1", GUSTWORK_CODE_HOST: "github" })).toBeNull();
  });
});
