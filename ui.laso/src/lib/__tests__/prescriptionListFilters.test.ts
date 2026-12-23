import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { daysFromNow, installRealDb, rawDb, resetTables } from "@/lib/__tests__/realDb";

let localRead: typeof import("@/lib/localRead").localRead;

beforeAll(async () => {
  await installRealDb();
  ({ localRead } = await import("@/lib/localRead"));
});

beforeEach(() => {
  resetTables(["prescriptions", "sales", "customers"]);
});
function addRx(id: string, number: string, status: string, expiry: string) {
  rawDb()
    .prepare("INSERT INTO prescriptions (id, prescription_number, expiry_date, status) VALUES (?,?,?,?)")
    .run(id, number, expiry, status);
}

function numbers(page: { items: Array<{ prescription_number: string }> }) {
  return page.items.map((rx) => rx.prescription_number).sort();
}
describe("localRead.searchPrescriptions status and expiry filters", () => {
  it("returns every status when status_filter is empty and hides expired dates", async () => {
    addRx("rx-active", "RX-ACTIVE", "active", daysFromNow(30));
    addRx("rx-filled", "RX-FILLED", "filled", daysFromNow(30));
    addRx("rx-cancelled", "RX-CANCELLED", "cancelled", daysFromNow(30));
    addRx("rx-archived", "RX-ARCHIVED", "filled", daysFromNow(-1));

    const page = await localRead.searchPrescriptions(
      { status_filter: "", include_expired: false },
      1,
      100
    );

    expect(numbers(page)).toEqual(["RX-ACTIVE", "RX-CANCELLED", "RX-FILLED"]);
  });

  it("includes expired prescriptions when include_expired is true", async () => {
    addRx("rx-active", "RX-ACTIVE", "active", daysFromNow(30));
    addRx("rx-archived", "RX-ARCHIVED", "filled", daysFromNow(-1));

    const page = await localRead.searchPrescriptions(
      { status_filter: "", include_expired: true },
      1,
      100
    );

    expect(numbers(page)).toEqual(["RX-ACTIVE", "RX-ARCHIVED"]);
  });
});
describe("localRead.searchPrescriptions explicit status filter", () => {
  it("still narrows when an explicit status is supplied", async () => {
    addRx("rx-active", "RX-ACTIVE", "active", daysFromNow(30));
    addRx("rx-filled", "RX-FILLED", "filled", daysFromNow(30));

    const page = await localRead.searchPrescriptions(
      { status_filter: "filled", include_expired: false },
      1,
      100
    );

    expect(numbers(page)).toEqual(["RX-FILLED"]);
  });
});
