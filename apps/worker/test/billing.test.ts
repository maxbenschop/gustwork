import { describe, expect, it } from "vitest";
import { billingProviderFromEnv } from "../src/billing";

describe("billing provider setting", () => {
  it("sends nothing by default, logs with `log`, and refuses anything else", async () => {
    expect(billingProviderFromEnv({})).toBeNull();
    expect(billingProviderFromEnv({ GUSTWORK_BILLING_PROVIDER: "none" })).toBeNull();
    const lines: string[] = [];
    const log = billingProviderFromEnv({ GUSTWORK_BILLING_PROVIDER: "log" }, (l) => lines.push(l))!;
    await log.reportDailyUsage({ organizationId: "o", day: "2026-12-01", sandboxSeconds: 90, storageBytes: null, seats: 3 }, { idempotencyKey: "o:2026-12-01" });
    expect(lines).toEqual(["[billing] 2026-12-01 o: 90 sandbox seconds, ? bytes stored, 3 seats (o:2026-12-01)"]);
    expect(() => billingProviderFromEnv({ GUSTWORK_BILLING_PROVIDER: "stripe" })).toThrow(/must be "none" or "log"/);
  });
});
