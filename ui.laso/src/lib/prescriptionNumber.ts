import { offlineCache } from "@/lib/storage";
import { getDb, getDeviceId, type Database, type DbTransactionStatement } from "@/lib/localDb";

export const PRESCRIPTION_SEQUENCE_META_KEY = "prescription_sequence";
const BRANCH_CODE_META_PREFIX = "branch_code:";
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/**
 * Deterministic 8-character device token used in offline prescription numbers.
 * It is not a security token; server-side uniqueness rejects any collision.
 */
export function deriveDeviceCode(deviceId: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < deviceId.length; i += 1) {
    hash ^= BigInt(deviceId.charCodeAt(i));
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  let out = "";
  for (let i = 0; i < 8; i += 1) {
    out += BASE32[Number(hash & 31n)];
    hash >>= 5n;
  }
  return out;
}

export function normalizeBranchCode(code: string): string {
  const cleaned = code.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
  return cleaned || "BR";
}

export function fallbackBranchCode(branchId: string): string {
  return `B${deriveDeviceCode(`branch:${branchId}`).slice(0, 4)}`;
}

export function formatPrescriptionNumber(
  branchCode: string,
  deviceCode: string,
  sequence: number,
): string {
  if (!Number.isSafeInteger(sequence) || sequence < 1) {
    throw new Error("Prescription sequence must be a positive integer.");
  }
  return `RX-${normalizeBranchCode(branchCode)}-${deviceCode}${String(sequence).padStart(4, "0")}`;
}

function branchCodeMetaKey(branchId: string): string {
  return `${BRANCH_CODE_META_PREFIX}${branchId}`;
}

async function readMeta(db: Database, key: string): Promise<string | null> {
  try {
    const rows = await db.select<{ value: string }[]>(
      "SELECT value FROM sync_meta WHERE key = $1",
      [key],
    );
    return rows?.[0]?.value ?? null;
  } catch {
    return null;
  }
}

async function writeMeta(db: Database, key: string, value: string): Promise<void> {
  try {
    await db.execute(
      "INSERT INTO sync_meta(key, value) VALUES($1, $2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      [key, value],
    );
  } catch {
    // Caching branch codes must never block saving a prescription.
  }
}

export async function resolveBranchCode(
  branchId: string,
  explicitCode?: string | null,
): Promise<string> {
  if (explicitCode && explicitCode.trim()) {
    const normalized = normalizeBranchCode(explicitCode);
    const db = await getDb();
    await writeMeta(db, branchCodeMetaKey(branchId), normalized);
    return normalized;
  }

  try {
    const cached = await offlineCache.getBranches({ allowExpired: true });
    const match = cached?.find((branch) => String(branch.id) === String(branchId));
    if (match?.code) {
      const normalized = normalizeBranchCode(match.code);
      const db = await getDb();
      await writeMeta(db, branchCodeMetaKey(branchId), normalized);
      return normalized;
    }
  } catch {
    // Fall through to the persisted / deterministic fallback.
  }

  const db = await getDb();
  const persisted = await readMeta(db, branchCodeMetaKey(branchId));
  if (persisted) return normalizeBranchCode(persisted);

  return fallbackBranchCode(branchId);
}

export async function readPrescriptionSequence(db: Database): Promise<number> {
  const raw = await readMeta(db, PRESCRIPTION_SEQUENCE_META_KEY);
  const parsed = Number.parseInt(raw ?? "0", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function prescriptionSequenceStatement(next: number): DbTransactionStatement {
  return {
    sql: "INSERT INTO sync_meta(key, value) VALUES($1, $2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    values: [PRESCRIPTION_SEQUENCE_META_KEY, String(next)],
  };
}

export async function previewNextPrescriptionNumber(
  branchId: string,
  branchCode?: string | null,
): Promise<string> {
  const db = await getDb();
  const [deviceId, resolvedBranch] = await Promise.all([
    getDeviceId(),
    resolveBranchCode(branchId, branchCode),
  ]);
  const current = await readPrescriptionSequence(db);
  return formatPrescriptionNumber(
    resolvedBranch,
    deriveDeviceCode(deviceId),
    current + 1,
  );
}
