/**
 * Periodic eval for the stock projection repair.
 *
 * This replays the incident-shaped sale-event corpus against a fresh local DB:
 * 24 sales, all with empty item payloads, local stock 79, server stock 76.
 *
 * The v39 migration marks every pre-existing sale `unknown`, so the eval seeds
 * all 24 that way. That is what the affected device will look like after the
 * upgrade. The incident itself had 20 offline sales applied, 1 online sale
 * applied, and 3 online sales never applied; the old schema cannot distinguish
 * them, which is exactly why the repair reconciles from the server.
 *
 * Pass threshold: 100 percent. Every sale must end with items, every sale must
 * be applied, and local stock must equal the server. A second reconciliation
 * must write nothing.
 *
 * Run before shipping sync/repair changes:
 *   pnpm eval:sale-projection
 */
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
const NOW = "2026-10-26T09:00:00.000Z";
const EXPIRY = daysFromNow(365);
const SALES = 24;
const LOCAL_STOCK = 79;
const SERVER_STOCK = 76;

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

function uuid(index: number): string {
  return `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
}

function item(index: number) {
  return {
    item_id: uuid(index),
    drug_id: GEBEDOL,
    batch_id: "batch-1",
    drug_name: "Gebedol",
    quantity: 1,
    unit_price: 5,
    discount_amount: 0,
    subtotal: 5,
    total_price: 5,
  };
}

function event(index: number): EventEnvelope {
  return {
    event_id: uuid(index + 100),
    aggregate_id: uuid(index),
    aggregate_type: "sale",
    event_type: "sale_created",
    schema_version: 1,
    payload: {
      organization_id: ORG,
      branch_id: TEST_BRANCH,
      items: [item(index)],
      batch_changes: [{ batch_id: "batch-1", quantity_used: 1 }],
    },
    dependencies: [],
    authored_at: NOW,
    authored_by: USER,
    branch_id: TEST_BRANCH,
    org_id: ORG,
    hash_self: "a".repeat(64),
    hash_prev: null,
    seq: index + 1,
  } as EventEnvelope;
}

function page<T>(items: T[]): PaginatedResponse<T> {
  return {
    items,
    total: items.length,
    page: 1,
    page_size: 200,
    total_pages: 1,
    has_next: false,
    has_prev: false,
  };
}

function serverInventory(quantity: number): BranchInventoryWithDetails {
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
  };
}

function serverBatch(remaining: number): DrugBatch {
  return {
    id: "batch-1",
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
  };
}

function insertSale(index: number): void {
  rawDb()
    .prepare(
      `INSERT INTO sales
         (id, organization_id, branch_id, sale_number, subtotal, total_amount,
          cashier_id, items_json, items_count, stock_effect_state,
          updated_at, created_at)
       VALUES (?,?,?,?,5,5,?,'[]',0,'unknown',?,?)`,
    )
    .run(
      uuid(index),
      ORG,
      TEST_BRANCH,
      `EVAL-SALE-${index + 1}`,
      USER,
      NOW,
      NOW,
    );
}

function readInventory() {
  return rawDb()
    .prepare(
      `SELECT quantity, sellable_quantity, sync_version, updated_at
         FROM branch_inventory WHERE branch_id = ? AND drug_id = ?`,
    )
    .get(TEST_BRANCH, GEBEDOL) as {
      quantity: number;
      sellable_quantity: number;
      sync_version: number;
      updated_at: string;
    };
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
    events: Array.from({ length: SALES }, (_, index) => event(index)),
    has_more: false,
    next_after_seq: SALES,
  });
  mocks.getBranchInventory.mockResolvedValue(page([serverInventory(SERVER_STOCK)]));
  mocks.getBatches.mockResolvedValue(page([serverBatch(SERVER_STOCK)]));
});

describe("sale projection repair eval", () => {
  it("reaches 100 percent item and stock parity, and stays idempotent", async () => {
    insertInventory(rawDb(), { quantity: LOCAL_STOCK, sellable: LOCAL_STOCK });
    insertBatch(rawDb(), { id: "batch-1", remaining: LOCAL_STOCK, expiry: EXPIRY });
    for (let index = 0; index < SALES; index += 1) {
      insertSale(index);
    }

    await expect(repair.getSaleProjectionGapCounts(TEST_BRANCH)).resolves.toEqual({
      unresolved: SALES,
      missingItems: SALES,
      total: SALES,
    });

    await expect(repair.applySaleItemBackfill(TEST_BRANCH)).resolves.toEqual({
      updated: SALES,
    });
    await expect(repair.applyStockReconciliation(TEST_BRANCH)).resolves.toMatchObject({
      applied: true,
      salesToMarkApplied: SALES,
    });

    const sales = rawDb()
      .prepare(
        `SELECT items_json, items_count, stock_effect_state
           FROM sales ORDER BY sale_number`,
      )
      .all() as Array<{
        items_json: string;
        items_count: number;
        stock_effect_state: string;
      }>;

    expect(sales).toHaveLength(SALES);
    expect(sales.every((sale) => JSON.parse(sale.items_json).length === 1)).toBe(true);
    expect(sales.every((sale) => sale.items_count === 1)).toBe(true);
    expect(sales.every((sale) => sale.stock_effect_state === "applied")).toBe(true);

    const inventory = readInventory();
    expect(inventory.quantity).toBe(SERVER_STOCK);
    expect(inventory.sellable_quantity).toBe(SERVER_STOCK);
    expect(
      rawDb()
        .prepare("SELECT remaining_quantity FROM drug_batches WHERE id = 'batch-1'")
        .get(),
    ).toEqual({ remaining_quantity: SERVER_STOCK });

    await expect(repair.getSaleProjectionGapCounts(TEST_BRANCH)).resolves.toEqual({
      unresolved: 0,
      missingItems: 0,
      total: SALES,
    });

    const beforeSecondRun = readInventory();
    await expect(repair.applyStockReconciliation(TEST_BRANCH)).resolves.toMatchObject({
      applied: true,
      inventoryToUpdate: 0,
      batchesToUpdate: 0,
      salesToMarkApplied: 0,
    });
    expect(readInventory()).toEqual(beforeSecondRun);
  });
});
