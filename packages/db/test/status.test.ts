import { describe, expect, it } from "vitest";
import { runStats } from "../src/status";

const fakeDb = (rows: { status: string; blueprint: string; count: string; oldest: string | null }[]) =>
  ({ execute: async () => ({ rows }) }) as unknown as Parameters<typeof runStats>[0];

describe("runStats", () => {
  it("sums queued runs across blueprints and keeps the oldest wait", async () => {
    const s = await runStats(
      fakeDb([
        { status: "queued", blueprint: "plan", count: "2", oldest: "30.5" },
        { status: "queued", blueprint: "implement-plan", count: "1", oldest: "90" },
        { status: "running", blueprint: "plan", count: "3", oldest: null },
      ]),
    );
    expect(s.queued).toBe(3);
    expect(s.oldestQueuedSeconds).toBe(90);
    expect(s.byStatus).toContainEqual({ status: "running", blueprint: "plan", count: 3 });
  });

  it("reports an empty queue as zero", async () => {
    expect(await runStats(fakeDb([]))).toEqual({ byStatus: [], queued: 0, oldestQueuedSeconds: 0 });
  });
});
