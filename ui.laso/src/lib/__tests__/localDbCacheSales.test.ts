import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Sale } from "@/types";
import {
  GEBEDOL,
  TEST_BRANCH,
  insertBatch,
  insertInventory,
  installRealDb,
  rawDb,
  resetTables,
} from "@/lib/__tests__/realDb";

const ORG = "2d060ef8-a302-447c-91f4-b2fd30268341";
const USER = "bae475d9-994a-4d5b-abb2-32aa4b082602";
const SALE_ID = "4ea1562f-840f-4bc1-bba9-6eeabc1ee50f";
const NOW = "2026-10-25T10:00:00.000Z";

type CacheSales = (items: Sale[]) => Promise<void>;
let cacheSales: CacheSales;

function sale(overrides: Record<string, unknown> = {}): Sale {
  return {
    id: SALE_ID,
    organization_id: ORG,
    branch_id: TEST_BRANCH,
    sale_number: "SALE-CACHE-1",
    customer_id: null,
    customer_name: null,
    subtotal: 10,
    discount_amount: 0,
    tax_amount: 0,
    total_amount: 10,
    price_contract_id: null,
    contract_name: null,
    contract_discount_percentage: null,
    payment_method: "cash",
    payment_status: "completed",
    amount_paid: 10,
    change_amount: 0,
    payment_reference: null,
    prescription_id: null,
    prescription_number: null,
    prescriber_name: null,
    cashier_id: USER,
    pharmacist_id: null,
    insurance_claim_number: null,
    patient_copay_amount: null,
    insurance_covered_amount: null,
    insurance_verified: false,
    insurance_verified_at: null,
    insurance_verified_by: null,
    notes: null,
    status: "completed",
    receipt_printed: false,
    receipt_emailed: false,
    cancelled_at: null,
    cancelled_by: null,
    cancellation_reason: null,
    refund_amount: null,
    refunded_at: null,
    refunded_by: null,
    refund_reason: null,
    refund_reference: null,
    items: [],
    items_count: 0,
    sync_status: "synced",
    sync_version: 1,
    synced_at: NOW,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  } as unknown as Sale;
}

function item(id = "item-1", quantity = 2) {
  return {
    id,
    sale_id: SALE_ID,
    drug_id: GEBEDOL,
    drug_name: "Gebedol",
    drug_sku: "GEB-1",
    drug_generic_name: null,
    usage_instructions: null,
    batch_id: "batch-1",
    batch_number: "B1",
    batch_expiry_date: "2027-10-01",
    quantity,
    unit_price: 5,
    subtotal: 10,
    discount_percentage: 0,
    discount_amount: 0,
    contract_discount_percentage: 0,
    contract_discount_amount: 0,
    additional_discount_amount: 0,
    total_discount_amount: 0,
    tax_rate: 0,
    tax_amount: 0,
    total_price: 10,
    applied_contract_id: null,
    applied_contract_name: null,
    insurance_covered: false,
    patient_copay: null,
    requires_prescription: false,
    prescription_verified: false,
    prescription_id: null,
    allergy_check_performed: false,
    created_at: NOW,
    updated_at: NOW,
  };
}

function readSale(id = SALE_ID) {
  return rawDb()
    .prepare(
      `SELECT items_json, items_count, stock_effect_state, sync_status,
              sync_version, synced_at, status, created_at
         FROM sales WHERE id = ?`,
    )
    .get(id) as {
      items_json: string;
      items_count: number;
      stock_effect_state: string;
      sync_status: string;
      sync_version: number;
      synced_at: string | null;
      status: string;
      created_at: string;
    } | undefined;
}

beforeAll(async () => {
  await installRealDb();
  ({ cacheSales } = await import("@/lib/localDb"));
});

beforeEach(() => {
  resetTables(["sales", "branch_inventory", "drug_batches"]);
});

describe("cacheSales projection safety", () => {
  it("inserts a new server sale as pending and keeps its items", async () => {
    await cacheSales([sale({ items: [item()], items_count: 2 })]);

    const row = readSale();
    expect(row?.stock_effect_state).toBe("pending");
    expect(JSON.parse(row?.items_json ?? "[]")).toHaveLength(1);
    expect(row?.items_count).toBe(2);
  });

  it("never replaces local items with an empty server list", async () => {
    await cacheSales([sale({ items: [item()], items_count: 2 })]);
    rawDb().prepare(
      `UPDATE sales
          SET stock_effect_state = 'applied',
              sync_status = 'pending',
              sync_version = 7,
              synced_at = NULL
        WHERE id = ?`,
    ).run(SALE_ID);

    await cacheSales([
      sale({
        items: [],
        items_count: 0,
        status: "refunded",
        sync_status: "synced",
        sync_version: 99,
        synced_at: NOW,
      }),
    ]);

    const row = readSale();
    expect(JSON.parse(row?.items_json ?? "[]")).toHaveLength(1);
    expect(row?.items_count).toBe(2);
    expect(row?.stock_effect_state).toBe("applied");
    expect(row?.sync_status).toBe("pending");
    expect(row?.sync_version).toBe(7);
    expect(row?.synced_at).toBeNull();
    expect(row?.status).toBe("refunded");
  });

  it("updates items when the server sends a non-empty list without touching state", async () => {
    await cacheSales([sale()]);
    rawDb().prepare("UPDATE sales SET stock_effect_state = 'unknown' WHERE id = ?").run(SALE_ID);

    await cacheSales([sale({ items: [item("item-2", 3)], items_count: 3 })]);

    const row = readSale();
    expect(JSON.parse(row?.items_json ?? "[]")).toHaveLength(1);
    expect(JSON.parse(row?.items_json ?? "[]")[0].id).toBe("item-2");
    expect(row?.items_count).toBe(3);
    expect(row?.stock_effect_state).toBe("unknown");
  });

  it("does not write stock tables", async () => {
    insertInventory(rawDb(), { quantity: 50, sellable: 50 });
    insertBatch(rawDb(), { remaining: 50 });

    await cacheSales([sale({ items: [item()], items_count: 2 })]);

    const inventory = rawDb()
      .prepare("SELECT quantity, sellable_quantity FROM branch_inventory WHERE drug_id = ?")
      .get(GEBEDOL) as { quantity: number; sellable_quantity: number };
    const batch = rawDb()
      .prepare("SELECT remaining_quantity FROM drug_batches WHERE id = ?")
      .get("batch-1") as { remaining_quantity: number };

    expect(inventory).toEqual({ quantity: 50, sellable_quantity: 50 });
    expect(batch.remaining_quantity).toBe(50);
  });

  it("rolls back the whole batch when one row violates a constraint", async () => {
    await expect(
      cacheSales([
        sale({ id: "sale-a", sale_number: "ROLLBACK-1" }),
        sale({
          id: "sale-b",
          sale_number: "ROLLBACK-2",
          cashier_id: null as unknown as string,
        }),
      ]),
    ).rejects.toThrow();

    const count = rawDb().prepare("SELECT COUNT(*) AS n FROM sales").get() as { n: number };
    expect(count.n).toBe(0);
  });
});
