/** Refused attempts at sensitive actions are written to the audit log (#9). */
import { ForbiddenError, resolveRole } from "@gustwork/core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const recorded = vi.hoisted(() => ({ events: [] as { action: string; data?: Record<string, unknown> }[], fail: false }));

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("./db", () => ({ db: {} }));
vi.mock("./audit", () => ({
  audit: async (_who: unknown, input: { action: string; data?: Record<string, unknown> }) => {
    if (recorded.fail) throw new Error("database down");
    recorded.events.push(input);
  },
}));

const { enforce } = await import("./auth");
const viewer = { id: "u", name: "Vic", email: "v@x", organizationId: "o", role: resolveRole("viewer"), teams: [], leads: [] };
const refused = { allowed: false, reason: "Viewers can't manage models." };

beforeEach(() => {
  recorded.events = [];
  recorded.fail = false;
});

describe("enforce", () => {
  it("records a refused sensitive action, then throws", async () => {
    await expect(enforce(viewer, refused, "manage_models")).rejects.toBeInstanceOf(ForbiddenError);
    expect(recorded.events).toEqual([{ action: "access.denied", data: { permission: "manage_models", reason: refused.reason } }]);
  });

  it("doesn't record routine refusals", async () => {
    await expect(enforce(viewer, { allowed: false, reason: "no" }, "start_sessions")).rejects.toBeInstanceOf(ForbiddenError);
    expect(recorded.events).toEqual([]);
  });

  it("records nothing when allowed", async () => {
    await enforce(viewer, { allowed: true, reason: "Role: Owner" }, "manage_models");
    expect(recorded.events).toEqual([]);
  });

  it("still refuses when the audit log can't be written", async () => {
    recorded.fail = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(enforce(viewer, refused, "manage_models")).rejects.toBeInstanceOf(ForbiddenError);
  });
});
