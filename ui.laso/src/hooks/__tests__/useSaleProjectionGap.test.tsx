/** @vitest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { appEvents } from "@/lib/events";

const mocks = vi.hoisted(() => ({
  getCounts: vi.fn(),
  branchId: null as string | null,
}));

vi.mock("@/lib/saleProjectionRepair", () => ({
  getSaleProjectionGapCounts: mocks.getCounts,
}));

vi.mock("@/stores/authStore", () => ({
  useAuthStore: (selector: (state: { activeBranchId: string | null }) => unknown) =>
    selector({ activeBranchId: mocks.branchId }),
}));

import { useSaleProjectionGap } from "../useSaleProjectionGap";

const BRANCH = "72b2433d-120b-42a2-918b-e6dfcf176b1a";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.branchId = null;
  mocks.getCounts.mockResolvedValue({ unresolved: 0, missingItems: 0, total: 0 });
});

describe("useSaleProjectionGap", () => {
  it("does not query without an active branch", async () => {
    const { result } = renderHook(() => useSaleProjectionGap());

    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(mocks.getCounts).not.toHaveBeenCalled();
    expect(result.current).toMatchObject({
      unresolved: 0,
      missingItems: 0,
      total: 0,
    });
  });

  it("loads the gap for the active branch", async () => {
    mocks.branchId = BRANCH;
    mocks.getCounts.mockResolvedValue({ unresolved: 2, missingItems: 3, total: 24 });

    const { result } = renderHook(() => useSaleProjectionGap());

    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(mocks.getCounts).toHaveBeenCalledWith(BRANCH);
    expect(result.current).toMatchObject({
      unresolved: 2,
      missingItems: 3,
      total: 24,
    });
  });

  it("refreshes when sales change", async () => {
    mocks.branchId = BRANCH;
    mocks.getCounts
      .mockResolvedValueOnce({ unresolved: 2, missingItems: 3, total: 24 })
      .mockResolvedValueOnce({ unresolved: 0, missingItems: 0, total: 24 });

    const { result } = renderHook(() => useSaleProjectionGap());
    await waitFor(() => expect(result.current.unresolved).toBe(2));

    act(() => {
      appEvents.emit("sales:changed");
    });

    await waitFor(() => expect(result.current.unresolved).toBe(0));
    expect(mocks.getCounts).toHaveBeenCalledTimes(2);
  });

  it("falls back to zeros when the query fails", async () => {
    mocks.branchId = BRANCH;
    mocks.getCounts.mockRejectedValue(new Error("database locked"));

    const { result } = renderHook(() => useSaleProjectionGap());

    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current).toMatchObject({
      unresolved: 0,
      missingItems: 0,
      total: 0,
    });
  });
});
