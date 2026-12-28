import { afterEach, beforeEach, expect, it, vi } from "vitest";

/** Whether Postgres answers, and what was done at the start, in order. */
const world = vi.hoisted(() => ({ up: false, did: [] as string[] }));
vi.mock("./schema-check", () => ({ checkSchemaOrExit: async () => (world.did.push(world.up ? "checked" : "no database"), world.up) }));
vi.mock("./first-run", () => ({ announceFirstRun: async () => void world.did.push("announced") }));
vi.mock("./github-poll", () => ({ startGitHubPolling: () => void world.did.push("polling") }));

const { startWithDatabase } = await import("./startup");

beforeEach(() => {
  world.did = [];
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("checks the schema, announces first-run setup and starts polling GitHub, once", async () => {
  world.up = true;
  await startWithDatabase();
  expect(world.did).toEqual(["checked", "announced", "polling"]);
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(world.did).toHaveLength(3);
});

// After a reboot, or when Postgres is upgraded (gustwork#427).
it("starts without its database, and catches up once that answers", async () => {
  world.up = false;
  await startWithDatabase();
  expect(world.did).toEqual(["no database"]);

  // After 5, 15 and 35 seconds, then at most a minute apart.
  await vi.advanceTimersByTimeAsync(35_000);
  expect(world.did).toHaveLength(4);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(world.did).toHaveLength(14);

  world.up = true;
  world.did = [];
  await vi.advanceTimersByTimeAsync(60_000);
  expect(world.did).toEqual(["checked", "announced", "polling"]);
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(world.did).toHaveLength(3);
});
