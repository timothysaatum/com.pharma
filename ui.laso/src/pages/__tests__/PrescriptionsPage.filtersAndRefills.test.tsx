/** @vitest-environment jsdom */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import PrescriptionsPage from "@/pages/PrescriptionsPage";

const { mockList } = vi.hoisted(() => ({ mockList: vi.fn() }));

vi.mock("@/api/prescriptions", () => ({
  prescriptionsApi: {
    list: mockList,
    update: vi.fn(),
    delete: vi.fn(),
    create: vi.fn(),
  },
}));
vi.mock("@/api/customers", () => ({ customersApi: { search: vi.fn() } }));
vi.mock("@/api/drugs", () => ({ drugApi: { list: vi.fn() } }));
vi.mock("@/api/client", () => ({
  isBackendKnownUnreachable: () => false,
  isOfflineOrUnreachable: () => false,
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
    activeBranchId: "branch-1",
    user: { organization_id: "org-1", is_super_admin: false },
  }),
}));
const filledRx = {
  id: "rx-1",
  organization_id: "org-1",
  branch_id: "branch-1",
  prescription_number: "RX-20261221141537",
  customer_id: "cust-1",
  customer_name: "Portia Nabome",
  prescriber_name: "Dr. Ama Boateng",
  prescriber_license: null,
  prescriber_address: null,
  issue_date: "2026-12-21",
  expiry_date: "2027-01-20",
  medications: [],
  diagnosis: null,
  notes: null,
  special_instructions: null,
  refills_allowed: 3,
  refills_remaining: 0,
  last_refill_date: "2026-12-22",
  status: "filled",
  verified_by: null,
  verified_at: null,
  dispensed_count: 4,
  is_expired: false,
  created_offline_at: null,
  sync_status: "synced",
  sync_version: 1,
  synced_at: null,
  created_at: "2026-12-21T14:15:37Z",
  updated_at: "2026-12-22T10:00:00Z",
};

beforeEach(() => {
  mockList.mockReset();
  mockList.mockImplementation(async (query: { status_filter?: string }) => {
    const items = query.status_filter ? [] : [filledRx];
    return {
      items,
      total: items.length,
      page: 1,
      page_size: 100,
      total_pages: items.length ? 1 : 0,
      has_next: false,
      has_prev: false,
    };
  });
});
describe("PrescriptionsPage All statuses and refill wording", () => {
  it("requests an unfiltered list for All statuses and shows refills as remaining-of-allowed", async () => {
    render(<PrescriptionsPage />);

    expect(await screen.findByText("No prescriptions found.")).toBeTruthy();

    fireEvent.change(screen.getByRole("combobox"), { target: { value: "" } });

    await waitFor(
      () => {
        expect(mockList).toHaveBeenCalledWith(
          expect.objectContaining({ status_filter: "", include_expired: false })
        );
      },
      { timeout: 2000 }
    );

    const row = (await screen.findByText("RX-20261221141537")).closest("tr");
    expect(screen.getByText("0 of 3 refills left")).toBeTruthy();
    expect(row?.textContent).toContain("4 sale(s)");
  });
});
