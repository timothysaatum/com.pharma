/**
 * localWrite.ts
 * =============
 * Helpers for writing branch-owned records to local SQLite
 * and automatically enqueuing them for sync push.
 *
 * Usage pattern (e.g. when cashier processes a sale offline):
 *
 *   import { writeLocal } from "@/lib/localWrite";
 *
 *   const sale = { id: crypto.randomUUID(), ... };
 *   await offlineSalesManager.recordSaleTransaction(sale, items, deltas, key);
 *   // → written to local DB atomically, then queued as a protocol-v2 event
 *
 * The sync engine picks up outbox events on the next online cycle.
 */

import { getDb, getDeviceId, executeStatements, appendToOutbox, getOutboxTailHash, getVersionVector, bumpVector, type Database, type DbTransactionStatement } from "@/lib/localDb";
import { deriveDeviceCode, formatPrescriptionNumber, prescriptionSequenceStatement, readPrescriptionSequence, resolveBranchCode } from "@/lib/prescriptionNumber";
import { refreshSellableQuantity } from "@/lib/sellableQty";
import { generateUlid, computeHashSelf, GENESIS_HASH } from "@/lib/eventEnvelope";
import type { OutboxEvent, VectorClock } from "@/lib/localDb";
import type {
    Sale, DrugBatch, StockAdjustmentCreate,
    PurchaseOrder, Customer, Prescription, BranchInventory,
} from "@/types";

const AUDIT_LOG_COLUMNS = new Set([
    "id",
    "organization_id",
    "user_id",
    "user_full_name",
    "action",
    "entity_type",
    "entity_id",
    "changes",
    "ip_address",
    "user_agent",
    "context_metadata",
    "created_at",
    "updated_at",
    "sync_status",
    "sync_version",
    "last_synced_at",
    "sync_hash",
]);

export const SALE_COLUMNS = new Set([
    "id",
    "organization_id",
    "branch_id",
    "sale_number",
    "client_sale_number",
    "customer_id",
    "customer_name",
    "subtotal",
    "discount_amount",
    "tax_amount",
    "total_amount",
    "price_contract_id",
    "contract_name",
    "contract_discount_percentage",
    "contract_type",
    "contract_resolution",
    "payment_method",
    "payment_status",
    "amount_paid",
    "change_amount",
    "payment_reference",
    "split_payment_details",
    "insurance_preauth_number",
    "prescription_id",
    "prescription_number",
    "prescriber_name",
    "prescriber_license",
    "cashier_id",
    "pharmacist_id",
    "insurance_claim_number",
    "patient_copay_amount",
    "insurance_covered_amount",
    "insurance_verified",
    "insurance_verified_at",
    "insurance_verified_by",
    "notes",
    "status",
    "cancelled_at",
    "cancelled_by",
    "cancellation_reason",
    "refund_amount",
    "refunded_at",
    "refunded_by",
    "refund_reason",
    "refund_reference",
    "receipt_printed",
    "receipt_emailed",
    "items_json",
    "items_count",
    "stock_effect_state",
    "sync_status",
    "sync_version",
    "synced_at",
    "updated_at",
    "created_at",
]);


const PRESCRIPTION_COLUMNS = new Set([
    "id",
    "organization_id",
    "branch_id",
    "prescription_number",
    "customer_id",
    "prescriber_name",
    "prescriber_license",
    "prescriber_phone",
    "prescriber_address",
    "issue_date",
    "expiry_date",
    "medications",
    "diagnosis",
    "notes",
    "special_instructions",
    "refills_allowed",
    "refills_remaining",
    "last_refill_date",
    "status",
    "verified_by",
    "verified_at",
    "created_offline_at",
    "sync_status",
    "sync_version",
    "synced_at",
    "updated_at",
    "created_at",
]);

const CUSTOMER_COLUMNS = new Set([
    "id",
    "organization_id",
    "customer_type",
    "first_name",
    "last_name",
    "phone",
    "email",
    "date_of_birth",
    "loyalty_points",
    "loyalty_tier",
    "insurance_provider_id",
    "insurance_member_id",
    "preferred_contract_id",
    "is_active",
    "is_deleted",
    "sync_status",
    "sync_version",
    "synced_at",
    "updated_at",
    "created_at",
]);

function pickColumns(
    record: Record<string, unknown>,
    columns: Set<string>
): Record<string, unknown> {
    return Object.fromEntries(
        Object.entries(record).filter(([key]) => columns.has(key))
    );
}

export function buildLocalSalePayload(
    sale: Omit<Sale, "sync_status" | "sync_version"> & { id: string },
    items: Sale["items"] = sale.items ?? [],
    now = new Date().toISOString(),
): Record<string, unknown> {
    const { items: _items, ...saleData } = sale;
    const sanitizeNumber = (val: unknown, fallback = 0): number => {
        const num = typeof val === "number" ? val : Number(val);
        return Number.isFinite(num) ? num : fallback;
    };
    const saleNumber = String(saleData.sale_number ?? "");
    const rawPayload = {
        ...saleData,
        client_sale_number:
            (saleData as Record<string, unknown>).client_sale_number
            ?? (saleNumber.startsWith("OFFLINE-") ? saleNumber : null),
        discount_amount: sanitizeNumber(
            (saleData as Record<string, unknown>).discount_amount
            ?? (saleData as Record<string, unknown>).total_discount_amount
            ?? 0,
        ),
        tax_amount: sanitizeNumber((saleData as Record<string, unknown>).tax_amount),
        subtotal: sanitizeNumber((saleData as Record<string, unknown>).subtotal),
        total_amount: sanitizeNumber((saleData as Record<string, unknown>).total_amount),
        items_json: JSON.stringify(items),
        items_count: items.reduce((sum, item) => sum + (item?.quantity ?? 0), 0),
        stock_effect_state: "applied",
        insurance_verified: (saleData as Record<string, unknown>).insurance_verified ? 1 : 0,
        receipt_printed: (saleData as Record<string, unknown>).receipt_printed ? 1 : 0,
        receipt_emailed: (saleData as Record<string, unknown>).receipt_emailed ? 1 : 0,
        sync_status: "pending",
        sync_version: 1,
        updated_at: now,
        created_at: sale.created_at ?? now,
    };
    return pickColumns(rawPayload as Record<string, unknown>, SALE_COLUMNS);
}

// Serializes all outbox read-hash + insert pairs so concurrent mutations
// can't race to claim the same hash_prev and break the chain.
let _outboxLock: Promise<void> = Promise.resolve();
export async function appendOutboxEvent(
    build: (hashPrev: string) => Promise<OutboxEvent>
): Promise<void> {
    const run = _outboxLock.then(async () => {
        const hashPrev = (await getOutboxTailHash()) ?? GENESIS_HASH;
        const envelope = await build(hashPrev);
        await appendToOutbox(envelope);
    });
    // Keep the chain alive after a failed build. Without this, one rejected
    // dependency lookup poisons every later append for the rest of the session.
    _outboxLock = run.catch(() => {});
    return run;
}

type DependencyAggregateType =
    | "customer"
    | "prescription"
    | "purchase_order"
    | "drug_batch";

const CREATE_EVENT_BY_AGGREGATE: Record<
    DependencyAggregateType,
    { eventType: string; table: string }
> = {
    customer: { eventType: "customer_created", table: "customers" },
    prescription: { eventType: "prescription_created", table: "prescriptions" },
    purchase_order: { eventType: "purchase_order_created", table: "purchase_orders" },
    drug_batch: { eventType: "drug_batch_created", table: "drug_batches" },
};

/**
 * Resolve the outbox event that creates an aggregate, for use as a declared
 * dependency on an event that references it.
 *
 * - A queued/accepted create event is always returned, even after the server
 *   accepted it: event_outbox is never pruned, so this is the stable ID.
 * - A permanently rejected create event throws. Queueing a dependent event
 *   against it would only produce another server-side rejection.
 * - A local row that is not synced and has no queued create event throws. That
 *   is an unsyncable local-only row; the server cannot satisfy the FK.
 * - A synced row (server origin) or a missing row returns null. The server
 *   already owns the aggregate, or will validate the reference itself. Treating
 *   a missing local cache row as an error would block valid server-origin
 *   references the device never cached.
 */
export async function resolveCreateDependency(
    aggregateType: DependencyAggregateType,
    aggregateId: string | null | undefined,
): Promise<string | null> {
    if (!aggregateId) return null;

    const spec = CREATE_EVENT_BY_AGGREGATE[aggregateType];
    const db = await getDb();

    const createRows = await db.select<Array<{ event_id: string; status: string }>>(
        `SELECT event_id, status
           FROM event_outbox
          WHERE aggregate_type = $1
            AND aggregate_id = $2
            AND event_type = $3
          ORDER BY created_at ASC, event_id ASC
          LIMIT 1`,
        [aggregateType, aggregateId, spec.eventType],
    );
    if (createRows.length > 0) {
        const row = createRows[0];
        if (row.status === "rejected_permanent") {
            throw new Error(
                `Cannot queue a ${aggregateType} reference to ${aggregateId}: ` +
                `its ${spec.eventType} event was permanently rejected. ` +
                `Resolve that rejected event before creating dependents.`,
            );
        }
        return row.event_id;
    }

    const localRows = await db.select<Array<{ sync_status: string }>>(
        `SELECT sync_status FROM ${spec.table} WHERE id = $1 LIMIT 1`,
        [aggregateId],
    );
    if (localRows.length === 0) return null;
    if (localRows[0].sync_status === "synced") return null;

    throw new Error(
        `Cannot queue a ${aggregateType} reference to ${aggregateId}: ` +
        `the local row is '${localRows[0].sync_status}' but no ` +
        `${spec.eventType} event is queued. Create or sync it first.`,
    );
}

export async function resolveSaleDependencies(
    sale: Pick<Sale, "customer_id" | "prescription_id">,
): Promise<string[]> {
    const deps = await Promise.all([
        resolveCreateDependency("customer", sale.customer_id ?? null),
        resolveCreateDependency("prescription", sale.prescription_id ?? null),
    ]);
    return deps.filter((id): id is string => Boolean(id));
}

async function resolvePrescriptionDependencies(
    prescription: Pick<Prescription, "id" | "customer_id">,
    operation: "create" | "update",
): Promise<string[]> {
    const deps = await Promise.all([
        resolveCreateDependency("customer", prescription.customer_id ?? null),
        operation === "update"
            ? resolveCreateDependency("prescription", prescription.id)
            : Promise.resolve(null),
    ]);
    return deps.filter((id): id is string => Boolean(id));
}

async function resolveCustomerDependencies(
    customer: Pick<Customer, "id">,
    operation: "create" | "update",
): Promise<string[]> {
    if (operation !== "update") return [];
    const dependency = await resolveCreateDependency("customer", customer.id);
    return dependency ? [dependency] : [];
}

async function resolveDrugBatchDependencies(
    batch: Pick<DrugBatch, "id" | "purchase_order_id">,
    operation: "create" | "update",
): Promise<string[]> {
    const deps = await Promise.all([
        operation === "update"
            ? resolveCreateDependency("drug_batch", batch.id)
            : Promise.resolve(null),
        resolveCreateDependency("purchase_order", batch.purchase_order_id ?? null),
    ]);
    return deps.filter((id): id is string => Boolean(id));
}

async function resolvePurchaseOrderDependencies(
    po: Pick<PurchaseOrder, "id">,
    operation: "create" | "update",
): Promise<string[]> {
    if (operation !== "update") return [];
    const dependency = await resolveCreateDependency("purchase_order", po.id);
    return dependency ? [dependency] : [];
}

export async function buildSaleCreatedEnvelope(
    sale: Omit<Sale, "sync_status" | "sync_version"> & { id: string },
    items: Sale["items"],
    now: string,
    hashPrev: string,
    dependencies: string[] = [],
): Promise<OutboxEvent> {
    const eventId = generateUlid();
    const saleNumber = String(sale.sale_number ?? "");

    const payload: Record<string, unknown> = {
        organization_id: sale.organization_id,
        branch_id: sale.branch_id,
        sale_number: sale.sale_number,
        client_sale_number:
            sale.client_sale_number
            ?? (saleNumber.startsWith("OFFLINE-") ? saleNumber : null),
        customer_id: sale.customer_id ?? null,
        customer_name: sale.customer_name ?? null,
        cashier_id: sale.cashier_id,
        pharmacist_id: (sale as Record<string, unknown>).pharmacist_id ?? null,
        payment_method: sale.payment_method,
        payment_status: sale.payment_status,
        total_amount: Number(sale.total_amount ?? 0),
        subtotal: Number((sale as Record<string, unknown>).subtotal ?? 0),
        discount_amount: Number(
            (sale as Record<string, unknown>).discount_amount
            ?? (sale as Record<string, unknown>).total_discount_amount
            ?? 0,
        ),
        tax_amount: Number((sale as Record<string, unknown>).tax_amount ?? 0),
        amount_paid: Number(sale.amount_paid ?? 0),
        change_amount: Number((sale as Record<string, unknown>).change_amount ?? 0),
        prescription_id: sale.prescription_id ?? null,
        price_contract_id: sale.price_contract_id ?? null,
        contract_name: sale.contract_name ?? null,
        contract_discount_percentage: sale.contract_discount_percentage ?? null,
        contract_type: sale.contract_type ?? null,
        contract_resolution:
            (sale as Record<string, unknown>).contract_resolution
            ?? (sale.price_contract_id ? "client" : "missing_offline"),
        status: (sale as Record<string, unknown>).status ?? "completed",
        sync_version: 2,
        sync_protocol_version: 2,
        items: (items ?? []).map((item) => {
            const unitPrice = Number(item.unit_price ?? 0);
            const qty = Number(item.quantity ?? 0);
            const discountAmt = Number(item.discount_amount ?? 0);
            const subtotal = Number(item.subtotal ?? (unitPrice * qty));
            return {
                item_id: (item as unknown as Record<string, unknown>).id ?? crypto.randomUUID(),
                drug_id: item.drug_id,
                batch_id: item.batch_id ?? null,
                drug_name: item.drug_name ?? "Unknown Drug",
                drug_sku: item.drug_sku ?? null,
                quantity: qty,
                unit_price: unitPrice,
                discount_amount: discountAmt,
                subtotal: subtotal,
                total_price: subtotal - discountAmt,
            };
        }),
    };

    const hashSelf = await computeHashSelf(
        {
            event_id: eventId, aggregate_id: sale.id, aggregate_type: "sale",
            event_type: "sale_created", schema_version: 1, payload,
            dependencies, authored_at: now, authored_by: sale.cashier_id,
            branch_id: sale.branch_id, org_id: sale.organization_id,
        },
        hashPrev,
    );

    return {
        event_id: eventId,
        aggregate_id: sale.id,
        aggregate_type: "sale",
        event_type: "sale_created",
        schema_version: 1,
        payload,
        dependencies,
        authored_at: now,
        authored_by: sale.cashier_id,
        branch_id: sale.branch_id,
        org_id: sale.organization_id,
        hash_prev: hashPrev,
        hash_self: hashSelf,
        status: "pending",
        attempts: 0,
        error_code: null,
        error_message: null,
    };
}

async function buildPrescriptionEnvelope(
    prescription: Omit<Prescription, "sync_status" | "sync_version"> & { id: string },
    operation: "create" | "update",
    now: string,
    hashPrev: string,
    dependencies: string[] = [],
): Promise<OutboxEvent> {
    const eventId = generateUlid();
    const eventType = operation === "create" ? "prescription_created" : "prescription_updated";
    const authoredBy = prescription.verified_by ?? prescription.organization_id;

    const payload: Record<string, unknown> = {
        organization_id: prescription.organization_id,
        branch_id: prescription.branch_id,
        prescription_number: prescription.prescription_number,
        customer_id: prescription.customer_id,
        prescriber_name: prescription.prescriber_name,
        // Canonical absent form is null, never "" (P2). Three distinct
        // states for "no licence" is how a `IS NOT NULL` filter misses rows.
        prescriber_license: prescription.prescriber_license || null,
        prescriber_phone: prescription.prescriber_phone ?? null,
        prescriber_address: prescription.prescriber_address ?? null,
        issue_date: prescription.issue_date,
        expiry_date: prescription.expiry_date,
        medications: prescription.medications ?? [],
        diagnosis: prescription.diagnosis ?? null,
        notes: prescription.notes ?? null,
        special_instructions: prescription.special_instructions ?? null,
        refills_allowed: prescription.refills_allowed,
        refills_remaining: prescription.refills_remaining ?? prescription.refills_allowed ?? 0,
        status: prescription.status ?? "active",
        verified_by: prescription.verified_by ?? null,
    };

    const hashSelf = await computeHashSelf(
        {
            event_id: eventId, aggregate_id: prescription.id, aggregate_type: "prescription",
            event_type: eventType, schema_version: 1, payload,
            dependencies, authored_at: now, authored_by: authoredBy,
            branch_id: prescription.branch_id, org_id: prescription.organization_id,
        },
        hashPrev,
    );

    return {
        event_id: eventId,
        aggregate_id: prescription.id,
        aggregate_type: "prescription",
        event_type: eventType,
        schema_version: 1,
        payload,
        dependencies,
        authored_at: now,
        authored_by: authoredBy,
        branch_id: prescription.branch_id,
        org_id: prescription.organization_id,
        hash_prev: hashPrev,
        hash_self: hashSelf,
        status: "pending",
        attempts: 0,
        error_code: null,
        error_message: null,
    };
}

async function buildCustomerEnvelope(
    customer: Omit<Customer, "sync_status" | "sync_version"> & { id: string },
    branchId: string,
    now: string,
    operation: "create" | "update",
    hashPrev: string,
    dependencies: string[] = [],
): Promise<OutboxEvent> {
    const eventId = generateUlid();
    const eventType = operation === "create" ? "customer_created" : "customer_updated";

    // For updates, read the current vector and bump this branch's component so
    // the server can detect concurrent edits from other branches.
    let versionVector: VectorClock = {};
    if (operation === "update") {
        const current = await getVersionVector("customers", customer.id);
        versionVector = bumpVector(current, branchId);
    }

    const payload: Record<string, unknown> = {
        organization_id: customer.organization_id,
        customer_type: customer.customer_type,
        first_name: customer.first_name ?? null,
        last_name: customer.last_name ?? null,
        phone: customer.phone ?? null,
        email: customer.email ?? null,
        date_of_birth: customer.date_of_birth ?? null,
        loyalty_points: customer.loyalty_points ?? 0,
        loyalty_tier: customer.loyalty_tier,
        insurance_provider_id: customer.insurance_provider_id ?? null,
        insurance_member_id: customer.insurance_member_id ?? null,
        allergies: customer.allergies ?? [],
        chronic_conditions: customer.chronic_conditions ?? [],
        version_vector: versionVector,
    };

    const hashSelf = await computeHashSelf(
        {
            event_id: eventId, aggregate_id: customer.id, aggregate_type: "customer",
            event_type: eventType, schema_version: 1, payload,
            dependencies, authored_at: now, authored_by: customer.organization_id,
            branch_id: branchId, org_id: customer.organization_id,
        },
        hashPrev,
    );

    return {
        event_id: eventId,
        aggregate_id: customer.id,
        aggregate_type: "customer",
        event_type: eventType,
        schema_version: 1,
        payload,
        dependencies,
        authored_at: now,
        authored_by: customer.organization_id,
        branch_id: branchId,
        org_id: customer.organization_id,
        hash_prev: hashPrev,
        hash_self: hashSelf,
        status: "pending",
        attempts: 0,
        error_code: null,
        error_message: null,
    };
}

async function buildStockAdjustedEnvelope(
    adjustment: StockAdjustmentCreate & { id: string; adjusted_by: string; organization_id: string },
    now: string,
    hashPrev: string,
): Promise<OutboxEvent> {
    const eventId = generateUlid();

    const payload: Record<string, unknown> = {
        branch_id: adjustment.branch_id,
        drug_id: adjustment.drug_id,
        adjustment_type: adjustment.adjustment_type,
        quantity_change: adjustment.quantity_change,
        reason: adjustment.reason ?? null,
        transfer_to_branch_id: adjustment.transfer_to_branch_id ?? null,
        adjusted_by: adjustment.adjusted_by,
    };

    const hashSelf = await computeHashSelf(
        {
            event_id: eventId, aggregate_id: adjustment.id, aggregate_type: "stock",
            event_type: "stock_adjusted", schema_version: 1, payload,
            dependencies: [], authored_at: now, authored_by: adjustment.adjusted_by,
            branch_id: adjustment.branch_id, org_id: adjustment.organization_id,
        },
        hashPrev,
    );

    return {
        event_id: eventId,
        aggregate_id: adjustment.id,
        aggregate_type: "stock",
        event_type: "stock_adjusted",
        schema_version: 1,
        payload,
        dependencies: [],
        authored_at: now,
        authored_by: adjustment.adjusted_by,
        branch_id: adjustment.branch_id,
        org_id: adjustment.organization_id,
        hash_prev: hashPrev,
        hash_self: hashSelf,
        status: "pending",
        attempts: 0,
        error_code: null,
        error_message: null,
    };
}

async function buildDrugBatchEnvelope(
    batch: Omit<DrugBatch, "sync_status" | "sync_version"> & { id: string },
    operation: "create" | "update",
    now: string,
    hashPrev: string,
    dependencies: string[] = [],
): Promise<OutboxEvent> {
    const eventId = generateUlid();
    const eventType = operation === "create" ? "drug_batch_created" : "drug_batch_updated";

    const payload: Record<string, unknown> = {
        id: batch.id,
        drug_id: batch.drug_id,
        branch_id: batch.branch_id,
        org_id: (batch as any).org_id ?? (batch as any).organization_id ?? "",
        batch_number: batch.batch_number,
        quantity: batch.quantity,
        remaining_quantity: batch.remaining_quantity,
        cost_price: batch.cost_price ?? null,
        selling_price: batch.selling_price ?? null,
        expiry_date: batch.expiry_date ?? null,
        received_date: (batch as any).received_date ?? (batch as any).created_at ?? now,
        supplier: batch.supplier ?? null,
        purchase_order_id: batch.purchase_order_id ?? null,
        notes: (batch as any).notes ?? null,
    };

    const hashSelf = await computeHashSelf(
        {
            event_id: eventId, aggregate_id: batch.id, aggregate_type: "drug_batch",
            event_type: eventType, schema_version: 1, payload,
            dependencies, authored_at: now, authored_by: batch.branch_id, // fallback
            branch_id: batch.branch_id, org_id: payload.org_id as string,
        },
        hashPrev,
    );

    return {
        event_id: eventId,
        aggregate_id: batch.id,
        aggregate_type: "drug_batch",
        event_type: eventType,
        schema_version: 1,
        payload,
        dependencies,
        authored_at: now,
        authored_by: batch.branch_id,
        branch_id: batch.branch_id,
        org_id: payload.org_id as string,
        hash_prev: hashPrev,
        hash_self: hashSelf,
        status: "pending",
        attempts: 0,
        error_code: null,
        error_message: null,
    };
}

async function buildBranchInventoryEnvelope(
    branchInventory: Omit<BranchInventory, "sync_status" | "sync_version"> & { id: string },
    operation: "create" | "update",
    now: string,
    hashPrev: string,
): Promise<OutboxEvent> {
    const eventId = generateUlid();
    const eventType = operation === "create" ? "branch_inventory_created" : "branch_inventory_updated";

    const payload: Record<string, unknown> = {
        id: branchInventory.id,
        branch_id: branchInventory.branch_id,
        drug_id: branchInventory.drug_id,
        org_id: (branchInventory as any).org_id ?? (branchInventory as any).organization_id ?? "",
        branch_selling_price: branchInventory.selling_price ?? null,
        shelf_location: branchInventory.location ?? null,
        is_active: (branchInventory as any).is_active ?? true,
        reorder_level: (branchInventory as any).reorder_level ?? null,
    };

    const hashSelf = await computeHashSelf(
        {
            event_id: eventId, aggregate_id: branchInventory.id, aggregate_type: "branch_inventory",
            event_type: eventType, schema_version: 1, payload,
            dependencies: [], authored_at: now, authored_by: branchInventory.branch_id,
            branch_id: branchInventory.branch_id, org_id: payload.org_id as string,
        },
        hashPrev,
    );

    return {
        event_id: eventId,
        aggregate_id: branchInventory.id,
        aggregate_type: "branch_inventory",
        event_type: eventType,
        schema_version: 1,
        payload,
        dependencies: [],
        authored_at: now,
        authored_by: branchInventory.branch_id,
        branch_id: branchInventory.branch_id,
        org_id: payload.org_id as string,
        hash_prev: hashPrev,
        hash_self: hashSelf,
        status: "pending",
        attempts: 0,
        error_code: null,
        error_message: null,
    };
}

async function buildPurchaseOrderEnvelope(
    po: Omit<PurchaseOrder, "sync_status" | "sync_version"> & { id: string },
    operation: "create" | "update",
    now: string,
    hashPrev: string,
    dependencies: string[] = [],
): Promise<OutboxEvent> {
    const eventId = generateUlid();
    const eventType = operation === "create" ? "purchase_order_created" : "purchase_order_updated";

    // Reconstruct items if they are passed in or stored differently. The instruction says "include items array"
    // Since PO has items_json, we can parse it if it exists, or use items if passed. Wait, PO object might just have items_json or maybe it's passed as object? 
    let items: any[] = [];
    if ((po as any).items) {
        items = (po as any).items;
    } else if ((po as any).items_json) {
        try { items = JSON.parse((po as any).items_json as string); } catch (e) {}
    }

    const payload: Record<string, unknown> = {
        id: po.id,
        branch_id: po.branch_id,
        org_id: po.organization_id,
        supplier_name: (po as any).supplier_name ?? null,
        status: po.status ?? "draft",
        ordered_at: (po as any).ordered_at ?? po.created_at ?? now,
        received_at: po.received_date ?? null,
        notes: po.notes ?? null,
        items: items,
    };

    const hashSelf = await computeHashSelf(
        {
            event_id: eventId, aggregate_id: po.id, aggregate_type: "purchase_order",
            event_type: eventType, schema_version: 1, payload,
            dependencies, authored_at: now, authored_by: po.ordered_by,
            branch_id: po.branch_id, org_id: po.organization_id,
        },
        hashPrev,
    );

    return {
        event_id: eventId,
        aggregate_id: po.id,
        aggregate_type: "purchase_order",
        event_type: eventType,
        schema_version: 1,
        payload,
        dependencies,
        authored_at: now,
        authored_by: po.ordered_by,
        branch_id: po.branch_id,
        org_id: po.organization_id,
        hash_prev: hashPrev,
        hash_self: hashSelf,
        status: "pending",
        attempts: 0,
        error_code: null,
        error_message: null,
    };
}

export function nextSyncVersion(
    current: number | undefined,
    operation: "create" | "update"
): number {
    const version = current ?? 1;
    return operation === "update" ? version + 1 : version;
}



async function buildUpsertStatement<T extends Record<string, unknown>>(
    table: string,
    record: T,
    database?: Database,
): Promise<DbTransactionStatement | null> {
    const db = database ?? (await getDb());
    const tableInfo = await db.select<{ name: string }[]>(`PRAGMA table_info(${table})`).catch(() => []);
    const validCols = tableInfo.length > 0 ? new Set(tableInfo.map((c) => c.name)) : null;
    const now = new Date().toISOString();

    const payload = {
        ...record,
        sync_status: "pending",
        updated_at: now,
        created_at: record.created_at ?? now,
    };

    const rawCols = Object.keys(payload);
    const cols = validCols ? rawCols.filter((c) => validCols.has(c)) : rawCols;
    if (cols.length === 0 || !cols.includes("id")) return null;

    const vals = cols.map((c) => {
        const v = (payload as Record<string, unknown>)[c];
        if (typeof v === "boolean") return v ? 1 : 0;
        if (Array.isArray(v) || (typeof v === "object" && v !== null)) return JSON.stringify(v);
        return v ?? null;
    });
    const placeholders = cols.map((_, i) => `$${i + 1}`).join(", ");
    const updates = cols
        .filter((c) => c !== "id")
        .map((c) => `${c} = excluded.${c}`)
        .join(", ");

    return {
        sql: `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${placeholders})
              ON CONFLICT(id) DO UPDATE SET ${updates}`,
        values: vals,
    };
}

/** SQLite-only upsert — no sync_queue entry. Use for event-sourced tables. */
async function upsertLocal<T extends Record<string, unknown>>(
    table: string,
    record: T,
): Promise<void> {
    const db = await getDb();
    const statement = await buildUpsertStatement(table, record, db);
    if (!statement) return;
    await db.execute(statement.sql, statement.values);
}

export interface PrescriptionWriteOptions {
    allocateNumber?: {
        branchId?: string;
        branchCode?: string;
    };
    enqueueOutbox?: boolean;
}

export type PrescriptionWriteResult = Omit<Prescription, "sync_status" | "sync_version"> & {
    id: string;
    event_id?: string;
};

let _prescriptionWriteLock: Promise<void> = Promise.resolve();

// ─────────────────────────────────────────────────────────────────────────────
// PUBLIC API
// ─────────────────────────────────────────────────────────────────────────────

export const writeLocal = {
    /**
     * Record a completed sale locally.
     *
     * FIX: `items` (SaleItem[]) is destructured out before the spread —
     * there is no `items` column in SQLite.  The array is serialised as
     * `items_json` (TEXT) so offline receipt rendering can read it back
     * without hitting the server.
     */
    auditLog: async (
        log: {
            id?: string;
            organization_id: string;
            user_id?: string | null;
            user_full_name?: string | null;
            action: string;
            entity_type?: string | null;
            entity_id?: string | null;
            changes?: string | null;
            ip_address?: string | null;
            user_agent?: string | null;
            context_metadata?: string | null;
            created_at?: string;
            updated_at?: string;
        }
    ): Promise<void> => {
        const db = await getDb();
        const id = log.id || crypto.randomUUID();
        const now = new Date().toISOString();
        const payload = pickColumns(
            {
                ...log,
                id,
                sync_status: "synced",
                sync_version: 1,
                created_at: log.created_at || now,
                updated_at: log.updated_at || now,
            } as Record<string, unknown>,
            AUDIT_LOG_COLUMNS
        );

        const cols = Object.keys(payload);
        const vals = cols.map((c) => {
            const v = payload[c];
            if (typeof v === "boolean") return v ? 1 : 0;
            if (Array.isArray(v) || (typeof v === "object" && v !== null)) return JSON.stringify(v);
            return v ?? null;
        });
        const placeholders = cols.map((_, i) => `$${i + 1}`).join(", ");
        const updates = cols
            .filter((c) => c !== "id")
            .map((c) => `${c} = excluded.${c}`)
            .join(", ");

        await db.execute(
            `INSERT INTO audit_logs (${cols.join(", ")}) VALUES (${placeholders})
             ON CONFLICT(id) DO UPDATE SET ${updates}`,
            vals
        );
    },

    /**
     * Add a new drug batch (received stock).
     *
     * FIX: client-computed convenience fields (`days_until_expiry`,
     * `is_expired`, `is_expiring_soon`) are destructured out — they have
     * no SQLite columns and are derived at read time.
     */
    drugBatch: async (
        batch: Omit<DrugBatch, "sync_status" | "sync_version"> & { id: string },
        operation: "create" | "update" = "create",
    ): Promise<void> => {
        const { days_until_expiry, is_expired, is_expiring_soon, ...batchData } = batch;
        const now = new Date().toISOString();
        const dependencies = await resolveDrugBatchDependencies(batch, operation);
        await appendOutboxEvent((hashPrev) =>
            buildDrugBatchEnvelope(batch, operation, now, hashPrev, dependencies)
        );
        await upsertLocal("drug_batches", batchData as Record<string, unknown>);
    },

    /**
     * Create or update a branch_inventory row's branch-owned metadata
     * (existence, shelf location, branch selling price). Mirrors `drugBatch`:
     * `branch_inventory` is client-authoritative offline per the sync
     * ownership model (see syncEngine.ts header), so both a brand-new
     * branch/drug link (`addDrugToBranch`) and a metadata edit
     * (`updateBranchDrug`) upsert through the same helper — the server
     * handles create/update identically (upsert on branch_id + drug_id).
     *
     * NOTE: this is metadata only. Quantity deltas (sales, adjustments,
     * batch receipts) go through `writeLocal.inventory` instead, which
     * increments/decrements in place rather than overwriting the row.
     */
    branchDrug: async (
        branchInventory: Omit<BranchInventory, "sync_status" | "sync_version"> & { id: string },
        operation: "create" | "update" = "create",
    ): Promise<void> => {
        const now = new Date().toISOString();
        await appendOutboxEvent((hashPrev) => buildBranchInventoryEnvelope(branchInventory, operation, now, hashPrev));
        const db = await getDb();
        await db.execute(
            `INSERT INTO branch_inventory
               (id, branch_id, drug_id, quantity, reserved_quantity, sellable_quantity,
                location, selling_price, sync_status, sync_version, synced_at,
                updated_at, created_at)
             VALUES ($1, $2, $3, 0, 0, 0, $4, $5, 'pending', $6, NULL, $7, $8)
             ON CONFLICT(id) DO UPDATE SET
               location = excluded.location,
               selling_price = excluded.selling_price,
               sync_status = 'pending',
               sync_version = excluded.sync_version,
               synced_at = NULL,
               updated_at = excluded.updated_at`,
            [
                branchInventory.id,
                branchInventory.branch_id,
                branchInventory.drug_id,
                branchInventory.location ?? null,
                branchInventory.selling_price ?? null,
                (branchInventory as { sync_version?: number }).sync_version ?? 1,
                now,
                branchInventory.created_at ?? now,
            ],
        );
    },

    /**
     * Update branch inventory quantity.
     * Call after a local sale or adjustment to keep the local count accurate.
     */
    inventory: async (
        branchId: string,
        drugId: string,
        quantityDelta: number,
        enqueueForSync = true
    ): Promise<void> => {
        const db = await getDb();
        const now = new Date().toISOString();

        const result = await db.execute(
            enqueueForSync
                ? `UPDATE branch_inventory
                   SET quantity = quantity + $1,
                       sync_status = 'pending',
                       sync_version = sync_version + 1,
                       updated_at = $2
                   WHERE branch_id = $3
                     AND drug_id = $4
                     AND quantity + $1 >= 0`
                : `UPDATE branch_inventory
                   SET quantity = quantity + $1,
                       updated_at = $2
                   WHERE branch_id = $3
                     AND drug_id = $4
                     AND quantity + $1 >= 0`,
            [quantityDelta, now, branchId, drugId]
        );

        if (result.rowsAffected === 0) {
            const existing = await db.select<{ id: string; quantity: number }[]>(
                `SELECT id, quantity
                 FROM branch_inventory
                 WHERE branch_id = $1 AND drug_id = $2
                 LIMIT 1`,
                [branchId, drugId]
            );

            if (existing.length > 0) {
                throw new Error(
                    `Insufficient local stock for drug ${drugId}. ` +
                    `Available: ${existing[0].quantity}, requested change: ${quantityDelta}.`
                );
            }

            if (quantityDelta < 0) {
                throw new Error(
                    `No local inventory record exists for drug ${drugId} at branch ${branchId}.`
                );
            }

            // No row yet — create one only for non-negative stock additions.
            const id = crypto.randomUUID();
            await db.execute(
                `INSERT INTO branch_inventory (
                   id, branch_id, drug_id, quantity, reserved_quantity, sellable_quantity,
                   location, selling_price, sync_status, sync_version,
                   synced_at, updated_at, created_at
                 ) VALUES ($1, $2, $3, $4, 0, 0, NULL, NULL, 'synced', 1, NULL, $5, $5)`,
                [id, branchId, drugId, quantityDelta, now]
            );
            return;
        }

        // A local inventory write changes the sellable pool. Recompute so the
        // POS cart does not keep serving the previous value.
        await refreshSellableQuantity(db, branchId, drugId);
    },

    /**
     * Record a stock adjustment locally.
     *
     * FIX: the `stock_adjustments` table does not exist in the local SQLite
     * schema (StockAdjustment has no SyncTrackingMixin on the server and is
     * write-once/immutable).  We skip the local table INSERT and go straight
     * to the sync queue — the server becomes the source of truth on next push.
     *
     * The local inventory count is still decremented immediately so the POS
     * reflects the correct stock without waiting for a sync cycle.
     */
    stockAdjustment: async (
        adjustment: StockAdjustmentCreate & { id: string; adjusted_by: string; organization_id: string }
    ): Promise<void> => {
        const now = new Date().toISOString();
        await appendOutboxEvent((hashPrev) => buildStockAdjustedEnvelope(adjustment, now, hashPrev));

        // Reflect the stock change locally so the POS is immediately accurate
        await writeLocal.inventory(
            adjustment.branch_id,
            adjustment.drug_id,
            adjustment.quantity_change,
            false
        );
    },

    /**
     * Create or update a purchase order locally.
     *
     * FIX: `items` (PurchaseOrderItem[]) is destructured out — there is no
     * `items` column in SQLite.  The array is serialised as `items_json`.
     */
    purchaseOrder: async (
        po: Omit<PurchaseOrder, "sync_status" | "sync_version"> & { id: string; items?: unknown[] },
        operation: "create" | "update" = "create"
    ): Promise<void> => {
        const { items, ...poData } = po;
        const payload = {
            ...poData,
            items_json: JSON.stringify(items ?? []),
        };
        const now = new Date().toISOString();
        const dependencies = await resolvePurchaseOrderDependencies(po, operation);
        await appendOutboxEvent((hashPrev) =>
            buildPurchaseOrderEnvelope(po, operation, now, hashPrev, dependencies)
        );
        await upsertLocal("purchase_orders", payload as Record<string, unknown>);
    },


    cachePrescriptions: async (prescriptions: Prescription[]): Promise<void> => {
        if (prescriptions.length === 0) return;

        const db = await getDb();
        const tableInfo = await db.select<{ name: string }[]>("PRAGMA table_info(prescriptions)").catch(() => []);
        const validCols = tableInfo.length > 0 ? new Set(tableInfo.map((c) => c.name)) : null;

        // Which of THESE prescriptions still have an event the server has not
        // accepted. One query for the whole page — this used to be a per-row
        // lookup, which is why it was written as a blanket status check instead.
        //
        // This replaces `sync_status === 'pending' → skip`, which was wrong in
        // both directions:
        //   - it PROTECTED too much: a row whose only event was accepted stayed
        //     'pending' forever (nothing reconciled the flag), so the server's
        //     authoritative row could never land. Observed: local `active 1/1`
        //     against server `filled 0/1`.
        //   - and it protected the wrong thing: 'pending' was a proxy for "has
        //     unsent local edits", which is what the outbox actually knows.
        //
        // The invariant this preserves: never overwrite a row that still has an
        // unsent event for it, because that would discard the local edit. A row
        // with nothing in flight is the server's to correct.
        const unsentIds = new Set(
            (
                await db
                    .select<{ aggregate_id: string }[]>(
                        `SELECT DISTINCT aggregate_id FROM event_outbox
                          WHERE aggregate_type = 'prescription'
                            AND status IN ('pending', 'failed', 'accepted_deferred')`
                    )
                    .catch(() => [])
            ).map((r) => r.aggregate_id)
        );

        for (const prescription of prescriptions) {
            const existing = await db.select<{ sync_status: string }[]>(
                "SELECT sync_status FROM prescriptions WHERE id = $1 LIMIT 1",
                [prescription.id]
            );
            const localStatus = existing[0]?.sync_status;
            // 'conflict' still blocks: that is a real unresolved conflict a human
            // has to settle, not a staleness artefact.
            if (localStatus === "conflict") continue;
            // The interlock. An unsent event for this prescription means the
            // server has not seen the local edit, so its copy must not win.
            if (unsentIds.has(prescription.id)) continue;

            const payload = pickColumns(
                {
                    ...prescription,
                    medications: JSON.stringify(prescription.medications ?? []),
                    created_offline_at: prescription.created_offline_at ?? null,
                    sync_status: "synced",
                    synced_at: prescription.synced_at ?? new Date().toISOString(),
                } as Record<string, unknown>,
                PRESCRIPTION_COLUMNS
            );
            const rawCols = Object.keys(payload);
            const cols = validCols ? rawCols.filter((c) => validCols.has(c)) : rawCols;
            if (cols.length === 0 || !cols.includes("id")) continue;

            const vals = cols.map((c) => {
                const v = payload[c];
                if (typeof v === "boolean") return v ? 1 : 0;
                if (Array.isArray(v) || (typeof v === "object" && v !== null)) return JSON.stringify(v);
                return v ?? null;
            });
            const placeholders = cols.map((_, i) => `$${i + 1}`).join(", ");
            const updates = cols
                .filter((c) => c !== "id")
                .map((c) => `${c} = excluded.${c}`)
                .join(", ");

            await db.execute(
                `INSERT INTO prescriptions (${cols.join(", ")}) VALUES (${placeholders})
                 ON CONFLICT(id) DO UPDATE SET ${updates}`,
                vals
            );
        }
    },

    prescription: async (
        prescription: Omit<Prescription, "sync_status" | "sync_version"> & { id: string },
        operation: "create" | "update" = "create",
        options: PrescriptionWriteOptions = {},
    ): Promise<PrescriptionWriteResult> => {
        const now = new Date().toISOString();
        const dependencies = await resolvePrescriptionDependencies(prescription, operation);
        const buildPayload = (candidate: typeof prescription) =>
            pickColumns(
                {
                    ...candidate,
                    medications: JSON.stringify(candidate.medications ?? []),
                    refills_remaining: candidate.refills_remaining ?? candidate.refills_allowed ?? 0,
                    status: candidate.status ?? "active",
                    updated_at: candidate.updated_at ?? now,
                    created_at: candidate.created_at ?? now,
                } as Record<string, unknown>,
                PRESCRIPTION_COLUMNS
            );

        let actual: typeof prescription = prescription;

        if (operation === "create" && options.allocateNumber) {
            const run = _prescriptionWriteLock.then(async () => {
                const db = await getDb();
                const branchId = options.allocateNumber?.branchId || prescription.branch_id;
                if (!branchId) {
                    throw new Error("A branch is required to allocate a prescription number.");
                }
                const [branchCode, deviceId] = await Promise.all([
                    resolveBranchCode(branchId, options.allocateNumber?.branchCode),
                    getDeviceId(),
                ]);
                const current = await readPrescriptionSequence(db);
                const next = current + 1;
                const number = formatPrescriptionNumber(
                    branchCode,
                    deriveDeviceCode(deviceId),
                    next,
                );
                actual = { ...prescription, prescription_number: number };
                const statement = await buildUpsertStatement(
                    "prescriptions",
                    buildPayload(actual),
                    db,
                );
                if (!statement) {
                    throw new Error("Could not build the local prescription insert.");
                }
                await executeStatements(db, [
                    prescriptionSequenceStatement(next),
                    statement,
                ]);
            });
            _prescriptionWriteLock = run.then(() => undefined, () => undefined);
            await run;
        } else {
            await upsertLocal("prescriptions", buildPayload(actual));
        }

        let eventId: string | undefined;
        if (options.enqueueOutbox !== false) {
            await appendOutboxEvent(async (hashPrev) => {
                const envelope = await buildPrescriptionEnvelope(
                    actual,
                    operation,
                    now,
                    hashPrev,
                    dependencies,
                );
                eventId = envelope.event_id;
                return envelope;
            });
        }

        return {
            ...(actual as PrescriptionWriteResult),
            ...(eventId ? { event_id: eventId } : {}),
        };
    },

    /**
     * Create a customer locally (org-level but created offline at branch).
     * Will be deduped by phone/email on the server when pushed.
     *
     * FIX: several Customer fields have no SQLite columns and are destructured
     * out before the spread:
     *   - allergies, chronic_conditions, preferred_contact_method,
     *     marketing_consent, insurance_card_image_url, address
     *     → not in the local customer schema (omitted to keep it lightweight)
     *   - deleted_at, deleted_by
     *     → SoftDeleteFields present on the type but not in the SQLite schema
     */
    customer: async (
        customer: Omit<Customer, "sync_status" | "sync_version"> & { id: string },
        operation: "create" | "update" = "create",
        branchId?: string,
    ): Promise<void> => {
        const now = new Date().toISOString();

        const {
            allergies,
            chronic_conditions,
            preferred_contact_method,
            marketing_consent,
            insurance_card_image_url,
            address,
            deleted_at,
            deleted_by,
            ...customerData
        } = customer;

        const dependencies = branchId
            ? await resolveCustomerDependencies(customer, operation)
            : [];

        const payload = pickColumns(
            {
                ...customerData,
                updated_at: now,
                created_at: customerData.created_at ?? now,
            } as Record<string, unknown>,
            CUSTOMER_COLUMNS
        );

        await upsertLocal("customers", payload);

        if (branchId) {
            await appendOutboxEvent((hashPrev) =>
                buildCustomerEnvelope(customer, branchId, now, operation, hashPrev, dependencies)
            );
        }

        await writeLocal.auditLog({
            organization_id: customer.organization_id,
            action: `${operation}_customer_offline`,
            entity_type: "customers",
            entity_id: customer.id,
            changes: JSON.stringify({
                first_name: customer.first_name,
                last_name: customer.last_name,
                customer_type: customer.customer_type,
            }),
        });
    },
};
