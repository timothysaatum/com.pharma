export function formatRefillSummary(remaining: number, allowed: number): string {
  return `${remaining} of ${allowed} refills left`;
}

export function describeRefillAllowance(allowed: number): string {
  const safe = Number.isInteger(allowed) && allowed >= 0 ? allowed : 0;
  const supplies = safe + 1;
  return `1 initial fill + ${safe} ${safe === 1 ? "refill" : "refills"} = ${supplies} ${supplies === 1 ? "supply" : "supplies"} total`;
}

export function validateRefillsAllowed(value: string | number, min = 0): string | null {
  const raw = typeof value === "number" ? String(value) : value.trim();
  if (!/^\d+$/.test(raw)) {
    return "Refills allowed must be a whole number between 0 and 10.";
  }
  const parsed = Number(raw);
  if (parsed < 0 || parsed > 10) {
    return "Refills allowed must be a whole number between 0 and 10.";
  }
  if (parsed < min) {
    return `Refills allowed cannot be less than ${min} already used.`;
  }
  return null;
}

export function usedRefills(allowed: number, remaining: number): number {
  return Math.max(0, (Number(allowed) || 0) - (Number(remaining) || 0));
}
