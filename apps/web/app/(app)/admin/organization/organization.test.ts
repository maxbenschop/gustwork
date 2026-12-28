/** HALL-54: support access, export and deletion exist only on hosted Gustwork; a self-hosted install answers "not found". */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw Object.assign(new Error("NEXT_NOT_FOUND"), { digest: "NEXT_NOT_FOUND" });
  },
  redirect: (to: string) => {
    throw Object.assign(new Error(`NEXT_REDIRECT ${to}`), { digest: "NEXT_REDIRECT" });
  },
  unstable_rethrow: () => {},
}));
const authorize = vi.fn(async () => {
  throw new Error("must not be reached off hosted");
});
vi.mock("@/lib/auth", () => ({ authorize, organization: authorize, denial: authorize }));
vi.mock("@/lib/audit", () => ({ audit: authorize }));
vi.mock("@/lib/db", () => ({ db: {} }));

afterEach(() => {
  delete process.env.GUSTWORK_HOSTED;
});

describe("Admin → Organization off hosted", () => {
  it("the export route, the page and both actions are not found, before any check or query", async () => {
    const { GET } = await import("./export/route");
    expect((await GET()).status).toBe(404);
    const { default: Page } = await import("./page");
    await expect(Page()).rejects.toThrow("NEXT_NOT_FOUND");
    const { deleteOrganization, endSupportAccess } = await import("./actions");
    await expect(deleteOrganization(new FormData())).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(endSupportAccess("00000000-0000-4000-8000-000000000001")).rejects.toThrow("NEXT_NOT_FOUND");
    expect(authorize).not.toHaveBeenCalled();
  });

  it("nor is the source page", async () => {
    const { default: Source } = await import("../../../(auth)/source/page");
    expect(() => Source()).toThrow("NEXT_NOT_FOUND");
  });
});
