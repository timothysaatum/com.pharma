/**
 * SyncIndicator.tsx
 * =================
 * Compact sync status widget for the AppShell sidebar.
 * Shows: idle (last sync time) | syncing (spinner) | offline | error
 * Also shows pending push count and manual-conflict badge.
 */

import { useState } from "react";
import { RefreshCw, WifiOff, AlertTriangle, CheckCircle2 } from "lucide-react";
import { useSyncStatus } from "@/hooks/useSyncStatus";
import { useSaleProjectionGap } from "@/hooks/useSaleProjectionGap";
import { SyncConflictModal } from "@/components/layout/SyncConflictModal";
import { VoidSaleFailureModal } from "@/components/layout/VoidSaleFailureModal";
import type { QueuedFailure } from "@/lib/localDb";

function formatRelative(isoString: string | null): string {
    if (!isoString) return "Never";
    const diff = Math.floor((Date.now() - new Date(isoString).getTime()) / 1000);
    if (diff < 60) return "Just now";
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
    return `${Math.floor(diff / 86400)}d ago`;
}

interface SyncIndicatorProps {
    collapsed?: boolean;
}

export function SyncIndicator({ collapsed = false }: SyncIndicatorProps) {
    const hook = useSyncStatus();
    const { status, pendingCount, lastSyncAt, conflicts, failures, syncNow, discardFailure } = hook;
    const projectionGap = useSaleProjectionGap();
    const hasProjectionGap = projectionGap.unresolved > 0 || projectionGap.missingItems > 0;
    const [showConflictModal, setShowConflictModal] = useState(false);
    const [voidingFailure, setVoidingFailure] = useState<QueuedFailure | null>(null);

    // Tolerate a missing health field. Tests stub this hook, and treating an
    // absent value as a crash would make the projection-failure panel
    // impossible to test in isolation.
    const health = hook.health ?? {
        pulledSeq: 0,
        serverHeadSeq: null,
        failedCount: 0,
        quarantinedCount: 0,
        stalled: false,
    };

    const hasConflicts = conflicts.length > 0;
    const hasFailures = failures.length > 0;
    const blockedFailures = failures.filter((failure) => failure.is_blocked).length;

    // Projection failures are separate from push-queue `failures`: these are
    // events the SERVER sent that this device could not apply locally. They used
    // to be invisible, which is how a wedged cursor presented as a healthy idle
    // device while stock figures quietly disagreed with the server.
    const projectionFailures = health.failedCount + health.quarantinedCount;
    const isProjectionStalled = projectionFailures > 0;
    const behindBy =
        health.serverHeadSeq !== null ? health.serverHeadSeq - health.pulledSeq : null;
    const isBehind = behindBy !== null && behindBy > 0;

    // This device has never completed a sync, so every local read is served
    // from an empty or partial cache. Showing that as "healthy" is actively
    // misleading in a pharmacy: stock figures cannot be trusted until the
    // first sync lands.
    const neverSynced = !lastSyncAt;
    // A sync that succeeded but has since gone cold is also not "green".
    const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
    const isStale =
        !neverSynced && Date.now() - new Date(lastSyncAt).getTime() > STALE_AFTER_MS;

    // ── Icon and colour per status ──────────────────────────

    const icon = (() => {
        if (status === "syncing")
            return <RefreshCw className="w-3.5 h-3.5 animate-spin text-brand-400" />;
        if (status === "offline")
            return <WifiOff className="w-3.5 h-3.5 text-amber-400" />;
        if (status === "error" || hasConflicts || hasFailures || isProjectionStalled || hasProjectionGap)
            return <AlertTriangle className="w-3.5 h-3.5 text-red-400" />;
        if (neverSynced)
            return <AlertTriangle className="w-3.5 h-3.5 text-red-400" />;
        if (isStale)
            return <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />;
        return <CheckCircle2 className="w-3.5 h-3.5 text-brand-400" />;
    })();

    const label = (() => {
        if (status === "syncing") return "Syncing…";
        if (status === "offline") return "Offline";
        if (hasConflicts) return `${conflicts.length} conflict${conflicts.length > 1 ? "s" : ""}`;
        if (isProjectionStalled) {
            return `${projectionFailures} unapplied`;
        }
        if (isBehind) return `Behind by ${behindBy}`;
        if (hasFailures) {
            if (blockedFailures > 0) {
                return `${blockedFailures} blocked`;
            }
            return `${failures.length} failed`;
        }
        if (status === "error") return "Sync error";
        if (neverSynced) return "Never synced";
        if (pendingCount > 0) return `${pendingCount} pending`;
        if (hasProjectionGap) return "Stock unverified";
        return formatRelative(lastSyncAt);
    })();

    // ── Collapsed — just show icon with tooltip ──────────────

    if (collapsed) {
        return (
            <>
                <button
                    type="button"
                    onClick={() => {
                        if (hasConflicts) {
                            setShowConflictModal(true);
                        } else {
                            syncNow();
                        }
                    }}
                    title={`Sync: ${label}`}
                    className="w-full flex items-center justify-center py-2 text-white/40 hover:text-white transition-colors"
                >
                    {icon}
                </button>
                <SyncConflictModal
                    open={showConflictModal}
                    onClose={() => setShowConflictModal(false)}
                />
            </>
        );
    }

    // ── Expanded ─────────────────────────────────────────────

    return (
        <div className="mx-2 mb-2 px-2.5 py-2 rounded-lg bg-white/5 border border-white/10">
            <div className="flex items-center gap-2">
                {icon}
                <span className="text-xs text-white/50 flex-1 truncate">{label}</span>

                {/* Pending badge */}
                {pendingCount > 0 && status !== "syncing" && (
                    <span className={`text-xs rounded px-1.5 py-0.5 font-mono leading-none ${
                        hasConflicts || hasFailures || status === "error"
                            ? "bg-red-500/20 text-red-300"
                            : "bg-amber-500/20 text-amber-300"
                    }`}>
                        {pendingCount}
                    </span>
                )}

                {/* Manual sync button */}
                {status !== "syncing" && status !== "offline" && (
                    <button
                        type="button"
                        onClick={syncNow}
                        title={hasFailures ? "Retry failed sync records" : "Sync now"}
                        className="text-white/30 hover:text-white transition-colors"
                    >
                        <RefreshCw className="w-3 h-3" />
                    </button>
                )}
            </div>

            {/* Never-synced warning — explains empty/absent stock figures */}
            {neverSynced && !hasConflicts && !hasFailures && status !== "syncing" && (
                <p className="mt-1.5 text-xs text-red-400 leading-tight">
                    No data has synced to this device yet — stock figures may be
                    incomplete.
                </p>
            )}

            {/* Projection gap — sales whose stock effect or item payload is not
                trustworthy yet. This is distinct from a stuck event cursor. */}
            {hasProjectionGap && (
                <p className="mt-1.5 text-xs text-amber-400 leading-tight">
                    Stock may not match the server: {projectionGap.missingItems} sale{projectionGap.missingItems === 1 ? "" : "s"} missing items, {projectionGap.unresolved} sale{projectionGap.unresolved === 1 ? "" : "s"} unverified. Open Settings &gt; Sync to review.
                </p>
            )}

            {/* Projection failures — server events this device could not apply.
                A stalled device has applied fewer events than the server holds,
                so stock figures here can legitimately disagree with the server.
                Say so plainly instead of showing a reassuring green tick. */}
            {isProjectionStalled && (
                <p className="mt-1.5 text-xs text-red-400 leading-tight">
                    {health.quarantinedCount > 0
                        ? `${health.quarantinedCount} event${health.quarantinedCount > 1 ? "s" : ""} could not be applied and stopped retrying`
                        : `${health.failedCount} event${health.failedCount > 1 ? "s" : ""} failed to apply, retrying`}
                    {isBehind && behindBy !== null ? ` — behind by ${behindBy}` : ""}
                </p>
            )}
            {isBehind && !isProjectionStalled && behindBy !== null && (
                <p className="mt-1.5 text-xs text-amber-400 leading-tight">
                    Sync behind by {behindBy} event{behindBy > 1 ? "s" : ""}
                </p>
            )}

            {/* Conflict warning */}
            {hasConflicts && (
                <>
                    <p className="mt-1.5 text-xs text-red-400 leading-tight">
                        {conflicts.length} record{conflicts.length > 1 ? "s need" : " needs"} manual review
                    </p>
                    <button
                        type="button"
                        onClick={() => setShowConflictModal(true)}
                        className="mt-2 inline-flex items-center gap-1 rounded-full border border-red-400/20 bg-red-500/10 px-3 py-1 text-xs font-semibold text-red-200 hover:bg-red-500/20 transition"
                    >
                        Resolve conflicts
                    </button>
                </>
            )}
            {hasFailures && (
                <>
                    <p className="mt-1.5 text-xs text-red-400 leading-tight">
                        {blockedFailures > 0
                            ? `${blockedFailures} record${blockedFailures > 1 ? "s have" : " has"} stopped retrying`
                            : `${failures.length} record${failures.length > 1 ? "s" : ""} failed to sync`}
                    </p>
                    <div className="mt-1 space-y-1">
                        {failures.slice(0, 3).map((failure, i) => (
                            <div key={i} className="flex items-center justify-between gap-1 text-[11px] leading-tight text-white/35 group/item">
                                <span
                                    className="truncate flex-1"
                                    title={`${failure.table_name ?? "sync"}: ${failure.error ?? "Unknown error"}${failure.is_blocked ? " (blocked)" : ""}`}
                                >
                                    {failure.table_name ?? "sync"}: {failure.error ?? "Unknown error"}
                                </span>
                                <button
                                    type="button"
                                    onClick={() =>
                                        failure.table_name === "sales"
                                            ? setVoidingFailure(failure)
                                            : discardFailure(failure.table_name, failure.record_id)
                                    }
                                    title={
                                        failure.table_name === "sales"
                                            ? "Void this sale — requires a reason and is recorded on the server"
                                            : "Discard this failed record from the sync queue"
                                    }
                                    className="text-red-400 hover:text-red-300 font-semibold px-1 rounded hover:bg-red-500/10 transition-colors ml-1 flex-shrink-0"
                                >
                                    {failure.table_name === "sales" ? "Void…" : "Discard"}
                                </button>
                            </div>
                        ))}
                        {failures.length > 3 && (
                            <p className="text-[11px] leading-tight text-white/25">
                                …and {failures.length - 3} more
                            </p>
                        )}
                    </div>
                </>
            )}
            <SyncConflictModal
                open={showConflictModal}
                onClose={() => setShowConflictModal(false)}
            />
            <VoidSaleFailureModal
                failure={voidingFailure}
                onClose={() => setVoidingFailure(null)}
            />
        </div>
    );
}
