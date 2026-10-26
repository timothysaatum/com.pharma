import { executeStatements, getDb } from "@/lib/localDb";
import type { DbTransactionStatement } from "@/lib/localDb";
import { syncApi } from "@/api/sync";
import { inventoryApi } from "@/api/inventory";
import { appEvents } from "@/lib/events";
import { buildRefreshQuantityStatements } from "@/lib/sellableQty";
import type { EventEnvelope } from "@/lib/eventEnvelope";
import type {
  BranchInventoryWithDetails,
  DrugBatch,
  PaginatedResponse,
} from "@/types";

export interface SaleProjectionGapCounts {
  unresolved: number;
  missingItems: number;
  total: number;
}

export interface SaleItemBackfillRow {
  saleId: string;
  itemsCount: number;
  items: unknown[];
}

export interface SaleItemBackfillPreview {
  branchId: string;
  rows: SaleItemBackfillRow[];
}

export interface SaleItemBackfillResult {
  updated: number;
}

export interface StockReconciliationRow {
  drugId: string;
  drugName: string;
  localQuantity: number;
  serverQuantity: number;
  localBatches: number;
  serverBatches: number;
  action: "unchanged" | "update" | "insert";
}

export interface StockReconciliationPreview {
  branchId: string;
  canApply: boolean;
  blockedReasons: string[];
  rows: StockReconciliationRow[];
  salesToMarkApplied: number;
  batchesToInsert: number;
  batchesToUpdate: number;
  inventoryToInsert: number;
  inventoryToUpdate: number;
}

export interface StockReconciliationResult extends StockReconciliationPreview {
  applied: true;
}

interface LocalInventoryRow {
  id: string;
  drug_id: string;
  quantity: number;
  reserved_quantity: number;
  location: string | null;
  selling_price: number | null;
  created_at: string;
}

interface LocalBatchRow {
  id: string;
  drug_id: string;
  batch_number: string;
  quantity: number;
  remaining_quantity: number;
  manufacturing_date: string | null;
  expiry_date: string;
  cost_price: number | null;
  selling_price: number | null;
  supplier: string | null;
  purchase_order_id: string | null;
  created_at: string;
}

interface ServerStock {
  inventory: BranchInventoryWithDetails[];
  batchesByDrug: Map<string, DrugBatch[]>;
}

interface LocalStock {
  inventory: LocalInventoryRow[];
  batches: LocalBatchRow[];
}

interface PreparedStockReconciliation {
  preview: StockReconciliationPreview;
  server: ServerStock;
  local: LocalStock;
}

const PAGE_SIZE = 200;

async function fetchAllPages<T>(
  fetchPage: (page: number) => Promise<PaginatedResponse<T>>,
): Promise<T[]> {
  const items: T[] = [];
  let page = 1;
  for (;;) {
    const response = await fetchPage(page);
    items.push(...response.items);
    if (!response.has_next || response.items.length === 0) break;
    page += 1;
    if (page > 1000) {
      throw new Error("Server pagination did not terminate.");
    }
  }
  return items;
}

function number(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function serverOnHand(
  inventory: BranchInventoryWithDetails,
  batches: DrugBatch[],
): number {
  if (batches.length === 0) return number(inventory.quantity);
  return batches.reduce(
    (total, batch) => total + number(batch.remaining_quantity),
    0,
  );
}

function sameBatch(local: LocalBatchRow, server: DrugBatch): boolean {
  return local.batch_number === server.batch_number
    && number(local.quantity) === number(server.quantity)
    && number(local.remaining_quantity) === number(server.remaining_quantity)
    && local.manufacturing_date === (server.manufacturing_date ?? null)
    && local.expiry_date === server.expiry_date
    && local.cost_price === (server.cost_price ?? null)
    && local.selling_price === (server.selling_price ?? null)
    && local.supplier === (server.supplier ?? null)
    && local.purchase_order_id === (server.purchase_order_id ?? null);
}

export async function getSaleProjectionGapCounts(
  branchId: string,
): Promise<SaleProjectionGapCounts> {
  const db = await getDb();
  const rows = await db.select<Array<{
    unresolved: number | null;
    missing_items: number | null;
    total: number | null;
  }>>(
    `SELECT
       SUM(CASE WHEN stock_effect_state IN ('pending', 'unknown') THEN 1 ELSE 0 END) AS unresolved,
       SUM(CASE WHEN items_json IS NULL OR items_json = '' OR items_json = '[]' THEN 1 ELSE 0 END) AS missing_items,
       COUNT(*) AS total
     FROM sales
     WHERE branch_id = $1`,
    [branchId],
  );
  return {
    unresolved: number(rows?.[0]?.unresolved),
    missingItems: number(rows?.[0]?.missing_items),
    total: number(rows?.[0]?.total),
  };
}

async function fetchSaleCreatedItems(): Promise<Map<string, unknown[]>> {
  const events: EventEnvelope[] = [];
  let afterSeq = 0;
  for (;;) {
    const response = await syncApi.pullEvents(afterSeq, PAGE_SIZE, ["sale"]);
    events.push(...response.events);
    const next = number(response.next_after_seq);
    if (!response.has_more || next <= afterSeq) break;
    afterSeq = next;
  }

  const itemsBySale = new Map<string, unknown[]>();
  for (const event of events) {
    if (event.event_type !== "sale_created") continue;
    const items = event.payload?.items;
    if (!Array.isArray(items) || items.length === 0) continue;
    itemsBySale.set(String(event.aggregate_id), items);
  }
  return itemsBySale;
}

export async function previewSaleItemBackfill(
  branchId: string,
): Promise<SaleItemBackfillPreview> {
  const db = await getDb();
  const [itemsBySale, missing] = await Promise.all([
    fetchSaleCreatedItems(),
    db.select<Array<{ id: string }>>(
      `SELECT id FROM sales
        WHERE branch_id = $1
          AND (items_json IS NULL OR items_json = '' OR items_json = '[]')`,
      [branchId],
    ),
  ]);

  const rows: SaleItemBackfillRow[] = [];
  for (const sale of missing) {
    const items = itemsBySale.get(sale.id);
    if (!items) continue;
    rows.push({ saleId: sale.id, itemsCount: items.length, items });
  }
  return { branchId, rows };
}

export async function applySaleItemBackfill(
  branchId: string,
): Promise<SaleItemBackfillResult> {
  const preview = await previewSaleItemBackfill(branchId);
  if (preview.rows.length === 0) return { updated: 0 };

  const db = await getDb();
  const now = new Date().toISOString();
  const statements: DbTransactionStatement[] = preview.rows.map((row) => ({
    sql: `UPDATE sales
             SET items_json = $1, items_count = $2, updated_at = $3
           WHERE id = $4`,
    values: [JSON.stringify(row.items), row.itemsCount, now, row.saleId],
    expectedRows: 1,
    errorMessage: `Sale ${row.saleId} disappeared during item backfill.`,
  }));

  await executeStatements(db, statements);
  appEvents.emit("sales:changed");
  return { updated: preview.rows.length };
}

async function fetchServerStock(branchId: string): Promise<ServerStock> {
  const inventory = await fetchAllPages((page) =>
    inventoryApi.getBranchInventory(branchId, {
      page,
      page_size: PAGE_SIZE,
      include_zero_stock: true,
    }),
  );

  const batchesByDrug = new Map<string, DrugBatch[]>();
  for (const item of inventory) {
    const batches = await fetchAllPages((page) =>
      inventoryApi.getBatches(item.drug_id, {
        page,
        page_size: PAGE_SIZE,
        branch_id: branchId,
        include_expired: true,
        include_empty: true,
      }),
    );
    batchesByDrug.set(item.drug_id, batches);
  }

  return { inventory, batchesByDrug };
}

async function readLocalStock(branchId: string): Promise<LocalStock> {
  const db = await getDb();
  const [inventory, batches] = await Promise.all([
    db.select<LocalInventoryRow[]>(
      `SELECT id, drug_id, quantity, reserved_quantity, location, selling_price, created_at
         FROM branch_inventory
        WHERE branch_id = $1`,
      [branchId],
    ),
    db.select<LocalBatchRow[]>(
      `SELECT id, drug_id, batch_number, quantity, remaining_quantity,
              manufacturing_date, expiry_date, cost_price, selling_price,
              supplier, purchase_order_id, created_at
         FROM drug_batches
        WHERE branch_id = $1`,
      [branchId],
    ),
  ]);
  return { inventory, batches };
}

async function blockedByOutbox(branchId: string): Promise<string[]> {
  const db = await getDb();
  const rows = await db.select<Array<{ status: string; n: number }>>(
    `SELECT status, COUNT(*) AS n
       FROM event_outbox
      WHERE branch_id = $1
      GROUP BY status`,
    [branchId],
  );
  return rows
    .filter((row) => row.status !== "accepted")
    .map((row) => `${row.n} outbox event(s) are ${row.status}; stock repair waits until they are accepted.`);
}

async function prepareStockReconciliation(
  branchId: string,
): Promise<PreparedStockReconciliation> {
  const blockedReasons: string[] = [];
  const offline = typeof navigator !== "undefined" && navigator.onLine === false;
  if (offline) {
    blockedReasons.push("This device is offline; stock repair needs the server.");
  }
  blockedReasons.push(...await blockedByOutbox(branchId));

  const db = await getDb();
  const duplicates = await db.select<Array<{ drug_id: string; n: number }>>(
    `SELECT drug_id, COUNT(*) AS n
       FROM branch_inventory
      WHERE branch_id = $1
      GROUP BY drug_id
     HAVING n > 1`,
    [branchId],
  );
  for (const duplicate of duplicates) {
    blockedReasons.push(
      `Drug ${duplicate.drug_id} has ${duplicate.n} local inventory rows; refusing to choose one.`,
    );
  }

  if (offline || duplicates.length > 0) {
    return {
      preview: {
        branchId,
        canApply: false,
        blockedReasons,
        rows: [],
        salesToMarkApplied: 0,
        batchesToInsert: 0,
        batchesToUpdate: 0,
        inventoryToInsert: 0,
        inventoryToUpdate: 0,
      },
      server: { inventory: [], batchesByDrug: new Map() },
      local: { inventory: [], batches: [] },
    };
  }

  const local = await readLocalStock(branchId);
  const server = await fetchServerStock(branchId);
  const serverByDrug = new Map(server.inventory.map((item) => [item.drug_id, item]));
  const localInventoryByDrug = new Map(local.inventory.map((item) => [item.drug_id, item]));
  const localBatchesByDrug = new Map<string, LocalBatchRow[]>();
  for (const batch of local.batches) {
    const list = localBatchesByDrug.get(batch.drug_id) ?? [];
    list.push(batch);
    localBatchesByDrug.set(batch.drug_id, list);
  }

  const serverBatchIdsByDrug = new Map<string, Set<string>>();
  for (const [drugId, batches] of server.batchesByDrug) {
    serverBatchIdsByDrug.set(drugId, new Set(batches.map((batch) => batch.id)));
  }

  for (const batch of local.batches) {
    const serverBatchIds = serverBatchIdsByDrug.get(batch.drug_id) ?? new Set();
    if (number(batch.remaining_quantity) > 0 && !serverBatchIds.has(batch.id)) {
      blockedReasons.push(
        `Local batch ${batch.id} for drug ${batch.drug_id} has ${batch.remaining_quantity} units but is not on the server.`,
      );
    }
  }

  for (const inventory of local.inventory) {
    if (!serverByDrug.has(inventory.drug_id) && number(inventory.quantity) > 0) {
      blockedReasons.push(
        `Local inventory for drug ${inventory.drug_id} has ${inventory.quantity} units but is not on the server.`,
      );
    }
  }

  const rows: StockReconciliationRow[] = [];
  let batchesToInsert = 0;
  let batchesToUpdate = 0;
  let inventoryToInsert = 0;
  let inventoryToUpdate = 0;

  for (const serverInventory of server.inventory) {
    const serverBatches = server.batchesByDrug.get(serverInventory.drug_id) ?? [];
    const serverQuantity = serverOnHand(serverInventory, serverBatches);
    const localInventory = localInventoryByDrug.get(serverInventory.drug_id);
    const localBatches = localBatchesByDrug.get(serverInventory.drug_id) ?? [];
    const localBatchById = new Map(localBatches.map((batch) => [batch.id, batch]));

    let batchesChanged = false;
    for (const serverBatch of serverBatches) {
      const localBatch = localBatchById.get(serverBatch.id);
      if (!localBatch) {
        batchesToInsert += 1;
        batchesChanged = true;
      } else if (!sameBatch(localBatch, serverBatch)) {
        batchesToUpdate += 1;
        batchesChanged = true;
      }
    }

    if (!localInventory) {
      inventoryToInsert += 1;
    } else if (
      number(localInventory.quantity) !== serverQuantity
      || localInventory.reserved_quantity !== serverInventory.reserved_quantity
      || localInventory.location !== (serverInventory.location ?? null)
      || localInventory.selling_price !== (serverInventory.selling_price ?? null)
      || batchesChanged
    ) {
      inventoryToUpdate += 1;
    }

    const action: StockReconciliationRow["action"] = !localInventory
      ? "insert"
      : batchesChanged
        || number(localInventory.quantity) !== serverQuantity
        || localInventory.reserved_quantity !== serverInventory.reserved_quantity
        || localInventory.location !== (serverInventory.location ?? null)
        || localInventory.selling_price !== (serverInventory.selling_price ?? null)
        ? "update"
        : "unchanged";

    rows.push({
      drugId: serverInventory.drug_id,
      drugName: serverInventory.drug_name || serverInventory.drug_id,
      localQuantity: number(localInventory?.quantity),
      serverQuantity,
      localBatches: localBatches.length,
      serverBatches: serverBatches.length,
      action,
    });
  }

  const unresolved = await db.select<Array<{ n: number }>>(
    `SELECT COUNT(*) AS n FROM sales
      WHERE branch_id = $1 AND stock_effect_state IN ('pending', 'unknown')`,
    [branchId],
  );

  return {
    preview: {
      branchId,
      canApply: blockedReasons.length === 0,
      blockedReasons,
      rows,
      salesToMarkApplied: number(unresolved?.[0]?.n),
      batchesToInsert,
      batchesToUpdate,
      inventoryToInsert,
      inventoryToUpdate,
    },
    server,
    local,
  };
}

export async function previewStockReconciliation(
  branchId: string,
): Promise<StockReconciliationPreview> {
  return (await prepareStockReconciliation(branchId)).preview;
}

export async function applyStockReconciliation(
  branchId: string,
): Promise<StockReconciliationResult> {
  const prepared = await prepareStockReconciliation(branchId);
  const { preview, server, local } = prepared;
  if (!preview.canApply) {
    throw new Error(preview.blockedReasons.join(" "));
  }

  const hasWork =
    preview.inventoryToInsert
    + preview.inventoryToUpdate
    + preview.batchesToInsert
    + preview.batchesToUpdate
    + preview.salesToMarkApplied
    > 0;
  if (!hasWork) return { ...preview, applied: true };

  const db = await getDb();
  const now = new Date().toISOString();
  const statements: DbTransactionStatement[] = [];
  const localInventoryByDrug = new Map(local.inventory.map((item) => [item.drug_id, item]));
  const localBatchById = new Map(local.batches.map((batch) => [batch.id, batch]));

  for (const inventory of server.inventory) {
    const serverBatches = server.batchesByDrug.get(inventory.drug_id) ?? [];
    const serverQuantity = serverOnHand(inventory, serverBatches);
    const localRow = localInventoryByDrug.get(inventory.drug_id);
    if (!localRow) {
      statements.push({
        sql: `INSERT INTO branch_inventory
                (id, branch_id, drug_id, quantity, reserved_quantity,
                 sellable_quantity, location, selling_price, sync_status,
                 sync_version, synced_at, updated_at, created_at)
              VALUES ($1,$2,$3,$4,$5,0,$6,$7,'synced',1,$8,$8,$8)`,
        values: [
          inventory.id,
          branchId,
          inventory.drug_id,
          serverQuantity,
          number(inventory.reserved_quantity),
          inventory.location ?? null,
          inventory.selling_price ?? null,
          now,
        ],
        expectedRows: 1,
        errorMessage: `Could not insert inventory for drug ${inventory.drug_id}.`,
      });
    } else {
      statements.push({
        sql: `UPDATE branch_inventory
                 SET quantity = $1,
                     reserved_quantity = $2,
                     location = $3,
                     selling_price = $4,
                     sync_status = 'synced',
                     sync_version = sync_version + 1,
                     synced_at = $5,
                     updated_at = $5
               WHERE id = $6`,
        values: [
          serverQuantity,
          number(inventory.reserved_quantity),
          inventory.location ?? null,
          inventory.selling_price ?? null,
          now,
          localRow.id,
        ],
        expectedRows: 1,
        errorMessage: `Could not update inventory for drug ${inventory.drug_id}.`,
      });
    }

    for (const batch of serverBatches) {
      if (!localBatchById.has(batch.id)) {
        statements.push({
          sql: `INSERT INTO drug_batches
                  (id, branch_id, drug_id, batch_number, quantity,
                   remaining_quantity, manufacturing_date, expiry_date,
                   cost_price, selling_price, supplier, purchase_order_id,
                   sync_status, sync_version, synced_at, updated_at, created_at)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'synced',1,$13,$13,$13)`,
          values: [
            batch.id,
            branchId,
            batch.drug_id,
            batch.batch_number,
            number(batch.quantity),
            number(batch.remaining_quantity),
            batch.manufacturing_date ?? null,
            batch.expiry_date,
            batch.cost_price ?? null,
            batch.selling_price ?? null,
            batch.supplier ?? null,
            batch.purchase_order_id ?? null,
            now,
          ],
          expectedRows: 1,
          errorMessage: `Could not insert batch ${batch.id}.`,
        });
      } else {
        statements.push({
          sql: `UPDATE drug_batches
                   SET batch_number = $1,
                       quantity = $2,
                       remaining_quantity = $3,
                       manufacturing_date = $4,
                       expiry_date = $5,
                       cost_price = $6,
                       selling_price = $7,
                       supplier = $8,
                       purchase_order_id = $9,
                       sync_status = 'synced',
                       sync_version = sync_version + 1,
                       synced_at = $10,
                       updated_at = $10
                 WHERE id = $11`,
          values: [
            batch.batch_number,
            number(batch.quantity),
            number(batch.remaining_quantity),
            batch.manufacturing_date ?? null,
            batch.expiry_date,
            batch.cost_price ?? null,
            batch.selling_price ?? null,
            batch.supplier ?? null,
            batch.purchase_order_id ?? null,
            now,
            batch.id,
          ],
          expectedRows: 1,
          errorMessage: `Could not update batch ${batch.id}.`,
        });
      }
    }
  }

  statements.push(...buildRefreshQuantityStatements(
    server.inventory.map((inventory) => ({
      branchId,
      drugId: inventory.drug_id,
    })),
  ));

  statements.push({
    sql: `UPDATE sales
             SET stock_effect_state = 'applied', updated_at = $1
           WHERE branch_id = $2
             AND stock_effect_state IN ('pending', 'unknown')`,
    values: [now, branchId],
  });

  await executeStatements(db, statements);
  appEvents.emit("inventory:changed");
  appEvents.emit("sales:changed");
  return { ...preview, applied: true };
}
