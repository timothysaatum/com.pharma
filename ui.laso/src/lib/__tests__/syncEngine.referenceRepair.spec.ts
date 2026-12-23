/**
 * End-to-end client half: an already-stranded device must heal itself during
 * the normal sync cycle without a manual repair button.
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

const mocks = vi.hoisted(() => ({
  pullEvents: vi.fn(),
  conflictList: vi.fn(),
}));

vi.mock("@/api/sync", () => ({ syncApi: { pullEvents: mocks.pullEvents } }));
vi.mock("@/api/conflicts", () => ({
  conflictsApi: { list: mocks.conflictList },
}));

function emptyPage(afterSeq = 0) {
  return {
    server_clock: NOW,
    events: [] as EventEnvelope[],
    has_more: false,
    next_after_seq: afterSeq,
    server_head_seq: 19,
  };
}

function drugEvent(): EventEnvelope {
  return {
    event_id: "01DRUGFIX00000000000000001",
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
    seq: 3,
    received_at: NOW,
  };
}

async function strandedEngine() {
    const { SyncEngine } = await import("@/lib/syncEngine");
    const engine = new SyncEngine();
    (engine as unknown as { branchId: string }).branchId = TEST_BRANCH;
    (engine as unknown as { organizationId: string }).organizationId = ORG;
    return engine as unknown as { pullEvents(): Promise<void> };
}

beforeAll(async () => {
  await installRealDb();
});

beforeEach(async () => {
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
  mocks.conflictList.mockReset();
  mocks.conflictList.mockResolvedValue({ conflicts: [] });
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("SyncEngine reference-data self-heal", () => {
  it("repairs a cursor-19 device with missing drug rows during pullEvents", async () => {
    const { setEventPullSeq, getEventPullSeq } = await import("@/lib/localDb");
    await setEventPullSeq(19, ORG);
    insertInventory(rawDb(), { drugId: GEBEDOL, branchId: TEST_BRANCH, quantity: 78 });
    insertBatch(rawDb(), { drugId: GEBEDOL, branchId: TEST_BRANCH, remaining: 78 });

    mocks.pullEvents.mockImplementation(
      async (afterSeq: number, _limit?: number, types?: string[]) => {
        if (!types) return emptyPage(afterSeq);
        if (types[0] === "drug") {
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

    const engine = await strandedEngine();
    await engine.pullEvents();

    const drug = rawDb()
      .prepare("SELECT name, sku FROM drugs WHERE id = ?")
      .get(GEBEDOL) as { name: string; sku: string } | undefined;
    expect(drug).toEqual({ name: "Paracetamol 500", sku: "PARA500" });
    expect(await getEventPullSeq(ORG)).toBe(19);

    const scopedCalls = mocks.pullEvents.mock.calls.filter(
      (call) => Array.isArray(call[2]),
    );
    expect(scopedCalls.map((call) => call[2])).toEqual([
      ["drug"],
      ["drug_category"],
      ["price_contract"],
      ["customer"],
    ]);
    expect(scopedCalls.every((call) => call[0] === 0)).toBe(true);

    // A second cycle sees no remaining gap and does not re-pull reference data.
    await engine.pullEvents();
    expect(
      mocks.pullEvents.mock.calls.filter((call) => Array.isArray(call[2])),
    ).toHaveLength(4);
  });
});
