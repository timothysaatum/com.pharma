import { beforeEach, describe, expect, it } from "vitest";
import { installRealDb, rawDb } from "@/lib/__tests__/realDb";

const ORG = "2d060ef8-a302-447c-91f4-b2fd30268341";
const BRANCH = "72b2433d-120b-42a2-918b-e6dfcf176b1a";
const BRANCH_CODE = "UWRH";

function wipe() {
  rawDb().exec("PRAGMA foreign_keys = OFF");
  for (const t of ["prescriptions", "event_outbox", "sync_meta", "customers"]) {
    rawDb().exec(`DELETE FROM ${t}`);
  }
  rawDb().exec("DROP TRIGGER IF EXISTS reject_prescription_insert");
}

async function db() {
  return (await import("@/lib/localDb")).getDb();
}

function prescription(id: string, overrides: Record<string, unknown> = {}) {
  const now = new Date().toISOString();
  return {
    id,
    organization_id: ORG,
    branch_id: BRANCH,
    prescription_number: "",
    customer_id: "cust-1",
    prescriber_name: "Dr. Test",
    prescriber_license: null,
    prescriber_phone: null,
    prescriber_address: null,
    issue_date: "2026-12-30",
    expiry_date: "2027-01-29",
    medications: [],
    diagnosis: null,
    notes: null,
    special_instructions: null,
    refills_allowed: 1,
    refills_remaining: 1,
    status: "active",
    verified_by: null,
    verified_at: null,
    created_offline_at: now,
    created_at: now,
    updated_at: now,
    ...overrides,
  } as never;
}

async function sequenceValue(): Promise<number> {
  const rows = await (await db()).select<{ value: string }[]>(
    "SELECT value FROM sync_meta WHERE key = 'prescription_sequence'",
  );
  return Number(rows[0]?.value ?? 0);
}

beforeEach(async () => {
  await installRealDb();
  wipe();
});

describe("offline-safe prescription numbering", () => {
  it("formats branch + deterministic device code + zero-padded sequence", async () => {
    const { deriveDeviceCode, formatPrescriptionNumber } = await import("@/lib/prescriptionNumber");
    const device = deriveDeviceCode("8f14e45f-ea8f-4c1b-9d8d-1e2f3a4b5c6d");
    expect(device).toMatch(/^[A-Z2-7]{8}$/);
    expect(deriveDeviceCode("8f14e45f-ea8f-4c1b-9d8d-1e2f3a4b5c6d")).toBe(device);
    expect(deriveDeviceCode("11111111-2222-3333-4444-555555555555")).not.toBe(device);
    expect(formatPrescriptionNumber("uwrh", device, 1)).toBe(`RX-UWRH-${device}0001`);
    expect(formatPrescriptionNumber("UWRH", device, 42)).toBe(`RX-UWRH-${device}0042`);
    expect(formatPrescriptionNumber("UWRH", device, 12345)).toBe(`RX-UWRH-${device}12345`);
  });

  it("allocates sequential numbers and persists both the row and the sequence", async () => {
    const { writeLocal } = await import("@/lib/localWrite");
    const { deriveDeviceCode } = await import("@/lib/prescriptionNumber");
    const { getDeviceId } = await import("@/lib/localDb");
    const device = deriveDeviceCode(await getDeviceId());

    const first = await writeLocal.prescription(
      prescription("rx-1", { prescription_number: "rx-preview" }),
      "create",
      { allocateNumber: { branchId: BRANCH, branchCode: BRANCH_CODE } },
    );
    const second = await writeLocal.prescription(
      prescription("rx-2", { prescription_number: "rx-preview" }),
      "create",
      { allocateNumber: { branchId: BRANCH, branchCode: BRANCH_CODE } },
    );

    expect(first?.prescription_number).toBe(`RX-UWRH-${device}0001`);
    expect(second?.prescription_number).toBe(`RX-UWRH-${device}0002`);
    expect(await sequenceValue()).toBe(2);

    const rows = await (await db()).select<{ id: string; prescription_number: string }[]>(
      "SELECT id, prescription_number FROM prescriptions ORDER BY prescription_number",
    );
    expect(rows).toEqual([
      { id: "rx-1", prescription_number: `RX-UWRH-${device}0001` },
      { id: "rx-2", prescription_number: `RX-UWRH-${device}0002` },
    ]);

    const outbox = await (await db()).select<{ payload: string }[]>(
      "SELECT payload FROM event_outbox ORDER BY created_at, event_id",
    );
    expect(outbox).toHaveLength(2);
    expect(JSON.parse(outbox[0].payload).prescription_number).toBe(`RX-UWRH-${device}0001`);
    expect(JSON.parse(outbox[1].payload).prescription_number).toBe(`RX-UWRH-${device}0002`);
  });

  it("does not consume a sequence number when the local insert fails", async () => {
    const { writeLocal } = await import("@/lib/localWrite");
    rawDb().exec(`
      CREATE TRIGGER reject_prescription_insert
      BEFORE INSERT ON prescriptions
      BEGIN
        SELECT RAISE(FAIL, 'forced prescription insert failure');
      END;
    `);

    await expect(
      writeLocal.prescription(
        prescription("rx-fail"),
        "create",
        { allocateNumber: { branchId: BRANCH, branchCode: BRANCH_CODE } },
      ),
    ).rejects.toThrow(/forced prescription insert failure/);

    expect(await sequenceValue()).toBe(0);
    expect(
      await (await db()).select("SELECT id FROM prescriptions"),
    ).toEqual([]);

    rawDb().exec("DROP TRIGGER reject_prescription_insert");
    const retry = await writeLocal.prescription(
      prescription("rx-retry"),
      "create",
      { allocateNumber: { branchId: BRANCH, branchCode: BRANCH_CODE } },
    );
    expect(retry?.prescription_number).toMatch(/0001$/);
  });

  it("preserves legacy numbers without consuming the new sequence", async () => {
    const { writeLocal } = await import("@/lib/localWrite");
    const { previewNextPrescriptionNumber } = await import("@/lib/prescriptionNumber");

    await writeLocal.prescription(prescription("rx-legacy", { prescription_number: "RX-202610041042291" }));
    expect(await sequenceValue()).toBe(0);

    const preview = await previewNextPrescriptionNumber(BRANCH, BRANCH_CODE);
    expect(preview).toMatch(/^RX-UWRH-[A-Z2-7]{8}0001$/);
    expect(await sequenceValue()).toBe(0);
  });

  it("should not overwrite an allocated number on update", async () => {
    const { writeLocal } = await import("@/lib/localWrite");
    const first = await writeLocal.prescription(
      prescription("rx-update"),
      "create",
      { allocateNumber: { branchId: BRANCH, branchCode: BRANCH_CODE } },
    );
    await writeLocal.prescription(
      prescription("rx-update", { prescription_number: first!.prescription_number, status: "cancelled" }),
      "update",
    );
    expect(await sequenceValue()).toBe(1);
    const rows = await (await db()).select<{ prescription_number: string; status: string }[]>(
      "SELECT prescription_number, status FROM prescriptions WHERE id = 'rx-update'",
    );
    expect(rows[0].prescription_number).toBe(first!.prescription_number);
    expect(rows[0].status).toBe("cancelled");
  });
});
