import { create } from "zustand";
import type { UserResponse as User } from "@/types";
import { authStorage } from "@/lib/storage";
import { authApi } from "@/api/auth";
import { syncEngine } from "@/lib/syncEngine";
import { isBackendKnownUnreachable } from "@/api/client";

// ─────────────────────────────────────────────────────────────────────────────
// What post-login destination does this user need?
//
//  "ready"              — has org + branch → go straight to /drugs
//  "needs_branch"       — has org but zero branches → go to /setup (add branch)
//  "needs_onboard"      — super_admin with no org context → go to /onboarding
//  "needs_pw_change"    — must change password before accessing the app
//  null                 — not yet determined (initial state / logged out)
// ─────────────────────────────────────────────────────────────────────────────
export type SetupState = "ready" | "needs_branch" | "needs_onboard" | "needs_pw_change" | null;

interface AuthState {
    user: User | null;
    isAuthenticated: boolean;
    isLoading: boolean;
    activeBranchId: string | null;
    /** Signals the router where to send the user after login */
    setupState: SetupState;

    initialize: () => Promise<void>;
    login: (username: string, password: string, totp_code?: string) => Promise<void>;
    logout: () => Promise<void>;
    setUser: (user: User) => void;
    setActiveBranch: (branchId: string) => void;
    /** Called by SetupRequiredPage once the user has finished setup */
    markReady: (branchId: string) => void;
    /** Called after forced password change succeeds */
    clearPasswordChangeRequired: () => void;
}

// ─────────────────────────────────────────────────────────────────────────────
// Derives SetupState from a freshly-loaded User.
//
// Rules:
//  1. super_admin                          → always needs_onboard
//     They are a platform-level account whose sole job is to create and onboard
//     organizations for clients.  They never operate inside a branch themselves,
//     so branch checks are irrelevant for them.
//  2. Any other role with assigned_branches → ready
//     (Auto-select the single branch; multi-branch selection handled later.)
//  3. Any other role with NO branches      → needs_branch
//     (Org exists but the admin skipped branch setup — prompt to add one.)
// ─────────────────────────────────────────────────────────────────────────────
function isTokenExpired(token: string): boolean {
    try {
        const payload = JSON.parse(atob(token.split(".")[1]));
        // 30-second buffer so a token expiring mid-flight still gets refreshed
        return (payload.exp - 30) * 1000 < Date.now();
    } catch {
        return true;
    }
}

export function deriveSetupState(user: User): SetupState {
    // Must change password before accessing the app
    if (user.password_change_required) {
        return "needs_pw_change";
    }

    // Platform super admins only onboard organizations; they never operate
    // inside a branch, so they always enter the onboarding flow.
    if (user.is_super_admin) {
        return "needs_onboard";
    }

    // Users with assigned branches are ready to operate
    if ((user.assigned_branches?.length ?? 0) > 0) {
        return "ready";
    }

    // Organization administrators and operators with an organization are ready
    if (user.organization_id) {
        const computed = user.effective_permissions?.effective_permissions;
        const effectivePerms = (computed && computed.length > 0)
            ? computed
            : (user.roles || []).flatMap(r => r.permissions || []);

        const hasOrgManagePerm =
            user.is_super_admin ||
            effectivePerms.includes("manage_organization") ||
            effectivePerms.includes("manage_branches") ||
            effectivePerms.includes("*");

        if (hasOrgManagePerm) {
            return "ready";
        }
    }

    return "needs_branch";
}

export const useAuthStore = create<AuthState>((set, get) => ({
    user: null,
    isAuthenticated: false,
    isLoading: true,
    activeBranchId: null,
    setupState: null,

    initialize: async () => {
        const current = get();
        if (!current.isAuthenticated || !current.user) {
            set({ isLoading: true });
        }
        try {
            const [token, user, branchId] = await Promise.all([
                authStorage.getAccessToken(),
                authStorage.getUser<User>(),
                authStorage.getActiveBranch(),
            ]);

            if (token && user) {
                // Proactively refresh if the stored token is expired so that
                // the sync engine, authApi.me(), and any page queries all fire
                // with a valid token — preventing the burst of startup 401s.
                if (isTokenExpired(token) && navigator.onLine && !isBackendKnownUnreachable()) {
                    try {
                        const storedRefresh = await authStorage.getRefreshToken();
                        if (!storedRefresh) {
                            await authStorage.clearTokens();
                            return;
                        }
                        await authApi.refresh(storedRefresh);
                    } catch {
                        await authStorage.clearTokens();
                        return;
                    }
                }

                const setupState = deriveSetupState(user);

                // Only restore the saved branch when the user is actually ready.
                // If they're in a setup state, the saved branchId is stale / irrelevant.
                let activeBranchId = setupState === "ready" ? branchId : null;

                if (!activeBranchId && (user.assigned_branches?.length ?? 0) === 1) {
                    activeBranchId = String(user.assigned_branches[0]);
                    await authStorage.setActiveBranch(activeBranchId);
                }

                set({ user, isAuthenticated: true, activeBranchId, setupState });

                if (activeBranchId) {
                    syncEngine.start(activeBranchId, user.organization_id, undefined, {
                        userId: user.id,
                        assignedBranches: user.assigned_branches,
                    });
                }

                // Cached identity keeps offline startup fast, but authority can
                // change server-side (for example after an RBAC migration).
                // Refresh it in the background so stale role data cannot keep
                // the user in the wrong setup flow.
                if (navigator.onLine && !isBackendKnownUnreachable()) {
                    void authApi.me()
                        .then(async (freshUser) => {
                            const cur = get();
                            if (!cur.isAuthenticated || cur.user?.id !== user.id) {
                                return;
                            }

                            const freshSetupState = deriveSetupState(freshUser);
                            let freshBranchId = cur.activeBranchId;

                            if (freshSetupState !== "ready") {
                                freshBranchId = null;
                                syncEngine.stop();
                            } else if (
                                !freshBranchId &&
                                (freshUser.assigned_branches?.length ?? 0) === 1
                            ) {
                                freshBranchId = String(freshUser.assigned_branches[0]);
                                await authStorage.setActiveBranch(freshBranchId);
                                syncEngine.start(freshBranchId, freshUser.organization_id, undefined, {
                                    userId: freshUser.id,
                                    assignedBranches: freshUser.assigned_branches,
                                });
                            }

                            await authStorage.setUser(freshUser);
                            set({
                                user: freshUser,
                                setupState: freshSetupState,
                                activeBranchId: freshBranchId,
                            });
                        })
                        .catch(() => {
                            // Keep the cached identity when offline or when the
                            // backend is temporarily unavailable.
                        });
                }
            }
        } catch {
            try { await authStorage.clearTokens(); } catch { /* store may not be ready */ }
        } finally {
            set({ isLoading: false });
        }
    },

    login: async (username: string, password: string, totp_code?: string) => {
        const data = await authApi.login({ username, password, totp_code });
        await authStorage.setUser(data.user);

        // One-time local repair (migration v35): drop any price contract left on
        // this device by another organization. Without the signed-in org we
        // cannot tell which are foreign, and a foreign contract is invisible to
        // the POS picker while still making the sale button look broken.
        // Failures are non-fatal — worst case the POS shows the same "Select a
        // price contract" it did before, and the repair retries next login.
        if (data.user.organization_id) {
            try {
                const { repairCrossOrgPriceContracts } = await import("@/lib/localDb");
                const removed = await repairCrossOrgPriceContracts(
                    String(data.user.organization_id)
                );
                if (removed > 0) {
                    console.warn(
                        `[auth] removed ${removed} price contract(s) belonging to another organization`
                    );
                }
            } catch (err) {
                console.warn("[auth] cross-org price contract cleanup failed:", err);
            }

            // One-time local repair (migration v37): same idea for customers.
            // A customer left here by another organization can never be
            // corrected by a replay, because the projector inserts with
            // INSERT OR IGNORE and organization_id is not updatable. Rows with
            // an unsent outbox event are kept so no pending work is orphaned.
            try {
                const { repairCrossOrgCustomers } = await import("@/lib/localDb");
                const removedCustomers = await repairCrossOrgCustomers(
                    String(data.user.organization_id)
                );
                console.info(
                    `[auth] cross-org customer cleanup: removed ${removedCustomers} row(s)`
                );
            } catch (err) {
                console.warn("[auth] cross-org customer cleanup failed:", err);
            }

            // One-time sweep: rows stranded at sync_status='pending' whose events
            // were all accepted before the reconciliation existed. Non-fatal and
            // idempotent - it reports what it found and moves on.
            try {
                const { repairStalePendingMarkers } = await import("@/lib/localDb");
                const repaired = await repairStalePendingMarkers();
                const total = Object.values(repaired).reduce((a, b) => a + b, 0);
                if (total > 0) {
                    console.info(
                        `[auth] stale pending-marker repair: ${total} row(s) ` +
                        `(${Object.entries(repaired)
                            .filter(([, n]) => n > 0)
                            .map(([t, n]) => `${t}=${n}`)
                            .join(", ")})`
                    );
                }
            } catch (err) {
                console.warn("[auth] stale pending-marker repair failed:", err);
            }
        }

        const setupState = deriveSetupState(data.user);

        let branchId: string | null = null;
        if (setupState === "ready") {
            // Auto-select if exactly one branch; multi-branch picker handled elsewhere
            if ((data.user.assigned_branches?.length ?? 0) === 1) {
                branchId = String(data.user.assigned_branches![0]);
                await authStorage.setActiveBranch(branchId);
            }
        }

        set({
            user: data.user,
            isAuthenticated: true,
            activeBranchId: branchId,
            setupState,
        });

        if (branchId) {
            syncEngine.start(branchId, data.user.organization_id, undefined, {
                userId: data.user.id,
                assignedBranches: data.user.assigned_branches,
            });
        }
    },

    // Also override setUser to recalc setupState
    setUser: (user) => {
        authStorage.setUser(user);
        const setupState = deriveSetupState(user);
        set({ user, setupState });
    },

    /**
     * Updates the user in the store after a successful forced password change.
     * Refetches user data from /auth/me and recalculates setupState.
     */
    clearPasswordChangeRequired: async () => {
        try {
            const fresh = await authApi.me();
            const setupState = deriveSetupState(fresh);
            await authStorage.setUser(fresh);
            set({ user: fresh, setupState });
        } catch {
            set({ setupState: "ready" });
        }
    },

    logout: async () => {
        syncEngine.stop();
        try {
            await authApi.logout();
        } catch {
            // Always clear state even if the API call fails
        }
        await authStorage.clearTokens();
        set({ user: null, isAuthenticated: false, activeBranchId: null, setupState: null });
    },

    setActiveBranch: (branchId) => {
        const { user, activeBranchId } = get();
        if (activeBranchId === branchId) {
            return;
        }
        authStorage.setActiveBranch(branchId);
        set({ activeBranchId: branchId });
        syncEngine.stop();
        syncEngine.start(branchId, user?.organization_id ?? null, undefined, user ? {
            userId: user.id,
            assignedBranches: user.assigned_branches,
        } : undefined);
    },

    /**
     * Called by SetupRequiredPage (or BranchSelectPage) once the user has a
     * valid branch.  Transitions setupState → "ready" and starts the sync engine.
     */
    markReady: (branchId: string) => {
        const { user } = get();
        if (!user) return;
        authStorage.setActiveBranch(branchId);
        set({ activeBranchId: branchId, setupState: "ready" });
        syncEngine.start(branchId, user.organization_id, undefined, {
            userId: user.id,
            assignedBranches: user.assigned_branches,
        });
    },
}));
