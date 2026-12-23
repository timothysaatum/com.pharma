/** @vitest-environment jsdom */
/**
 * Periodic eval for the POS cart footer layout.
 *
 * Replays the reported worst case: cart item + checkout form + customer card +
 * prescription selector + checkout error banner all rendered together. The
 * layout contract is structural, so it is checked deterministically in jsdom
 * and paired with browser measurements at 1080px and 700px heights.
 *
 * Pass threshold: 100 percent. The footer must be a sibling of the single
 * scroll region (never inside it), carry shrink-0 and safe bottom padding, and
 * own the totals, error banner, and Complete Sale button.
 *
 * Run before shipping POS layout changes:
 *   pnpm vitest run --config vitest.eval.config.ts evals/posCartLayout.eval.test.ts
 */
import { createElement } from "react";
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

const item: CartItem = {
  drug: {
    id: "drug-1",
    name: "Amoxicillin",
    strength: "500mg",
    unit_price: 10,
    tax_rate: 0,
    requires_prescription: true,
  } as Drug,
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

describe("POS cart footer layout eval", () => {
  it("keeps the footer pinned outside the scroll region in the worst-case checkout state", () => {
    render(
      createElement(CartPanel, {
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
      }),
    );

    const panel = screen.getByTestId("cart-panel");
    const scroll = screen.getByTestId("cart-scroll-region");
    const footer = screen.getByTestId("cart-footer");
    const alert = screen.getByRole("alert");
    const cta = screen.getByRole("button", { name: /Complete Sale/i });

    const checks = {
      panelFlexColumn:
        panel.classList.contains("flex") &&
        panel.classList.contains("flex-col") &&
        panel.classList.contains("flex-1") &&
        panel.classList.contains("min-h-0"),
      scrollIndependent:
        scroll.classList.contains("flex-1") &&
        scroll.classList.contains("min-h-0") &&
        scroll.classList.contains("overflow-y-auto"),
      footerPinned:
        footer.classList.contains("flex-shrink-0") &&
        footer.classList.contains("pb-safe"),
      footerIsSibling: !scroll.contains(footer) && panel.contains(footer),
      footerOwnsTotalsAndCta:
        footer.contains(screen.getByText(/Subtotal \(1 item\)/)) &&
        footer.contains(screen.getByText("Total")) &&
        footer.contains(cta),
      errorBannerInFooter: footer.contains(alert) && !scroll.contains(alert),
      checkoutFormInScroll:
        scroll.contains(screen.getByLabelText("Price contract")) &&
        scroll.contains(screen.getByText("Registered customer")) &&
        scroll.contains(screen.getByText("Prescription selector")),
    };

    for (const [name, ok] of Object.entries(checks)) {
      expect(ok, name).toBe(true);
    }
  });
});
