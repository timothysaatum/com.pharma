/** @vitest-environment jsdom */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PrescriptionSelector } from "@/components/pos/PrescriptionSelector";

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
vi.mock("@/lib/prescriptionNumber", () => ({
  previewNextPrescriptionNumber: vi.fn(async () => "RX-UWRH-TESTDEV10001"),
}));
vi.mock("@/lib/prescriptionCreation", () => ({
  createPrescriptionOfflineFirst: vi.fn(),
}));
vi.mock("@/stores/authStore", () => ({
  useAuthStore: () => ({
    user: { organization_id: "org-1", full_name: "Ama Pharmacist" },
    activeBranchId: "branch-1",
  }),
}));

beforeEach(() => {
  mockListForCustomer.mockReset();
  mockListForCustomer.mockResolvedValue({
    items: [],
    total: 0,
    page: 1,
    page_size: 10,
    total_pages: 0,
    has_next: false,
    has_prev: false,
  });
});

describe("PrescriptionSelector create form", () => {
  it("shows a read-only generated number and validates refills without clamping", async () => {
    render(
      <PrescriptionSelector
        customerId="cust-1"
        rxItems={[]}
        prescriptionId={null}
        onSetPrescriptionId={vi.fn()}
        onSetPrescriptionVerified={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Record new prescription/i }));
    const numberInput = (await screen.findByLabelText(/Prescription number/i)) as HTMLInputElement;
    await waitFor(() => expect(numberInput.value).toBe("RX-UWRH-TESTDEV10001"));
    expect(numberInput.readOnly).toBe(true);
    expect(screen.getByText(/cannot be changed/i)).toBeTruthy();

    const refills = screen.getByLabelText(/Refills allowed/i) as HTMLInputElement;
    fireEvent.change(refills, { target: { value: "12" } });
    expect(refills.value).toBe("12");
    fireEvent.click(screen.getByRole("button", { name: /Save and Link Prescription/i }));
    expect(await screen.findByText(/whole number between 0 and 10/i)).toBeTruthy();
  });

  it("fills the prescriber name from the signed-in user", async () => {
    render(
      <PrescriptionSelector
        customerId="cust-1"
        rxItems={[]}
        prescriptionId={null}
        onSetPrescriptionId={vi.fn()}
        onSetPrescriptionVerified={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Record new prescription/i }));
    fireEvent.click(await screen.findByRole("button", { name: /Use my name/i }));
    const prescriber = screen.getByLabelText(/Prescriber name/i) as HTMLInputElement;
    expect(prescriber.value).toBe("Ama Pharmacist");
  });
});
