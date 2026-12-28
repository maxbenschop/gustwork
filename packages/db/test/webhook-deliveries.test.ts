/**
 * HALL-95: a webhook delivery is handled once. On PGlite with the real migrations, connected as
 * gustwork_app as the web app is.
 */
import type { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";
import * as schema from "../src/schema";
import { scopedDb } from "../src/tenancy";
import { migratedPglite, pglitePool, pgliteSystemDb } from "../src/testing";
import { claimDelivery, DELIVERY_RETENTION_MS, DELIVERY_STALE_MS, finishDelivery, pruneDeliveries, releaseDelivery } from "../src/webhook-deliveries";
import type { Db } from "../src/index";

describe("webhook deliveries (Postgres)", { timeout: 60_000 }, () => {
  let pg: PGlite;
  let system: Db;
  /** The web app's handle: before a delivery's organization is known, and inside one. */
  const as = (org: string | null) => scopedDb(pglitePool(pg), () => org);

  const T0 = new Date("2026-12-07T12:00:00Z");
  const after = (ms: number) => new Date(T0.getTime() + ms);
  /** Claims a delivery and marks it handled, as a delivery that did its work. */
  const handle = async (db: Db, host: string, id: string, at = T0) => {
    expect(await claimDelivery(db, host, id, at)).toBe("claimed");
    await finishDelivery(db, host, id, at, at);
  };

  beforeAll(async () => {
    pg = await migratedPglite();
    system = pgliteSystemDb(pg);
  });

  it("skips a delivery that was handled, with no organization in scope", async () => {
    const db = as(null);
    await handle(db, "github", "d-1");
    expect(await claimDelivery(db, "github", "d-1", after(1000))).toBe("handled");
    // Handled stays handled, however long ago the claim was.
    expect(await claimDelivery(db, "github", "d-1", after(DELIVERY_STALE_MS * 10))).toBe("handled");
  });

  it("keeps hosts and ids apart", async () => {
    const db = as(null);
    expect(await claimDelivery(db, "gitlab", "d-1", T0)).toBe("claimed");
    expect(await claimDelivery(db, "github", "d-2", T0)).toBe("claimed");
  });

  it("sees a delivery handled from another organization's scope: the id is the host's, not a tenant's", async () => {
    const org = (await system.insert(schema.organizations).values({ name: "Acme", slug: "acme" }).returning())[0]!.id;
    await handle(as(org), "github", "d-3");
    expect(await claimDelivery(as(null), "github", "d-3", after(1000))).toBe("handled");
  });

  it("gives exactly one of two copies arriving together the claim, and tells the other to come back", async () => {
    const db = as(null);
    const got = await Promise.all([claimDelivery(db, "github", "d-4", T0), claimDelivery(db, "github", "d-4", T0)]);
    expect(got.sort()).toEqual(["busy", "claimed"]);
  });

  it("forgets a released delivery, so the retry of a failed one is handled", async () => {
    const db = as(null);
    expect(await claimDelivery(db, "github", "d-5", T0)).toBe("claimed");
    await releaseDelivery(db, "github", "d-5", T0);
    expect(await claimDelivery(db, "github", "d-5", after(1000))).toBe("claimed");
  });

  it("lets a claim that was never finished be taken over once it is stale: the process died, or the release failed", async () => {
    const db = as(null);
    expect(await claimDelivery(db, "gitlab", "d-6", T0)).toBe("claimed");
    expect(await claimDelivery(db, "gitlab", "d-6", after(DELIVERY_STALE_MS - 1000))).toBe("busy");
    const retry = after(DELIVERY_STALE_MS + 1000);
    expect(await claimDelivery(db, "gitlab", "d-6", retry)).toBe("claimed");
    // The new claim holds like any other.
    expect(await claimDelivery(db, "gitlab", "d-6", after(DELIVERY_STALE_MS + 2000))).toBe("busy");
    await finishDelivery(db, "gitlab", "d-6", retry);
    expect(await claimDelivery(db, "gitlab", "d-6", after(DELIVERY_STALE_MS * 5))).toBe("handled");
  });

  it("leaves a claim alone when the copy it was taken over from finishes or fails late", async () => {
    const db = as(null);
    expect(await claimDelivery(db, "gitlab", "d-7", T0)).toBe("claimed");
    const retry = after(DELIVERY_STALE_MS + 1000);
    expect(await claimDelivery(db, "gitlab", "d-7", retry)).toBe("claimed");
    await releaseDelivery(db, "gitlab", "d-7", T0);
    expect(await claimDelivery(db, "gitlab", "d-7", after(DELIVERY_STALE_MS + 2000))).toBe("busy");
    await finishDelivery(db, "gitlab", "d-7", T0);
    expect(await claimDelivery(db, "gitlab", "d-7", after(DELIVERY_STALE_MS + 3000))).toBe("busy");
  });

  it("doesn't forget a handled delivery on a release", async () => {
    const db = as(null);
    await handle(db, "github", "d-8");
    await releaseDelivery(db, "github", "d-8", T0);
    expect(await claimDelivery(db, "github", "d-8", after(1000))).toBe("handled");
  });

  it("prunes deliveries older than a week", async () => {
    const db = as(null);
    await handle(db, "github", "old", after(-DELIVERY_RETENTION_MS - 1000));
    await handle(db, "github", "recent", after(-DELIVERY_RETENTION_MS + 60_000));
    await pruneDeliveries(db, T0);
    expect(await claimDelivery(db, "github", "recent", T0)).toBe("handled");
    expect(await claimDelivery(db, "github", "old", T0)).toBe("claimed");
  });
});
