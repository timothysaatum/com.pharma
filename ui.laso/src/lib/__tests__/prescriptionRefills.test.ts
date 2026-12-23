import { describe, expect, it } from "vitest";
import { formatRefillSummary } from "@/lib/prescriptionRefills";

describe("formatRefillSummary", () => {
  it("labels the counter as remaining refills of the allowed total", () => {
    expect(formatRefillSummary(2, 3)).toBe("2 of 3 refills left");
    expect(formatRefillSummary(0, 3)).toBe("0 of 3 refills left");
  });
});
