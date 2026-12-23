import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { EventEnvelope } from "@/lib/eventEnvelope";
import type { Sale, SaleItem } from "@/types";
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
const SALE = "4ea1562f-840f-4bc1-bba9-6eeabc1ee50f";
const BATCH = "batch-1";
const NOW = "2026-10-25T10:00:00.000Z";

type Apply = (event: EventEnvelope) => Promise<void>;
type OfflineManager = typeof import("@/lib/offlineSalesManager").offlineSalesManager;
let applyEventLocally: Apply;
let offlineSalesManager: OfflineManager;

const ITEM = {
  item_id: "item-1",
  drug_id: GEBEDOL,
  batch_id: BATCH,
  drug_name: "Gebedol",
  quantity: 2,
  unit_price: 5,
  discount_amount: 0,
  subtotal: 10,
  total_price: 10,
};

function insertSale(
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
    .run(SALE, ORG, TEST_BRANCH, "SALE-PROJECTION-1", USER, itemsJson, itemsCount, state, NOW, NOW);
}

function event(batchChanges: unknown[] = [{ batch_id: BATCH, quantity_used: 2 }]): EventEnvelope {
  return {
    event_id: crypto.randomUUID(),
    aggregate_id: SALE,
    aggregate_type: "sale",
    event_type: "sale_created",
    schema_version: 1,
    payload: {
      organization_id: ORG,
      branch_id: TEST_BRANCH,
      sale_number: "SALE-PROJECTION-1",
      customer_id: null,
      customer_name: null,
      cashier_id: USER,
      payment_method: "cash",
      payment_status: "completed",
      subtotal: 10,
      total_amount: 10,
      amount_paid: 10,
      change_amount: 0,
      status: "completed",
      items: [ITEM],
      batch_changes: batchChanges,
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

function readSale() {
  return rawDb()
    .prepare(
      `SELECT items_json, items_count, stock_effect_state
         FROM sales WHERE id = ?`,
    )
    .get(SALE) as {
      items_json: string;
      items_count: number;
      stock_effect_state: string;
    } | undefined;
}

function stock() {
  const inventory = rawDb()
    .prepare(
      `SELECT quantity, sellable_quantity FROM branch_inventory
        WHERE branch_id = ? AND drug_id = ?`,
    )
    .get(TEST_BRANCH, GEBEDOL) as { quantity: number; sellable_quantity: number };
  const batch = rawDb()
    .prepare("SELECT remaining_quantity FROM drug_batches WHERE id = ?")
    .get(BATCH) as { remaining_quantity: number } | undefined;
  return { inventory, batch: batch?.remaining_quantity };
}

function offlineSale(): Omit<Sale, "sync_status" | "sync_version"> & { id: string } {
  return {
    id: SALE,
    organization_id: ORG,
    branch_id: TEST_BRANCH,
    sale_number: "SALE-PROJECTION-1",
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
    items: [ITEM as unknown as SaleItem],
    items_count: 1,
    created_at: NOW,
    updated_at: NOW,
  } as unknown as Omit<Sale, "sync_status" | "sync_version"> & { id: string };
}

beforeAll(async () => {
  await installRealDb();
  ({ applyEventLocally } = await import("@/lib/localProjectors"));
  ({ offlineSalesManager } = await import("@/lib/offlineSalesManager"));
});

beforeEach(() => {
  resetTables(["sales", "branch_inventory", "drug_batches", "applied_events", "offline_sales"]);
});

describe("sale_created stock projection state machine", () => {
  it("applies a cached pending sale exactly once", async () => {
    insertSale("pending");
    insertInventory(rawDb(), { quantity: 100, sellable: 100 });
    insertBatch(rawDb(), { id: BATCH, remaining: 100 });

    await applyEventLocally(event());

    expect(readSale()).toMatchObject({
      items_count: 1,
      stock_effect_state: "applied",
    });
    expect(JSON.parse(readSale()?.items_json ?? "[]")).toHaveLength(1);
    expect(stock()).toEqual({
      inventory: { quantity: 98, sellable_quantity: 98 },
      batch: 98,
    });
  });

  it("never deducts again when the sale is already applied", async () => {
    insertSale("applied");
    insertInventory(rawDb(), { quantity: 100, sellable: 100 });
    insertBatch(rawDb(), { id: BATCH, remaining: 100 });

    await applyEventLocally(event());

    expect(readSale()?.stock_effect_state).toBe("applied");
    expect(JSON.parse(readSale()?.items_json ?? "[]")).toHaveLength(1);
    expect(stock()).toEqual({
      inventory: { quantity: 100, sellable_quantity: 100 },
      batch: 100,
    });
  });

  it("fills items without guessing stock for an unknown sale", async () => {
    insertSale("unknown");
    insertInventory(rawDb(), { quantity: 100, sellable: 100 });
    insertBatch(rawDb(), { id: BATCH, remaining: 100 });

    await applyEventLocally(event());

    expect(readSale()?.stock_effect_state).toBe("unknown");
    expect(JSON.parse(readSale()?.items_json ?? "[]")).toHaveLength(1);
    expect(stock()).toEqual({
      inventory: { quantity: 100, sellable_quantity: 100 },
      batch: 100,
    });
  });

  it("marks a pending sale unknown when the event has no batch changes", async () => {
    insertSale("pending");
    insertInventory(rawDb(), { quantity: 100, sellable: 100 });
    insertBatch(rawDb(), { id: BATCH, remaining: 100 });

    await applyEventLocally(event([]));

    expect(readSale()?.stock_effect_state).toBe("unknown");
    expect(JSON.parse(readSale()?.items_json ?? "[]")).toHaveLength(1);
    expect(stock()).toEqual({
      inventory: { quantity: 100, sellable_quantity: 100 },
      batch: 100,
    });
  });

  it("defers a missing batch without wedging the event stream", async () => {
    insertSale("pending");
    insertInventory(rawDb(), { quantity: 100, sellable: 100 });

    await applyEventLocally(event([{ batch_id: "missing-batch", quantity_used: 2 }]));

    expect(readSale()).toMatchObject({
      items_json: JSON.stringify([ITEM]),
      items_count: 1,
      stock_effect_state: "unknown",
    });
    expect(stock()).toEqual({
      inventory: { quantity: 100, sellable_quantity: 100 },
      batch: undefined,
    });
  });

  it("rolls back when an existing batch has insufficient stock", async () => {
    insertSale("pending");
    insertInventory(rawDb(), { quantity: 1, sellable: 1 });
    insertBatch(rawDb(), { id: BATCH, remaining: 1 });

    await expect(
      applyEventLocally(event([{ batch_id: BATCH, quantity_used: 2 }])),
    ).rejects.toThrow(/missing or has insufficient/);

    expect(readSale()).toMatchObject({
      items_json: "[]",
      items_count: 0,
      stock_effect_state: "pending",
    });
    expect(stock()).toEqual({
      inventory: { quantity: 1, sellable_quantity: 1 },
      batch: 1,
    });
  });

  it("writes an offline sale as applied and ignores its server echo stock", async () => {
    insertInventory(rawDb(), { quantity: 100, sellable: 100 });
    insertBatch(rawDb(), { id: BATCH, remaining: 100 });

    const result = await offlineSalesManager.recordSaleTransaction(
      offlineSale(),
      [ITEM as unknown as SaleItem],
      [{ drug_id: GEBEDOL, delta: -2 }],
      `sale:${SALE}`,
    );

    expect(result).toEqual({ success: true, saleId: SALE });
    expect(readSale()?.stock_effect_state).toBe("applied");
    expect(stock()).toEqual({
      inventory: { quantity: 98, sellable_quantity: 98 },
      batch: 98,
    });

    await applyEventLocally(event());

    expect(readSale()?.stock_effect_state).toBe("applied");
    expect(stock()).toEqual({
      inventory: { quantity: 98, sellable_quantity: 98 },
      batch: 98,
    });
  });

  it("inserts a new sale, deducts stock, and is idempotent on replay", async () => {
    insertInventory(rawDb(), { quantity: 100, sellable: 100 });
    insertBatch(rawDb(), { id: BATCH, remaining: 100 });
    const saleEvent = event();

    await applyEventLocally(saleEvent);
    await applyEventLocally(saleEvent);

    expect(readSale()?.stock_effect_state).toBe("applied");
    expect(stock()).toEqual({
      inventory: { quantity: 98, sellable_quantity: 98 },
      batch: 98,
    });
  });
});


describe("offline sale number adoption", () => {
  const OFFLINE_NUMBER = "OFFLINE-2e49434e-mxw9k2e4-f6e3ba99";
  const SERVER_NUMBER = "BR001-20261220-0005";

  function readNumberRow() {
    return rawDb()
      .prepare(
        `SELECT sale_number, client_sale_number, stock_effect_state
           FROM sales WHERE id = ?`,
      )
      .get(SALE) as {
        sale_number: string;
        client_sale_number: string | null;
        stock_effect_state: string;
      } | undefined;
  }

  function saleCount(): number {
    return (rawDb()
      .prepare("SELECT COUNT(*) AS n FROM sales")
      .get() as { n: number }).n;
  }

  function assignedEvent(): EventEnvelope {
    return {
      event_id: "assignment-1",
      aggregate_id: SALE,
      aggregate_type: "sale",
      event_type: "sale_number_assigned",
      schema_version: 1,
      payload: {
        sale_id: SALE,
        organization_id: ORG,
        branch_id: TEST_BRANCH,
        sale_number: SERVER_NUMBER,
        client_sale_number: OFFLINE_NUMBER,
        sale_date: "2026-12-20",
      },
      dependencies: [],
      authored_at: NOW,
      authored_by: USER,
      branch_id: TEST_BRANCH,
      org_id: ORG,
      hash_self: "b".repeat(64),
      hash_prev: null,
      seq: 2,
    } as EventEnvelope;
  }

  it("adopts the server number from a sale_number_assigned event and keeps the offline value", async () => {
    insertInventory(rawDb(), { quantity: 100, sellable: 100 });
    insertBatch(rawDb(), { id: BATCH, remaining: 100 });
    const offline = offlineSale();
    offline.sale_number = OFFLINE_NUMBER;

    const result = await offlineSalesManager.recordSaleTransaction(
      offline,
      [ITEM as unknown as SaleItem],
      [{ drug_id: GEBEDOL, delta: -2 }],
      `sale:${SALE}`,
    );
    expect(result).toEqual({ success: true, saleId: SALE });
    expect(readNumberRow()).toMatchObject({
      sale_number: OFFLINE_NUMBER,
      client_sale_number: OFFLINE_NUMBER,
      stock_effect_state: "applied",
    });

    const assignment = assignedEvent();
    await applyEventLocally(assignment);
    await applyEventLocally(assignment);

    expect(readNumberRow()).toMatchObject({
      sale_number: SERVER_NUMBER,
      client_sale_number: OFFLINE_NUMBER,
      stock_effect_state: "applied",
    });
    expect(saleCount()).toBe(1);
    expect(stock()).toEqual({
      inventory: { quantity: 98, sellable_quantity: 98 },
      batch: 98,
    });

    const { localRead } = await import("@/lib/localRead");
    const found = await localRead.searchSales({
      branch_id: TEST_BRANCH,
      search: OFFLINE_NUMBER,
    });
    expect(found.items).toHaveLength(1);
    expect(found.items[0].sale_number).toBe(SERVER_NUMBER);
    expect(found.items[0].client_sale_number).toBe(OFFLINE_NUMBER);
  });

  it("adopts an authoritative number from a sale_created event without duplicating the row", async () => {
    rawDb()
      .prepare(
        `INSERT INTO sales
           (id, organization_id, branch_id, sale_number, client_sale_number,
            subtotal, total_amount, cashier_id, items_json, items_count,
            stock_effect_state, updated_at, created_at)
         VALUES (?,?,?,?,?,10,10,?,'[]',0,'applied',?,?)`,
      )
      .run(SALE, ORG, TEST_BRANCH, OFFLINE_NUMBER, null, USER, NOW, NOW);

    const serverEvent = event([]);
    serverEvent.payload = {
      ...serverEvent.payload,
      sale_number: SERVER_NUMBER,
      client_sale_number: null,
    };
    await applyEventLocally(serverEvent);

    expect(readNumberRow()).toMatchObject({
      sale_number: SERVER_NUMBER,
      client_sale_number: OFFLINE_NUMBER,
      stock_effect_state: "applied",
    });
    expect(saleCount()).toBe(1);
  });
});
