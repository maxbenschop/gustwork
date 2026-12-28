/**
 * Starting a repository blueprint: every run that can ask the person a question
 * must have a session, or the question has nowhere to be answered.
 */
import { readFileSync } from "node:fs";
import { resolveRole, type Actor } from "@gustwork/core";
import { messages, runs, sessions } from "@gustwork/db";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  inserts: [] as { table: unknown; values: Record<string, unknown> }[],
  redirectedTo: "",
  /** What the model was picked for: an agent, or only a review (gustwork#403). */
  use: "",
  /** Whether anything connects the workspace's code host (gustwork#340). */
  connected: true,
}));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: (to: string) => (state.redirectedTo = to), unstable_rethrow: () => {} }));
vi.mock("@/lib/queue", () => ({ enqueueRun: async () => {}, enqueueBlueprintSync: async () => {} }));
vi.mock("@/lib/access", async (orig) => ({
  ...(await orig<typeof import("@/lib/access")>()),
  assertWorkspace: async (_actor: unknown, id: string) => ({ id, name: "Payments API", teamId: null, teamName: null }),
}));
vi.mock("@/lib/code-host", async (orig) => ({
  ...(await orig<typeof import("@/lib/code-host")>()),
  assertConnected: async () => {
    if (!state.connected) throw new Error("GitHub isn't connected.");
  },
}));
/** Team access and budgets have their own tests; here every model and environment is allowed. */
vi.mock("@/lib/policy", () => ({
  runTarget: async (_actor: unknown, _ws: unknown, model: string, environmentId: string | null = null, use = "agent") => {
    state.use = use;
    const [providerId, name] = model.split("::");
    return { providerId, model: name, environmentId };
  },
}));
/** The audit row is checked in actions.test.ts; here the write runs on the same fake db. */
vi.mock("@/lib/audit", async () => {
  const { db } = await import("@/lib/db");
  return { audit: async () => {}, withAudit: async (_who: unknown, write: (tx: unknown) => Promise<unknown>) => write(db) };
});

/** Selects return the blueprint row; inserts are recorded and return the row with an id. */
vi.mock("@/lib/db", () => {
  let n = 0;
  const select = () => {
    const q = { from: () => q, where: () => q, then: (resolve: (v: unknown) => void) => resolve(state.row ? [state.row] : []) };
    return q;
  };
  const insert = (table: unknown) => ({
    values: (values: Record<string, unknown>) => {
      state.inserts.push({ table, values });
      const rows = [{ id: `id-${++n}`, ...values }];
      return { returning: async () => rows, then: (resolve: (v: unknown) => void) => resolve(rows) };
    },
  });
  return { db: { select, insert } };
});

vi.mock("@/lib/auth", async () => {
  const core = await import("@gustwork/core");
  const actor: Actor = { id: "u-owner", name: "owner", role: resolveRole("owner"), teams: [], leads: [] };
  return {
    authorize: async (p: Parameters<typeof core.check>[1]) => {
      core.assertAllowed(core.check(actor, p));
      return actor;
    },
  };
});

const app = await import("./actions");

const WS = "00000000-0000-4000-8000-000000000002";
const BP = "00000000-0000-4000-8000-000000000003";
const example = (file: string) => readFileSync(new URL(`../../../docs/blueprint-examples/${file}`, import.meta.url), "utf8");
const form = (fields: Record<string, string>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries({ model: "00000000-0000-4000-8000-000000000001::m", ...fields })) fd.append(k, v);
  return fd;
};
const inserted = (table: unknown) => state.inserts.filter((i) => i.table === table).map((i) => i.values);

beforeEach(() => {
  state.inserts = [];
  state.redirectedTo = "";
  state.connected = true;
});

describe("runRepoBlueprint", () => {
  it("runs an implement blueprint in a session, so the agent's questions can be answered", async () => {
    state.row = { id: BP, workspaceId: WS, path: ".gustwork/blueprints/upgrade-dependency.yaml", source: example("upgrade-dependency.yaml"), problems: [] };
    await app.runRepoBlueprint(BP, form({ instructions: "react@19" }));

    const [session] = inserted(sessions);
    const [run] = inserted(runs);
    expect(session).toBeDefined();
    expect(run).toMatchObject({ blueprint: "repo:upgrade-dependency", sessionId: "id-1" });
    expect(String(run!.branch)).toMatch(/^gustwork\/upgrade-dependency-[0-9a-f]{6}$/);
    // The person's instructions, then a note linking the session to the run.
    expect(inserted(messages)).toEqual([
      expect.objectContaining({ sessionId: "id-1", role: "user", content: "react@19" }),
      expect.objectContaining({ sessionId: "id-1", role: "assistant", content: expect.stringContaining(String(run!.branch)), runId: expect.any(String) }),
    ]);
    expect(state.redirectedTo).toBe(`/w/${WS}/s/id-1`);
    expect(state.use).toBe("agent");
  });

  it("runs a review blueprint without a session, on the pull request's head", async () => {
    const source = readFileSync(new URL("../../../blueprints/review-pr.yaml", import.meta.url), "utf8");
    state.row = { id: BP, workspaceId: WS, path: ".gustwork/blueprints/review-pr.yaml", source, problems: [] };
    await app.runRepoBlueprint(BP, form({ instructions: "look", prNumber: "7" }));
    expect(inserted(sessions)).toEqual([]);
    expect(inserted(runs)[0]).toMatchObject({ sessionId: null, branch: "refs/pull/7/head" });
    // It has no step with an agent, so a model agents can't run on will do.
    expect(state.use).toBe("review");
  });

  it("creates no session and no run while the code host isn't connected (gustwork#340)", async () => {
    state.connected = false;
    state.row = { id: BP, workspaceId: WS, path: ".gustwork/blueprints/upgrade-dependency.yaml", source: example("upgrade-dependency.yaml"), problems: [] };
    expect(await app.runRepoBlueprint(BP, form({ instructions: "react@19" }))).toMatchObject({ ok: false, error: "GitHub isn't connected." });
    expect(state.inserts).toEqual([]);
  });
});
