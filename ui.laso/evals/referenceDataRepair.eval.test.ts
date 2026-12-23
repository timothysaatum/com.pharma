/**
 * Periodic eval for the org-level reference-data repair.
 *
 * Replays the incident shape against a fresh local DB: cursor at seq 19,
 * branch stock rows present, and the drug/category reference events missing
 * because a branch-scoped server filter excluded the nil-UUID branch. The
 * repair must restore 100% of drug names/SKUs without moving the cursor, and a
 * second run must be a no-op.
 *
 * Run before shipping sync/repair changes:
 *   pnpm eval:sale-projection
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { EventEnvelope } from "@/lib/eventEnvelope";
import {
  TEST_BRANCH,
  insertInventory,
  installRealDb,
  rawDb,
  resetTables,
} from "@/lib/__tests__/realDb";

const ORG = "2d060ef8-a302-447c-91f4-b2fd30268341";
const USER = "bae475d9-994a-4d5b-abb2-32aa4b082602";
const ZERO_BRANCH = "00000000-0000-0000-0000-000000000000";
const NOW = "2026-10-26T09:00:00.000Z";
const DRUGS = [
  { id: "11111111-1111-4111-8111-111111111111", name: "Paracetamol 500", sku: "PARA500", qty: 145 },
  { id: "22222222-2222-4222-8222-222222222222", name: "Amoxicillin 250", sku: "AMO002", qty: 95 },
  { id: "33333333-3333-4333-8333-333333333333", name: "Penicillin V", sku: "PEN912", qty: 124 },
] as const;

const mocks = vi.hoisted(() => ({ pullEvents: vi.fn() }));

vi.mock("@/api/sync", () => ({
  syncApi: { pullEvents: mocks.pullEvents },
}));

type Repair = typeof import("@/lib/referenceDataRepair");
let repair: Repair;

function drugEvent(
  drug: (typeof DRUGS)[number],
  index: number,
): EventEnvelope {
  return {
    event_id: `01REFEVALDRUG0000000000000${index}`.slice(0, 26),
    aggregate_id: drug.id,
    aggregate_type: "drug",
    event_type: "drug_created",
    schema_version: 1,
    payload: {
      organization_id: ORG,
      name: drug.name,
      sku: drug.sku,
      drug_type: "otc",
      unit_price: 5,
      tax_rate: 0,
      reorder_level: 10,
      reorder_quantity: 50,
      is_active: true,
      created_at: NOW,
      updated_at: NOW,
    },
    dependencies: [],
    authored_at: NOW,
    authored_by: USER,
    branch_id: ZERO_BRANCH,
    org_id: ORG,
    hash_self: "a".repeat(64),
    hash_prev: null,
    seq: index * 2 + 1,
    received_at: NOW,
  };
}

function emptyPage(afterSeq = 0) {
  return {
    server_clock: NOW,
    events: [] as EventEnvelope[],
    has_more: false,
    next_after_seq: afterSeq,
    server_head_seq: 19,
  };
}

beforeAll(async () => {
  await installRealDb();
  repair = await import("@/lib/referenceDataRepair");
});

beforeEach(() => {
  resetTables([
    "drugs",
    "drug_categories",
    "branch_inventory",
    "drug_batches",
    "customers",
    "sales",
    "price_contracts",
    "price_contract_availability",
    "event_outbox",
    "applied_events",
    "sync_meta",
  ]);
  mocks.pullEvents.mockReset();
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("reference-data repair eval", () => {
  it("restores 100 percent of inventory drug names/SKUs without moving the cursor", async () => {
    const { getEventPullSeq, setEventPullSeq } = await import("@/lib/localDb");
    await setEventPullSeq(19, ORG);
    for (const drug of DRUGS) {
      insertInventory(rawDb(), {
        id: `inv-${drug.sku}`,
        branchId: TEST_BRANCH,
        drugId: drug.id,
        quantity: drug.qty,
        sellable: drug.qty,
      });
    }

    await expect(repair.previewOrgLevelReferenceRepair(ORG)).resolves.toMatchObject({
      localDrugs: 0,
      referencedDrugs: DRUGS.length,
      missingReferencedDrugs: DRUGS.length,
      needsRepair: true,
    });

    mocks.pullEvents.mockImplementation(
      async (afterSeq: number, _limit: number, types?: string[]) => {
        if (afterSeq > 0) return emptyPage(afterSeq);
        if (types?.[0] === "drug") {
          return {
            server_clock: NOW,
            events: DRUGS.map((drug, index) => drugEvent(drug, index)),
            has_more: false,
            next_after_seq: 6,
            server_head_seq: 19,
          };
        }
        return emptyPage();
      },
    );

    const result = await repair.repairOrgLevelReferenceData(ORG, { now: 1_000 });

    expect(result).toMatchObject({
      needed: true,
      skipped: false,
      applied: DRUGS.length,
      failed: 0,
    });
    expect(result.after).toMatchObject({
      localDrugs: DRUGS.length,
      referencedDrugs: DRUGS.length,
      missingReferencedDrugs: 0,
      needsRepair: false,
    });
    expect(await getEventPullSeq(ORG)).toBe(19);

    const rows = rawDb()
      .prepare(
        `SELECT bi.drug_id, d.name, d.sku, bi.quantity
           FROM branch_inventory bi
           JOIN drugs d ON d.id = bi.drug_id
          ORDER BY d.sku`,
      )
      .all() as Array<{
        drug_id: string;
        name: string;
        sku: string;
        quantity: number;
      }>;
    expect(rows).toEqual(
      [...DRUGS]
        .sort((a, b) => a.sku.localeCompare(b.sku))
        .map((drug) => ({
          drug_id: drug.id,
          name: drug.name,
          sku: drug.sku,
          quantity: drug.qty,
        })),
    );

    const callsAfterFirst = mocks.pullEvents.mock.calls.length;
    const second = await repair.repairOrgLevelReferenceData(ORG, { now: 2_000 });
    expect(second).toMatchObject({ needed: false, applied: 0, failed: 0 });
    expect(mocks.pullEvents.mock.calls.length).toBe(callsAfterFirst);
  });
});
