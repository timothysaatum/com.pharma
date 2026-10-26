import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { EventEnvelope } from "@/lib/eventEnvelope";
import type {
  BranchInventoryWithDetails,
  DrugBatch,
  PaginatedResponse,
} from "@/types";
import {
  GEBEDOL,
  TEST_BRANCH,
  daysFromNow,
  insertBatch,
  insertInventory,
  installRealDb,
  rawDb,
  resetTables,
} from "@/lib/__tests__/realDb";

const ORG = "2d060ef8-a302-447c-91f4-b2fd30268341";
const USER = "bae475d9-994a-4d5b-abb2-32aa4b082602";
const SALE_1 = "4ea1562f-840f-4bc1-bba9-6eeabc1ee50f";
const SALE_2 = "5fb2673a-9510-5cd2-ccba-7ffbcd2ff61f";
const NOW = "2026-10-25T10:00:00.000Z";
const EXPIRY = daysFromNow(365);

const mocks = vi.hoisted(() => ({
  pullEvents: vi.fn(),
  getBranchInventory: vi.fn(),
  getBatches: vi.fn(),
}));

vi.mock("@/api/sync", () => ({
  syncApi: { pullEvents: mocks.pullEvents },
}));

vi.mock("@/api/inventory", () => ({
  inventoryApi: {
    getBranchInventory: mocks.getBranchInventory,
    getBatches: mocks.getBatches,
  },
}));

type Repair = typeof import("@/lib/saleProjectionRepair");
let repair: Repair;

const ITEM = {
  item_id: "item-1",
  drug_id: GEBEDOL,
  batch_id: "batch-1",
  drug_name: "Gebedol",
  quantity: 2,
  unit_price: 5,
  discount_amount: 0,
  subtotal: 10,
  total_price: 10,
};

function page<T>(
  items: T[],
  hasNext = false,
  pageNumber = 1,
): PaginatedResponse<T> {
  return {
    items,
    total: items.length,
    page: pageNumber,
    page_size: 200,
    total_pages: hasNext ? pageNumber + 1 : pageNumber,
    has_next: hasNext,
    has_prev: pageNumber > 1,
  };
}

function serverInventory(
  quantity: number,
  overrides: Partial<BranchInventoryWithDetails> = {},
): BranchInventoryWithDetails {
  return {
    id: "srv-inv-1",
    branch_id: TEST_BRANCH,
    drug_id: GEBEDOL,
    quantity,
    reserved_quantity: 0,
    location: null,
    selling_price: null,
    sync_status: "synced",
    sync_version: 1,
    synced_at: null,
    created_at: NOW,
    updated_at: NOW,
    drug_name: "Gebedol",
    drug_sku: null,
    drug_unit_price: 5,
    effective_unit_price: 5,
    drug_reorder_level: 0,
    branch_name: "Main",
    branch_code: "MAIN",
    ...overrides,
  };
}

function serverBatch(
  id: string,
  remaining: number,
  overrides: Partial<DrugBatch> = {},
): DrugBatch {
  return {
    id,
    branch_id: TEST_BRANCH,
    drug_id: GEBEDOL,
    batch_number: "B1",
    quantity: remaining,
    remaining_quantity: remaining,
    manufacturing_date: "2020-01-01",
    expiry_date: EXPIRY,
    cost_price: null,
    selling_price: null,
    supplier: null,
    purchase_order_id: null,
    sync_status: "synced",
    sync_version: 1,
    synced_at: null,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

function insertSale(
  id: string,
  state: "pending" | "applied" | "unknown",
  itemsJson = "[]",
  itemsCount = 0,
): void {
  rawDb()
    .prepare(
      `INSERT INTO sales
         (id, organization_id, branch_id, sale_number, subtotal, total_amount,
          cashier_id, items_json, items_count, stock_effect_state,
          updated_at, created_at)
       VALUES (?,?,?,?,10,10,?,?,?,?,?,?)`,
    )
    .run(
      id,
      ORG,
      TEST_BRANCH,
      `SALE-${id.slice(0, 4)}`,
      USER,
      itemsJson,
      itemsCount,
      state,
      NOW,
      NOW,
    );
}

function insertOutbox(status: string): void {
  rawDb()
    .prepare(
      `INSERT INTO event_outbox
         (event_id, aggregate_type, event_type, aggregate_id, org_id,
          branch_id, authored_by, authored_at, payload, hash_prev, hash_self,
          status)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      crypto.randomUUID(),
      "sale",
      "sale_created",
      SALE_1,
      ORG,
      TEST_BRANCH,
      USER,
      NOW,
      "{}",
      "0".repeat(64),
      "a".repeat(64),
      status,
    );
}

function saleCreated(items: unknown[] = [ITEM]): EventEnvelope {
  return {
    event_id: crypto.randomUUID(),
    aggregate_id: SALE_1,
    aggregate_type: "sale",
    event_type: "sale_created",
    schema_version: 1,
    payload: {
      organization_id: ORG,
      branch_id: TEST_BRANCH,
      items,
    },
    dependencies: [],
    authored_at: NOW,
    authored_by: USER,
    branch_id: TEST_BRANCH,
    org_id: ORG,
    hash_self: "a".repeat(64),
    hash_prev: null,
    seq: 1,
  } as EventEnvelope;
}

function readSale(id: string) {
  return rawDb()
    .prepare(
      `SELECT items_json, items_count, stock_effect_state
         FROM sales WHERE id = ?`,
    )
    .get(id) as {
      items_json: string;
      items_count: number;
      stock_effect_state: string;
    } | undefined;
}

function readInventory() {
  return rawDb()
    .prepare(
      `SELECT quantity, reserved_quantity, sellable_quantity
         FROM branch_inventory
        WHERE branch_id = ? AND drug_id = ?`,
    )
    .get(TEST_BRANCH, GEBEDOL) as {
      quantity: number;
      reserved_quantity: number;
      sellable_quantity: number;
    } | undefined;
}

function readBatch(id: string) {
  return rawDb()
    .prepare("SELECT remaining_quantity FROM drug_batches WHERE id = ?")
    .get(id) as { remaining_quantity: number } | undefined;
}

beforeAll(async () => {
  await installRealDb();
  repair = await import("@/lib/saleProjectionRepair");
});

beforeEach(() => {
  resetTables([
    "sales",
    "branch_inventory",
    "drug_batches",
    "stock_leases",
    "event_outbox",
    "sync_meta",
  ]);
  vi.clearAllMocks();
  mocks.pullEvents.mockResolvedValue({
    events: [],
    has_more: false,
    next_after_seq: 0,
  });
  mocks.getBranchInventory.mockResolvedValue(page([]));
  mocks.getBatches.mockResolvedValue(page([]));
});

describe("getSaleProjectionGapCounts", () => {
  it("counts unresolved sales and empty item payloads", async () => {
    insertSale(SALE_1, "pending");
    insertSale(SALE_2, "unknown");
    insertSale("sale-3", "applied", JSON.stringify([ITEM]), 1);

    await expect(repair.getSaleProjectionGapCounts(TEST_BRANCH)).resolves.toEqual({
      unresolved: 2,
      missingItems: 2,
      total: 3,
    });
  });

  it("returns zeros for a branch with no sales", async () => {
    await expect(repair.getSaleProjectionGapCounts(TEST_BRANCH)).resolves.toEqual({
      unresolved: 0,
      missingItems: 0,
      total: 0,
    });
  });
});

describe("sale item backfill", () => {
  it("fills missing items from the server event without touching stock state or cursor", async () => {
    insertSale(SALE_1, "unknown");
    rawDb()
      .prepare("INSERT INTO sync_meta(key, value) VALUES('event_pull_seq:unknown-org', '42')")
      .run();
    mocks.pullEvents.mockResolvedValue({
      events: [saleCreated()],
      has_more: false,
      next_after_seq: 1,
    });

    const preview = await repair.previewSaleItemBackfill(TEST_BRANCH);
    expect(preview.rows).toHaveLength(1);
    expect(preview.rows[0]).toMatchObject({ saleId: SALE_1, itemsCount: 1 });

    await expect(repair.applySaleItemBackfill(TEST_BRANCH)).resolves.toEqual({ updated: 1 });

    const sale = readSale(SALE_1);
    expect(JSON.parse(sale!.items_json)).toEqual([ITEM]);
    expect(sale!.items_count).toBe(1);
    expect(sale!.stock_effect_state).toBe("unknown");
    expect(
      rawDb().prepare("SELECT value FROM sync_meta WHERE key = 'event_pull_seq:unknown-org'").get(),
    ).toEqual({ value: "42" });
    expect(rawDb().prepare("SELECT COUNT(*) AS n FROM event_outbox").get()).toEqual({ n: 0 });
  });

  it("leaves sales alone when the server has no items for them", async () => {
    insertSale(SALE_1, "pending");
    mocks.pullEvents.mockResolvedValue({
      events: [saleCreated([])],
      has_more: false,
      next_after_seq: 1,
    });

    await expect(repair.previewSaleItemBackfill(TEST_BRANCH)).resolves.toEqual({
      branchId: TEST_BRANCH,
      rows: [],
    });
    await expect(repair.applySaleItemBackfill(TEST_BRANCH)).resolves.toEqual({ updated: 0 });
    expect(readSale(SALE_1)?.items_json).toBe("[]");
  });
});

describe("stock reconciliation", () => {
  it("previews the 79 to 76 correction and marks both unresolved sales", async () => {
    insertInventory(rawDb(), { quantity: 79, sellable: 79 });
    insertBatch(rawDb(), { id: "batch-1", remaining: 79, expiry: EXPIRY });
    insertSale(SALE_1, "pending");
    insertSale(SALE_2, "unknown");
    mocks.getBranchInventory.mockResolvedValue(page([serverInventory(76)]));
    mocks.getBatches.mockResolvedValue(page([serverBatch("batch-1", 76)]));

    const preview = await repair.previewStockReconciliation(TEST_BRANCH);

    expect(preview.canApply).toBe(true);
    expect(preview.blockedReasons).toEqual([]);
    expect(preview.rows).toEqual([
      {
        drugId: GEBEDOL,
        drugName: "Gebedol",
        localQuantity: 79,
        serverQuantity: 76,
        localBatches: 1,
        serverBatches: 1,
        action: "update",
      },
    ]);
    expect(preview.salesToMarkApplied).toBe(2);
    expect(preview.inventoryToUpdate).toBe(1);
    expect(preview.batchesToUpdate).toBe(1);
  });

  it("applies the server stock, refreshes sellable, and marks sales applied once", async () => {
    insertInventory(rawDb(), { quantity: 79, sellable: 79 });
    insertBatch(rawDb(), { id: "batch-1", remaining: 79, expiry: EXPIRY });
    insertSale(SALE_1, "pending", JSON.stringify([ITEM]), 1);
    insertSale(SALE_2, "unknown");
    insertOutbox("accepted");
    mocks.getBranchInventory.mockResolvedValue(page([serverInventory(76)]));
    mocks.getBatches.mockResolvedValue(page([serverBatch("batch-1", 76)]));

    const result = await repair.applyStockReconciliation(TEST_BRANCH);

    expect(result.applied).toBe(true);
    expect(readInventory()).toEqual({ quantity: 76, reserved_quantity: 0, sellable_quantity: 76 });
    expect(readBatch("batch-1")).toEqual({ remaining_quantity: 76 });
    expect(readSale(SALE_1)).toMatchObject({
      stock_effect_state: "applied",
      items_count: 1,
    });
    expect(readSale(SALE_2)?.stock_effect_state).toBe("applied");
    expect(rawDb().prepare("SELECT COUNT(*) AS n FROM event_outbox").get()).toEqual({ n: 1 });
    expect(rawDb().prepare("SELECT COUNT(*) AS n FROM sync_meta").get()).toEqual({ n: 0 });
  });

  it("is a no-op when local stock already matches the server", async () => {
    insertInventory(rawDb(), { quantity: 76, sellable: 76 });
    insertBatch(rawDb(), { id: "batch-1", remaining: 76, expiry: EXPIRY });
    insertSale(SALE_1, "applied", JSON.stringify([ITEM]), 1);
    mocks.getBranchInventory.mockResolvedValue(page([serverInventory(76)]));
    mocks.getBatches.mockResolvedValue(page([serverBatch("batch-1", 76)]));

    const before = rawDb()
      .prepare(
        `SELECT sync_version, updated_at, quantity, sellable_quantity
           FROM branch_inventory WHERE branch_id = ? AND drug_id = ?`,
      )
      .get(TEST_BRANCH, GEBEDOL);

    const result = await repair.applyStockReconciliation(TEST_BRANCH);

    expect(result.applied).toBe(true);
    expect(result.inventoryToUpdate).toBe(0);
    expect(result.batchesToUpdate).toBe(0);
    expect(result.salesToMarkApplied).toBe(0);
    expect(
      rawDb()
        .prepare(
          `SELECT sync_version, updated_at, quantity, sellable_quantity
             FROM branch_inventory WHERE branch_id = ? AND drug_id = ?`,
        )
        .get(TEST_BRANCH, GEBEDOL),
    ).toEqual(before);
  });

  it("refuses to apply while an outbox event is not accepted", async () => {
    insertInventory(rawDb(), { quantity: 79, sellable: 79 });
    insertBatch(rawDb(), { id: "batch-1", remaining: 79, expiry: EXPIRY });
    insertOutbox("pending");
    mocks.getBranchInventory.mockResolvedValue(page([serverInventory(76)]));
    mocks.getBatches.mockResolvedValue(page([serverBatch("batch-1", 76)]));

    const preview = await repair.previewStockReconciliation(TEST_BRANCH);

    expect(preview.canApply).toBe(false);
    expect(preview.blockedReasons.join(" ")).toContain("outbox event(s) are pending");
    await expect(repair.applyStockReconciliation(TEST_BRANCH)).rejects.toThrow("outbox");
    expect(readInventory()?.quantity).toBe(79);
  });

  it("refuses duplicate local inventory rows", async () => {
    insertInventory(rawDb(), { id: "inv-1", quantity: 79, sellable: 79 });
    insertInventory(rawDb(), { id: "inv-2", quantity: 79, sellable: 79 });

    const preview = await repair.previewStockReconciliation(TEST_BRANCH);

    expect(preview.canApply).toBe(false);
    expect(preview.blockedReasons.join(" ")).toContain("2 local inventory rows");
    expect(mocks.getBranchInventory).not.toHaveBeenCalled();
  });

  it("refuses when a local positive batch is missing on the server", async () => {
    insertInventory(rawDb(), { quantity: 79, sellable: 79 });
    insertBatch(rawDb(), { id: "local-only", remaining: 79, expiry: EXPIRY });
    mocks.getBranchInventory.mockResolvedValue(page([serverInventory(76)]));
    mocks.getBatches.mockResolvedValue(page([serverBatch("server-only", 76)]));

    const preview = await repair.previewStockReconciliation(TEST_BRANCH);

    expect(preview.canApply).toBe(false);
    expect(preview.blockedReasons.join(" ")).toContain("local-only");
    await expect(repair.applyStockReconciliation(TEST_BRANCH)).rejects.toThrow("local-only");
    expect(readInventory()?.quantity).toBe(79);
  });

  it("refuses when a local positive inventory row is missing on the server", async () => {
    insertInventory(rawDb(), { quantity: 5, sellable: 5 });
    mocks.getBranchInventory.mockResolvedValue(page([]));

    const preview = await repair.previewStockReconciliation(TEST_BRANCH);

    expect(preview.canApply).toBe(false);
    expect(preview.blockedReasons.join(" ")).toContain("5 units but is not on the server");
  });

  it("inserts a server batch that is missing locally", async () => {
    insertInventory(rawDb(), { quantity: 76, sellable: 76 });
    insertBatch(rawDb(), { id: "batch-1", remaining: 76, expiry: EXPIRY });
    mocks.getBranchInventory.mockResolvedValue(page([serverInventory(76)]));
    mocks.getBatches.mockResolvedValue(
      page([serverBatch("batch-1", 76), serverBatch("batch-2", 0)]),
    );

    const preview = await repair.previewStockReconciliation(TEST_BRANCH);
    expect(preview.batchesToInsert).toBe(1);

    await repair.applyStockReconciliation(TEST_BRANCH);

    expect(readBatch("batch-2")).toEqual({ remaining_quantity: 0 });
    expect(readInventory()?.quantity).toBe(76);
  });

  it("keeps expired batches in on-hand quantity but out of sellable quantity", async () => {
    insertInventory(rawDb(), { quantity: 100, sellable: 100 });
    insertBatch(rawDb(), { id: "batch-1", remaining: 100, expiry: EXPIRY });
    mocks.getBranchInventory.mockResolvedValue(page([serverInventory(76)]));
    mocks.getBatches.mockResolvedValue(page([
      serverBatch("batch-1", 76),
      serverBatch("batch-2", 5, { expiry_date: daysFromNow(-1) }),
    ]));

    const preview = await repair.previewStockReconciliation(TEST_BRANCH);
    expect(preview.rows[0]?.serverQuantity).toBe(81);

    await repair.applyStockReconciliation(TEST_BRANCH);

    expect(readInventory()).toEqual({ quantity: 81, reserved_quantity: 0, sellable_quantity: 76 });
    expect(readBatch("batch-2")).toEqual({ remaining_quantity: 5 });
  });

  it("walks every server inventory page", async () => {
    const otherDrug = "9e5dd2b8-14d8-5b7b-9191-3ceb6ef1370a";
    mocks.getBranchInventory
      .mockResolvedValueOnce(page([serverInventory(0)], true, 1))
      .mockResolvedValueOnce(page([
        serverInventory(0, {
          id: "srv-inv-2",
          drug_id: otherDrug,
          drug_name: "Other",
        }),
      ], false, 2));

    const preview = await repair.previewStockReconciliation(TEST_BRANCH);

    expect(mocks.getBranchInventory).toHaveBeenCalledTimes(2);
    expect(preview.rows.map((row) => row.drugId)).toEqual([GEBEDOL, otherDrug]);
    expect(preview.inventoryToInsert).toBe(2);
  });
});
