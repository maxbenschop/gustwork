/**
 * Admin → Data as each kind of person sees it, against a real Postgres (PGlite with Gustwork's
 * migrations and row-level security): the page is open to everyone, what is on legal hold and why
 * only to people who can place one (gustwork#417).
 */
import { beforeAll, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/headers", async () => (await import("@/test/admin-actions")).nextHeaders());
vi.mock("next/navigation", async () => (await import("@/test/admin-actions")).nextNavigation());
vi.mock("@/lib/db", async () => (await import("@/test/admin-actions")).requestDb());

const { resetDb, s, signInAs, startDb, system } = await import("@/test/admin-actions");
const { pageText } = await import("@/test/page-text");
const { default: DataPage } = await import("./page");

beforeAll(startDb, 120_000);

it("shows what is on legal hold, and why, only to people who can place a hold (gustwork#417)", async () => {
  const { acme } = await resetDb();
  await system().insert(s.legalHolds).values({ organizationId: acme.org.id, kind: "person", targetId: acme.member.id, targetName: "Someone On Hold", reason: "Case 2026-14", placedByName: acme.owner.name });
  for (const who of [acme.member, acme.viewer, acme.admin]) {
    await signInAs(who);
    const text = await pageText(await DataPage());
    expect(text, who.role).toContain("Legal holds");
    expect(text, who.role).toContain("Only people who can place a legal hold see what is on hold.");
    for (const secret of ["Someone On Hold", "Case 2026-14", acme.member.id]) expect(text, who.role).not.toContain(secret);
  }
  await signInAs(acme.owner);
  const text = await pageText(await DataPage());
  expect(text).toContain("Someone On Hold");
  expect(text).toContain("Case 2026-14");
}, 30_000);
