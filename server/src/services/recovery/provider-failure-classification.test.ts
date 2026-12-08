import { describe, expect, it } from "vitest";
import { classifyAdapterFailureForRecovery } from "./service.js";

describe("classifyAdapterFailureForRecovery", () => {
  it("releases the wait when a stored retry time and the dated reset have both passed", () => {
    const now = new Date("2026-11-13T10:00:00.000Z");
    expect(classifyAdapterFailureForRecovery({
      errorCode: "provider_quota",
      error: "You've hit your weekly limit · resets Nov 12 at 6:49am (UTC)",
      resultJson: { errorFamily: "provider_quota", retryNotBefore: "2026-11-12T06:49:00.000Z" },
    }, now)).toEqual({ kind: "provider_quota", retryAt: now, parsedResetTime: true });
  });
});
