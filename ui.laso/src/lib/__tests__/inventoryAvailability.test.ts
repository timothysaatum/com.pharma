import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GEBEDOL,
  OTHER_TERMINAL,
  TEST_BRANCH,
  THIS_TERMINAL,
  daysFromNow,
  insertBatch,
  insertInventory,
  insertLease,
  installRealDb,
  rawDb,
  resetTables,
} from "@/lib/__tests__/realDb";

let localRead: typeof import("@/lib/localRead").localRead;
let refreshSellableQuantity: typeof import("@/lib/sellableQty").refreshSellableQuantity;
let getDb: typeof import("@/lib/localDb").getDb;

beforeAll(async () => {
  await installRealDb();
  ({ localRead } = await import("@/lib/localRead"));
  ({ refreshSellableQuantity } = await import("@/lib/sellableQty"));
  ({ getDb } = await import("@/lib/localDb"));
});

beforeEach(() => {
  resetTables([
    "drugs",
    "branch_inventory",
    "drug_batches",
    "stock_leases",
    "sync_meta",
    "event_outbox",
  ]);
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => (k === "laso_terminal_id" ? THIS_TERMINAL : null),
    setItem: () => {},
    removeItem: () => {},
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function readItem() {
  const page = await localRead.getBranchInventory(
    TEST_BRANCH,
    { include_zero_stock: true },
    1,
    25
  );
  expect(page.items).toHaveLength(1);
  return page.items[0];
}

describe("localRead.getBranchInventory availability", () => {
  it("reports on-hand total and sellable-minus-reserved available", async () => {
    const db = await getDb();
    const raw = rawDb();
    insertInventory(raw, { quantity: 150, reserved: 10 });
    insertBatch(raw, { id: "valid", remaining: 100, expiry: daysFromNow(365) });
    insertBatch(raw, { id: "expired", remaining: 50, expiry: daysFromNow(-1) });
    insertLease(raw, { terminalId: OTHER_TERMINAL, leased: 20 });

    await refreshSellableQuantity(db, TEST_BRANCH, GEBEDOL);
    const item = await readItem();

    expect(item.quantity).toBe(150);
    expect(item.sellable_quantity).toBe(80);
    expect(item.reserved_quantity).toBe(10);
    expect(item.available_quantity).toBe(70);
    expect(item.valid_batch_quantity).toBe(80);
  });

  it("makes available equal total when nothing is reserved or leased", async () => {
    const db = await getDb();
    const raw = rawDb();
    insertInventory(raw, { quantity: 120, reserved: 0 });
    insertBatch(raw, { remaining: 120, expiry: daysFromNow(365) });

    await refreshSellableQuantity(db, TEST_BRANCH, GEBEDOL);
    const item = await readItem();

    expect(item.quantity).toBe(120);
    expect(item.sellable_quantity).toBe(120);
    expect(item.available_quantity).toBe(120);
  });

  it("reports zero available when fully reserved", async () => {
    const db = await getDb();
    const raw = rawDb();
    insertInventory(raw, { quantity: 100, reserved: 100 });
    insertBatch(raw, { remaining: 100, expiry: daysFromNow(365) });

    await refreshSellableQuantity(db, TEST_BRANCH, GEBEDOL);
    const item = await readItem();

    expect(item.quantity).toBe(100);
    expect(item.sellable_quantity).toBe(100);
    expect(item.available_quantity).toBe(0);
  });

  it("keeps expired stock in total but reports zero available", async () => {
    const db = await getDb();
    const raw = rawDb();
    insertInventory(raw, { quantity: 50, reserved: 0 });
    insertBatch(raw, { remaining: 50, expiry: daysFromNow(-1) });

    await refreshSellableQuantity(db, TEST_BRANCH, GEBEDOL);
    const item = await readItem();

    expect(item.quantity).toBe(50);
    expect(item.sellable_quantity).toBe(0);
    expect(item.available_quantity).toBe(0);
  });
});
