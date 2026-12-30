import { isOfflineError } from "@/api/client";
import { prescriptionsApi, type PrescriptionCreate } from "@/api/prescriptions";
import { getDb } from "@/lib/localDb";
import { writeLocal } from "@/lib/localWrite";
import { previewNextPrescriptionNumber } from "@/lib/prescriptionNumber";
import type { Prescription, PrescriptionMedication } from "@/types";

export interface PrescriptionDraft {
  id: string;
  organizationId: string;
  branchId: string;
  customerId: string;
  prescriberName: string;
  prescriberLicense: string | null;
  prescriberPhone: string | null;
  prescriberAddress: string | null;
  issueDate: string;
  expiryDate: string;
  medications: PrescriptionMedication[];
  refillsAllowed: number;
  notes: string | null;
  previewNumber?: string;
}

export interface CreatePrescriptionOptions {
  forceOffline?: boolean;
  branchCode?: string;
}

function localPrescription(
  draft: PrescriptionDraft,
  number: string,
  now: string,
): Omit<Prescription, "sync_status" | "sync_version"> & { id: string } {
  return {
    id: draft.id,
    organization_id: draft.organizationId,
    branch_id: draft.branchId,
    prescription_number: number,
    customer_id: draft.customerId,
    prescriber_name: draft.prescriberName,
    prescriber_license: draft.prescriberLicense,
    prescriber_phone: draft.prescriberPhone,
    prescriber_address: draft.prescriberAddress,
    issue_date: draft.issueDate,
    expiry_date: draft.expiryDate,
    medications: draft.medications,
    diagnosis: null,
    notes: draft.notes,
    special_instructions: null,
    refills_allowed: draft.refillsAllowed,
    refills_remaining: draft.refillsAllowed,
    last_refill_date: null,
    status: "active",
    verified_by: null,
    verified_at: null,
    created_offline_at: now,
    synced_at: null,
    created_at: now,
    updated_at: now,
  };
}

function pendingPrescription(
  draft: PrescriptionDraft,
  number: string,
  now: string,
): Prescription {
  return {
    ...localPrescription(draft, number, now),
    sync_status: "pending",
    sync_version: 1,
  };
}

function apiPayload(draft: PrescriptionDraft, number: string): PrescriptionCreate {
  return {
    id: draft.id,
    prescription_number: number,
    customer_id: draft.customerId,
    branch_id: draft.branchId,
    prescriber_name: draft.prescriberName,
    prescriber_license: draft.prescriberLicense,
    prescriber_phone: draft.prescriberPhone,
    prescriber_address: draft.prescriberAddress,
    issue_date: draft.issueDate,
    expiry_date: draft.expiryDate,
    medications: draft.medications,
    refills_allowed: draft.refillsAllowed,
    notes: draft.notes,
  };
}

async function discardUnsyncedPrescription(id: string): Promise<void> {
  try {
    const db = await getDb();
    await db.execute(
      "DELETE FROM prescriptions WHERE id = $1 AND sync_status = 'pending'",
      [id],
    );
  } catch {
    // Best-effort cleanup after a server-side validation error.
  }
}

/**
 * Offline-first prescription creation with an atomically allocated number.
 *
 * Online: the row is pre-inserted with the client-chosen id and allocated
 * number, then POSTed with that same id so the cache update is identity-safe.
 * If the server is unreachable the same id/number is queued in the outbox.
 * Non-network server rejections discard the temporary local row.
 */
export async function createPrescriptionOfflineFirst(
  draft: PrescriptionDraft,
  options: CreatePrescriptionOptions = {},
): Promise<Prescription> {
  const now = new Date().toISOString();
  const fallbackNumber =
    draft.previewNumber ||
    (await previewNextPrescriptionNumber(draft.branchId, options.branchCode).catch(() => ""));
  const base = localPrescription(draft, fallbackNumber, now);
  const allocateNumber = { branchId: draft.branchId, branchCode: options.branchCode };

  if (options.forceOffline) {
    const written = await writeLocal.prescription(base, "create", {
      allocateNumber,
      enqueueOutbox: true,
    });
    const number = written?.prescription_number || fallbackNumber;
    return pendingPrescription(draft, number, now);
  }

  const written = await writeLocal.prescription(base, "create", {
    allocateNumber,
    enqueueOutbox: false,
  });
  const number = written?.prescription_number || fallbackNumber;

  try {
    const saved = await prescriptionsApi.create(apiPayload(draft, number));
    await writeLocal.cachePrescriptions([saved]);
    return saved;
  } catch (err) {
    if (!isOfflineError(err)) {
      await discardUnsyncedPrescription(draft.id);
      throw err;
    }
    await writeLocal.prescription(
      { ...base, prescription_number: number },
      "create",
    );
    return pendingPrescription(draft, number, now);
  }
}
