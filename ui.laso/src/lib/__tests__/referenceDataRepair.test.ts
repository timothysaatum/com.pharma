/**
 * Regression coverage for devices stranded by branch-scoped sync filtering.
 *
 * The bug
 * -------
 * Org-level reference events (drugs, categories, customers, price contracts)
 * are emitted with the nil UUID as `branch_id`. The server's branch filter
 * excluded that sentinel, so a branch-scoped device received only its branch
 * stock events (seq 7-19), advanced its cursor to 19, and never saw the
 * `drug_created` events at seq 3/5/6. Local `branch_inventory` rows therefore
 * joined against a missing `drugs` table: names blank, SKUs null, POS falling
 * back to raw UUIDs.
 *
 * The repair
 * ----------
 * The cursor is already past the skipped events, so an ordinary pull cannot
 * recover them. When referenced drugs are missing locally, re-pull the four
 * org-level aggregates from seq 0 via `repullAggregateOnce`, leaving the
 * cursor untouched.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { EventEnvelope } from "@/lib/eventEnvelope";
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
const ZERO_BRANCH = "00000000-0000-0000-0000-000000000000";
const NOW = "2026-10-26T09:00:00.000Z";

const mocks = vi.hoisted(() => ({ pullEvents: vi.fn() }));

vi.mock("@/api/sync", () => ({
  syncApi: { pullEvents: mocks.pullEvents },
}));

type Repair = typeof import("@/lib/referenceDataRepair");
let repair: Repair;

function drugEvent(seq = 3): EventEnvelope {
  return {
    event_id: "01DRUGEVENT000000000000001".slice(0, 26),
    aggregate_id: GEBEDOL,
    aggregate_type: "drug",
    event_type: "drug_created",
    schema_version: 1,
    payload: {
      organization_id: ORG,
      name: "Paracetamol 500",
      sku: "PARA500",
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
    seq,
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
  vi.clearAllMocks();
});

describe("org-level reference data repair", () => {
  it("detects inventory rows whose drug reference is absent locally", async () => {
    insertInventory(rawDb(), { drugId: GEBEDOL, branchId: TEST_BRANCH, quantity: 78 });
    insertBatch(rawDb(), { drugId: GEBEDOL, branchId: TEST_BRANCH, remaining: 78 });

    await expect(repair.previewOrgLevelReferenceRepair(ORG)).resolves.toMatchObject({
      organizationId: ORG,
      localDrugs: 0,
      referencedDrugs: 1,
      missingReferencedDrugs: 1,
      needsRepair: true,
      lastAttemptAt: null,
    });
  });

  it("re-pulls every org-level aggregate from seq 0 without moving the cursor", async () => {
    const { getEventPullSeq, setEventPullSeq } = await import("@/lib/localDb");
    const { localRead } = await import("@/lib/localRead");
    const { appEvents } = await import("@/lib/events");
    const emitSpy = vi.spyOn(appEvents, "emit");

    insertInventory(rawDb(), { drugId: GEBEDOL, branchId: TEST_BRANCH, quantity: 78 });
    insertBatch(rawDb(), { drugId: GEBEDOL, branchId: TEST_BRANCH, remaining: 78 });
    await setEventPullSeq(19, ORG);

    mocks.pullEvents.mockImplementation(
      async (afterSeq: number, _limit: number, types?: string[]) => {
        if (afterSeq > 0) return emptyPage(afterSeq);
        if (types?.[0] === "drug") {
          return {
            server_clock: NOW,
            events: [drugEvent()],
            has_more: false,
            next_after_seq: 3,
            server_head_seq: 19,
          };
        }
        return emptyPage();
      },
    );

    const result = await repair.repairOrgLevelReferenceData(ORG, {
      now: 1_000_000,
    });

    expect(result).toMatchObject({
      needed: true,
      skipped: false,
      applied: 1,
      failed: 0,
    });
    expect(result.after).toMatchObject({
      localDrugs: 1,
      missingReferencedDrugs: 0,
      needsRepair: false,
    });

    expect(mocks.pullEvents).toHaveBeenCalledTimes(4);
    expect(mocks.pullEvents.mock.calls.map((call) => call[2])).toEqual([
      ["drug"],
      ["drug_category"],
      ["price_contract"],
      ["customer"],
    ]);
    expect(mocks.pullEvents.mock.calls.every((call) => call[0] === 0)).toBe(true);

    expect(await getEventPullSeq(ORG)).toBe(19);

    const page = await localRead.getBranchInventory(TEST_BRANCH, {}, 1, 25);
    expect(page.items[0]).toMatchObject({
      drug_name: "Paracetamol 500",
      drug_sku: "PARA500",
    });
    expect(emitSpy).toHaveBeenCalledWith("drugs:changed");
    expect(emitSpy).toHaveBeenCalledWith("inventory:changed");
  });

  it("does nothing when every local stock reference resolves", async () => {
    await expect(repair.previewOrgLevelReferenceRepair(ORG)).resolves.toMatchObject({
      missingReferencedDrugs: 0,
      needsRepair: false,
    });

    const result = await repair.repairOrgLevelReferenceData(ORG);
    expect(result).toMatchObject({ needed: false, applied: 0, failed: 0 });
    expect(mocks.pullEvents).not.toHaveBeenCalled();
  });

  it("backs off after a failed repair cycle and retries once the cooldown passes", async () => {
    insertInventory(rawDb(), { drugId: GEBEDOL, branchId: TEST_BRANCH, quantity: 10 });

    mocks.pullEvents.mockResolvedValue(emptyPage());

    const first = await repair.repairOrgLevelReferenceData(ORG, { now: 10_000 });
    expect(first).toMatchObject({ needed: true, skipped: false, applied: 0 });
    expect(first.after.needsRepair).toBe(true);
    expect(mocks.pullEvents).toHaveBeenCalledTimes(4);

    const blocked = await repair.repairOrgLevelReferenceData(ORG, { now: 20_000 });
    expect(blocked).toMatchObject({ needed: true, skipped: true, applied: 0 });
    expect(mocks.pullEvents).toHaveBeenCalledTimes(4);

    mocks.pullEvents.mockImplementation(
      async (afterSeq: number, _limit: number, types?: string[]) => {
        if (afterSeq > 0) return emptyPage(afterSeq);
        if (types?.[0] === "drug") {
          return {
            server_clock: NOW,
            events: [drugEvent()],
            has_more: false,
            next_after_seq: 3,
            server_head_seq: 19,
          };
        }
        return emptyPage();
      },
    );

    const retried = await repair.repairOrgLevelReferenceData(ORG, {
      now: 10_000 + 60_001,
    });
    expect(retried).toMatchObject({ needed: true, skipped: false, applied: 1 });
    expect(retried.after.needsRepair).toBe(false);
    expect(mocks.pullEvents).toHaveBeenCalledTimes(8);
  });
});
