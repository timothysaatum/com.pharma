import { BrowserRouter, Routes, Route, Navigate, useNavigate } from "react-router-dom";
import { useEffect, useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "sonner";
import { useAuthStore } from "@/stores/authStore";
import { syncEngine } from "@/lib/syncEngine";
import { AppShell } from "@/components/layout/AppShell";
import { UpdateManager } from "@/components/layout/UpdateManager";
import { getHomePath } from "@/lib/routes";
import { canUser } from "@/hooks/usePermissions";

import OnboardingPage from "@/pages/OnboardingPage";
import LoginPage from "@/pages/LoginPage";
import SetupRequiredPage from "@/pages/SetupRequiredPage";
import POSPage from "@/pages/POSPage";
import CustomersPage from "@/pages/CustomersPage";
import SalesHistoryPage from "@/pages/SalesHistoryPage";
import PrescriptionsPage from "@/pages/PrescriptionsPage";
import SettingsPage from "@/pages/SettingsPage";
import UsersPage from "@/pages/UsersPage";
import ReportsPage from "@/pages/ReportsPage";
import AdminPage from "@/pages/AdminPage";
import AuditLogPage from "@/pages/AuditLogPage";
import ChangePasswordPage from "@/pages/ChangePasswordPage";
import ConflictsPage from "@/pages/ConflictsPage";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { staleTime: 1000 * 60 * 5, retry: 1 },
  },
});

// ─────────────────────────────────────────────────────────────────────────────
// Route guards
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Protects app routes.
 *
 * Three outcomes:
 *  1. Not authenticated at all → /login
 *  2. Authenticated but setup incomplete → /setup
 *     (covers needs_branch AND needs_onboard — SetupRequiredPage handles both)
 *  3. Authenticated + ready → render children
 */
function RequireAuth({ children }: { children: React.ReactNode }) {
  const { isAuthenticated, setupState } = useAuthStore();

  if (!isAuthenticated) {
    return <Navigate to="/login" replace />;
  }
  if (setupState === "needs_pw_change") {
    return <Navigate to="/change-password" replace />;
  }
  if (setupState !== "ready") {
    return <Navigate to="/setup" replace />;
  }
  return <>{children}</>;
}

/**
 * Guards routes that require admin or super_admin role.
 * Assumes the user is already authenticated (used inside RequireAuth).
 *
 * Allows: super admins, and any user with role level >= 20 (admin/manager).
 * The login endpoint doesn't compute max_role_level (defaults to 0),
 * so we fall back to the max level from the user's assigned roles.
 */
function RequireAdmin({ children }: { children: React.ReactNode }) {
  const { user } = useAuthStore();
  if (!user) return <Navigate to="/login" replace />;

  // Super admin always has access
  if (user.is_super_admin) return <>{children}</>;

  // Check role level — login endpoint doesn't compute this, so
  // effective_permissions.max_role_level will be 0 (falsy); fall back to roles.
  const effectiveLevel = user.effective_permissions?.max_role_level;
  const maxLevel = effectiveLevel || Math.max(...user.roles.map(r => r.level), 0);

  if (maxLevel >= 20) return <>{children}</>;

  return <Navigate to={getHomePath(user)} replace />;
}

/**
 * Guards routes that require manager-level or higher access.
 */
function RequireManager({ children }: { children: React.ReactNode }) {
  const { user } = useAuthStore();
  // Basically all authenticated users for now, as specific pages handle granular permissions
  if (!user) {
    return <Navigate to="/login" replace />;
  }
  return <>{children}</>;
}

function RequirePermission({
  permission,
  children,
}: {
  permission: string;
  children: React.ReactNode;
}) {
  const { user } = useAuthStore();
  if (!user) return <Navigate to="/login" replace />;
  if (canUser(user, permission)) return <>{children}</>;
  return <Navigate to={getHomePath(user)} replace />;
}

/**
 * Guards /login so a fully-ready user doesn't land back on the login page.
 * Authenticated users who are NOT ready are allowed through to /login
 * only if they explicitly landed there — normally the auth flow routes them
 * to /setup automatically.  Keeping the redirect tight here prevents loops.
 */
function RequireUnauthenticated({ children }: { children: React.ReactNode }) {
  const { isAuthenticated, setupState, user } = useAuthStore();

  if (isAuthenticated && setupState === "ready") {
    return <Navigate to={getHomePath(user)} replace />;
  }
  return <>{children}</>;
}

/**
 * Guards /change-password — only allows users who must change their password.
 * Redirects to /login if not authenticated, or to home if no password change needed.
 */
function RequirePasswordChange({ children }: { children: React.ReactNode }) {
  const { isAuthenticated, setupState } = useAuthStore();
  if (!isAuthenticated) return <Navigate to="/login" replace />;
  if (setupState === "ready" || setupState === null) return <Navigate to={getHomePath(useAuthStore.getState().user)} replace />;
  return <>{children}</>;
}

/**
 * Guards /onboarding so an already-ready user can't accidentally re-run setup.
 *
 * We intentionally allow needs_onboard (super_admin) and needs_branch (admin
 * who skipped) through — they legitimately need to be here.
 */
function RequireSetupAccess({ children }: { children: React.ReactNode }) {
  const { isAuthenticated, setupState, user } = useAuthStore();

  // Fully authenticated + all set up — nothing to do here
  if (isAuthenticated && setupState === "ready") {
    return <Navigate to={getHomePath(user)} replace />;
  }
  return <>{children}</>;
}

// ─────────────────────────────────────────────────────────────────────────────
let _hasInitialSyncPassed = syncEngine.status !== "syncing";

if (typeof window !== "undefined") {
  window.addEventListener("auth:logout", () => {
    _hasInitialSyncPassed = false;
  });
}

function SyncGate({ children }: { children: React.ReactNode }) {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const activeBranchId = useAuthStore((s) => s.activeBranchId);
  const [initialSyncDone, setInitialSyncDone] = useState(_hasInitialSyncPassed);

  useEffect(() => {
    if (!isAuthenticated || !activeBranchId) return;

    if (_hasInitialSyncPassed) {
      setInitialSyncDone(true);
      return;
    }

    const currentStatus = syncEngine.status;
    if (
      currentStatus === "idle" ||
      currentStatus === "offline" ||
      currentStatus === "error"
    ) {
      _hasInitialSyncPassed = true;
      setInitialSyncDone(true);
      return;
    }

    const unsub = syncEngine.subscribe((status) => {
      if (status === "idle" || status === "offline" || status === "error") {
        _hasInitialSyncPassed = true;
        setInitialSyncDone(true);
      }
    });

    const safety = setTimeout(() => {
      _hasInitialSyncPassed = true;
      setInitialSyncDone(true);
    }, 5_000);

    return () => {
      unsub();
      clearTimeout(safety);
    };
  }, [isAuthenticated, activeBranchId]);

  if (isAuthenticated && activeBranchId && !_hasInitialSyncPassed && !initialSyncDone) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center">
        <div className="flex flex-col items-center gap-4">
          <div className="w-8 h-8 border-2 border-brand-500 border-t-transparent rounded-full animate-spin" />
          <div className="text-center">
            <p className="text-sm font-medium text-ink">Syncing your data…</p>
            <p className="text-xs text-ink-muted mt-1">
              Fetching latest drugs, inventory and contracts
            </p>
          </div>
        </div>
      </div>
    );
  }

  return <>{children}</>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Routes
// ─────────────────────────────────────────────────────────────────────────────

function AppRoutes() {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const setupState = useAuthStore((s) => s.setupState);
  const isLoading = useAuthStore((s) => s.isLoading);
  const initialize = useAuthStore((s) => s.initialize);
  const user = useAuthStore((s) => s.user);
  const navigate = useNavigate();

  useEffect(() => {
    initialize();
    // Route to /login via the router, never `window.location`. A hard document
    // navigation reloads the whole Tauri webview, which tears down React and
    // orphans any in-flight Rust `invoke` calls — those promises then never
    // settle, leaving loaders spinning forever ("Couldn't find callback id").
    const handler = () => { navigate("/login", { replace: true }); };
    window.addEventListener("auth:logout", handler);

    return () => {
      window.removeEventListener("auth:logout", handler);
    };
  }, [initialize, navigate]);

  if (isLoading) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center">
        <div className="flex flex-col items-center gap-3">
          <div className="w-8 h-8 border-2 border-brand-500 border-t-transparent rounded-full animate-spin" />
          <p className="text-sm text-ink-muted">Loading…</p>
        </div>
      </div>
    );
  }

  const isReady = isAuthenticated && setupState === "ready";

  return (
    <SyncGate>
        <Routes>
        {/* ── Public / setup ── */}

        <Route
          path="/login"
          element={
            <RequireUnauthenticated>
              <LoginPage />
            </RequireUnauthenticated>
          }
        />

        {/*
         * /setup — shown when authenticated but setup is incomplete.
         * RequireSetupAccess blocks fully-ready users from entering.
         * SetupRequiredPage renders the correct panel based on setupState.
         */}
        <Route
          path="/setup"
          element={
            <RequireSetupAccess>
              <SetupRequiredPage />
            </RequireSetupAccess>
          }
        />

        {/*
         * /change-password — shown when the user must change password
         * on first login. RequireAuth redirects here; after the password
         * is changed the user is redirected to their home page.
         */}
        <Route
          path="/change-password"
          element={
            <RequirePasswordChange>
              <ChangePasswordPage />
            </RequirePasswordChange>
          }
        />

        {/*
         * /onboarding — super_admin org creation wizard.
         * Also uses RequireSetupAccess so a ready user can't accidentally
         * re-run onboarding, but a needs_onboard super_admin can proceed.
         */}
        <Route
          path="/onboarding"
          element={
            <RequireSetupAccess>
              <OnboardingPage />
            </RequireSetupAccess>
          }
        />

        {/* ── Protected app routes (Layout Route maintains AppShell mounted) ── */}
        <Route
          element={
            <RequireAuth>
              <AppShell />
            </RequireAuth>
          }
        >
          <Route path="/pos" element={<POSPage />} />
          <Route path="/customers" element={<CustomersPage />} />
          <Route path="/sales" element={<SalesHistoryPage />} />
          <Route path="/prescriptions" element={<PrescriptionsPage />} />
          <Route
            path="/users"
            element={
              <RequireManager>
                <UsersPage />
              </RequireManager>
            }
          />
          <Route
            path="/audit-logs"
            element={
              <RequireManager>
                <AuditLogPage />
              </RequireManager>
            }
          />
          <Route
            path="/settings"
            element={
              <RequireAdmin>
                <SettingsPage />
              </RequireAdmin>
            }
          />
          <Route
            path="/settings/:tab"
            element={
              <RequireAdmin>
                <SettingsPage />
              </RequireAdmin>
            }
          />
          <Route
            path="/reports"
            element={
              <RequirePermission permission="view_reports">
                <ReportsPage />
              </RequirePermission>
            }
          />
          <Route
            path="/admin"
            element={
              <RequireManager>
                <AdminPage />
              </RequireManager>
            }
          />
          <Route
            path="/admin/:tab"
            element={
              <RequireManager>
                <AdminPage />
              </RequireManager>
            }
          />
          <Route path="/conflicts" element={<ConflictsPage />} />
          <Route path="/drugs" element={<Navigate to="/admin/drugs" replace />} />
          <Route path="/inventory" element={<Navigate to="/admin/inventory" replace />} />
          <Route path="/purchases" element={<Navigate to="/admin/purchases" replace />} />
          <Route path="/contracts" element={<Navigate to="/admin/contracts" replace />} />
          <Route path="/organization-stats" element={<Navigate to="/settings/organization" replace />} />
          <Route path="/branches" element={<Navigate to="/settings/branches" replace />} />
          <Route path="/drug-management" element={<Navigate to="/admin/drugs" replace />} />
          <Route path="/dashboard" element={<Navigate to={getHomePath(user)} replace />} />
        </Route>

        {/* ── Root & Catch-all redirects ── */}
        <Route
          path="/"
          element={<Navigate to={isReady ? getHomePath(user) : "/login"} replace />}
        />
        <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
    </SyncGate>
  );
}

export default function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <AppRoutes />
        <UpdateManager />
        <Toaster position="top-right" richColors closeButton />
      </BrowserRouter>
    </QueryClientProvider>
  );
}
