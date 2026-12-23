/**
 * Repair for devices that skipped org-level reference-data events.
 *
 * Drug, category, customer and price-contract events carry the nil UUID as
 * their branch_id. A previous server branch filter excluded that sentinel for
 * branch-scoped users: devices received the branch stock events, advanced
 * their cursor past the reference events, and were left with local
 * `branch_inventory` rows joined against an empty `drugs` table.
 *
 * A normal pull cannot recover events behind the cursor. When local stock
 * references drugs that are missing from the local read model, this module
 * replays each org-level aggregate from seq 0 through `repullAggregateOnce`.
 * The stored cursor is never modified, so the device keeps its real position
 * in the event log.
 */
import { syncApi } from "@/api/sync";
import { applyEventLocally } from "@/lib/localProjectors";
import { getDb } from "@/lib/localDb";
import { appEvents } from "@/lib/events";

export const ORG_LEVEL_REFERENCE_AGGREGATES = [
  "drug",
  "drug_category",
  "price_contract",
  "customer",
] as const;

export const REFERENCE_REPAIR_COOLDOWN_MS = 60_000;

const REPAIR_ATTEMPT_PREFIX = "org_level_reference_repair_at:";

export interface OrgLevelReferenceRepairPreview {
  organizationId: string;
  localDrugs: number;
  localDrugCategories: number;
  referencedDrugs: number;
  missingReferencedDrugs: number;
  missingReferencedCategories: number;
  missingReferencedCustomers: number;
  missingReferencedContracts: number;
  needsRepair: boolean;
  lastAttemptAt: number | null;
}

export interface OrgLevelReferenceRepairOptions {
  force?: boolean;
  now?: number;
}

export interface OrgLevelReferenceRepairResult {
  needed: boolean;
  skipped: boolean;
  applied: number;
  failed: number;
  before: OrgLevelReferenceRepairPreview;
  after: OrgLevelReferenceRepairPreview;
}

function repairAttemptKey(organizationId: string): string {
  return `${REPAIR_ATTEMPT_PREFIX}${organizationId}`;
}

async function readLastAttemptAt(organizationId: string): Promise<number | null> {
  const db = await getDb();
  const rows = await db.select<{ value: string }[]>(
    "SELECT value FROM sync_meta WHERE key = $1",
    [repairAttemptKey(organizationId)],
  );
  const raw = rows?.[0]?.value;
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

async function writeLastAttemptAt(
  organizationId: string,
  timestamp: number,
): Promise<void> {
  const db = await getDb();
  await db.execute(
    "INSERT INTO sync_meta(key, value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=$2",
    [repairAttemptKey(organizationId), String(timestamp)],
  );
}

export async function previewOrgLevelReferenceRepair(
  organizationId: string,
): Promise<OrgLevelReferenceRepairPreview> {
  const db = await getDb();
  const [
    drugsRows,
    categoryRows,
    referenceRows,
    missingRows,
    missingCategoryRows,
    missingCustomerRows,
    missingContractRows,
  ] = await Promise.all([
    db.select<Array<{ n: number }>>("SELECT COUNT(*) AS n FROM drugs"),
    db.select<Array<{ n: number }>>("SELECT COUNT(*) AS n FROM drug_categories"),
    db.select<Array<{ n: number }>>(
      `SELECT COUNT(*) AS n
         FROM (
           SELECT drug_id FROM branch_inventory
           UNION
           SELECT drug_id FROM drug_batches
         )`,
    ),
    db.select<Array<{ n: number }>>(
      `SELECT COUNT(*) AS n
         FROM (
           SELECT drug_id FROM branch_inventory
           UNION
           SELECT drug_id FROM drug_batches
         ) refs
         LEFT JOIN drugs d ON d.id = refs.drug_id
        WHERE d.id IS NULL`,
    ),
    db.select<Array<{ n: number }>>(
      `SELECT COUNT(*) AS n
         FROM drugs d
         LEFT JOIN drug_categories c ON c.id = d.category_id
        WHERE d.category_id IS NOT NULL
          AND c.id IS NULL`,
    ),
    db.select<Array<{ n: number }>>(
      `SELECT COUNT(*) AS n
         FROM sales s
         LEFT JOIN customers c ON c.id = s.customer_id
        WHERE s.customer_id IS NOT NULL
          AND c.id IS NULL`,
    ),
    db.select<Array<{ n: number }>>(
      `SELECT COUNT(*) AS n
         FROM customers c
         LEFT JOIN price_contracts p ON p.id = c.preferred_contract_id
        WHERE c.preferred_contract_id IS NOT NULL
          AND p.id IS NULL`,
    ),
  ]);

  const localDrugs = Number(drugsRows?.[0]?.n ?? 0);
  const localDrugCategories = Number(categoryRows?.[0]?.n ?? 0);
  const referencedDrugs = Number(referenceRows?.[0]?.n ?? 0);
  const missingReferencedDrugs = Number(missingRows?.[0]?.n ?? 0);
  const missingReferencedCategories = Number(missingCategoryRows?.[0]?.n ?? 0);
  const missingReferencedCustomers = Number(missingCustomerRows?.[0]?.n ?? 0);
  const missingReferencedContracts = Number(missingContractRows?.[0]?.n ?? 0);
  const lastAttemptAt = await readLastAttemptAt(organizationId);

  return {
    organizationId,
    localDrugs,
    localDrugCategories,
    referencedDrugs,
    missingReferencedDrugs,
    missingReferencedCategories,
    missingReferencedCustomers,
    missingReferencedContracts,
    needsRepair:
      missingReferencedDrugs > 0
      || missingReferencedCategories > 0
      || missingReferencedCustomers > 0
      || missingReferencedContracts > 0,
    lastAttemptAt,
  };
}

/**
 * One-shot, opt-in re-pull of a single aggregate type from seq 0.
 *
 * WHY IT EXISTS
 * -------------
 * `repairCrossOrgCustomers` deletes foreign-org rows that were poisoning an
 * aggregate id. The matching real-org event for that id is usually far behind
 * this device's cursor, so the ordinary pull will never deliver it again: the
 * row stays missing until the cursor happens to wrap.
 *
 * This deliberately does NOT touch the stored cursor. It issues a scoped
 * `aggregate_types` pull from seq 0 and applies what comes back, so the device
 * keeps its real position in the log and simply replays one aggregate's
 * history. Nothing is lost if it is never called: the cleanup is idempotent and
 * the event will arrive on a fresh device or a full cursor reset.
 *
 * Returns how many envelopes were applied, for logging. Non-fatal.
 */
export async function repullAggregateOnce(
  aggregateType: string,
  organizationId: string,
): Promise<number> {
  let applied = 0;
  let afterSeq = 0;
  // Bounded so a large history cannot spin forever; the server caps the page.
  for (let page = 0; page < 200; page += 1) {
    const response = await syncApi.pullEvents(afterSeq, 200, [aggregateType]);
    for (const envelope of response.events) {
      if (envelope.org_id !== organizationId) continue;
      try {
        await applyEventLocally(envelope);
        applied += 1;
      } catch (err) {
        console.warn(
          `[syncEngine] scoped re-pull could not apply ${envelope.event_id} ` +
          `(${envelope.event_type}):`,
          err,
        );
      }
    }
    if (!response.has_more || response.events.length === 0) break;
    const next = Number(response.next_after_seq);
    if (!Number.isFinite(next) || next <= afterSeq) break;
    afterSeq = next;
  }
  console.info(
    `[syncEngine] scoped re-pull of aggregate_type=${aggregateType}: ` +
    `applied ${applied} envelope(s); stored cursor untouched`,
  );
  return applied;
}

export async function repairOrgLevelReferenceData(
  organizationId: string,
  options: OrgLevelReferenceRepairOptions = {},
): Promise<OrgLevelReferenceRepairResult> {
  const before = await previewOrgLevelReferenceRepair(organizationId);
  if (!before.needsRepair) {
    return {
      needed: false,
      skipped: false,
      applied: 0,
      failed: 0,
      before,
      after: before,
    };
  }

  const now = options.now ?? Date.now();
  if (
    !options.force
    && before.lastAttemptAt !== null
    && now - before.lastAttemptAt < REFERENCE_REPAIR_COOLDOWN_MS
  ) {
    return {
      needed: true,
      skipped: true,
      applied: 0,
      failed: 0,
      before,
      after: before,
    };
  }

  await writeLastAttemptAt(organizationId, now);

  let applied = 0;
  let failed = 0;
  const appliedByAggregate: Record<string, number> = {};
  for (const aggregateType of ORG_LEVEL_REFERENCE_AGGREGATES) {
    try {
      const count = await repullAggregateOnce(aggregateType, organizationId);
      appliedByAggregate[aggregateType] = count;
      applied += count;
    } catch (err) {
      failed += 1;
      console.warn(
        `[referenceDataRepair] Could not re-pull ${aggregateType} for org ` +
        `${organizationId}:`,
        err,
      );
    }
  }

  const after = await previewOrgLevelReferenceRepair(organizationId);
  if ((appliedByAggregate.drug ?? 0) > 0 || (appliedByAggregate.drug_category ?? 0) > 0) {
    appEvents.emit("drugs:changed");
  }
  if ((appliedByAggregate.drug ?? 0) > 0) {
    appEvents.emit("inventory:changed");
  }
  if ((appliedByAggregate.customer ?? 0) > 0) {
    appEvents.emit("customers:changed");
  }

  return {
    needed: true,
    skipped: false,
    applied,
    failed,
    before,
    after,
  };
}
