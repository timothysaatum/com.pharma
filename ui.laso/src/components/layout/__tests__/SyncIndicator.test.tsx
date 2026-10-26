/** @vitest-environment jsdom */
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockUseSyncStatus = vi.fn();
const mockUseSaleProjectionGap = vi.fn();

vi.mock("@/hooks/useSyncStatus", () => ({
  useSyncStatus: () => mockUseSyncStatus(),
}));

vi.mock("@/hooks/useSaleProjectionGap", () => ({
  useSaleProjectionGap: () => mockUseSaleProjectionGap(),
}));

vi.mock("@/components/layout/SyncConflictModal", () => ({
  SyncConflictModal: () => null,
}));

import { SyncIndicator } from "../SyncIndicator";

describe("SyncIndicator", () => {
  beforeEach(() => {
    mockUseSaleProjectionGap.mockReturnValue({
      unresolved: 0,
      missingItems: 0,
      total: 0,
      loading: false,
      refresh: vi.fn(),
    });
  });

  it("shows failed queue records instead of plain pending", () => {
    mockUseSyncStatus.mockReturnValue({
      status: "error",
      pendingCount: 2,
      lastSyncAt: null,
      conflicts: [],
      failures: [
        {
          id: 1,
          table_name: "sales",
          record_id: "sale-1",
          operation: "create",
          sync_version: 1,
          payload_json: "{}",
          created_offline_at: "2026-06-26T00:00:00.000Z",
          attempts: 1,
          last_attempt_at: "2026-06-26T00:01:00.000Z",
          error: "Insufficient stock for Paracetamol",
          conflict_json: null,
          is_blocked: false,
          local_data: {},
        },
      ],
      syncNow: vi.fn(),
      resolveConflict: vi.fn(),
    });

    render(<SyncIndicator />);

    expect(screen.getByText("1 failed")).toBeTruthy();
    expect(screen.getByText("2")).toBeTruthy();
    expect(screen.getByText("1 record failed to sync")).toBeTruthy();
    expect(screen.getByText("sales: Insufficient stock for Paracetamol")).toBeTruthy();
  });

  it("displays healthy relative timestamp when lastSyncAt is provided", () => {
    mockUseSyncStatus.mockReturnValue({
      status: "idle",
      pendingCount: 0,
      lastSyncAt: new Date().toISOString(),
      conflicts: [],
      failures: [],
      syncNow: vi.fn(),
      resolveConflict: vi.fn(),
    });

    render(<SyncIndicator />);

    expect(screen.getByText("Just now")).toBeTruthy();
    expect(screen.queryByText("Never synced")).toBeNull();
    expect(screen.queryByText(/No data has synced to this device yet/)).toBeNull();
  });

  it("warns when sale projections are unverified even if the queue is healthy", () => {
    mockUseSyncStatus.mockReturnValue({
      status: "idle",
      pendingCount: 0,
      lastSyncAt: new Date().toISOString(),
      conflicts: [],
      failures: [],
      health: {
        pulledSeq: 10,
        serverHeadSeq: 10,
        failedCount: 0,
        quarantinedCount: 0,
        stalled: false,
      },
      syncNow: vi.fn(),
      resolveConflict: vi.fn(),
    });
    mockUseSaleProjectionGap.mockReturnValue({
      unresolved: 2,
      missingItems: 3,
      total: 24,
      loading: false,
      refresh: vi.fn(),
    });

    render(<SyncIndicator />);

    expect(screen.getByText("Stock unverified")).toBeTruthy();
    expect(
      screen.getByText(/3 sales missing items, 2 sales unverified/),
    ).toBeTruthy();
  });

  it("displays Syncing... label when status is syncing without showing Never synced warning", () => {
    mockUseSyncStatus.mockReturnValue({
      status: "syncing",
      pendingCount: 0,
      lastSyncAt: null,
      conflicts: [],
      failures: [],
      syncNow: vi.fn(),
      resolveConflict: vi.fn(),
    });

    render(<SyncIndicator />);

    expect(screen.getByText("Syncing…")).toBeTruthy();
    expect(screen.queryByText("Never synced")).toBeNull();
    expect(screen.queryByText(/No data has synced to this device yet/)).toBeNull();
  });
});
