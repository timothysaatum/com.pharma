import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FieldLabel } from "@/components/ui";
import {
  AlertTriangle, CheckCircle2, Clock, Edit2, FileText, Loader2,
  Plus, RefreshCw, Search, Trash2, X, XCircle,
} from "lucide-react";
import { customersApi, type CustomerQuickLookup } from "@/api/customers";
import { drugApi } from "@/api/drugs";
import { prescriptionsApi } from "@/api/prescriptions";
import { localRead } from "@/lib/localRead";
import { useAppEvent } from "@/lib/events";
import { writeLocal } from "@/lib/localWrite";
import { createPrescriptionOfflineFirst } from "@/lib/prescriptionCreation";
import { previewNextPrescriptionNumber } from "@/lib/prescriptionNumber";
import {
  describeRefillAllowance,
  formatRefillSummary,
  usedRefills,
  validateRefillsAllowed,
} from "@/lib/prescriptionRefills";
import { isBackendKnownUnreachable, isOfflineOrUnreachable, isOfflineError, parseApiError } from "@/api/client";
import { useAuthStore } from "@/stores/authStore";
import type { Prescription, PrescriptionMedication, PrescriptionStatus, Drug } from "@/types";

const STATUS_OPTIONS: Array<{ value: "" | PrescriptionStatus; label: string }> = [
  { value: "", label: "All statuses" },
  { value: "active", label: "Active" },
  { value: "filled", label: "Filled" },
  { value: "expired", label: "Expired" },
  { value: "cancelled", label: "Cancelled" },
];

const STATUS_STYLE: Record<string, { label: string; cls: string; icon: React.ElementType }> = {
  active: { label: "Active", cls: "bg-emerald-50 text-emerald-700 border-emerald-100", icon: CheckCircle2 },
  filled: { label: "Filled", cls: "bg-blue-50 text-blue-700 border-blue-100", icon: FileText },
  expired: { label: "Expired", cls: "bg-amber-50 text-amber-700 border-amber-100", icon: Clock },
  cancelled: { label: "Cancelled", cls: "bg-red-50 text-red-700 border-red-100", icon: XCircle },
};

type PrescriptionRow = Prescription & {
  customer_name?: string | null;
  /** Computed server-side. Absent offline: the local schema has no such column,
   *  so `isExpired` falls back to comparing the date rather than leaving the
   *  expiry styling permanently dead. */
  is_expired?: boolean;
};

/** Server truth when online, local comparison when offline. */
function isExpired(rx: PrescriptionRow): boolean {
  if (typeof rx.is_expired === "boolean") return rx.is_expired;
  if (!rx.expiry_date) return false;
  return new Date(rx.expiry_date).getTime() < Date.now();
}


const inputCls =
  "w-full h-10 px-3 rounded-lg border border-slate-200 text-sm text-ink bg-white " +
  "outline-none focus:ring-2 focus:ring-brand-200 focus:border-brand-500";

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function addDays(days: number): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function addDaysTo(dateValue: string, days: number): string {
  const base = dateValue ? new Date(`${dateValue}T00:00:00Z`) : new Date();
  if (Number.isNaN(base.getTime())) return addDays(days);
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

const EXPIRY_PRESETS = [7, 14, 30, 60, 90];

type FormErrors = Record<string, string>;

type SelectedDrugDetails = {
  name: string;
  sku: string | null;
  strength: string | null;
  dosage_form: string | null;
};

function toSelectedDrugDetails(drug: Drug): SelectedDrugDetails {
  return {
    name: drug.name,
    sku: drug.sku ?? null,
    strength: drug.strength ?? null,
    dosage_form: drug.dosage_form ?? null,
  };
}

async function loadLocalDrugDetails(drugId: string): Promise<SelectedDrugDetails | null> {
  const lookup = (localRead as { getDrugById?: (id: string) => Promise<Drug | null> }).getDrugById;
  if (typeof lookup === "function") {
    try {
      const local = await lookup(drugId);
      if (local) return toSelectedDrugDetails(local);
    } catch {
      // Fall through to the online lookup when available.
    }
  }
  if (!navigator.onLine || isBackendKnownUnreachable()) return null;
  try {
    const remote = await drugApi.getById(drugId);
    return remote ? toSelectedDrugDetails(remote) : null;
  } catch {
    return null;
  }
}

function customerName(customer: { first_name?: string | null; last_name?: string | null; full_name?: string | null }): string {
  const fromParts = `${customer.first_name ?? ""} ${customer.last_name ?? ""}`.trim();
  return fromParts || customer.full_name || "Registered customer";
}

function formatDate(value: string) {
  return new Date(value).toLocaleDateString("en-GH", { dateStyle: "medium" });
}

function StatusBadge({ status }: { status: string }) {
  const cfg = STATUS_STYLE[status] ?? STATUS_STYLE.active;
  const Icon = cfg.icon;
  return (
    <span className={`inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-bold rounded-full border ${cfg.cls}`}>
      <Icon className="w-3 h-3" />
      {cfg.label}
    </span>
  );
}

function OriginBadge({ rx }: { rx: PrescriptionRow }) {
  if (!rx.created_offline_at) {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-bold rounded-full border bg-slate-50 text-slate-600 border-slate-100">
        Online
      </span>
    );
  }

  if (rx.sync_status === "pending") {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-bold rounded-full border bg-amber-50 text-amber-700 border-amber-100">
        Offline pending
      </span>
    );
  }

  if (rx.sync_status === "conflict") {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-bold rounded-full border bg-red-50 text-red-700 border-red-100">
        Offline conflict
      </span>
    );
  }

  return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-bold rounded-full border bg-emerald-50 text-emerald-700 border-emerald-100">
      Offline synced
    </span>
  );
}

export default function PrescriptionsPage() {
  const { activeBranchId, user } = useAuthStore();
  const [items, setItems] = useState<PrescriptionRow[]>([]);
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<"" | PrescriptionStatus>("active");
  const [includeExpired, setIncludeExpired] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [customerSearch, setCustomerSearch] = useState("");
  const [customerMatches, setCustomerMatches] = useState<CustomerQuickLookup[]>([]);
  const [customerSearching, setCustomerSearching] = useState(false);
  const [selectedCustomer, setSelectedCustomer] = useState<CustomerQuickLookup | null>(null);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FormErrors>({});
  const [prescriptionNumber, setPrescriptionNumber] = useState("");
  const [prescriberName, setPrescriberName] = useState("");
  const [prescriberLicense, setPrescriberLicense] = useState("");
  const [prescriberPhone, setPrescriberPhone] = useState("");
  /**
   * The prescriber's own place of work (P2).
   *
   * Reuses the long-plumbed `prescriber_address` column rather than adding a
   * `prescriber_facility` one. That column already exists on the server model,
   * both pydantic schemas, the response schema, both projectors' updatable
   * whitelists, the legacy sync whitelist, the local DDL and the envelope — it
   * was simply hardcoded to `null` by both forms and had no UI at all.
   *
   * Named "facility" in the UI on purpose, with the label spelling out whose it
   * is: in this codebase "facility" already means our own dispensing branch
   * (`prescriptions.branch_id` is commented "Branch/facility that created/owns
   * this prescription"), so an unqualified label would invite clerks to record
   * the wrong thing.
   */
  const [prescriberFacility, setPrescriberFacility] = useState("");
  const [issueDate, setIssueDate] = useState(today);
  const [expiryDate, setExpiryDate] = useState(() => addDays(30));
  const [refillsAllowed, setRefillsAllowed] = useState("0");
  const [notes, setNotes] = useState("");
  const [showAdditionalPrescriber, setShowAdditionalPrescriber] = useState(false);
  const [medications, setMedications] = useState<(PrescriptionMedication & { _key: string })[]>([
    {
      drug_id: "",
      drug_name: "",
      dosage: "",
      frequency: "",
      duration: "",
      quantity: 1,
      _key: `med-${Date.now()}-0`,
    },
  ]);

  // Drug search state per medication key
  const [drugSearches, setDrugSearches] = useState<Record<string, string>>({});
  const [drugMatches, setDrugMatches] = useState<Record<string, Drug[]>>({});
  const [drugSearching, setDrugSearching] = useState<Record<string, boolean>>({});
  const [selectedDrugDetails, setSelectedDrugDetails] = useState<Record<string, SelectedDrugDetails | null>>({});
  const [focusDrugKey, setFocusDrugKey] = useState<string | null>(null);
  const drugInputRefs = useRef<Record<string, HTMLInputElement | null>>({});

  const query = useMemo(
    () => ({
      page: 1,
      page_size: 100,
      search: search.trim(),
      status_filter: status,
      include_expired: includeExpired,
      branch_id: activeBranchId ?? undefined,
    }),
    [activeBranchId, includeExpired, search, status]
  );

  const editBaseline = useMemo(
    () => (editingId ? items.find((item) => item.id === editingId) ?? null : null),
    [editingId, items]
  );
  const refillFloor = editBaseline
    ? usedRefills(editBaseline.refills_allowed, editBaseline.refills_remaining)
    : 0;
  const refillPreview = Number.parseInt(refillsAllowed, 10);

  useEffect(() => {
    if (!createOpen || editingId || !activeBranchId) return;
    let cancelled = false;
    void previewNextPrescriptionNumber(activeBranchId)
      .then((number) => {
        if (!cancelled) setPrescriptionNumber(number);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [createOpen, editingId, activeBranchId]);

  useEffect(() => {
    if (!createOpen || !editingId || !selectedCustomer) return;
    if (selectedCustomer.phone || selectedCustomer.email) return;
    const customerId = selectedCustomer.id;
    if (!navigator.onLine || isBackendKnownUnreachable()) {
      const lookup = (localRead as { getCustomerById?: (id: string) => Promise<unknown> }).getCustomerById;
      if (typeof lookup !== "function") return;
      void (async () => {
        try {
          const raw = await lookup(customerId);
          const customer = raw as { first_name?: string; last_name?: string; phone?: string | null; email?: string | null } | null;
          if (!customer) return;
          setSelectedCustomer((prev) => prev && prev.id === customerId
            ? {
                ...prev,
                full_name: customerName(customer) || prev.full_name,
                phone: customer.phone ?? null,
                email: customer.email ?? null,
              }
            : prev);
        } catch {
          // Fall back to the name already captured from the prescription.
        }
      })();
      return;
    }
    if (typeof customersApi.getById !== "function") return;
    void (async () => {
      try {
        const customer = await customersApi.getById(customerId);
        if (!customer) return;
        setSelectedCustomer((prev) => prev && prev.id === customerId
          ? {
              ...prev,
              full_name: customerName(customer) || prev.full_name,
              phone: (customer as { phone?: string | null }).phone ?? null,
              email: (customer as { email?: string | null }).email ?? null,
            }
          : prev);
      } catch {
        // Fall back to the name already captured from the prescription.
      }
    })();
  }, [createOpen, editingId, selectedCustomer]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      if (!navigator.onLine || isBackendKnownUnreachable()) {
        const response = await localRead.searchPrescriptions(query);
        setItems(response.items as PrescriptionRow[]);
      } else {
        const response = await prescriptionsApi.list(query);
        await writeLocal.cachePrescriptions(response.items);
        setItems(response.items as PrescriptionRow[]);
      }
    } catch (err) {
      if (isOfflineError(err) || isBackendKnownUnreachable()) {
        try {
          const response = await localRead.searchPrescriptions(query);
          setItems(response.items as PrescriptionRow[]);
          setError(null);
        } catch (fallbackErr) {
          setError(parseApiError(fallbackErr));
        }
      } else {
        setError(parseApiError(err));
      }
    } finally {
      setLoading(false);
    }
  }, [query]);

  useEffect(() => {
    const timer = setTimeout(() => void load(), 250);
    return () => clearTimeout(timer);
  }, [load]);

  // Refetch when a refill is consumed or a prescription changes anywhere on this
  // device — including a sale made at the POS, and a `prescription_refill_used`
  // event arriving over sync.
  //
  // Until P1 this page subscribed to nothing, and no prescription event type
  // existed to subscribe to, so it kept showing the pre-sale refill count until
  // someone pressed Refresh. Same shape as the product list's fix
  // (DrugSearchPanel.tsx:294-316), minus the debounce: this page already
  // debounces its own load by 250ms, and a refill is a single event per dispense,
  // so a second debounce would only add latency.
  useAppEvent("prescriptions:changed", () => void load());
  useAppEvent("sales:changed", () => void load());

  const updateStatus = async (rx: PrescriptionRow, nextStatus: PrescriptionStatus) => {
    setUpdatingId(rx.id);
    setError(null);
    try {
      if (!navigator.onLine || isBackendKnownUnreachable()) {
        const updated = { ...rx, status: nextStatus, updated_at: new Date().toISOString() };
        await writeLocal.prescription(updated, "update");
        setItems((current) => current.map((item) => item.id === rx.id ? updated : item));
        return;
      }
      const updated = await prescriptionsApi.update(rx.id, { status: nextStatus });
      setItems((current) =>
        current.map((item) => (item.id === rx.id ? { ...item, ...updated } : item))
      );
    } catch (err) {
      if (isOfflineError(err)) {
        const updated = { ...rx, status: nextStatus, updated_at: new Date().toISOString() };
        await writeLocal.prescription(updated, "update");
        setItems((current) => current.map((item) => item.id === rx.id ? updated : item));
      } else {
        setError(parseApiError(err));
      }
    } finally {
      setUpdatingId(null);
    }
  };

  const deletePrescription = async (id: string) => {
    if (!confirm("Are you sure you want to delete this prescription?")) return;
    setUpdatingId(id);
    try {
      const prescription = items.find((item) => item.id === id);
      if (prescription && isOfflineOrUnreachable()) {
        await writeLocal.prescription({
          ...prescription,
          status: "cancelled",
          notes: [prescription.notes, "Cancelled offline"].filter(Boolean).join("\n"),
          updated_at: new Date().toISOString(),
        }, "update");
        setItems((current) => current.filter((item) => item.id !== id));
        return;
      }
      await prescriptionsApi.delete(id);
      setItems((current) => current.filter((item) => item.id !== id));
    } catch (err) {
      const prescription = items.find((item) => item.id === id);
      if (prescription && isOfflineError(err)) {
        await writeLocal.prescription({
          ...prescription,
          status: "cancelled",
          notes: [prescription.notes, "Cancelled offline"].filter(Boolean).join("\n"),
          updated_at: new Date().toISOString(),
        }, "update");
        setItems((current) => current.filter((item) => item.id !== id));
      } else {
        setError(parseApiError(err));
      }
    } finally {
      setUpdatingId(null);
    }
  };

  const startEdit = (rx: PrescriptionRow) => {
    setEditingId(rx.id);
    setFieldErrors({});
    setCreateError(null);
    setSelectedCustomer({
      id: rx.customer_id,
      full_name: rx.customer_name ?? "Customer",
      phone: null,
      email: null,
      customer_type: "standard",
      loyalty_points: 0,
      loyalty_tier: "bronze",
      has_insurance: false,
      insurance_provider_name: null,
      preferred_contract_name: null,
      eligible_for_senior_discount: false,
    });
    setPrescriptionNumber(rx.prescription_number);
    setPrescriberName(rx.prescriber_name);
    setPrescriberLicense(rx.prescriber_license ?? "");
    setPrescriberPhone(rx.prescriber_phone ?? "");
    setPrescriberFacility(rx.prescriber_address ?? "");
    setIssueDate(rx.issue_date);
    setExpiryDate(rx.expiry_date);
    setRefillsAllowed(String(rx.refills_allowed));
    setNotes(rx.notes ?? "");
    setShowAdditionalPrescriber(Boolean(rx.prescriber_license || rx.prescriber_phone || rx.prescriber_address));
    setDrugSearches({});
    setDrugMatches({});
    setDrugSearching({});
    setSelectedDrugDetails({});
    setFocusDrugKey(null);
    setMedications(
      (rx.medications as any[]).map((m, i) => ({
        ...m,
        _key: `med-${Date.now()}-${i}`,
      }))
    );
    setCreateOpen(true);
  };

  useEffect(() => {
    if (!createOpen || customerSearch.trim().length < 2 || selectedCustomer) {
      setCustomerMatches([]);
      return;
    }

    const ctrl = new AbortController();
    const timer = setTimeout(async () => {
      setCustomerSearching(true);
      try {
        if (!navigator.onLine || isBackendKnownUnreachable()) {
          const result = await localRead.searchCustomers({
            search: customerSearch.trim(),
            organization_id: user?.organization_id,
          });
          setCustomerMatches(
            result.customers.map((c) => ({
              id: c.id,
              full_name: `${c.first_name || ""} ${c.last_name || ""}`.trim() || "Customer",
              phone: c.phone,
              email: c.email,
              customer_type: c.customer_type,
              loyalty_points: c.loyalty_points ?? 0,
              loyalty_tier: c.loyalty_tier ?? "bronze",
              has_insurance: !!c.insurance_provider_id,
              insurance_provider_name: null,
              preferred_contract_name: null,
              eligible_for_senior_discount: false,
            }))
          );
        } else {
          const result = await customersApi.search(customerSearch.trim(), ctrl.signal);
          setCustomerMatches(result.matches ?? []);
        }
      } catch {
        setCustomerMatches([]);
      } finally {
        setCustomerSearching(false);
      }
    }, 250);

    return () => {
      ctrl.abort();
      clearTimeout(timer);
    };
  }, [createOpen, customerSearch, selectedCustomer, user?.organization_id]);

  // Memoize drugSearches to prevent excessive dependency updates
  const drugSearchesKey = useMemo(() => JSON.stringify(drugSearches), [drugSearches]);

  // Drug search effect — only trigger actual searches with debounce
  useEffect(() => {
    if (!createOpen) {
      setDrugMatches({});
      setDrugSearching({});
      return;
    }

    // Get all active searches (queries >= 2 chars)
    const activeSearches = Object.entries(drugSearches)
      .filter(([_, query]) => query.trim().length >= 2)
      .map(([key, query]) => ({ key, query: query.trim() }));

    if (activeSearches.length === 0) {
      setDrugMatches({});
      setDrugSearching({});
      return;
    }

    const ctrl = new AbortController();
    let mounted = true;

    const performSearches = async () => {
      // Set all as searching
      const searchingMap: Record<string, boolean> = {};
      activeSearches.forEach(({ key }) => {
        searchingMap[key] = true;
      });
      setDrugSearching(searchingMap);

      const resultsMap: Record<string, Drug[]> = {};

      // Execute all searches in parallel
      const searchPromises = activeSearches.map(async ({ key, query }) => {
        try {
          if (!navigator.onLine || isBackendKnownUnreachable()) {
            const response = await localRead.searchDrugs({ search: query });
            if (mounted) {
              resultsMap[key] = response.items;
            }
          } else {
            const response = await drugApi.list({ search: query }, ctrl.signal);
            if (mounted) {
              resultsMap[key] = response.items;
            }
          }
        } catch {
          if (mounted) {
            resultsMap[key] = [];
          }
        }
      });

      await Promise.all(searchPromises);

      if (mounted) {
        setDrugMatches(resultsMap);
        setDrugSearching({});
      }
    };

    // Debounce with sufficient delay
    const timer = setTimeout(() => {
      void performSearches();
    }, 400);

    return () => {
      ctrl.abort();
      clearTimeout(timer);
      mounted = false;
    };
  }, [createOpen, drugSearchesKey]);

  useEffect(() => {
    if (!createOpen) return;
    const pending = medications.filter(
      (med) => med.drug_id && !(med._key in selectedDrugDetails),
    );
    if (pending.length === 0) return;
    let cancelled = false;
    pending.forEach((med) => {
      const key = med._key;
      const drugId = med.drug_id;
      void loadLocalDrugDetails(drugId).then((details) => {
        if (cancelled) return;
        setSelectedDrugDetails((prev) => (
          key in prev ? prev : { ...prev, [key]: details }
        ));
      });
    });
    return () => {
      cancelled = true;
    };
  }, [createOpen, medications, selectedDrugDetails]);

  useEffect(() => {
    if (!focusDrugKey) return;
    const input = drugInputRefs.current[focusDrugKey];
    if (input) {
      input.focus();
      setFocusDrugKey(null);
    }
  }, [focusDrugKey, medications]);

  const resetCreateForm = () => {
    setEditingId(null);
    setSelectedCustomer(null);
    setCustomerSearch("");
    setCustomerMatches([]);
    setPrescriptionNumber("");
    setPrescriberName("");
    setPrescriberLicense("");
    setPrescriberPhone("");
    setPrescriberFacility("");
    setIssueDate(today());
    setExpiryDate(addDays(30));
    setRefillsAllowed("0");
    setNotes("");
    setShowAdditionalPrescriber(false);
    setFieldErrors({});
    setMedications([
      {
        drug_id: "",
        drug_name: "",
        dosage: "",
        frequency: "",
        duration: "",
        quantity: 1,
        _key: `med-${Date.now()}-0`,
      },
    ]);
    setDrugSearches({});
    setDrugMatches({});
    setDrugSearching({});
    setSelectedDrugDetails({});
    setFocusDrugKey(null);
    setCreateError(null);
  };

  const updateMedication = (key: string, patch: Partial<PrescriptionMedication>) => {
    setMedications((current) => current.map((med) => med._key === key ? { ...med, ...patch } : med));
  };

  const addMedication = () => {
    const newKey = `med-${Date.now()}-${Math.random()}`;
    setMedications((current) => [
      ...current,
      { drug_id: "", drug_name: "", dosage: "", frequency: "", duration: "", quantity: 1, _key: newKey },
    ]);
    setDrugSearches((prev) => ({ ...prev, [newKey]: "" }));
  };

  const removeMedication = (key: string) => {
    setMedications((current) => current.length === 1 ? current : current.filter((med) => med._key !== key));
    // Clean up search states for removed medication
    setDrugSearches((prev) => {
      const updated = { ...prev };
      delete updated[key];
      return updated;
    });
    setDrugMatches((prev) => {
      const updated = { ...prev };
      delete updated[key];
      return updated;
    });
    setSelectedDrugDetails((prev) => {
      if (!(key in prev)) return prev;
      const updated = { ...prev };
      delete updated[key];
      return updated;
    });
  };

  const validateForm = (): FormErrors => {
    const errors: FormErrors = {};
    if (!selectedCustomer) {
      errors.customer = "Select a registered customer.";
    }
    if (!prescriptionNumber.trim()) {
      errors.number = "Prescription number is required.";
    }
    if (!prescriberName.trim()) {
      errors.prescriber = "Prescriber name is required.";
    }
    if (!issueDate) {
      errors.issueDate = "Issue date is required.";
    }
    if (!expiryDate) {
      errors.expiryDate = "Expiry date is required.";
    } else if (issueDate && expiryDate <= issueDate) {
      errors.expiryDate = "Expiry date must be after the issue date.";
    } else if (expiryDate < today()) {
      errors.expiryDate = "Expiry date cannot be in the past.";
    }
    const refillError = validateRefillsAllowed(refillsAllowed, refillFloor);
    if (refillError) errors.refills = refillError;

    medications.forEach((med) => {
      const prefix = `med-${med._key}`;
      if (!med.drug_id.trim()) errors[`${prefix}-drug`] = "Select a drug.";
      if (!med.dosage.trim()) errors[`${prefix}-dosage`] = "Dosage is required.";
      if (!med.frequency.trim()) errors[`${prefix}-frequency`] = "Frequency is required.";
      if (!med.duration.trim()) errors[`${prefix}-duration`] = "Duration is required.";
      if (!Number.isFinite(med.quantity) || med.quantity <= 0) {
        errors[`${prefix}-quantity`] = "Quantity must be greater than 0.";
      }
    });
    return errors;
  };

  const savePrescription = async () => {
    setCreateError(null);
    setFieldErrors({});
    const errors = validateForm();
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      return;
    }

    const allowed = Number(refillsAllowed);
    const cleanedMedications = medications.map((m) => ({
      drug_id: m.drug_id,
      drug_name: m.drug_name,
      dosage: m.dosage,
      frequency: m.frequency,
      duration: m.duration,
      quantity: m.quantity,
    }));

    setCreating(true);
    try {
      const editableData = {
        prescriber_name: prescriberName.trim(),
        prescriber_license: prescriberLicense.trim() || null,
        prescriber_phone: prescriberPhone.trim() || null,
        prescriber_address: prescriberFacility.trim() || null,
        issue_date: issueDate,
        expiry_date: expiryDate,
        medications: cleanedMedications,
        refills_allowed: allowed,
        notes: notes.trim() || null,
      };

      if (editingId) {
        const current = editBaseline ?? items.find((item) => item.id === editingId);
        const used = current
          ? usedRefills(current.refills_allowed, current.refills_remaining)
          : 0;
        const medsChanged = current
          ? JSON.stringify(current.medications ?? []) !== JSON.stringify(cleanedMedications)
          : false;
        const refillsChanged = current ? current.refills_allowed !== allowed : false;
        if (current && (medsChanged || refillsChanged)) {
          const proceed = window.confirm(
            "This prescription already has dispensing history. Changing medications or refill allowance affects future fills. Continue?"
          );
          if (!proceed) return;
        }

        let updated: Prescription;
        if (current && isOfflineOrUnreachable()) {
          updated = {
            ...current,
            ...editableData,
            branch_id: current.branch_id,
            refills_remaining: Math.max(0, allowed - used),
            updated_at: new Date().toISOString(),
          };
          await writeLocal.prescription(updated, "update");
        } else {
          try {
            updated = await prescriptionsApi.update(editingId, editableData);
          } catch (err) {
            if (!current || !isOfflineError(err)) throw err;
            updated = {
              ...current,
              ...editableData,
              branch_id: current.branch_id,
              refills_remaining: Math.max(0, allowed - used),
              updated_at: new Date().toISOString(),
            };
            await writeLocal.prescription(updated, "update");
          }
        }
        setItems((currentItems) =>
          currentItems.map((item) => (item.id === editingId ? { ...item, ...updated } : item))
        );
      } else {
        await createPrescriptionOfflineFirst(
          {
            id: crypto.randomUUID(),
            organizationId: user?.organization_id ?? "",
            branchId: activeBranchId ?? "",
            customerId: selectedCustomer!.id,
            prescriberName: editableData.prescriber_name,
            prescriberLicense: editableData.prescriber_license,
            prescriberPhone: editableData.prescriber_phone,
            prescriberAddress: editableData.prescriber_address,
            issueDate: editableData.issue_date,
            expiryDate: editableData.expiry_date,
            medications: cleanedMedications,
            refillsAllowed: allowed,
            notes: editableData.notes,
            previewNumber: prescriptionNumber,
          },
          { forceOffline: isOfflineOrUnreachable() },
        );
      }
      resetCreateForm();
      setCreateOpen(false);
      await load();
    } catch (err) {
      setCreateError(parseApiError(err));
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="flex flex-col h-full bg-surface">
      <div className="px-6 py-4 border-b border-slate-200 bg-white flex items-center justify-between">
        <div>
          <h1 className="font-display text-2xl font-bold text-ink">Prescriptions</h1>
          <p className="text-sm text-ink-muted mt-0.5">{items.length} prescriptions</p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => {
              resetCreateForm();
              setCreateOpen(true);
            }}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-brand-600 text-sm font-semibold text-white hover:bg-brand-700"
          >
            <Plus className="w-4 h-4" />
            New Prescription
          </button>
          <button
            onClick={() => void load()}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg border border-slate-200 text-sm font-semibold text-slate-600 hover:bg-slate-50"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </button>
        </div>
      </div>

      <div className="px-6 py-3 bg-white border-b border-slate-100 flex items-center gap-3">
        <div className="relative w-full max-w-md">
          <Search className="absolute left-3 top-2.5 w-4 h-4 text-slate-400" />
          <input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Prescription #, prescriber, customer..."
            className="w-full h-10 pl-9 pr-3 rounded-lg border border-slate-200 text-sm outline-none focus:ring-2 focus:ring-brand-200"
          />
        </div>
        <select
          value={status}
          onChange={(event) => setStatus(event.target.value as "" | PrescriptionStatus)}
          className="h-10 px-3 rounded-lg border border-slate-200 text-sm bg-white"
        >
          {STATUS_OPTIONS.map((option) => (
            <option key={option.value || "all"} value={option.value}>{option.label}</option>
          ))}
        </select>
        <label className="inline-flex items-center gap-2 text-sm text-slate-600">
          <input
            type="checkbox"
            checked={includeExpired}
            onChange={(event) => setIncludeExpired(event.target.checked)}
            className="w-4 h-4 rounded accent-brand-600"
          />
          Include expired
        </label>
      </div>

      {error && (
        <div className="mx-6 mt-4 p-3 rounded-lg bg-red-50 border border-red-100 text-sm text-red-700 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4" />
          {error}
        </div>
      )}

      <div className="flex-1 overflow-auto bg-white">
        <table className="min-w-full text-sm">
          <thead className="sticky top-0 bg-white border-b border-slate-100 text-[11px] uppercase tracking-widest text-slate-400">
            <tr>
              <th className="text-left px-6 py-3">Prescription</th>
              <th className="text-left px-6 py-3">Customer</th>
              <th className="text-left px-6 py-3">Prescriber</th>
              <th className="text-left px-6 py-3">Dates</th>
              <th className="text-left px-6 py-3">Refills</th>
              <th className="text-left px-6 py-3">Status</th>
              <th className="text-right px-6 py-3">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {loading && (
              <tr>
                <td colSpan={7} className="px-6 py-10 text-center text-slate-400">
                  <RefreshCw className="w-5 h-5 animate-spin mx-auto mb-2" />
                  Loading prescriptions...
                </td>
              </tr>
            )}
            {!loading && items.length === 0 && (
              <tr>
                <td colSpan={7} className="px-6 py-10 text-center text-slate-400">
                  No prescriptions found.
                </td>
              </tr>
            )}
            {!loading && items.map((rx) => (
              <tr key={rx.id} className="hover:bg-slate-50/70">
                <td className="px-6 py-4">
                  <p className="font-bold text-ink font-mono">{rx.prescription_number}</p>
                  {rx.renumbered_from && (
                    <p className="mt-1 text-xs font-medium text-amber-700">
                      Originally {rx.renumbered_from}; renumbered after offline collision.
                    </p>
                  )}
                  <p className="text-xs text-slate-400">{rx.medications?.length ?? 0} medications</p>
                </td>
                <td className="px-6 py-4 text-slate-600">{rx.customer_name ?? "Customer"}</td>
                <td className="px-6 py-4">
                  <p className="font-semibold text-slate-700">{rx.prescriber_name}</p>
                  <p className="text-xs text-slate-400">{rx.prescriber_license || "—"}</p>
                  {/* The prescriber's facility (P2). Labelled inline because the
                      column header just says "Prescriber". */}
                  {rx.prescriber_address && (
                    <p className="text-xs text-slate-400 truncate" title={rx.prescriber_address}>
                      {rx.prescriber_address}
                    </p>
                  )}
                </td>
                <td className="px-6 py-4 text-slate-500">
                  <p>{formatDate(rx.issue_date)}</p>
                  <p className={isExpired(rx) ? "text-amber-700 text-xs font-semibold" : "text-xs text-slate-400"}>
                    Expires {formatDate(rx.expiry_date)}
                  </p>
                </td>
                <td className="px-6 py-4 font-semibold text-slate-700">
                  {formatRefillSummary(rx.refills_remaining, rx.refills_allowed)}
                  {/* Had no render site anywhere in the app before this change,
                      even though the server wrote it on every dispense. */}
                  {rx.last_refill_date && (
                    <p className="text-xs font-normal text-slate-400">
                      Last {formatDate(rx.last_refill_date)}
                    </p>
                  )}
                </td>
                <td className="px-6 py-4 text-slate-500">
                  {/* Derived from linked sales, so it cannot drift the way the
                      refills counter did. */}
                  <span className="font-semibold text-slate-700">
                    {rx.dispensed_count ?? 0}
                  </span>
                  <span className="text-xs text-slate-400"> sale(s)</span>
                </td>
                <td className="px-6 py-4">
                  <div className="flex flex-col items-start gap-1">
                    <StatusBadge status={rx.status} />
                    <OriginBadge rx={rx} />
                  </div>
                </td>
                <td className="px-6 py-4 text-right">
                  <div className="flex items-center justify-end gap-2">
                    <button
                      onClick={() => startEdit(rx)}
                      className="p-1.5 rounded-lg border border-slate-200 text-slate-400 hover:text-brand-600 hover:bg-brand-50"
                      title="Edit prescription"
                    >
                      <Edit2 className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={() => void deletePrescription(rx.id)}
                      className="p-1.5 rounded-lg border border-slate-200 text-slate-400 hover:text-red-600 hover:bg-red-50"
                      title="Delete prescription"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                    <select
                      value={rx.status}
                      disabled={updatingId === rx.id}
                      onChange={(event) => void updateStatus(rx, event.target.value as PrescriptionStatus)}
                      className="h-8 px-2 rounded-lg border border-slate-200 bg-white text-xs font-semibold"
                    >
                      {STATUS_OPTIONS.filter((option) => option.value).map((option) => (
                        <option key={option.value} value={option.value}>{option.label}</option>
                      ))}
                    </select>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {createOpen && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <div className="w-full max-w-3xl max-h-[90vh] overflow-hidden bg-white rounded-lg shadow-xl flex flex-col">
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
              <div>
                <p className="text-xs font-bold text-slate-400 uppercase tracking-widest">Prescription</p>
                <h2 className="text-lg font-bold text-ink">{editingId ? "Edit Prescription" : "New Prescription"}</h2>
              </div>
              <button
                onClick={() => {
                  setCreateOpen(false);
                  resetCreateForm();
                }}
                className="p-2 rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-600"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-5">
              <div>
                <p className="text-[11px] font-bold text-slate-400 uppercase tracking-widest mb-2">Customer</p>
                {selectedCustomer ? (
                  <div className="flex items-center justify-between p-3 rounded-lg bg-brand-50 border border-brand-100">
                    <div>
                      <p className="text-sm font-semibold text-brand-800">{selectedCustomer.full_name ?? "Registered customer"}</p>
                      <p className="text-xs text-brand-600">
                        {selectedCustomer.phone || selectedCustomer.email || "No phone or email on file"}
                      </p>
                    </div>
                    {!editingId && (
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedCustomer(null);
                          setCustomerSearch("");
                        }}
                        className="text-xs font-semibold text-brand-700 hover:text-red-600"
                      >
                        Change
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="relative">
                    <Search className="absolute left-3 top-2.5 w-4 h-4 text-slate-400" />
                    <input
                      value={customerSearch}
                      onChange={(event) => setCustomerSearch(event.target.value)}
                      className={`${inputCls} pl-9`}
                      placeholder="Search registered customer by name, phone, email..."
                      aria-label="Search registered customer"
                      aria-invalid={Boolean(fieldErrors.customer)}
                    />
                    {(customerSearching || customerMatches.length > 0) && (
                      <div className="absolute z-10 mt-1 w-full rounded-lg border border-slate-200 bg-white shadow-lg overflow-hidden">
                        {customerSearching ? (
                          <div className="p-3 text-xs text-slate-400 flex items-center gap-2">
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            Searching...
                          </div>
                        ) : (
                          customerMatches.map((customer) => (
                            <button
                              key={customer.id}
                              type="button"
                              onClick={() => {
                                setSelectedCustomer(customer);
                                setCustomerSearch(customer.full_name ?? customer.phone ?? "");
                                setFieldErrors((prev) => ({ ...prev, customer: "" }));
                              }}
                              className="w-full text-left px-3 py-2 hover:bg-slate-50"
                            >
                              <p className="text-sm font-semibold text-ink">{customer.full_name ?? "Registered customer"}</p>
                              <p className="text-xs text-slate-400">
                                {customer.phone || customer.email || "No phone or email on file"}
                              </p>
                            </button>
                          ))
                        )}
                      </div>
                    )}
                  </div>
                )}
                {editingId && (
                  <p className="mt-1.5 text-xs text-slate-500">Customer cannot be changed on an existing prescription.</p>
                )}
                {fieldErrors.customer && (
                  <p role="alert" className="mt-1.5 text-xs font-medium text-red-600">{fieldErrors.customer}</p>
                )}
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <FieldLabel htmlFor="rx-number">Prescription number *</FieldLabel>
                  <input
                    id="rx-number"
                    value={prescriptionNumber}
                    readOnly
                    aria-readonly="true"
                    aria-describedby="rx-number-help"
                    aria-invalid={Boolean(fieldErrors.number)}
                    className={`${inputCls} bg-slate-50 font-mono text-slate-600`}
                    placeholder="Generating..."
                  />
                  <p id="rx-number-help" className="mt-1 text-xs text-slate-500">
                    {editingId
                      ? "Assigned at creation and cannot be changed."
                      : "Generated automatically when saved and cannot be changed."}
                  </p>
                  {fieldErrors.number && (
                    <p role="alert" className="mt-1 text-xs font-medium text-red-600">{fieldErrors.number}</p>
                  )}
                </div>
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <FieldLabel htmlFor="rx-prescriber">Prescriber name *</FieldLabel>
                    {user?.full_name && (
                      <button
                        type="button"
                        onClick={() => {
                          setPrescriberName(user.full_name ?? "");
                          setFieldErrors((prev) => ({ ...prev, prescriber: "" }));
                        }}
                        className="text-xs font-semibold text-brand-700 hover:text-brand-800"
                      >
                        Use my name
                      </button>
                    )}
                  </div>
                  <input
                    id="rx-prescriber"
                    value={prescriberName}
                    onChange={(e) => setPrescriberName(e.target.value)}
                    className={inputCls}
                    placeholder="e.g. Dr. Ama Boateng"
                    aria-invalid={Boolean(fieldErrors.prescriber)}
                  />
                  {fieldErrors.prescriber && (
                    <p role="alert" className="mt-1 text-xs font-medium text-red-600">{fieldErrors.prescriber}</p>
                  )}
                </div>
              </div>

              <div className="rounded-lg border border-slate-200 bg-slate-50/60">
                <button
                  type="button"
                  aria-expanded={showAdditionalPrescriber}
                  onClick={() => setShowAdditionalPrescriber((value) => !value)}
                  className="w-full px-3 py-2.5 flex items-center justify-between text-left text-sm font-semibold text-slate-700"
                >
                  <span>Additional prescriber details</span>
                  <span className="text-xs font-normal text-slate-500">
                    {showAdditionalPrescriber ? "Hide" : "Show"}
                  </span>
                </button>
                {showAdditionalPrescriber && (
                  <div className="px-3 pb-3 grid grid-cols-2 gap-3">
                    <div>
                      <FieldLabel htmlFor="rx-license">License number (optional)</FieldLabel>
                      <input id="rx-license" value={prescriberLicense} onChange={(e) => setPrescriberLicense(e.target.value)} className={inputCls} placeholder="e.g. MED-12345" />
                    </div>
                    <div>
                      <FieldLabel htmlFor="rx-phone">Prescriber phone (optional)</FieldLabel>
                      <input id="rx-phone" value={prescriberPhone} onChange={(e) => setPrescriberPhone(e.target.value)} className={inputCls} placeholder="e.g. 024 555 1234" />
                    </div>
                    {/* The prescriber's place of work, NOT our dispensing branch. */}
                    <div className="col-span-2">
                      <FieldLabel htmlFor="rx-facility">Prescriber&apos;s facility (optional)</FieldLabel>
                      <input
                        id="rx-facility"
                        value={prescriberFacility}
                        onChange={(e) => setPrescriberFacility(e.target.value)}
                        className={inputCls}
                        placeholder="Hospital or clinic the prescriber works at, e.g. Korle Bu Teaching Hospital"
                      />
                    </div>
                  </div>
                )}
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <FieldLabel htmlFor="rx-issue">Issue date *</FieldLabel>
                  <input
                    id="rx-issue"
                    type="date"
                    value={issueDate}
                    onChange={(e) => setIssueDate(e.target.value)}
                    className={inputCls}
                    aria-invalid={Boolean(fieldErrors.issueDate)}
                  />
                  {fieldErrors.issueDate && (
                    <p role="alert" className="mt-1 text-xs font-medium text-red-600">{fieldErrors.issueDate}</p>
                  )}
                </div>
                <div>
                  <FieldLabel htmlFor="rx-expiry">Expiry date *</FieldLabel>
                  <input
                    id="rx-expiry"
                    type="date"
                    value={expiryDate}
                    onChange={(e) => setExpiryDate(e.target.value)}
                    className={inputCls}
                    aria-invalid={Boolean(fieldErrors.expiryDate)}
                  />
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                    <span className="text-xs text-slate-500">Set from issue date:</span>
                    {EXPIRY_PRESETS.map((days) => (
                      <button
                        key={days}
                        type="button"
                        onClick={() => {
                          setExpiryDate(addDaysTo(issueDate, days));
                          setFieldErrors((prev) => ({ ...prev, expiryDate: "" }));
                        }}
                        className="px-2 py-1 rounded-md border border-slate-200 bg-white text-xs font-semibold text-slate-600 hover:border-brand-300 hover:text-brand-700"
                      >
                        {days} days
                      </button>
                    ))}
                  </div>
                  {fieldErrors.expiryDate && (
                    <p role="alert" className="mt-1 text-xs font-medium text-red-600">{fieldErrors.expiryDate}</p>
                  )}
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <p className="text-[11px] font-bold text-slate-400 uppercase tracking-widest">Medications</p>
                  <button type="button" onClick={addMedication} className="inline-flex items-center gap-1 text-xs font-semibold text-brand-700">
                    <Plus className="w-3.5 h-3.5" />
                    Add medication
                  </button>
                </div>
                {medications.map((med, medIndex) => {
                  const details = selectedDrugDetails[med._key] ?? null;
                  const displayName =
                    details?.name ||
                    (med.drug_name && med.drug_name !== med.drug_id ? med.drug_name : "") ||
                    "Selected drug";
                  const metaParts: string[] = [];
                  if (details?.sku) metaParts.push(`SKU: ${details.sku}`);
                  const strengthForm = [details?.strength, details?.dosage_form]
                    .filter((value): value is string => Boolean(value))
                    .join(" · ");
                  if (strengthForm) metaParts.push(strengthForm);
                  const dispensedCount = editBaseline?.dispensed_count ?? 0;
                  const originalDrugId = editingId && editBaseline
                    ? editBaseline.medications?.[medIndex]?.drug_id
                    : undefined;
                  const drugChanged = Boolean(
                    editingId && med.drug_id && originalDrugId !== med.drug_id,
                  );

                  return (
                  <div key={med._key} className="p-3 rounded-lg border border-slate-200 bg-slate-50 space-y-2">
                    <div className="grid grid-cols-[1fr_1fr_84px_32px] gap-2 items-start">
                      {/* Drug Search/Select */}
                      <div className="relative col-span-2">
                        <FieldLabel htmlFor={`rx-med-${med._key}-drug`}>Drug *</FieldLabel>
                        {med.drug_id ? (
                          <>
                            <div
                              role="group"
                              aria-label={`Selected drug ${displayName}`}
                              tabIndex={0}
                              className="flex items-center justify-between gap-3 min-h-10 px-3 py-2 rounded-lg border border-emerald-300 bg-white text-ink shadow-sm focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                            >
                              <div className="flex items-start gap-2 min-w-0">
                                <CheckCircle2
                                  className="w-4 h-4 text-emerald-600 flex-shrink-0 mt-0.5"
                                  aria-hidden="true"
                                />
                                <div className="min-w-0">
                                  <p className="text-sm font-semibold text-ink truncate">{displayName}</p>
                                  {metaParts.length > 0 && (
                                    <p className="text-xs text-slate-600 mt-0.5 break-words">
                                      {metaParts.join(" • ")}
                                    </p>
                                  )}
                                </div>
                              </div>
                              <button
                                type="button"
                                aria-label={`Change drug ${displayName}`}
                                onClick={() => {
                                  updateMedication(med._key, { drug_id: "", drug_name: "" });
                                  setSelectedDrugDetails((prev) => {
                                    if (!(med._key in prev)) return prev;
                                    const updated = { ...prev };
                                    delete updated[med._key];
                                    return updated;
                                  });
                                  setDrugSearches((prev) => ({ ...prev, [med._key]: "" }));
                                  setDrugMatches((prev) => ({ ...prev, [med._key]: [] }));
                                  setFieldErrors((prev) => ({ ...prev, [`med-${med._key}-drug`]: "" }));
                                  setFocusDrugKey(med._key);
                                }}
                                className="flex-shrink-0 px-3 py-1.5 rounded-md border border-brand-200 bg-brand-50 text-xs font-semibold text-brand-700 hover:bg-brand-100 focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                              >
                                Change
                              </button>
                            </div>
                            {drugChanged && dispensedCount > 0 && (
                              <p className="mt-1.5 text-xs text-amber-700">
                                This prescription has {dispensedCount} {dispensedCount === 1 ? "sale" : "sales"}; changing the drug affects future fills only
                              </p>
                            )}
                          </>
                        ) : (
                        <>
                        <div className="relative">
                          <Search className="absolute left-3 top-2.5 w-4 h-4 text-slate-400 pointer-events-none" />
                          <input
                            id={`rx-med-${med._key}-drug`}
                            ref={(el) => {
                              drugInputRefs.current[med._key] = el;
                            }}
                            value={drugSearches[med._key] || ""}
                            onChange={(e) => {
                              setDrugSearches((prev) => ({ ...prev, [med._key]: e.target.value }));
                            }}
                            placeholder="Search drug by name or SKU"
                            className={`${inputCls} pl-9`}
                            aria-invalid={Boolean(fieldErrors[`med-${med._key}-drug`])}
                          />
                        </div>
                        </>
                        )}
                        {fieldErrors[`med-${med._key}-drug`] && (
                          <p role="alert" className="mt-1 text-xs font-medium text-red-600">{fieldErrors[`med-${med._key}-drug`]}</p>
                        )}
                        {(drugSearching[med._key] || (drugMatches[med._key]?.length ?? 0) > 0) && !med.drug_id && (
                          <div className="absolute z-20 mt-1 w-full rounded-lg border border-slate-200 bg-white shadow-lg overflow-hidden">
                            {drugSearching[med._key] ? (
                              <div className="p-3 text-xs text-slate-400 flex items-center gap-2">
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                Searching drugs...
                              </div>
                            ) : (
                              (drugMatches[med._key] || []).slice(0, 10).map((drug) => (
                                <button
                                  key={drug.id}
                                  type="button"
                                  onClick={() => {
                                    updateMedication(med._key, { drug_id: drug.id, drug_name: drug.name });
                                    setSelectedDrugDetails((prev) => ({
                                      ...prev,
                                      [med._key]: toSelectedDrugDetails(drug),
                                    }));
                                    setDrugSearches((prev) => ({ ...prev, [med._key]: "" }));
                                    setFieldErrors((prev) => ({ ...prev, [`med-${med._key}-drug`]: "" }));
                                  }}
                                  className="w-full text-left px-3 py-2 hover:bg-slate-50 border-b border-slate-100 last:border-0"
                                >
                                  <p className="text-sm font-semibold text-ink">{drug.name}</p>
                                  <p className="text-xs text-slate-400">
                                    {drug.sku ? `SKU: ${drug.sku}` : ""}{drug.generic_name ? ` • ${drug.generic_name}` : ""}
                                  </p>
                                </button>
                              ))
                            )}
                          </div>
                        )}
                      </div>
                      <div>
                        <FieldLabel htmlFor={`rx-med-${med._key}-quantity`}>Quantity *</FieldLabel>
                        <input
                          id={`rx-med-${med._key}-quantity`}
                          type="number"
                          min={1}
                          value={med.quantity}
                          onChange={(e) => updateMedication(med._key, { quantity: Math.max(1, Number(e.target.value) || 1) })}
                          className={inputCls}
                          aria-invalid={Boolean(fieldErrors[`med-${med._key}-quantity`])}
                        />
                        {fieldErrors[`med-${med._key}-quantity`] && (
                          <p role="alert" className="mt-1 text-xs font-medium text-red-600">{fieldErrors[`med-${med._key}-quantity`]}</p>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => removeMedication(med._key)}
                        aria-label={`Remove ${med.drug_name || "medication"}`}
                        className="mt-5 rounded-lg border border-slate-200 bg-white text-slate-400 hover:text-red-600 h-10"
                      >
                        <Trash2 className="w-4 h-4 mx-auto" />
                      </button>
                    </div>
                    <div className="grid grid-cols-3 gap-2">
                      <div>
                        <FieldLabel htmlFor={`rx-med-${med._key}-dosage`}>Dosage *</FieldLabel>
                        <input
                          id={`rx-med-${med._key}-dosage`}
                          value={med.dosage}
                          onChange={(e) => updateMedication(med._key, { dosage: e.target.value })}
                          className={inputCls}
                          placeholder="e.g. 500mg"
                          aria-invalid={Boolean(fieldErrors[`med-${med._key}-dosage`])}
                        />
                        {fieldErrors[`med-${med._key}-dosage`] && (
                          <p role="alert" className="mt-1 text-xs font-medium text-red-600">{fieldErrors[`med-${med._key}-dosage`]}</p>
                        )}
                      </div>
                      <div>
                        <FieldLabel htmlFor={`rx-med-${med._key}-frequency`}>Frequency *</FieldLabel>
                        <input
                          id={`rx-med-${med._key}-frequency`}
                          value={med.frequency}
                          onChange={(e) => updateMedication(med._key, { frequency: e.target.value })}
                          className={inputCls}
                          placeholder="e.g. twice daily"
                          aria-invalid={Boolean(fieldErrors[`med-${med._key}-frequency`])}
                        />
                        {fieldErrors[`med-${med._key}-frequency`] && (
                          <p role="alert" className="mt-1 text-xs font-medium text-red-600">{fieldErrors[`med-${med._key}-frequency`]}</p>
                        )}
                      </div>
                      <div>
                        <FieldLabel htmlFor={`rx-med-${med._key}-duration`}>Duration *</FieldLabel>
                        <input
                          id={`rx-med-${med._key}-duration`}
                          value={med.duration}
                          onChange={(e) => updateMedication(med._key, { duration: e.target.value })}
                          className={inputCls}
                          placeholder="e.g. 7 days"
                          aria-invalid={Boolean(fieldErrors[`med-${med._key}-duration`])}
                        />
                        {fieldErrors[`med-${med._key}-duration`] && (
                          <p role="alert" className="mt-1 text-xs font-medium text-red-600">{fieldErrors[`med-${med._key}-duration`]}</p>
                        )}
                      </div>
                    </div>
                  </div>
                  );
                })}
              </div>

              <div>
                <FieldLabel htmlFor="rx-notes">Notes (optional)</FieldLabel>
                <input id="rx-notes" value={notes} onChange={(e) => setNotes(e.target.value)} className={inputCls} placeholder="Anything the pharmacist should know" />
              </div>

              <div className="p-3 rounded-lg border border-slate-200 bg-slate-50/60 space-y-2">
                <p className="text-[11px] font-bold text-slate-400 uppercase tracking-widest">Refill allowance</p>
                <div className="grid grid-cols-[140px_1fr] gap-3 items-start">
                  <div>
                    <FieldLabel htmlFor="rx-refills">Refills allowed (0–10)</FieldLabel>
                    <input
                      id="rx-refills"
                      type="number"
                      min={refillFloor}
                      max={10}
                      step={1}
                      value={refillsAllowed}
                      onChange={(e) => setRefillsAllowed(e.target.value)}
                      className={inputCls}
                      aria-invalid={Boolean(fieldErrors.refills)}
                    />
                  </div>
                  <div className="pt-5 text-xs text-slate-600 space-y-1">
                    <p>0 = initial fill only. A refill is an additional supply after the first fill.</p>
                    <p className="font-semibold text-slate-700">
                      {describeRefillAllowance(Number.isFinite(refillPreview) ? refillPreview : 0)}
                    </p>
                  </div>
                </div>
                {refillFloor > 0 && (
                  <p className="text-xs text-slate-500">
                    At least {refillFloor} refill{refillFloor === 1 ? "" : "s"} already used; allowance cannot go below that.
                  </p>
                )}
                {fieldErrors.refills && (
                  <p role="alert" className="text-xs font-medium text-red-600">{fieldErrors.refills}</p>
                )}
              </div>

              {editingId && editBaseline && (editBaseline.dispensed_count ?? 0) > 0 && (
                <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-800 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5" />
                  <span>
                    {editBaseline.dispensed_count} sale(s) already dispensed. Changing medications or refill allowance affects future fills.
                  </span>
                </div>
              )}

              {createError && (
                <div className="p-3 rounded-lg bg-red-50 border border-red-100 text-sm text-red-700 flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4" />
                  {createError}
                </div>
              )}
            </div>

            <div className="px-5 py-4 border-t border-slate-100 flex justify-end gap-2">
              <button
                onClick={() => {
                  setCreateOpen(false);
                  resetCreateForm();
                }}
                className="px-4 py-2 rounded-lg border border-slate-200 text-sm font-semibold text-slate-600 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                onClick={() => void savePrescription()}
                disabled={creating}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-brand-600 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-60"
              >
                {creating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
                {editingId ? "Update Prescription" : "Save Prescription"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
