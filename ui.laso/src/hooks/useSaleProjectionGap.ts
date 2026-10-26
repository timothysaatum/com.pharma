import { useCallback, useEffect, useState } from "react";
import { useAuthStore } from "@/stores/authStore";
import { appEvents } from "@/lib/events";
import {
  getSaleProjectionGapCounts,
  type SaleProjectionGapCounts,
} from "@/lib/saleProjectionRepair";

const ZERO: SaleProjectionGapCounts = {
  unresolved: 0,
  missingItems: 0,
  total: 0,
};

export interface SaleProjectionGapState extends SaleProjectionGapCounts {
  loading: boolean;
  refresh: () => Promise<void>;
}

export function useSaleProjectionGap(): SaleProjectionGapState {
  const branchId = useAuthStore((state) => state.activeBranchId);
  const [counts, setCounts] = useState<SaleProjectionGapCounts>(ZERO);
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async () => {
    if (!branchId) {
      setCounts(ZERO);
      setLoading(false);
      return;
    }

    setLoading(true);
    try {
      setCounts(await getSaleProjectionGapCounts(branchId));
    } catch {
      setCounts(ZERO);
    } finally {
      setLoading(false);
    }
  }, [branchId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    return appEvents.on("sales:changed", () => {
      void refresh();
    });
  }, [refresh]);

  return { ...counts, loading, refresh };
}
