/** @vitest-environment jsdom */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PrescriptionsPage from "@/pages/PrescriptionsPage";

const {
  mockList,
  mockCustomerGet,
  mockDrugList,
  mockDrugGetById,
  mockLocalList,
  mockLocalDrugById,
  mockLocalCustomerById,
} = vi.hoisted(() => ({
  mockList: vi.fn(),
  mockCustomerGet: vi.fn(),
  mockDrugList: vi.fn(),
  mockDrugGetById: vi.fn(),
  mockLocalList: vi.fn(),
  mockLocalDrugById: vi.fn(),
  mockLocalCustomerById: vi.fn(),
}));

vi.mock("@/api/prescriptions", () => ({
  prescriptionsApi: {
    list: mockList,
    update: vi.fn(),
    delete: vi.fn(),
    create: vi.fn(),
  },
}));
vi.mock("@/api/customers", () => ({
  customersApi: {
    search: vi.fn(async () => ({ matches: [] })),
    getById: mockCustomerGet,
  },
}));
vi.mock("@/api/drugs", () => ({
  drugApi: { list: mockDrugList, getById: mockDrugGetById },
}));
vi.mock("@/api/client", () => ({
  isBackendKnownUnreachable: () => false,
  isOfflineOrUnreachable: () => false,
  isOfflineError: () => false,
  parseApiError: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}));
vi.mock("@/lib/localRead", () => ({
  localRead: {
    searchPrescriptions: mockLocalList,
    searchCustomers: vi.fn(),
    searchDrugs: vi.fn(async () => ({ items: [], total: 0 })),
    getDrugById: mockLocalDrugById,
    getCustomerById: mockLocalCustomerById,
  },
}));
vi.mock("@/lib/localWrite", () => ({
  writeLocal: {
    prescription: vi.fn(),
    cachePrescriptions: vi.fn(),
  },
}));
vi.mock("@/lib/prescriptionNumber", () => ({
  previewNextPrescriptionNumber: vi.fn(async () => "RX-UWRH-TESTDEV10001"),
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

function drug(overrides: Record<string, unknown> = {}) {
  return {
    id: "drug-1",
    organization_id: "org-1",
    name: "Amoxicillin",
    generic_name: "Amoxicillin",
    brand_name: "Amoxil",
    sku: "AMOX-500",
    barcode: null,
    category_id: null,
    drug_type: "prescription",
    dosage_form: "Capsule",
    strength: "500mg",
    manufacturer: null,
    supplier: null,
    ndc_code: null,
    requires_prescription: true,
    controlled_substance_schedule: null,
    unit_price: 5,
    cost_price: 2,
    markup_percentage: null,
    tax_rate: 0,
    reorder_level: 10,
    reorder_quantity: 50,
    max_stock_level: null,
    unit_of_measure: "unit",
    description: null,
    usage_instructions: null,
    side_effects: null,
    contraindications: null,
    storage_conditions: null,
    image_url: null,
    is_active: true,
    profit_margin: 150,
    ...overrides,
  };
}

const existingRx = {
  id: "rx-1",
  organization_id: "org-1",
  branch_id: "branch-1",
  prescription_number: "RX-UWRH-TESTDEV10001",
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
  refills_remaining: 1,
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

function setOnline(value: boolean) {
  Object.defineProperty(window.navigator, "onLine", {
    configurable: true,
    value,
  });
}

beforeEach(() => {
  setOnline(true);
  mockList.mockReset();
  mockCustomerGet.mockReset();
  mockDrugList.mockReset();
  mockDrugGetById.mockReset();
  mockLocalList.mockReset();
  mockLocalDrugById.mockReset();
  mockLocalCustomerById.mockReset();
  mockList.mockResolvedValue({ items: [], total: 0, page: 1, page_size: 100, total_pages: 1 });
  mockLocalList.mockResolvedValue({ items: [], total: 0, page: 1, page_size: 100, total_pages: 1 });
  mockCustomerGet.mockResolvedValue({
    id: "cust-1",
    first_name: "Portia",
    last_name: "Nabome",
    phone: null,
    email: null,
  });
  mockLocalDrugById.mockResolvedValue(drug());
  mockLocalCustomerById.mockResolvedValue({
    id: "cust-1",
    first_name: "Portia",
    last_name: "Nabome",
    phone: null,
    email: null,
  });
  mockDrugList.mockResolvedValue({ items: [drug()], total: 1, page: 1, page_size: 20, total_pages: 1 });
});

afterEach(() => {
  setOnline(true);
  vi.restoreAllMocks();
});

async function openNewPrescription() {
  render(<PrescriptionsPage />);
  fireEvent.click(await screen.findByRole("button", { name: /New Prescription/i }));
  return screen.findByLabelText(/^Drug/i);
}

async function selectDrug(query = "amox", resultName = "Amoxicillin") {
  const input = (await screen.findByPlaceholderText("Search drug by name or SKU")) as HTMLInputElement;
  fireEvent.change(input, { target: { value: query } });
  const option = await screen.findByText(resultName, {}, { timeout: 3000 });
  fireEvent.click(option);
}

describe("Prescription medication selected-drug card", () => {
  it("shows the search input when no drug is selected", async () => {
    await openNewPrescription();
    expect(screen.getByPlaceholderText("Search drug by name or SKU")).toBeTruthy();
    expect(screen.getByText(/Drug \*/)).toBeTruthy();
    expect(screen.queryByRole("group", { name: /Selected drug/i })).toBeNull();
  });

  it("replaces the search input with a selected-drug card showing name, SKU and strength", async () => {
    await openNewPrescription();
    await selectDrug();

    const card = await screen.findByRole("group", { name: /Selected drug Amoxicillin/i });
    expect(within(card).getByText("Amoxicillin")).toBeTruthy();
    expect(within(card).getByText(/SKU: AMOX-500/)).toBeTruthy();
    expect(within(card).getByText(/500mg/)).toBeTruthy();
    expect(within(card).getByText(/Capsule/)).toBeTruthy();
    expect(card.getAttribute("tabindex")).toBe("0");
    expect(screen.queryByPlaceholderText("Search drug by name or SKU")).toBeNull();
    const change = within(card).getByRole("button", { name: /Change drug Amoxicillin/i });
    expect(change.textContent).toContain("Change");
  });

  it("Change returns to the search input focused and validation still fires when empty", async () => {
    await openNewPrescription();
    await selectDrug();

    fireEvent.click(await screen.findByRole("button", { name: /Change drug Amoxicillin/i }));
    const input = (await screen.findByPlaceholderText("Search drug by name or SKU")) as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(input));

    fireEvent.click(screen.getByRole("button", { name: /Save Prescription/i }));
    expect(await screen.findByText("Select a drug.")).toBeTruthy();
  });

  it("shows the card in edit mode using offline local drug details and no raw UUID", async () => {
    setOnline(false);
    mockLocalList.mockResolvedValue({
      items: [existingRx],
      total: 1,
      page: 1,
      page_size: 100,
      total_pages: 1,
    });
    mockLocalDrugById.mockResolvedValue(
      drug({ name: "Amoxicillin Local", sku: "LOCAL-500", strength: "500mg", dosage_form: "Capsule" }),
    );
    render(<PrescriptionsPage />);
    fireEvent.click(await screen.findByTitle("Edit prescription"));

    const card = await screen.findByRole("group", { name: /Selected drug Amoxicillin Local/i });
    expect(within(card).getByText(/SKU: LOCAL-500/)).toBeTruthy();
    expect(within(card).getByText(/500mg/)).toBeTruthy();
    expect(screen.queryByText("drug-1")).toBeNull();
    expect(screen.queryByPlaceholderText("Search drug by name or SKU")).toBeNull();
  });

  it("falls back gracefully when local drug fields are null", async () => {
    setOnline(false);
    mockLocalList.mockResolvedValue({
      items: [{ ...existingRx, medications: [{ ...existingRx.medications[0], drug_name: "" }] }],
      total: 1,
      page: 1,
      page_size: 100,
      total_pages: 1,
    });
    mockLocalDrugById.mockResolvedValue(
      drug({ name: "Mystery Drug", sku: null, strength: null, dosage_form: null }),
    );
    render(<PrescriptionsPage />);
    fireEvent.click(await screen.findByTitle("Edit prescription"));

    const card = await screen.findByRole("group", { name: /Selected drug Mystery Drug/i });
    expect(within(card).getByText("Mystery Drug")).toBeTruthy();
    expect(screen.queryByText("drug-1")).toBeNull();
  });

  it("shows the future-fills note under the card when changing a dispensed drug in edit mode", async () => {
    mockList.mockResolvedValue({
      items: [existingRx],
      total: 1,
      page: 1,
      page_size: 100,
      total_pages: 1,
    });
    mockDrugList.mockResolvedValue({
      items: [drug({ id: "drug-2", name: "Ibuprofen", sku: "IBU-200", strength: "200mg", dosage_form: "Tablet" })],
      total: 1,
      page: 1,
      page_size: 20,
      total_pages: 1,
    });
    render(<PrescriptionsPage />);
    fireEvent.click(await screen.findByTitle("Edit prescription"));
    fireEvent.click(await screen.findByRole("button", { name: /Change drug Amoxicillin/i }));
    await selectDrug("ibu", "Ibuprofen");

    expect(
      await screen.findByText("This prescription has 2 sales; changing the drug affects future fills only"),
    ).toBeTruthy();
  });
});
