import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { daysFromNow, installRealDb, rawDb, resetTables } from "@/lib/__tests__/realDb";

let localRead: typeof import("@/lib/localRead").localRead;
let formatRefillSummary: typeof import("@/lib/prescriptionRefills").formatRefillSummary;

beforeAll(async () => {
  await installRealDb();
  ({ localRead } = await import("@/lib/localRead"));
  ({ formatRefillSummary } = await import("@/lib/prescriptionRefills"));
});

beforeEach(() => {
  resetTables(["prescriptions", "sales", "customers"]);
});
function addRx(id: string, number: string, status: string, expiry: string, remaining = 3) {
  rawDb()
    .prepare(
      "INSERT INTO prescriptions (id, prescription_number, expiry_date, status, refills_allowed, refills_remaining) VALUES (?,?,?,?,3,?)"
    )
    .run(id, number, expiry, status, remaining);
}

describe("prescription list and refills eval", () => {
  it("shows every unexpired status under All statuses and labels refills as remaining", async () => {
    addRx("rx-active", "RX-ACTIVE", "active", daysFromNow(30));
    addRx("rx-filled", "RX-FILLED", "filled", daysFromNow(30), 0);
    addRx("rx-cancelled", "RX-CANCELLED", "cancelled", daysFromNow(30));
    addRx("rx-expired", "RX-EXPIRED", "filled", daysFromNow(-1));

    const page = await localRead.searchPrescriptions(
      { status_filter: "", include_expired: false },
      1,
      100
    );

    expect(page.items.map((rx: { prescription_number: string }) => rx.prescription_number).sort())
      .toEqual(["RX-ACTIVE", "RX-CANCELLED", "RX-FILLED"]);

    const filled = page.items.find(
      (rx: { prescription_number: string }) => rx.prescription_number === "RX-FILLED"
    );
    expect(formatRefillSummary(filled.refills_remaining, filled.refills_allowed)).toBe(
      "0 of 3 refills left"
    );
    expect(filled.dispensed_count).toBe(0);
  });
});
