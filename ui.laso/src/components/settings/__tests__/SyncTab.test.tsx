/** @vitest-environment jsdom */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  SaleItemBackfillPreview,
  SaleProjectionGapCounts,
  StockReconciliationPreview,
} from "@/lib/saleProjectionRepair";

const BRANCH = "72b2433d-120b-42a2-918b-e6dfcf176b1a";
const DRUG = "8d4cc1a7-03c7-4a6a-8080-2bda5def026f";

const mocks = vi.hoisted(() => ({
  getCounts: vi.fn(),
  previewItems: vi.fn(),
  previewStock: vi.fn(),
  applyItems: vi.fn(),
  applyStock: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  branchId: "72b2433d-120b-42a2-918b-e6dfcf176b1a" as string | null,
}));

vi.mock("@/lib/saleProjectionRepair", () => ({
  getSaleProjectionGapCounts: mocks.getCounts,
  previewSaleItemBackfill: mocks.previewItems,
  previewStockReconciliation: mocks.previewStock,
  applySaleItemBackfill: mocks.applyItems,
  applyStockReconciliation: mocks.applyStock,
}));

vi.mock("@/stores/authStore", () => ({
  useAuthStore: (selector: (state: { activeBranchId: string | null }) => unknown) =>
    selector({ activeBranchId: mocks.branchId }),
}));

vi.mock("sonner", () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError },
}));

vi.mock("@/api/client", () => ({
  parseApiError: (error: unknown) =>
    error instanceof Error ? error.message : String(error),
}));

import { SyncTab } from "../SyncTab";

const COUNTS: SaleProjectionGapCounts = {
  unresolved: 2,
  missingItems: 3,
  total: 24,
};

const ITEMS: SaleItemBackfillPreview = {
  branchId: BRANCH,
  rows: [{ saleId: "sale-1", itemsCount: 2, items: [] }],
};

const STOCK: StockReconciliationPreview = {
  branchId: BRANCH,
  canApply: true,
  blockedReasons: [],
  rows: [
    {
      drugId: DRUG,
      drugName: "Gebedol",
      localQuantity: 79,
      serverQuantity: 76,
      localBatches: 1,
      serverBatches: 1,
      action: "update",
    },
  ],
  salesToMarkApplied: 2,
  batchesToInsert: 0,
  batchesToUpdate: 1,
  inventoryToInsert: 0,
  inventoryToUpdate: 1,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.branchId = BRANCH;
  mocks.getCounts.mockResolvedValue(COUNTS);
  mocks.previewItems.mockResolvedValue(ITEMS);
  mocks.previewStock.mockResolvedValue(STOCK);
  mocks.applyItems.mockResolvedValue({ updated: 2 });
  mocks.applyStock.mockResolvedValue({ ...STOCK, applied: true });
});

describe("SyncTab", () => {
  it("shows the gap and the stock correction before anything is applied", async () => {
    render(<SyncTab />);

    expect(await screen.findByText("Gebedol")).toBeTruthy();
    expect(screen.getByText("24")).toBeTruthy();
    expect(screen.getByText("3")).toBeTruthy();
    expect(screen.getByText("79")).toBeTruthy();
    expect(screen.getByText("76")).toBeTruthy();
    expect(screen.getByText("update")).toBeTruthy();
    expect(mocks.applyItems).not.toHaveBeenCalled();
    expect(mocks.applyStock).not.toHaveBeenCalled();
  });

  it("applies the item backfill and reloads the preview", async () => {
    render(<SyncTab />);
    await screen.findByText("Gebedol");

    fireEvent.click(screen.getByRole("button", { name: "Apply item backfill" }));

    await waitFor(() => expect(mocks.applyItems).toHaveBeenCalledWith(BRANCH));
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith("Backfilled items for 2 sales."),
    );
    expect(mocks.previewItems).toHaveBeenCalledTimes(2);
  });

  it("applies stock reconciliation and reloads the preview", async () => {
    render(<SyncTab />);
    await screen.findByText("Gebedol");

    fireEvent.click(screen.getByRole("button", { name: "Apply stock repair" }));

    await waitFor(() => expect(mocks.applyStock).toHaveBeenCalledWith(BRANCH));
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        "Reconciled 1 drug and marked 2 sales applied.",
      ),
    );
    expect(mocks.previewStock).toHaveBeenCalledTimes(2);
  });

  it("keeps the stock action disabled while the outbox gate is closed", async () => {
    mocks.previewStock.mockResolvedValue({
      ...STOCK,
      canApply: false,
      blockedReasons: ["1 outbox event(s) are pending; stock repair waits until they are accepted."],
    });

    render(<SyncTab />);

    expect(
      await screen.findByText("Stock repair is blocked"),
    ).toBeTruthy();
    expect(
      screen.getByText(/1 outbox event\(s\) are pending/),
    ).toBeTruthy();
    const button = screen.getByRole("button", { name: "Apply stock repair" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });

  it("asks for a branch instead of querying without one", async () => {
    mocks.branchId = null;

    render(<SyncTab />);

    expect(
      await screen.findByText("Select a branch before inspecting sale projection gaps."),
    ).toBeTruthy();
    expect(mocks.getCounts).not.toHaveBeenCalled();
    expect(mocks.previewItems).not.toHaveBeenCalled();
    expect(mocks.previewStock).not.toHaveBeenCalled();
  });
});
