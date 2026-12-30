/** @vitest-environment jsdom */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import PrescriptionsPage from "@/pages/PrescriptionsPage";

const { mockList, mockCreate, mockUpdate, mockGetCustomer, mockWritePrescription } = vi.hoisted(() => ({
  mockList: vi.fn(),
  mockCreate: vi.fn(),
  mockUpdate: vi.fn(),
  mockGetCustomer: vi.fn(),
  mockWritePrescription: vi.fn(),
}));

vi.mock("@/api/prescriptions", () => ({
  prescriptionsApi: {
    list: mockList,
    update: mockUpdate,
    delete: vi.fn(),
    create: mockCreate,
  },
}));
vi.mock("@/api/customers", () => ({
  customersApi: {
    search: vi.fn(async () => ({ matches: [] })),
    getById: mockGetCustomer,
  },
}));
vi.mock("@/api/drugs", () => ({ drugApi: { list: vi.fn() } }));
vi.mock("@/api/client", () => ({
  isBackendKnownUnreachable: () => false,
  isOfflineOrUnreachable: () => false,
  isOfflineError: () => false,
  parseApiError: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}));
vi.mock("@/lib/localRead", () => ({
  localRead: { searchPrescriptions: vi.fn(), searchCustomers: vi.fn(), searchDrugs: vi.fn() },
}));
vi.mock("@/lib/localWrite", () => ({
  writeLocal: {
    prescription: mockWritePrescription,
    cachePrescriptions: vi.fn(),
  },
}));
vi.mock("@/stores/authStore", () => ({
  useAuthStore: () => ({
    activeBranchId: "branch-1",
    user: {
      organization_id: "org-1",
      id: "user-1",
      full_name: "Ama Pharmacist",
      is_super_admin: false,
    },
  }),
}));

const existingRx = {
  id: "rx-1",
  organization_id: "org-1",
  branch_id: "branch-1",
  prescription_number: "RX-UWRH-ABCDEFGH0007",
  customer_id: "cust-1",
  customer_name: "Portia Nabome",
  prescriber_name: "Dr. Ama Boateng",
  prescriber_license: null,
  prescriber_phone: null,
  prescriber_address: null,
  issue_date: "2026-12-20",
  expiry_date: "2027-01-20",
  medications: [
    {
      drug_id: "drug-1",
      drug_name: "Amoxicillin",
      dosage: "500mg",
      frequency: "twice daily",
      duration: "7 days",
      quantity: 14,
    },
  ],
  diagnosis: null,
  notes: null,
  special_instructions: null,
  refills_allowed: 3,
  refills_remaining: 0,
  last_refill_date: "2026-12-22",
  status: "filled",
  verified_by: null,
  verified_at: null,
  dispensed_count: 2,
  created_offline_at: null,
  sync_status: "synced",
  sync_version: 1,
  synced_at: null,
  created_at: "2026-12-20T00:00:00Z",
  updated_at: "2026-12-22T00:00:00Z",
};

beforeEach(() => {
  mockList.mockReset();
  mockCreate.mockReset();
  mockUpdate.mockReset();
  mockGetCustomer.mockReset();
  mockWritePrescription.mockReset();
  mockList.mockResolvedValue({
    items: [existingRx],
    total: 1,
    page: 1,
    page_size: 100,
    total_pages: 1,
    has_next: false,
    has_prev: false,
  });
  mockGetCustomer.mockResolvedValue({
    id: "cust-1",
    first_name: "Portia",
    last_name: "Nabome",
    phone: null,
    email: null,
  });
  mockWritePrescription.mockImplementation(async (rx: { prescription_number: string }) => ({
    ...rx,
    prescription_number: rx.prescription_number?.startsWith("RX-") ? rx.prescription_number : "RX-GEN-0001",
  }));
});

async function openNewForm() {
  render(<PrescriptionsPage />);
  fireEvent.click(await screen.findByRole("button", { name: /New Prescription/i }));
  return screen.findByRole("heading", { name: /New Prescription/i });
}

describe("New/Edit Prescription form UX", () => {
  it("shows a read-only auto-generated number and explains it cannot be changed", async () => {
    await openNewForm();
    const number = screen.getByLabelText(/Prescription number/i) as HTMLInputElement;
    expect(number.readOnly).toBe(true);
    expect(number.value).toMatch(/^RX-/);
    expect(screen.getByText(/cannot be changed/i)).toBeTruthy();
  });

  it("gives refills their own section with explicit total-supply semantics", async () => {
    await openNewForm();
    const refills = screen.getByLabelText(/Refills allowed/i) as HTMLInputElement;
    expect(screen.getByText(/initial fill only/i)).toBeTruthy();
    expect(screen.getByText(/1 initial fill \+ 0 refills = 1 supply/i)).toBeTruthy();
    fireEvent.change(refills, { target: { value: "2" } });
    expect(screen.getByText(/1 initial fill \+ 2 refills = 3 supplies/i)).toBeTruthy();
  });

  it("labels every medication field and expiry presets set the expiry date", async () => {
    await openNewForm();
    expect(screen.getByLabelText(/^Drug/i)).toBeTruthy();
    expect(screen.getByLabelText(/^Quantity/i)).toBeTruthy();
    expect(screen.getByLabelText(/^Dosage/i)).toBeTruthy();
    expect(screen.getByLabelText(/^Frequency/i)).toBeTruthy();
    expect(screen.getByLabelText(/^Duration/i)).toBeTruthy();

    const issue = screen.getByLabelText(/Issue date/i) as HTMLInputElement;
    fireEvent.change(issue, { target: { value: "2026-12-30" } });
    fireEvent.click(screen.getByRole("button", { name: "7 days" }));
    const expiry = screen.getByLabelText(/Expiry date/i) as HTMLInputElement;
    expect(expiry.value).toBe("2027-01-06");
  });

  it("fills the prescriber from the signed-in user and keeps optional details collapsed", async () => {
    await openNewForm();
    fireEvent.click(screen.getByRole("button", { name: /Use my name/i }));
    expect((screen.getByLabelText(/Prescriber name/i) as HTMLInputElement).value).toBe("Ama Pharmacist");
    const toggle = screen.getByRole("button", { name: /Additional prescriber details/i });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByLabelText(/License number/i)).toBeTruthy();
  });

  it("shows inline errors instead of only a generic banner", async () => {
    await openNewForm();
    fireEvent.click(screen.getByRole("button", { name: /Save Prescription/i }));
    expect(await screen.findByText(/Select a registered customer/i)).toBeTruthy();
    expect(await screen.findByText(/Prescriber name is required/i)).toBeTruthy();
    const prescriber = screen.getByLabelText(/Prescriber name/i);
    expect(prescriber.getAttribute("aria-invalid")).toBe("true");
  });

  it("validates expiry must be after issue and prevents saving", async () => {
    await openNewForm();
    fireEvent.change(screen.getByLabelText(/Issue date/i), { target: { value: "2026-12-30" } });
    fireEvent.change(screen.getByLabelText(/Expiry date/i), { target: { value: "2026-12-30" } });
    fireEvent.click(screen.getByRole("button", { name: /Save Prescription/i }));
    expect(await screen.findByText(/Expiry date must be after the issue date/i)).toBeTruthy();
    expect(mockWritePrescription).not.toHaveBeenCalled();
  });

  it("validates refills as whole numbers between 0 and 10 without silently clamping", async () => {
    await openNewForm();
    const refills = screen.getByLabelText(/Refills allowed/i) as HTMLInputElement;
    fireEvent.change(refills, { target: { value: "12" } });
    expect(refills.value).toBe("12");
    fireEvent.click(screen.getByRole("button", { name: /Save Prescription/i }));
    expect(await screen.findByText(/Refills allowed must be a whole number between 0 and 10/i)).toBeTruthy();
  });

  it("shows a contact fallback instead of the customer UUID in edit mode", async () => {
    render(<PrescriptionsPage />);
    fireEvent.click(await screen.findByTitle("Edit prescription"));
    await screen.findByRole("heading", { name: /Edit Prescription/i });
    await waitFor(() => {
      expect(screen.getByText(/No phone or email on file/i)).toBeTruthy();
    });
    expect(screen.queryByText(/cust-1/)).toBeNull();
  });

  it("locks number/customer and enforces the used-refill floor while editing", async () => {
    render(<PrescriptionsPage />);
    fireEvent.click(await screen.findByTitle("Edit prescription"));
    await screen.findByRole("heading", { name: /Edit Prescription/i });

    const number = screen.getByLabelText(/Prescription number/i) as HTMLInputElement;
    expect(number.readOnly).toBe(true);
    expect(number.value).toBe("RX-UWRH-ABCDEFGH0007");
    expect(screen.queryByRole("button", { name: /^Change$/i })).toBeNull();
    expect(screen.getByText(/2 sale\(s\) already dispensed/i)).toBeTruthy();

    const refills = screen.getByLabelText(/Refills allowed/i) as HTMLInputElement;
    expect((refills as HTMLInputElement).min).toBe("3");
    fireEvent.change(refills, { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: /Update Prescription/i }));
    expect(await screen.findByText(/cannot be less than 3 already used/i)).toBeTruthy();
    expect(mockUpdate).not.toHaveBeenCalled();
  });
});
