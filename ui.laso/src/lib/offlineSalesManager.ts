/**
 * offlineSalesManager.ts
 * ======================
 * Robust offline-first sales queue management with:
 *   - Atomic sale, queue, inventory, prescription, and journal persistence
 *   - Retry state coordinated with the durable sync queue
 *   - Duplicate detection and prevention
 *   - Inventory sync consistency
 *   - Comprehensive error recovery
 *   - Audit trail for offline transactions
 *   - FEFO batch allocation at recording time
 */

import {
  getDb,
  type Database,
  type DbTransactionStatement,
} from "@/lib/localDb";
import {
  buildLocalSalePayload,
  appendOutboxEvent,
  buildSaleCreatedEnvelope,
  resolveSaleDependencies,
} from "@/lib/localWrite";
import { refreshSellableQuantity } from "@/lib/sellableQty";
import {
    prescriptionRefillUsedEventId,
    RX_REFILL_EVENT_TYPE,
} from "@/lib/refillEventId";
import type { Sale, SaleItem } from "@/types";

export const PRESCRIPTION_SALE_GUARD_ERROR =
  "Prescription is missing, inactive, out of refills, or belongs to another branch; no part of the sale was recorded.";

export type PrescriptionSaleFailureCode =
  | "prescription_not_found"
  | "prescription_inactive"
  | "prescription_wrong_branch"
  | "prescription_out_of_refills"
  | "prescription_dispense_guard_failed";

export interface OfflineSaleFailure {
  success: false;
  error: string;
  code?: PrescriptionSaleFailureCode;
}

export interface OfflineSaleRecord {
  id: string;
  sale_data: Record<string, unknown>;
  sale_items: Record<string, unknown>[];
  inventory_updates: Array<{ drug_id: string; delta: number }>;
  recorded_at: string;
  sync_status: "pending" | "syncing" | "synced" | "failed" | "duplicate";
  retry_count: number;
  last_retry_at: string | null;
  next_retry_at: string | null;
  error_message: string | null;
  idempotency_key: string; // For duplicate detection
  created_at: string;
  updated_at: string;
}

const MAX_RETRIES = 5;
const INITIAL_RETRY_DELAY_MS = 1000; // 1 second

export class OfflineSalesManager {
  /**
   * Atomically persist the sale, its protocol-v2 sync envelope, local inventory
   * projection, optional prescription projection, and audit trail. The Rust DB
   * bridge holds one SQLite transaction for the complete statement list, so an
   * unavailable item or prescription rolls back every write.
   */
  async recordSaleTransaction(
    sale: Omit<Sale, "sync_status" | "sync_version"> & { id: string },
    items: SaleItem[],
    inventoryDeltas: Array<{ drug_id: string; delta: number }>,
    idempotencyKey: string
  ): Promise<{ success: true; saleId: string } | OfflineSaleFailure> {
    const db = await getDb();
    const now = new Date().toISOString();

    try {
      const validationError = this.validateTransaction(
        sale,
        items,
        inventoryDeltas,
        idempotencyKey,
      );
      if (validationError) return { success: false, error: validationError };

      const existing = await db.select<Array<{ id: string; idempotency_key: string }>>(
        `SELECT id, idempotency_key FROM offline_sales
         WHERE id = $1 OR idempotency_key = $2
         LIMIT 1`,
        [sale.id, idempotencyKey],
      );
      if (existing.length > 0) {
        if (existing[0].id === sale.id && existing[0].idempotency_key === idempotencyKey) {
          return { success: true, saleId: sale.id };
        }
        return {
          success: false,
          error: "Offline checkout identity is already assigned to a different sale.",
        };
      }

      if (!db.executeTransaction) {
        return {
          success: false,
          error: "Durable offline checkout is unavailable outside the desktop app.",
        };
      }

    // Resolve create-event dependencies before the transaction. A missing
    // dependency must fail the checkout before anything is written locally.
    const dependencies = await resolveSaleDependencies(sale);

    // Pre-compute FEFO batch allocations before building transaction statements
    const batchAllocs = new Map<string, Array<{ batchId: string; allocatedQty: number }>>();
    for (const { drug_id, delta } of inventoryDeltas) {
      const qtyToSell = Math.abs(delta);
      if (qtyToSell <= 0) continue;
      const allocs = await this.allocateBatchesForDrug(db, sale.branch_id, drug_id, qtyToSell);
      if (allocs.length > 0) {
        batchAllocs.set(drug_id, allocs);
      }
    }

    // The server will emit `prescription_refill_used` for this sale with an id
    // derived from the sale id. Computing it here lets this device record it in
    // applied_events INSIDE the sale transaction, so when the server's echo
    // arrives over the next sync pull, `_prescriptionRefillUsed` skips it and the
    // device does not decrement a second time.
    //
    // Computed before the (synchronous) statement builder because the digest is
    // async, and the marker has to be one of the statements to share the
    // transaction — a separate write after commit could be lost to a crash and
    // would then suppress nothing.
    const refillEventId = sale.prescription_id
        ? await prescriptionRefillUsedEventId(sale.prescription_id, sale.id)
        : null;

    const statements = this.buildTransactionStatements(
        sale,
        items,
        inventoryDeltas,
        batchAllocs,
        idempotencyKey,
        now,
        refillEventId,
    );
    await db.executeTransaction(statements);

    // Post-commit: the sale moved both branch_inventory.quantity and
    // drug_batches.remaining_quantity, so recompute sellable_quantity now that
    // the transaction is durable. Inside the transaction these reads would see
    // pre-commit batch state.
    for (const { drug_id } of inventoryDeltas) {
      await refreshSellableQuantity(db, sale.branch_id, drug_id);
    }

    // Append sale_created outbox event for sync engine FIFO shipping
    await appendOutboxEvent((hashPrev) =>
      buildSaleCreatedEnvelope(sale, items, now, hashPrev, dependencies)
    );

    console.info(
        `[OfflineSalesManager] offline_sale_recorded sale_id=${sale.id} `
        + `items=${items.length}`,
      );
      return { success: true, saleId: sale.id };
    } catch (err) {
      console.error("[OfflineSalesManager] Transaction failed:", err);

      // A concurrent retry can win the unique idempotency insert while this
      // transaction waits for the SQLite lock. Treat that exact identity as a
      // successful replay; all statements in the losing transaction rolled back.
      const replay = await db.select<Array<{ id: string; idempotency_key: string }>>(
        "SELECT id, idempotency_key FROM offline_sales WHERE id = $1 LIMIT 1",
        [sale.id],
      );
      if (replay[0]?.idempotency_key === idempotencyKey) {
        return { success: true, saleId: sale.id };
      }

      const error = this.errorMessage(err);
      if (sale.prescription_id && error === PRESCRIPTION_SALE_GUARD_ERROR) {
        const diagnosis = await this.diagnosePrescriptionGuardFailure(db, sale);
        if (diagnosis) {
          console.error(
            `[OfflineSalesManager] prescription_guard_failed code=${diagnosis.code} ` +
            `sale_id=${sale.id} prescription_id=${sale.prescription_id} ${diagnosis.detail}`
          );
          return {
            success: false,
            error: diagnosis.error,
            code: diagnosis.code,
          };
        }
      }
      return {
        success: false,
        error,
      };
    }
  }

  private async diagnosePrescriptionGuardFailure(
    db: Database,
    sale: Omit<Sale, "sync_status" | "sync_version"> & { id: string },
  ): Promise<{
    code: PrescriptionSaleFailureCode;
    error: string;
    detail: string;
  } | null> {
    const prescriptionId = sale.prescription_id as string;
    try {
      const rows = await db.select<Array<{
        id: string;
        branch_id: string | null;
        status: string | null;
        refills_remaining: number | null;
        prior_dispenses: number | string;
      }>>(
        `SELECT p.id, p.branch_id, p.status, p.refills_remaining,
                (SELECT COUNT(*) FROM sales s
                  WHERE s.prescription_id = $1
                    AND s.id <> $2
                    AND COALESCE(s.prescription_dispense_reversed, 0) = 0
                    AND s.status IN ('completed', 'partially_refunded', 'refunded')
                ) AS prior_dispenses
           FROM prescriptions p
          WHERE p.id = $1`,
        [prescriptionId, sale.id],
      );
      const row = rows[0];
      if (!row) {
        return {
          code: "prescription_not_found",
          error: `Prescription ${prescriptionId} was not found in the local database; no part of the sale was recorded.`,
          detail: "row=missing",
        };
      }
      const remaining = Number(row.refills_remaining ?? 0);
      const prior = Number(row.prior_dispenses ?? 0);
      const detail =
        `status=${row.status} prescription_branch_id=${row.branch_id} ` +
        `sale_branch_id=${sale.branch_id} refills_remaining=${remaining} ` +
        `prior_dispenses=${prior}`;
      if (row.branch_id !== sale.branch_id) {
        return {
          code: "prescription_wrong_branch",
          error: `Prescription ${prescriptionId} belongs to branch ${row.branch_id}, not ${sale.branch_id}; no part of the sale was recorded.`,
          detail,
        };
      }
      if (row.status !== "active") {
        return {
          code: "prescription_inactive",
          error: `Prescription ${prescriptionId} is ${row.status}, not active; no part of the sale was recorded.`,
          detail,
        };
      }
      if (remaining <= 0 && prior > 0) {
        return {
          code: "prescription_out_of_refills",
          error: `Prescription ${prescriptionId} has no refills remaining after ${prior} prior dispense(s); no part of the sale was recorded.`,
          detail,
        };
      }
      return {
        code: "prescription_dispense_guard_failed",
        error: `Prescription ${prescriptionId} failed its dispensing guard (${detail}); no part of the sale was recorded.`,
        detail,
      };
    } catch (classificationError) {
      console.error(
        "[OfflineSalesManager] prescription guard classification failed:",
        classificationError,
      );
      return null;
    }
  }

  private buildTransactionStatements(
    sale: Omit<Sale, "sync_status" | "sync_version"> & { id: string },
    items: SaleItem[],
    inventoryDeltas: Array<{ drug_id: string; delta: number }>,
    batchAllocs: Map<string, Array<{ batchId: string; allocatedQty: number }>>,
    idempotencyKey: string,
    now: string,
    refillEventId: string | null,
  ): DbTransactionStatement[] {
    const { items: _saleItems, ...saleData } = sale as Record<string, unknown>;
    const salePayload = buildLocalSalePayload(
      { ...sale, items } as Parameters<typeof buildLocalSalePayload>[0],
      items,
      now,
    );

    const offlineRecord: Record<string, unknown> = {
      id: sale.id,
      idempotency_key: idempotencyKey,
      sale_data: JSON.stringify(saleData),
      sale_items: JSON.stringify(items),
      inventory_updates: JSON.stringify(inventoryDeltas),
      recorded_at: now,
      sync_status: "pending",
      retry_count: 0,
      last_retry_at: null,
      next_retry_at: null,
      error_message: null,
      created_at: now,
      updated_at: now,
    };

    const statements: DbTransactionStatement[] = [
      this.insertStatement(
        "offline_sales",
        offlineRecord,
        "Offline checkout identity is already recorded.",
      ),
      this.insertStatement(
        "sales",
        salePayload,
        "The local sale ID already exists without a matching offline audit.",
      ),
    ];

    // FEFO batch deduction (allocations pre-computed in recordSaleTransaction)
    for (const [, allocs] of batchAllocs) {
      for (const { batchId, allocatedQty } of allocs) {
        statements.push({
          sql: `UPDATE drug_batches
                SET remaining_quantity = remaining_quantity - $1, updated_at = $2
                WHERE id = $3
                  AND remaining_quantity >= $1`,
          values: [allocatedQty, now, batchId],
          expectedRows: 1,
          errorMessage:
            `Batch ${batchId} has insufficient remaining quantity; ` +
            `no part of the sale was recorded.`,
        });
      }
    }

    for (const { drug_id, delta } of inventoryDeltas) {
      statements.push({
        sql: `UPDATE branch_inventory
              SET quantity = quantity + $1, updated_at = $2
              WHERE branch_id = $3 AND drug_id = $4
                AND quantity + $1 >= reserved_quantity`,
        values: [delta, now, sale.branch_id, drug_id],
        expectedRows: 1,
        errorMessage:
          `Insufficient available local stock for drug ${drug_id}; no part of the sale was recorded.`,
      });
    }

    if (sale.prescription_id) {
      statements.push({
        sql: `UPDATE prescriptions
              SET refills_remaining = CASE
                    WHEN EXISTS (
                      SELECT 1 FROM sales
                      WHERE prescription_id = $1
                        AND id <> $2
                        AND COALESCE(prescription_dispense_reversed, 0) = 0
                        AND status IN ('completed', 'partially_refunded', 'refunded')
                    ) THEN refills_remaining - 1
                    ELSE refills_remaining
                  END,
                  status = CASE
                    WHEN EXISTS (
                      SELECT 1 FROM sales
                      WHERE prescription_id = $1
                        AND id <> $2
                        AND COALESCE(prescription_dispense_reversed, 0) = 0
                        AND status IN ('completed', 'partially_refunded', 'refunded')
                    ) AND refills_remaining <= 1 THEN 'filled'
                    WHEN refills_remaining = 0 THEN 'filled'
                    ELSE 'active'
                  END,
                  last_refill_date = CASE
                    WHEN EXISTS (
                      SELECT 1 FROM sales
                      WHERE prescription_id = $1
                        AND id <> $2
                        AND COALESCE(prescription_dispense_reversed, 0) = 0
                        AND status IN ('completed', 'partially_refunded', 'refunded')
                    ) THEN $3
                    ELSE last_refill_date
                  END,
                  updated_at = $4
              WHERE id = $1 AND branch_id = $5
                AND status = 'active'
                AND (
                  refills_remaining > 0
                  OR NOT EXISTS (
                    SELECT 1 FROM sales
                    WHERE prescription_id = $1
                      AND id <> $2
                      AND COALESCE(prescription_dispense_reversed, 0) = 0
                      AND status IN ('completed', 'partially_refunded', 'refunded')
                  )
                )`,
        values: [sale.prescription_id, sale.id, now.slice(0, 10), now, sale.branch_id],
        expectedRows: 1,
        errorMessage: PRESCRIPTION_SALE_GUARD_ERROR,
      });

      // Marker for the server's echo of this very dispense, in the SAME
      // transaction as the decrement above. See the call site for why.
      if (refillEventId) {
        statements.push({
          sql: `INSERT INTO applied_events
                  (event_id, org_id, seq, event_type, aggregate_id, applied_at)
                VALUES ($1,$2,0,$3,$4,$5)
                ON CONFLICT(event_id) DO NOTHING`,
          values: [
            refillEventId,
            sale.organization_id ?? "",
            RX_REFILL_EVENT_TYPE,
            sale.prescription_id,
            now,
          ],
        });
      }
    }

    return statements;
  }

  private async allocateBatchesForDrug(
    db: Database,
    branchId: string,
    drugId: string,
    quantity: number,
  ): Promise<Array<{ batchId: string; allocatedQty: number }>> {
    const rows = await db.select<Array<{ id: string; remaining_quantity: number }>>(
      `SELECT id, remaining_quantity FROM drug_batches
       WHERE branch_id = $1
         AND drug_id = $2
         AND remaining_quantity > 0
         AND (expiry_date IS NULL OR expiry_date = '' OR DATE(expiry_date) >= DATE('now'))
       ORDER BY expiry_date ASC, created_at ASC`,
      [branchId, drugId]
    );
    let remaining = quantity;
    const allocations: Array<{ batchId: string; allocatedQty: number }> = [];
    for (const batch of rows) {
      if (remaining <= 0) break;
      const take = Math.min(Number(batch.remaining_quantity) || 0, remaining);
      if (take <= 0) continue;
      allocations.push({ batchId: batch.id, allocatedQty: take });
      remaining -= take;
    }
    if (remaining > 0) {
      throw new Error(
        `Insufficient non-expired batch stock for drug ${drugId}. ` +
        `Available: ${quantity - remaining}, requested: ${quantity}.`
      );
    }
    return allocations;
  }

  private insertStatement(
    table: string,
    record: Record<string, unknown>,
    errorMessage: string,
  ): DbTransactionStatement {
    const columns = Object.keys(record);
    return {
      sql: `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns
        .map((_, index) => `$${index + 1}`)
        .join(", ")})`,
      values: columns.map((column) => record[column] ?? null),
      expectedRows: 1,
      errorMessage,
    };
  }

  private validateTransaction(
    sale: Omit<Sale, "sync_status" | "sync_version"> & { id: string },
    items: SaleItem[],
    inventoryDeltas: Array<{ drug_id: string; delta: number }>,
    idempotencyKey: string,
  ): string | null {
    if (!sale.id || !idempotencyKey || !sale.branch_id || !sale.organization_id || !sale.cashier_id) {
      return "Offline sale identity, organization, branch, cashier, and idempotency key are required.";
    }
    if (items.length === 0) return "An offline sale must contain at least one item.";

    const quantities = new Map<string, number>();
    for (const item of items) {
      if (!item.drug_id || !Number.isInteger(item.quantity) || item.quantity <= 0) {
        return "Every offline sale item requires a drug and a positive whole-number quantity.";
      }
      quantities.set(item.drug_id, (quantities.get(item.drug_id) ?? 0) + item.quantity);
    }
    const deltas = new Map<string, number>();
    for (const update of inventoryDeltas) {
      if (!update.drug_id || !Number.isInteger(update.delta) || update.delta >= 0) {
        return "Offline inventory updates must be negative whole-number sale deductions.";
      }
      deltas.set(update.drug_id, (deltas.get(update.drug_id) ?? 0) + update.delta);
    }
    if (quantities.size !== deltas.size) {
      return "Offline sale items and inventory deductions do not match.";
    }
    for (const [drugId, quantity] of quantities) {
      if (deltas.get(drugId) !== -quantity) {
        return `Offline inventory deduction does not match the sold quantity for drug ${drugId}.`;
      }
    }
    return null;
  }

  private errorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    if (error && typeof error === "object" && "message" in error) {
      return String((error as { message: unknown }).message);
    }
    return typeof error === "string" ? error : "Failed to record sale transaction";
  }

  /**
   * Retrieve all pending offline sales for retry.
   */
  async getPendingSales(): Promise<OfflineSaleRecord[]> {
    const db = await getDb();
    const rows = await db.select<Array<Record<string, unknown>>>(
      `SELECT * FROM offline_sales 
       WHERE sync_status IN ('pending', 'failed')
       ORDER BY created_at ASC`
    );

    return rows.map((row) => this.deserializeSaleRecord(row));
  }

  /**
   * Mark a sale as synced successfully.
   */
  async markSynced(saleId: string): Promise<void> {
    const db = await getDb();
    const now = new Date().toISOString();
    await db.execute(
      `UPDATE offline_sales 
       SET sync_status = 'synced', updated_at = $1 
       WHERE id = $2`,
      [now, saleId]
    );
  }

  /**
   * Mark a sale as failed with error and schedule retry.
   */
  async markFailed(
    saleId: string,
    error: string,
    retryCount: number
  ): Promise<void> {
    const db = await getDb();
    const now = new Date().toISOString();

    if (retryCount >= MAX_RETRIES) {
      // Max retries exceeded
      await db.execute(
        `UPDATE offline_sales 
         SET sync_status = 'failed', 
             error_message = $1, 
             retry_count = $2,
             updated_at = $3
         WHERE id = $4`,
        [error, retryCount, now, saleId]
      );
    } else {
      // Schedule next retry with exponential backoff
      const delayMs =
        INITIAL_RETRY_DELAY_MS * Math.pow(2, retryCount);
      const nextRetryAt = new Date(Date.now() + delayMs).toISOString();

      await db.execute(
        `UPDATE offline_sales 
         SET sync_status = 'failed', 
             error_message = $1, 
             retry_count = $2,
             last_retry_at = $3,
             next_retry_at = $4,
             updated_at = $5
         WHERE id = $6`,
        [error, retryCount + 1, now, nextRetryAt, now, saleId]
      );
    }
  }

  /**
   * Get sales ready for retry based on next_retry_at.
   */
  async getSalesReadyForRetry(): Promise<OfflineSaleRecord[]> {
    const db = await getDb();
    const now = new Date().toISOString();
    const rows = await db.select<Array<Record<string, unknown>>>(
      `SELECT * FROM offline_sales 
       WHERE sync_status = 'failed' 
       AND retry_count < $1
       AND (next_retry_at IS NULL OR next_retry_at <= $2)
       ORDER BY next_retry_at ASC`,
      [MAX_RETRIES, now]
    );

    return rows.map((row) => this.deserializeSaleRecord(row));
  }

  /**
   * Clear a sale record after successful sync.
   */
  async clearSaleRecord(saleId: string): Promise<void> {
    const db = await getDb();
    await db.execute(
      "DELETE FROM offline_sales WHERE id = $1",
      [saleId]
    );
  }

  /**
   * Get audit trail of offline sales.
   */
  async getAuditTrail(limit: number = 100): Promise<OfflineSaleRecord[]> {
    const db = await getDb();
    const rows = await db.select<Array<Record<string, unknown>>>(
      `SELECT * FROM offline_sales 
       ORDER BY created_at DESC 
       LIMIT $1`,
      [limit]
    );

    return rows.map((row) => this.deserializeSaleRecord(row));
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────

  private deserializeSaleRecord(
    row: Record<string, unknown>
  ): OfflineSaleRecord {
    return {
      id: row.id as string,
      sale_data: this.parseJson(row.sale_data),
      sale_items: this.parseJson(row.sale_items),
      inventory_updates: this.parseJson(row.inventory_updates),
      recorded_at: row.recorded_at as string,
      sync_status: row.sync_status as OfflineSaleRecord["sync_status"],
      retry_count: (row.retry_count as number) ?? 0,
      last_retry_at: (row.last_retry_at as string | null) ?? null,
      next_retry_at: (row.next_retry_at as string | null) ?? null,
      error_message: (row.error_message as string | null) ?? null,
      idempotency_key: row.idempotency_key as string,
      created_at: row.created_at as string,
      updated_at: row.updated_at as string,
    };
  }

  private parseJson(value: unknown): any {
    if (typeof value === "string") {
      try {
        return JSON.parse(value);
      } catch {
        return value;
      }
    }
    return value;
  }
}

export const offlineSalesManager = new OfflineSalesManager();
