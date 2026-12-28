/** HALL-95: a delivery is remembered only once it did something, and a claim that was never finished doesn't lose its retry. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const broken = vi.hoisted(() => ({ release: false, finish: false, prune: false, claim: false }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@gustwork/db", async () => {
  const fake = await import("@/test/fake-deliveries");
  const down = () => Promise.reject(new Error("database is down"));
  return {
    claimDelivery: (...a: Parameters<typeof fake.claimDelivery>) => (broken.claim ? down() : fake.claimDelivery(...a)),
    finishDelivery: (...a: Parameters<typeof fake.finishDelivery>) => (broken.finish ? down() : fake.finishDelivery(...a)),
    releaseDelivery: (...a: Parameters<typeof fake.releaseDelivery>) => (broken.release ? down() : fake.releaseDelivery(...a)),
    pruneDeliveries: (...a: Parameters<typeof fake.pruneDeliveries>) => (broken.prune ? down() : fake.pruneDeliveries(...a)),
  };
});

const { deliveryKey, onceDelivered } = await import("./webhook-deliveries");
const { forgetDeliveries } = await import("@/test/fake-deliveries");

const acted = () => Promise.resolve(Response.json({ ok: true, started: "plan" }, { status: 202 }));
const calls = () => {
  const handle = vi.fn(acted);
  return { handle, deliver: (id = "d-1") => onceDelivered("github", id, handle) };
};
const MINUTE = 60_000;

beforeEach(() => {
  forgetDeliveries();
  Object.assign(broken, { release: false, finish: false, prune: false, claim: false });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-07T12:00:00Z"));
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("onceDelivered", () => {
  it("handles a delivery once and acknowledges every later copy", async () => {
    const { handle, deliver } = calls();
    expect((await deliver()).status).toBe(202);
    const again = await deliver();
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ok: true, skipped: "already handled" });
    vi.advanceTimersByTime(60 * MINUTE);
    expect(await (await deliver()).json()).toEqual({ ok: true, skipped: "already handled" });
    expect((await deliver("d-2")).status).toBe(202);
    expect(handle).toHaveBeenCalledTimes(2);
  });

  it("answers 503 to a copy that arrives while the first is being handled, so the host sends it again", async () => {
    let finish!: (r: Response) => void;
    const handle = vi.fn(() => new Promise<Response>((resolve) => (finish = resolve)));
    const first = onceDelivered("gitlab", "key-1", handle);
    await vi.waitFor(() => expect(handle).toHaveBeenCalledTimes(1));
    const copy = await onceDelivered("gitlab", "key-1", handle);
    expect(copy.status).toBe(503);
    expect(copy.headers.get("retry-after")).toBe("120");
    finish(Response.json({ ok: true }, { status: 202 }));
    expect((await first).status).toBe(202);
    expect(await (await onceDelivered("gitlab", "key-1", handle)).json()).toEqual({ ok: true, skipped: "already handled" });
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it("handles the retry of a delivery whose handling threw", async () => {
    const handle = vi.fn(acted).mockRejectedValueOnce(new Error("boom"));
    await expect(onceDelivered("gitlab", "key-1", handle)).rejects.toThrow("boom");
    expect((await onceDelivered("gitlab", "key-1", handle)).status).toBe(202);
  });

  it("handles the retry when the database dropped mid-handling and the delivery could not be forgotten", async () => {
    const handle = vi.fn(acted).mockRejectedValueOnce(new Error("database is down"));
    broken.release = true;
    await expect(onceDelivered("gitlab", "key-1", handle)).rejects.toThrow("database is down");
    broken.release = false;
    // Too soon to tell it from a copy in flight: the host is asked to come back.
    expect((await onceDelivered("gitlab", "key-1", handle)).status).toBe(503);
    vi.advanceTimersByTime(2 * MINUTE + 1000);
    expect((await onceDelivered("gitlab", "key-1", handle)).status).toBe(202);
    expect(await (await onceDelivered("gitlab", "key-1", handle)).json()).toEqual({ ok: true, skipped: "already handled" });
    expect(handle).toHaveBeenCalledTimes(2);
  });

  it("handles the retry of a delivery the process stopped on", async () => {
    // The web process was killed while handling: nothing after the claim ran.
    const { claimDelivery } = await import("@/test/fake-deliveries");
    expect(await claimDelivery({}, "bitbucket", "sha256:abc", new Date())).toBe("claimed");
    const handle = vi.fn(acted);
    expect((await onceDelivered("bitbucket", "sha256:abc", handle)).status).toBe(503);
    vi.advanceTimersByTime(2 * MINUTE + 1000);
    expect((await onceDelivered("bitbucket", "sha256:abc", handle)).status).toBe(202);
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it("forgets a delivery answered with a skipped reason, so sending it again after fixing the cause acts", async () => {
    const handle = vi
      .fn(acted)
      .mockResolvedValueOnce(Response.json({ ok: true, skipped: "No workspace in Gustwork uses acme/api." }))
      .mockResolvedValueOnce(Response.json({ ok: true, skipped: "No workspace in Gustwork uses acme/api." }));
    expect(await (await onceDelivered("github", "d-1", handle)).json()).toEqual({ ok: true, skipped: "No workspace in Gustwork uses acme/api." });
    expect(await (await onceDelivered("github", "d-1", handle)).json()).toEqual({ ok: true, skipped: "No workspace in Gustwork uses acme/api." });
    expect((await onceDelivered("github", "d-1", handle)).status).toBe(202);
    expect(await (await onceDelivered("github", "d-1", handle)).json()).toEqual({ ok: true, skipped: "already handled" });
    expect(handle).toHaveBeenCalledTimes(3);
  });

  it("forgets a delivery answered with an error status", async () => {
    const handle = vi.fn(acted).mockResolvedValueOnce(Response.json({ error: "not now" }, { status: 500 }));
    expect((await onceDelivered("github", "d-1", handle)).status).toBe(500);
    expect((await onceDelivered("github", "d-1", handle)).status).toBe(202);
  });

  it("returns the handler's response with its body unread", async () => {
    const { deliver } = calls();
    expect(await (await deliver()).json()).toEqual({ ok: true, started: "plan" });
  });

  it("still answers when pruning old deliveries fails, and the delivery stays handled", async () => {
    const { handle, deliver } = calls();
    broken.prune = true;
    expect((await deliver()).status).toBe(202);
    expect(await (await deliver()).json()).toEqual({ ok: true, skipped: "already handled" });
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it("still answers when the delivery can't be recorded as handled; a copy after two minutes is handled again", async () => {
    const { handle, deliver } = calls();
    broken.finish = true;
    expect((await deliver()).status).toBe(202);
    broken.finish = false;
    expect((await deliver()).status).toBe(503);
    vi.advanceTimersByTime(2 * MINUTE + 1000);
    expect((await deliver()).status).toBe(202);
    expect(handle).toHaveBeenCalledTimes(2);
  });

  it("fails the delivery when it can't be claimed, without handling it", async () => {
    const { handle, deliver } = calls();
    broken.claim = true;
    await expect(deliver()).rejects.toThrow("database is down");
    expect(handle).not.toHaveBeenCalled();
  });
});

describe("deliveryKey", () => {
  const body = Buffer.from('{"a":1}');
  it("uses the host's id when it sends a usable one, else a hash of the event and body", () => {
    expect(deliveryKey(" d-1 ", "issues", body)).toBe("d-1");
    const hashed = deliveryKey(null, "issues", body);
    expect(hashed).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(deliveryKey("", "issues", body)).toBe(hashed);
    expect(deliveryKey("x".repeat(201), "issues", body)).toBe(hashed);
    expect(deliveryKey(null, "issue_comment", body)).not.toBe(hashed);
    expect(deliveryKey(null, "issues", Buffer.from('{"a":2}'))).not.toBe(hashed);
  });
});
