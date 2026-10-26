import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  GEBEDOL,
  TEST_BRANCH,
  insertInventory,
  installRealDb,
  rawDb,
  resetTables,
} from "@/lib/__tests__/realDb";

const NOW = "2026-10-25T10:00:00.000Z";

type WriteLocal = typeof import("@/lib/localWrite").writeLocal;
let writeLocal: WriteLocal;

function row(id: string) {
  return rawDb()
    .prepare(
      `SELECT quantity, reserved_quantity, sellable_quantity, location,
              selling_price, sync_status, sync_version, synced_at
         FROM branch_inventory WHERE id = ?`,
    )
    .get(id) as {
      quantity: number;
      reserved_quantity: number;
      sellable_quantity: number;
      location: string | null;
      selling_price: number | null;
      sync_status: string;
      sync_version: number;
      synced_at: string | null;
    } | undefined;
}

beforeAll(async () => {
  await installRealDb();
  ({ writeLocal } = await import("@/lib/localWrite"));
});

beforeEach(() => {
  resetTables(["branch_inventory", "event_outbox"]);
});

describe("writeLocal.branchDrug metadata ownership", () => {
  it("updates location and price without overwriting stock", async () => {
    insertInventory(rawDb(), {
      id: "inv-1",
      quantity: 50,
      reserved: 5,
      sellable: 45,
    });

    await writeLocal.branchDrug(
      {
        id: "inv-1",
        branch_id: TEST_BRANCH,
        drug_id: GEBEDOL,
        quantity: 999,
        reserved_quantity: 999,
        location: "Aisle 2",
        selling_price: 12.5,
        sync_status: "synced",
        sync_version: 4,
        synced_at: NOW,
        created_at: NOW,
        updated_at: NOW,
      } as never,
      "update",
    );

    expect(row("inv-1")).toMatchObject({
      quantity: 50,
      reserved_quantity: 5,
      sellable_quantity: 45,
      location: "Aisle 2",
      selling_price: 12.5,
      sync_status: "pending",
      sync_version: 4,
      synced_at: null,
    });
  });

  it("creates a new branch/drug link with zero stock", async () => {
    await writeLocal.branchDrug(
      {
        id: "inv-2",
        branch_id: TEST_BRANCH,
        drug_id: GEBEDOL,
        quantity: 999,
        reserved_quantity: 7,
        location: "Shelf A",
        selling_price: 3,
        sync_status: "synced",
        sync_version: 1,
        synced_at: null,
        created_at: NOW,
        updated_at: NOW,
      } as never,
      "create",
    );

    expect(row("inv-2")).toMatchObject({
      quantity: 0,
      reserved_quantity: 0,
      sellable_quantity: 0,
      location: "Shelf A",
      selling_price: 3,
      sync_status: "pending",
    });
  });
});
