/** @vitest-environment jsdom */
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { AvailableContract } from "@/api/contracts";
import { CartPanel } from "@/components/pos/CartPanel";
import type { CartItem, CartTotals } from "@/hooks/useCart";
import type { Drug } from "@/types";

vi.mock("@/api/client", () => ({
  apiClient: { get: vi.fn() },
  isBackendReachable: () => false,
  isBackendKnownUnreachable: () => true,
}));

vi.mock("@/lib/localRead", () => ({
  localRead: { searchCustomerMatches: vi.fn(async () => []) },
}));

vi.mock("@/stores/authStore", () => ({
  useAuthStore: (selector: (state: unknown) => unknown) =>
    selector({ user: { organization_id: "org-1" } }),
}));

vi.mock("@/components/pos/PrescriptionSelector", () => ({
  PrescriptionSelector: () => "Prescription selector",
}));

const contract: AvailableContract = {
  id: "contract-1",
  code: "CORP",
  name: "Corporate Contract",
  type: "corporate",
  discount_percentage: 10,
  is_default: true,
  requires_verification: false,
  requires_approval: false,
  display: "Corporate Contract",
  warning: null,
  copay_amount: null,
  copay_percentage: null,
  requires_preauthorization: false,
  insurance_provider_id: null,
  daily_usage_limit: null,
  per_customer_usage_limit: null,
  applies_to_prescription_only: false,
  applies_to_otc: true,
  minimum_purchase_amount: null,
  maximum_purchase_amount: null,
};

const drug = {
  id: "drug-1",
  name: "Amoxicillin",
  strength: "500mg",
  unit_price: 10,
  tax_rate: 0,
  requires_prescription: true,
} as Drug;

const item: CartItem = {
  drug,
  quantity: 1,
  requiresPrescription: true,
  prescriptionVerified: false,
  batchId: null,
};

const totals: CartTotals = {
  subtotal: 10,
  discountAmount: 1,
  taxAmount: 0,
  total: 9,
  change: 0,
  patientCopay: 0,
  amountDue: 9,
  itemCount: 1,
};

function renderPanel(overrides: Partial<React.ComponentProps<typeof CartPanel>> = {}) {
  const props: React.ComponentProps<typeof CartPanel> = {
    items: [item],
    contract,
    contracts: [contract],
    contractsLoading: false,
    customerName: "Alice Smith",
    customerId: "cust-1",
    paymentMethod: "cash",
    amountPaid: 9,
    prescriptionId: "rx-1",
    insuranceClaimNumber: "",
    insurancePreAuthNumber: "",
    insuranceVerified: false,
    notes: "",
    totals,
    validationErrors: [],
    checkoutError: "Payment provider rejected the transaction",
    isSubmitting: false,
    onSetQuantity: vi.fn(),
    onRemoveItem: vi.fn(),
    onSetPrescriptionVerified: vi.fn(),
    onSetContract: vi.fn(),
    onSetCustomerId: vi.fn(),
    onSetCustomerName: vi.fn(),
    onSetPaymentMethod: vi.fn(),
    onSetAmountPaid: vi.fn(),
    onSetSplitPayment: vi.fn(),
    onSetPrescriptionId: vi.fn(),
    onSetInsuranceClaimNumber: vi.fn(),
    onSetInsurancePreAuthNumber: vi.fn(),
    onSetInsuranceVerified: vi.fn(),
    onSetNotes: vi.fn(),
    onCheckout: vi.fn(),
    onClearCart: vi.fn(),
    ...overrides,
  };
  render(<CartPanel {...props} />);
}

describe("CartPanel layout contract", () => {
  it("keeps header, independently scrolling middle, and pinned footer as a flex column", () => {
    renderPanel();

    const panel = screen.getByTestId("cart-panel");
    expect(panel.classList.contains("flex")).toBe(true);
    expect(panel.classList.contains("flex-col")).toBe(true);
    expect(panel.classList.contains("flex-1")).toBe(true);
    expect(panel.classList.contains("min-h-0")).toBe(true);

    const header = screen.getByTestId("cart-header");
    const scroll = screen.getByTestId("cart-scroll-region");
    const footer = screen.getByTestId("cart-footer");

    expect(header.classList.contains("flex-shrink-0")).toBe(true);
    expect(scroll.classList.contains("flex-1")).toBe(true);
    expect(scroll.classList.contains("min-h-0")).toBe(true);
    expect(scroll.classList.contains("overflow-y-auto")).toBe(true);
    expect(footer.classList.contains("flex-shrink-0")).toBe(true);
    expect(footer.classList.contains("pb-safe")).toBe(true);

    expect(panel.contains(header)).toBe(true);
    expect(panel.contains(scroll)).toBe(true);
    expect(panel.contains(footer)).toBe(true);
    expect(scroll.contains(header)).toBe(false);
    expect(scroll.contains(footer)).toBe(false);
  });

  it("scrolls cart items and checkout form while totals, error banner, and CTA stay in the footer", () => {
    renderPanel();

    const scroll = screen.getByTestId("cart-scroll-region");
    const footer = screen.getByTestId("cart-footer");

    expect(scroll.contains(screen.getByText("Amoxicillin"))).toBe(true);
    expect(scroll.contains(screen.getByLabelText("Price contract"))).toBe(true);
    expect(scroll.contains(screen.getByText("Registered customer"))).toBe(true);
    expect(scroll.contains(screen.getByText("Prescription selector"))).toBe(true);
    expect(scroll.contains(screen.getByPlaceholderText("Any notes about this sale…"))).toBe(true);

    expect(footer.contains(screen.getByText(/Subtotal \(1 item\)/))).toBe(true);
    expect(footer.contains(screen.getByText("Total"))).toBe(true);
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Payment provider rejected the transaction");
    expect(footer.contains(alert)).toBe(true);
    expect(footer.contains(screen.getByRole("button", { name: /Complete Sale/i }))).toBe(true);
  });
});
