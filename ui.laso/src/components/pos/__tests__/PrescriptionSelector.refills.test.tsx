/** @vitest-environment jsdom */
import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PrescriptionSelector } from "@/components/pos/PrescriptionSelector";
import { appEvents } from "@/lib/events";
import type { CartItem } from "@/hooks/useCart";

const { mockListForCustomer } = vi.hoisted(() => ({
  mockListForCustomer: vi.fn(),
}));

vi.mock("@/api/prescriptions", () => ({
  prescriptionsApi: {
    listForCustomer: mockListForCustomer,
    create: vi.fn(),
  },
}));

vi.mock("@/api/client", () => ({
  isOfflineError: () => false,
  parseApiError: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}));

vi.mock("@/lib/localRead", () => ({
  localRead: { searchPrescriptions: vi.fn() },
}));

vi.mock("@/lib/localWrite", () => ({
  writeLocal: { prescription: vi.fn(), cachePrescriptions: vi.fn() },
}));

vi.mock("@/stores/authStore", () => ({
  useAuthStore: () => ({
    user: { organization_id: "org-1" },
    activeBranchId: "branch-1",
  }),
}));
const rxItems: CartItem[] = [];

function searchItem(remaining: number) {
  return {
    id: "rx-1",
    branch_id: "branch-1",
    prescription_number: "RX-1",
    prescriber_name: "Dr. Test",
    medications_count: 1,
    issue_date: "2026-01-01",
    expiry_date: "2027-01-20",
    is_expired: false,
    status: "active",
    refills_remaining: remaining,
    refills_allowed: 3,
  };
}

function page(remaining: number) {
  return {
    items: [searchItem(remaining)],
    total: 1,
    page: 1,
    page_size: 10,
    total_pages: 1,
    has_next: false,
    has_prev: false,
  };
}
beforeEach(() => {
  mockListForCustomer.mockReset();
});

describe("PrescriptionSelector refill display", () => {
  it("uses remaining-of-allowed wording and refreshes when prescriptions change", async () => {
    mockListForCustomer.mockResolvedValueOnce(page(2));
    mockListForCustomer.mockResolvedValueOnce(page(0));

    render(
      <PrescriptionSelector
        customerId="cust-1"
        rxItems={rxItems}
        prescriptionId="rx-1"
        onSetPrescriptionId={vi.fn()}
        onSetPrescriptionVerified={vi.fn()}
      />
    );

    expect(await screen.findByText(/2 of 3 refills left/)).toBeTruthy();
    expect(mockListForCustomer).toHaveBeenCalledTimes(1);

    await act(async () => {
      appEvents.emit("prescriptions:changed");
    });

    await waitFor(() => {
      expect(screen.getByText(/0 of 3 refills left/)).toBeTruthy();
    });
    expect(mockListForCustomer).toHaveBeenCalledTimes(2);
  });
});
