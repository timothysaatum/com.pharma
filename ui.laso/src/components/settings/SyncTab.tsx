import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  RefreshCw,
  ShieldCheck,
  Wrench,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui";
import { parseApiError } from "@/api/client";
import { useAuthStore } from "@/stores/authStore";
import {
  applySaleItemBackfill,
  applyStockReconciliation,
  getSaleProjectionGapCounts,
  previewSaleItemBackfill,
  previewStockReconciliation,
  type SaleItemBackfillPreview,
  type SaleProjectionGapCounts,
  type StockReconciliationPreview,
} from "@/lib/saleProjectionRepair";

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

export function SyncTab() {
  const branchId = useAuthStore((state) => state.activeBranchId);
  const [counts, setCounts] = useState<SaleProjectionGapCounts | null>(null);
  const [items, setItems] = useState<SaleItemBackfillPreview | null>(null);
  const [stock, setStock] = useState<StockReconciliationPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState<"items" | "stock" | null>(null);

  const load = useCallback(async () => {
    if (!branchId) {
      setCounts(null);
      setItems(null);
      setStock(null);
      return;
    }

    setLoading(true);
    try {
      const [nextCounts, nextItems, nextStock] = await Promise.allSettled([
        getSaleProjectionGapCounts(branchId),
        previewSaleItemBackfill(branchId),
        previewStockReconciliation(branchId),
      ]);

      if (nextCounts.status === "fulfilled") setCounts(nextCounts.value);
      else toast.error(parseApiError(nextCounts.reason));

      if (nextItems.status === "fulfilled") setItems(nextItems.value);
      else toast.error(parseApiError(nextItems.reason));

      if (nextStock.status === "fulfilled") setStock(nextStock.value);
      else toast.error(parseApiError(nextStock.reason));
    } finally {
      setLoading(false);
    }
  }, [branchId]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleApplyItems = async () => {
    if (!branchId) return;
    setApplying("items");
    try {
      const result = await applySaleItemBackfill(branchId);
      toast.success(`Backfilled items for ${plural(result.updated, "sale")}.`);
      await load();
    } catch (error) {
      toast.error(parseApiError(error));
    } finally {
      setApplying(null);
    }
  };

  const handleApplyStock = async () => {
    if (!branchId) return;
    setApplying("stock");
    try {
      const result = await applyStockReconciliation(branchId);
      const changed = result.inventoryToInsert + result.inventoryToUpdate;
      toast.success(
        `Reconciled ${plural(changed, "drug")} and marked ${plural(result.salesToMarkApplied, "sale")} applied.`,
      );
      await load();
    } catch (error) {
      toast.error(parseApiError(error));
    } finally {
      setApplying(null);
    }
  };

  if (!branchId) {
    return (
      <div className="p-6 max-w-4xl">
        <div className="bg-white border border-slate-200 rounded-2xl p-6">
          <h2 className="text-lg font-bold text-ink">Sync repair</h2>
          <p className="text-sm text-ink-muted mt-1">
            Select a branch before inspecting sale projection gaps.
          </p>
        </div>
      </div>
    );
  }

  const missingItems = counts?.missingItems ?? 0;
  const unresolved = counts?.unresolved ?? 0;
  const changedStockRows = stock?.rows.filter((row) => row.action !== "unchanged") ?? [];
  const stockHasWork = changedStockRows.length > 0 || (stock?.salesToMarkApplied ?? 0) > 0;
  const busy = loading || applying !== null;

  return (
    <div className="p-6 max-w-5xl space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div className="flex items-center gap-3">
          <Wrench className="w-6 h-6 text-brand-600" />
          <div>
            <h2 className="text-lg font-bold text-ink">Sync repair</h2>
            <p className="text-sm text-ink-muted">
              Read-only preview first. Nothing changes until you apply a repair.
            </p>
          </div>
        </div>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          loading={loading}
          onClick={() => void load()}
        >
          <RefreshCw className="w-3.5 h-3.5" />
          Refresh preview
        </Button>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div className="bg-white border border-slate-200 rounded-2xl p-4">
          <p className="text-xs font-semibold uppercase tracking-wide text-ink-muted">Sales</p>
          <p className="text-2xl font-bold text-ink mt-1">{counts?.total ?? 0}</p>
        </div>
        <div className="bg-white border border-slate-200 rounded-2xl p-4">
          <p className="text-xs font-semibold uppercase tracking-wide text-ink-muted">Missing items</p>
          <p className={`text-2xl font-bold mt-1 ${missingItems > 0 ? "text-amber-600" : "text-ink"}`}>
            {missingItems}
          </p>
        </div>
        <div className="bg-white border border-slate-200 rounded-2xl p-4">
          <p className="text-xs font-semibold uppercase tracking-wide text-ink-muted">Unverified stock</p>
          <p className={`text-2xl font-bold mt-1 ${unresolved > 0 ? "text-red-600" : "text-ink"}`}>
            {unresolved}
          </p>
        </div>
      </div>

      <section className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-100 flex items-start justify-between gap-4">
          <div>
            <h3 className="font-bold text-ink">Sale items</h3>
            <p className="text-sm text-ink-muted mt-0.5">
              Fill empty item lists from the server's immutable sale events. Stock is not touched.
            </p>
          </div>
          <Button
            type="button"
            size="sm"
            disabled={busy || !items || items.rows.length === 0}
            loading={applying === "items"}
            onClick={() => void handleApplyItems()}
          >
            Apply item backfill
          </Button>
        </div>
        <div className="p-5">
          {items && items.rows.length > 0 ? (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs uppercase tracking-wide text-ink-muted border-b border-slate-100">
                    <th className="py-2 pr-4 font-semibold">Sale</th>
                    <th className="py-2 font-semibold">Items found</th>
                  </tr>
                </thead>
                <tbody>
                  {items.rows.map((row) => (
                    <tr key={row.saleId} className="border-b border-slate-50 last:border-0">
                      <td className="py-2 pr-4 font-mono text-xs text-ink-secondary">{row.saleId}</td>
                      <td className="py-2 text-ink">{row.itemsCount}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="text-sm text-ink-muted flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-green-600" />
              No sales need item backfill.
            </p>
          )}
        </div>
      </section>

      <section className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-100 flex items-start justify-between gap-4">
          <div>
            <h3 className="font-bold text-ink">Stock reconciliation</h3>
            <p className="text-sm text-ink-muted mt-0.5">
              Copy the server's batches and inventory into this device, then mark sales applied.
            </p>
          </div>
          <Button
            type="button"
            size="sm"
            variant={stock?.canApply ? "primary" : "secondary"}
            disabled={busy || !stock?.canApply || !stockHasWork}
            loading={applying === "stock"}
            onClick={() => void handleApplyStock()}
          >
            Apply stock repair
          </Button>
        </div>

        <div className="p-5 space-y-4">
          {stock && stock.blockedReasons.length > 0 && (
            <div className="rounded-xl border border-red-200 bg-red-50 p-4">
              <p className="text-sm font-semibold text-red-800 flex items-center gap-2">
                <AlertTriangle className="w-4 h-4" />
                Stock repair is blocked
              </p>
              <ul className="mt-2 space-y-1 text-xs text-red-700 list-disc pl-5">
                {stock.blockedReasons.map((reason) => (
                  <li key={reason}>{reason}</li>
                ))}
              </ul>
            </div>
          )}

          {stock && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
              <div className="rounded-xl bg-surface-tertiary p-3">
                <p className="text-xs text-ink-muted">Sales to mark applied</p>
                <p className="font-bold text-ink">{stock.salesToMarkApplied}</p>
              </div>
              <div className="rounded-xl bg-surface-tertiary p-3">
                <p className="text-xs text-ink-muted">Batches to insert</p>
                <p className="font-bold text-ink">{stock.batchesToInsert}</p>
              </div>
              <div className="rounded-xl bg-surface-tertiary p-3">
                <p className="text-xs text-ink-muted">Batches to update</p>
                <p className="font-bold text-ink">{stock.batchesToUpdate}</p>
              </div>
              <div className="rounded-xl bg-surface-tertiary p-3">
                <p className="text-xs text-ink-muted">Inventory rows</p>
                <p className="font-bold text-ink">
                  {stock.inventoryToInsert + stock.inventoryToUpdate}
                </p>
              </div>
            </div>
          )}

          {stock && changedStockRows.length > 0 ? (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs uppercase tracking-wide text-ink-muted border-b border-slate-100">
                    <th className="py-2 pr-4 font-semibold">Drug</th>
                    <th className="py-2 pr-4 font-semibold text-right">Local</th>
                    <th className="py-2 pr-4 font-semibold text-right">Server</th>
                    <th className="py-2 pr-4 font-semibold text-right">Batches</th>
                    <th className="py-2 font-semibold">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {changedStockRows.map((row) => (
                    <tr key={row.drugId} className="border-b border-slate-50 last:border-0">
                      <td className="py-2 pr-4 text-ink">{row.drugName}</td>
                      <td className="py-2 pr-4 text-right font-mono">{row.localQuantity}</td>
                      <td className="py-2 pr-4 text-right font-mono">{row.serverQuantity}</td>
                      <td className="py-2 pr-4 text-right font-mono">
                        {row.localBatches} → {row.serverBatches}
                      </td>
                      <td className="py-2">
                        <span className="inline-flex rounded-full bg-amber-50 px-2 py-0.5 text-xs font-semibold text-amber-700">
                          {row.action}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : stock ? (
            <p className="text-sm text-ink-muted flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-green-600" />
              Local stock already matches the server.
            </p>
          ) : null}
        </div>
      </section>
    </div>
  );
}
