/**
 * The address people open Gustwork at, from the server: `gustwork url` shows and saves it, the way
 * back in when an address was saved that doesn't work (gustwork#411), and `gustwork auth link`
 * doesn't hand out only an address the server has moved away from (gustwork#426).
 */
import { auditEvents, organizations } from "@gustwork/db";
import { asc } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { saveAddress, showAddress, signInLinkText } from "../src/address";
import { testDb, truncateOrganizations } from "./db";

let db: Awaited<ReturnType<typeof testDb>>;
let id: string;

beforeAll(async () => void (db = await testDb()), 120_000);
beforeEach(async () => {
  await truncateOrganizations(db);
  const [row] = await db.insert(organizations).values({ name: "Acme", baseUrl: "https://gustwrok.acme.test", setupCompletedAt: new Date() }).returning();
  id = row!.id;
});

const org = async () => (await db.select().from(organizations))[0]!;
const events = () => db.select().from(auditEvents).orderBy(asc(auditEvents.createdAt));

describe("gustwork url", () => {
  it("shows the address in use", async () => {
    expect(showAddress({ baseUrl: "https://gustwork.acme.test" }, {})).toEqual(["Gustwork's address is https://gustwork.acme.test."]);
    expect(showAddress({ baseUrl: "https://gustwork.acme.test" }, { GUSTWORK_URL: "https://gustwork.acme.test/" })).toHaveLength(1);
  });

  it("says when GUSTWORK_URL is something else, and how to use that", () => {
    const text = showAddress({ baseUrl: "https://gustwrok.acme.test" }, { GUSTWORK_URL: "https://gustwork.acme.test" }).join("\n");
    expect(text).toContain("Gustwork's address is https://gustwrok.acme.test, saved in the app.");
    expect(text).toContain("GUSTWORK_URL is https://gustwork.acme.test.");
    expect(text).toContain("gustwork url https://gustwork.acme.test");
  });

  it("shows GUSTWORK_URL while no address is saved", () => {
    expect(showAddress({ baseUrl: null }, { GUSTWORK_URL: "https://gustwork.acme.test" })).toEqual(["Gustwork's address is https://gustwork.acme.test (GUSTWORK_URL; none is saved in the app)."]);
    expect(showAddress({ baseUrl: null }, {})[0]).toMatch(/^Gustwork has no address yet/);
  });

  it("saves one, and records who did it in the audit log", async () => {
    const r = await saveAddress(db, await org(), "http://10.0.0.5:3000/", "deploy");
    expect(r).toMatchObject({ ok: true });
    expect((await org()).baseUrl).toBe("http://10.0.0.5:3000");
    expect(await events()).toMatchObject([
      {
        organizationId: id,
        action: "sign_in.settings_changed",
        source: "cli",
        actorId: null,
        actorName: "Server (gustwork url)",
        targetId: id,
        changes: [{ field: "Gustwork URL", before: "https://gustwrok.acme.test", after: "http://10.0.0.5:3000" }],
        data: { serverUser: "deploy" },
      },
    ]);
  });

  it("says what else has to change with the host, and that https shuts http out", async () => {
    const moved = await saveAddress(db, await org(), "https://gustwork.acme.test", "deploy");
    expect(moved.lines.join("\n")).toMatch(/identity provider[\s\S]*passkey/);
    expect(moved.lines.join("\n")).not.toMatch(/only over https/);
    // The same host over http: passkeys and redirect URLs are still for that host.
    await saveAddress(db, await org(), "http://gustwork.acme.test", "deploy");
    const secure = await saveAddress(db, await org(), "https://gustwork.acme.test", "deploy");
    expect(secure.lines.join("\n")).toMatch(/only over https[\s\S]*gustwork url http:\/\/gustwork\.acme\.test/);
  });

  it("changes nothing for the address it already has, or for something that isn't one", async () => {
    expect(await saveAddress(db, await org(), "https://gustwrok.acme.test/", "deploy")).toMatchObject({ ok: true, lines: [expect.stringContaining("already")] });
    expect(await saveAddress(db, await org(), "gustwork.acme.test", "deploy")).toMatchObject({ ok: false, lines: [expect.stringContaining("Start it with https:// or http://")] });
    expect(await saveAddress(db, await org(), "ftp://gustwork.acme.test", "deploy")).toMatchObject({ ok: false });
    expect((await org()).baseUrl).toBe("https://gustwrok.acme.test");
    expect(await events()).toEqual([]);
  });
});

describe("the link of gustwork auth link", () => {
  it("is at the saved address", () => {
    expect(signInLinkText({ baseUrl: "https://gustwork.acme.test" }, { GUSTWORK_URL: "https://gustwork.acme.test" }, "tok")).toEqual(["  https://gustwork.acme.test/auth/email?token=tok"]);
    expect(signInLinkText({ baseUrl: null }, { GUSTWORK_URL: "https://gustwork.acme.test/" }, "tok")).toEqual(["  https://gustwork.acme.test/auth/email?token=tok"]);
    expect(signInLinkText({ baseUrl: null }, {}, "tok")).toEqual(["  http://localhost:3000/auth/email?token=tok"]);
  });

  it("is also at GUSTWORK_URL when that is another address, with the command that makes them the same", () => {
    const text = signInLinkText({ baseUrl: "https://gustwrok.acme.test" }, { GUSTWORK_URL: "https://gustwork.acme.test" }, "tok").join("\n");
    expect(text).toContain("  https://gustwrok.acme.test/auth/email?token=tok");
    expect(text).toContain("  https://gustwork.acme.test/auth/email?token=tok");
    expect(text).toContain("gustwork url https://gustwork.acme.test");
  });
});
