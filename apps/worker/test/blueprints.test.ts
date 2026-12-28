import type { Blueprint, Forge } from "@gustwork/core";
import { workspaceBlueprints, workspaces } from "@gustwork/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { resolveBlueprint, syncBlueprints } from "../src/blueprints";
import { scopedTestDb } from "./scoped-db";

/* Which blueprint a run follows, and reading a repository's own (HALL-151: split out of index.ts). */

const { db, system, orgId, close } = await scopedTestDb();
afterAll(close);

const research = { name: "research", steps: [] } as unknown as Blueprint;
const server = new Map([["research", research]]);

const REPO_BLUEPRINT = `name: lint-fix
use: implement
steps:
  - { id: sandbox, kind: provision }
  - { id: lint, kind: run, cmd: npm run lint }
`;

describe("resolveBlueprint", () => {
  it("a server blueprint by name", () => {
    expect(resolveBlueprint(server, { blueprint: "research", inputs: {} })).toBe(research);
  });

  it("an unknown name throws, naming it", () => {
    expect(() => resolveBlueprint(server, { blueprint: "nope", inputs: {} })).toThrow('unknown blueprint "nope"');
  });

  it("a repository's own from the copy saved on the run, and throws without one", () => {
    expect(() => resolveBlueprint(server, { blueprint: "repo:lint-fix", inputs: {} })).toThrow("run of repo:lint-fix has no blueprint source");
    expect(resolveBlueprint(server, { blueprint: "repo:lint-fix", inputs: { blueprintSource: REPO_BLUEPRINT } }).name).toBe("lint-fix");
  });
});

describe("syncBlueprints", () => {
  let wsId: string;
  beforeEach(async () => {
    await system.execute(sql`truncate workspaces cascade`);
    const [ws] = await system.insert(workspaces).values({ organizationId: orgId, name: "API", repo: "acme/api", baseBranch: "main" }).returning();
    wsId = ws!.id;
  });

  /** A forge whose repository holds `files` (path → content). */
  const forgeWith = (files: Record<string, string>, fail?: Error): Pick<Forge, "readFiles"> => ({
    readFiles: async ({ dir, match }) => {
      if (fail) throw fail;
      return Object.entries(files)
        .filter(([path]) => path.slice(0, Math.max(0, path.lastIndexOf("/"))) === dir && match(path.slice(path.lastIndexOf("/") + 1)))
        .map(([path, content]) => ({ path, content }));
    },
  });

  it("a read that fails keeps the stored copies and records why", async () => {
    await syncBlueprints(db, wsId, () => forgeWith({}, new Error("GitHub isn't connected")) as Forge);
    const [ws] = await system.select().from(workspaces).where(eq(workspaces.id, wsId));
    expect(ws!.blueprintsSyncError).toContain("GitHub isn't connected");
    expect(ws!.blueprintsSyncedAt).toBeInstanceOf(Date);
  });

  it("stores the repository's blueprints and its CODEOWNERS", async () => {
    await syncBlueprints(db, wsId, () => forgeWith({ ".gustwork/blueprints/lint-fix.yml": REPO_BLUEPRINT, ".github/CODEOWNERS": "* @acme/platform\n" }) as Forge);
    const stored = await system.select().from(workspaceBlueprints).where(eq(workspaceBlueprints.workspaceId, wsId));
    expect(stored.map((b) => ({ path: b.path, name: b.name, problems: b.problems }))).toEqual([{ path: ".gustwork/blueprints/lint-fix.yml", name: "lint-fix", problems: [] }]);
    const [ws] = await system.select().from(workspaces).where(eq(workspaces.id, wsId));
    expect(ws!.codeowners).toBe("* @acme/platform\n");
    expect(ws!.blueprintsSyncError).toBeNull();
  });

  // Read as UTF-8, every second character of such a file is a NUL (gustwork#454).
  it("stores a file saved as UTF-16 with what is wrong with it, next to the good ones", async () => {
    const utf16 = (text: string) => Buffer.from(`\ufeff${text}`, "utf16le").toString("utf8");
    await syncBlueprints(db, wsId, () => forgeWith({ ".gustwork/blueprints/lint-fix.yml": REPO_BLUEPRINT, ".gustwork/blueprints/windows.yml": utf16(REPO_BLUEPRINT), "CODEOWNERS": utf16("* @acme/platform\n") }) as Forge);
    const stored = await system.select().from(workspaceBlueprints).where(eq(workspaceBlueprints.workspaceId, wsId));
    expect(stored.map((b) => [b.path, b.problems.length > 0])).toEqual([[".gustwork/blueprints/lint-fix.yml", false], [".gustwork/blueprints/windows.yml", true]]);
    const [ws] = await system.select().from(workspaces).where(eq(workspaces.id, wsId));
    expect(ws!.blueprintsSyncError).toBeNull();
  });

  it("a workspace that no longer exists is skipped", async () => {
    await expect(syncBlueprints(db, "00000000-0000-4000-8000-000000000000", () => forgeWith({}) as Forge)).resolves.toBeUndefined();
  });

  it("a repository without blueprints clears the stored copies and the error", async () => {
    await system.insert(workspaceBlueprints).values({ workspaceId: wsId, path: ".gustwork/blueprints/old.yml", name: "old", source: "x", problems: [] });
    await system.update(workspaces).set({ blueprintsSyncError: "earlier" }).where(eq(workspaces.id, wsId));
    await syncBlueprints(db, wsId, () => forgeWith({}) as Forge);
    expect(await system.select().from(workspaceBlueprints)).toEqual([]);
    const [ws] = await system.select().from(workspaces).where(eq(workspaces.id, wsId));
    expect(ws!.blueprintsSyncError).toBeNull();
  });
});
