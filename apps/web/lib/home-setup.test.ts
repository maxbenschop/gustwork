import { resolveRole, SETUP_STEPS, type AnyPermission, type BuiltinRole, type SetupChecklist, type SetupState, type SetupStepId } from "@gustwork/core";
import { describe, expect, it, vi } from "vitest";
import { homeSetupSteps, ownSetup, type HomeSetupFacts } from "./home-setup";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ db: {}, currentOrganizationId: async () => "" }));
const { STEP_PERMISSION } = await import("./setup");

const fresh: HomeSetupFacts = { models: 0, workspaces: 0, sessions: 0, handedOff: 0, newSession: null };
const as = (role: BuiltinRole) => (p: AnyPermission) => resolveRole(role).permissions.has(p);
const stepsFor = (may: (p: AnyPermission) => boolean, facts: Partial<HomeSetupFacts> = {}) =>
  homeSetupSteps({ ...fresh, ...facts }, { manageModels: may("manage_models"), manageWorkspaces: may("manage_workspaces"), writePlans: may("write_plans"), handOff: may("hand_off") });
const ids = (steps: { id: string }[]) => steps.map((s) => s.id);

describe("homeSetupSteps", () => {
  it("gives a viewer no steps, whatever is set up", () => {
    expect(stepsFor(as("viewer"))).toEqual([]);
    expect(stepsFor(as("viewer"), { models: 1, workspaces: 1, newSession: "/w/1/new" })).toEqual([]);
  });

  it("gives a member only the session and hand-off steps", () => {
    expect(ids(stepsFor(as("member")))).toEqual(["session", "hand_off"]);
  });

  it("follows single permissions, as in a custom role", () => {
    expect(ids(stepsFor((p) => p === "manage_models"))).toEqual(["model"]);
    expect(ids(stepsFor((p) => p === "manage_workspaces"))).toEqual(["workspace"]);
  });

  it("is empty once this person's own steps are done, even when others are left", () => {
    expect(stepsFor(as("member"), { sessions: 1, handedOff: 1 })).toEqual([]);
    expect(ids(stepsFor(as("member"), { sessions: 1 }))).toEqual(["session", "hand_off"]);
  });

  it("never links to Home, with or without a workspace", () => {
    for (const newSession of [null, "/w/1/new"]) {
      const steps = stepsFor(() => true, { newSession });
      expect(steps).toHaveLength(4);
      for (const s of steps) expect(s.href === null || /^\/[^?#]/.test(s.href), s.id).toBe(true);
      expect(steps.find((s) => s.id === "session")!.href).toBe(newSession);
    }
  });
});

describe("ownSetup", () => {
  const checklist = (state: (id: SetupStepId) => SetupState): SetupChecklist => {
    const steps = SETUP_STEPS.map((s) => ({ ...s, state: state(s.id), detail: "", verified: true }));
    return { steps, next: steps[0]!, complete: false, done: 0, total: steps.filter((s) => !s.optional).length };
  };

  it("gives an owner every step", () => {
    const own = ownSetup(checklist(() => "todo"), STEP_PERMISSION, as("owner"))!;
    expect(ids(own.steps)).toEqual(ids([...SETUP_STEPS]));
    expect(own.next!.id).toBe("github");
  });

  it("leaves the owner's steps out for an admin, and counts only the admin's", () => {
    const own = ownSetup(checklist((id) => (id === "model" ? "done" : "todo")), STEP_PERMISSION, as("admin"))!;
    expect(ids(own.steps)).toEqual(ids(SETUP_STEPS.filter((s) => s.id !== "github" && s.id !== "sign_in")));
    expect(own.next!.id).not.toBe("model");
    expect(own.done).toBe(1);
    expect(own.total).toBe(own.steps.filter((s) => !s.optional).length);
  });

  it("is null when only someone else's steps, or optional ones, are left", () => {
    const optional = new Set(SETUP_STEPS.filter((s) => s.optional).map((s) => s.id));
    expect(ownSetup(checklist((id) => (id === "github" || optional.has(id) ? "todo" : "done")), STEP_PERMISSION, as("admin"))).toBeNull();
  });
});
