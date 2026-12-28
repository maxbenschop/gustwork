import { ForbiddenError } from "@gustwork/core";
import { describe, expect, it, vi } from "vitest";

const rethrown = vi.hoisted(() => ({ signal: null as unknown }));
vi.mock("next/navigation", () => ({
  unstable_rethrow: (e: unknown) => {
    if (e === rethrown.signal) throw e;
  },
}));

const { attempt, describeError, UserError } = await import("./result");

const pg = (code: string) => Object.assign(new Error("Failed query: insert into ..."), { cause: Object.assign(new Error("duplicate key value violates unique constraint"), { code }) });

describe("describeError", () => {
  it("keeps a UserError's message and field", () => {
    expect(describeError(new UserError("Give it a name.", "name"))).toEqual({ error: "Give it a name.", field: "name" });
  });

  it("marks a refusal as forbidden", () => {
    expect(describeError(new ForbiddenError("You can't do that."))).toEqual({ error: "You can't do that.", forbidden: true });
  });

  it("explains unique and foreign-key violations without the SQL", () => {
    expect(describeError(pg("23505")).error).toBe("That name is already in use. Pick another one.");
    expect(describeError(pg("23503")).error).toBe("Something else still uses this, so it can't be changed.");
    expect(describeError(Object.assign(new Error("x"), { code: "23505" })).error).toContain("already in use");
  });

  it("never returns the text of another database error or a failed query", () => {
    for (const e of [pg("40001"), new Error("Failed query: select secret from providers")]) {
      const { error } = describeError(e);
      expect(error).not.toMatch(/query|select|constraint/i);
    }
  });

  it("ignores a code that isn't a Postgres one, and has a message for non-errors", () => {
    expect(describeError(Object.assign(new Error("Socket closed"), { code: "ECONNRESET" })).error).toBe("Socket closed");
    expect(describeError("boom").error).toBe("That didn't work. Try again in a moment.");
    expect(describeError(new Error("")).error).toBe("That didn't work. Try again in a moment.");
  });
});

describe("attempt", () => {
  it("wraps what the body returns", async () => {
    expect(await attempt(async () => 7)).toEqual({ ok: true, data: 7 });
  });

  it("turns a failure into a result and logs only the unexpected ones", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await attempt(async () => Promise.reject(new UserError("Too long.", "title")))).toEqual({ ok: false, error: "Too long.", field: "title" });
    expect(await attempt(async () => Promise.reject(new ForbiddenError("No.")))).toEqual({ ok: false, error: "No.", forbidden: true });
    expect(log).not.toHaveBeenCalled();
    expect(await attempt(async () => Promise.reject(pg("23505")))).toMatchObject({ ok: false });
    expect(log).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });

  it("lets Next.js redirects and not-found signals through", async () => {
    rethrown.signal = Object.assign(new Error("NEXT_REDIRECT"), { digest: "NEXT_REDIRECT;replace;/;307;" });
    await expect(attempt(async () => Promise.reject(rethrown.signal))).rejects.toBe(rethrown.signal);
  });
});
