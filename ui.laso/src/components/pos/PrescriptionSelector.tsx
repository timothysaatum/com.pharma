import { useCallback, useEffect, useMemo, useState } from "react";
import { FieldLabel } from "@/components/ui";
import { AlertCircle, CheckCircle2, FilePlus2, FileText, Loader2, Plus, RefreshCw, X } from "lucide-react";
import { parseApiError } from "@/api/client";
import { prescriptionsApi, type PrescriptionSearchItem } from "@/api/prescriptions";
import { localRead } from "@/lib/localRead";
import { useAppEvent } from "@/lib/events";
import {
    describeRefillAllowance,
    formatRefillSummary,
    validateRefillsAllowed,
} from "@/lib/prescriptionRefills";
import { previewNextPrescriptionNumber } from "@/lib/prescriptionNumber";
import { createPrescriptionOfflineFirst } from "@/lib/prescriptionCreation";
import { useAuthStore } from "@/stores/authStore";
import type { CartItem } from "@/hooks/useCart";
import type { Prescription, PrescriptionMedication } from "@/types";

interface PrescriptionSelectorProps {
    customerId: string | null;
    rxItems: CartItem[];
    prescriptionId: string | null;
    error?: string;
    onSetPrescriptionId: (id: string | null) => void;
    onSetPrescriptionVerified: (drugId: string, verified: boolean) => void;
}

const inputCls =
    "w-full h-10 px-3 rounded-lg border border-slate-200 text-sm text-ink bg-white " +
    "focus:outline-none focus:ring-2 focus:ring-brand-500/20 focus:border-brand-500 transition-colors";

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

function itemToMedication(item: CartItem): PrescriptionMedication {
    return {
        drug_id: item.drug.id,
        drug_name: item.drug.name,
        dosage: item.drug.strength || "As prescribed",
        frequency: "As directed",
        duration: "As directed",
        quantity: item.quantity,
    };
}

function toSearchItem(rx: Prescription): PrescriptionSearchItem {
    const expiry = new Date(rx.expiry_date);
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    return {
        id: rx.id,
        branch_id: rx.branch_id,
        prescription_number: rx.prescription_number,
        prescriber_name: rx.prescriber_name,
        medications_count: rx.medications.length,
        issue_date: rx.issue_date,
        expiry_date: rx.expiry_date,
        is_expired: !Number.isNaN(expiry.getTime()) && expiry < todayStart,
        status: rx.status,
        refills_remaining: rx.refills_remaining,
        refills_allowed: rx.refills_allowed,
    };
}

export function PrescriptionSelector({
    customerId,
    rxItems,
    prescriptionId,
    error,
    onSetPrescriptionId,
    onSetPrescriptionVerified,
}: PrescriptionSelectorProps) {
    const { user, activeBranchId } = useAuthStore();
    const [prescriptions, setPrescriptions] = useState<PrescriptionSearchItem[]>([]);
    const [loading, setLoading] = useState(false);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [creating, setCreating] = useState(false);
    const [showCreate, setShowCreate] = useState(false);
    const [formError, setFormError] = useState<string | null>(null);
    const [fieldErrors, setFieldErrors] = useState<FormErrors>({});
    const [prescriptionNumber, setPrescriptionNumber] = useState("");
    const [prescriberName, setPrescriberName] = useState("");
    const [prescriberLicense, setPrescriberLicense] = useState("");
    const [prescriberPhone, setPrescriberPhone] = useState("");
  // The prescriber's own place of work (P2). Reuses the existing
  // `prescriber_address` column, which both forms previously hardcoded to null.
  const [prescriberFacility, setPrescriberFacility] = useState("");
    const [issueDate, setIssueDate] = useState(today);
    const [expiryDate, setExpiryDate] = useState(() => addDays(30));
    const [refillsAllowed, setRefillsAllowed] = useState("0");
    const [notes, setNotes] = useState("");
    const [showAdditionalPrescriber, setShowAdditionalPrescriber] = useState(false);
    const [medications, setMedications] = useState<PrescriptionMedication[]>(() => rxItems.map(itemToMedication));

    useEffect(() => {
        setMedications((current) => {
            const byDrugId = new Map(current.map((med) => [med.drug_id, med]));
            return rxItems.map((item) => ({
                ...itemToMedication(item),
                ...byDrugId.get(item.drug.id),
                quantity: byDrugId.get(item.drug.id)?.quantity ?? item.quantity,
            }));
        });
    }, [rxItems]);

    useEffect(() => {
        if (!showCreate || !activeBranchId) return;
        let cancelled = false;
        void previewNextPrescriptionNumber(activeBranchId)
            .then((number) => {
                if (!cancelled) setPrescriptionNumber(number);
            })
            .catch(() => {});
        return () => {
            cancelled = true;
        };
    }, [showCreate, activeBranchId]);

    const selected = useMemo(
        () => prescriptions.find((rx) => rx.id === prescriptionId) ?? null,
        [prescriptions, prescriptionId]
    );

    const markVerified = useCallback(() => {
        rxItems.forEach((item) => onSetPrescriptionVerified(item.drug.id, true));
    }, [rxItems, onSetPrescriptionVerified]);

    const load = async (signal?: AbortSignal) => {
        if (!customerId) {
            setPrescriptions([]);
            return;
        }
        setLoading(true);
        setLoadError(null);
        try {
            const result = await prescriptionsApi.listForCustomer(
                customerId,
                { page: 1, size: 10, status_filter: "active", include_expired: false },
                signal
            );
            // The server search endpoint returns the lightweight
            // PrescriptionSearchItem (medications_count only, not the
            // medications array), by design — it's a quick-selection list,
            // not a detail view. It can't be filtered by drug match
            // client-side; the sale itself is still validated server-side
            // against the chosen prescription's actual medications. Items
            // are already in the right shape here — no re-mapping needed.
            setPrescriptions(result.items ?? []);
        } catch (err) {
            if (err instanceof Error && err.name === "AbortError") return;
            try {
                const fallback = await localRead.searchPrescriptions(
                    { customer_id: customerId, status_filter: "active", include_expired: false, branch_id: activeBranchId ?? undefined },
                    1,
                    100
                );
                const fetched = fallback.items ?? [];
                const rxDrugIds = rxItems.map((item) => item.drug.id);
                const filtered = fetched.filter((rx: any) =>
                    rx.medications?.some((med: any) => rxDrugIds.includes(med.drug_id))
                );
                setPrescriptions(filtered.map(toSearchItem));
                setLoadError(null);
            } catch {
                setLoadError(parseApiError(err));
                setPrescriptions([]);
            }
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        const ctrl = new AbortController();
        void load(ctrl.signal);
        return () => ctrl.abort();
    }, [customerId]);

    useAppEvent("prescriptions:changed", () => {
        void load();
    });

    const selectPrescription = useCallback((id: string) => {
        onSetPrescriptionId(id);
        markVerified();
        setShowCreate(false);
    }, [onSetPrescriptionId, markVerified]);

    const updateMedication = (drugId: string, patch: Partial<PrescriptionMedication>) => {
        setMedications((prev) => prev.map((med) => med.drug_id === drugId ? { ...med, ...patch } : med));
    };

    const validateForm = (): FormErrors => {
        const errors: FormErrors = {};
        if (!prescriptionNumber.trim()) errors.number = "Prescription number is required.";
        if (!prescriberName.trim()) errors.prescriber = "Prescriber name is required.";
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
        const refillError = validateRefillsAllowed(refillsAllowed);
        if (refillError) errors.refills = refillError;
        medications.forEach((med) => {
            const prefix = `pos-med-${med.drug_id}`;
            if (!med.dosage.trim()) errors[`${prefix}-dosage`] = "Dosage is required.";
            if (!med.frequency.trim()) errors[`${prefix}-frequency`] = "Frequency is required.";
            if (!med.duration.trim()) errors[`${prefix}-duration`] = "Duration is required.";
            if (!Number.isFinite(med.quantity) || med.quantity <= 0) {
                errors[`${prefix}-quantity`] = "Quantity must be greater than 0.";
            }
        });
        return errors;
    };

    const createPrescription = async () => {
        if (!customerId) return;
        setFormError(null);
        setFieldErrors({});
        const errors = validateForm();
        if (Object.keys(errors).length > 0) {
            setFieldErrors(errors);
            return;
        }

        setCreating(true);
        try {
            const allowed = Number(refillsAllowed);
            const saved = await createPrescriptionOfflineFirst(
                {
                    id: crypto.randomUUID(),
                    organizationId: user?.organization_id ?? "",
                    branchId: activeBranchId ?? "",
                    customerId,
                    prescriberName: prescriberName.trim(),
                    prescriberLicense: prescriberLicense.trim() || null,
                    prescriberPhone: prescriberPhone.trim() || null,
                    prescriberAddress: prescriberFacility.trim() || null,
                    issueDate,
                    expiryDate,
                    medications: medications.map((med) => ({
                        drug_id: med.drug_id,
                        drug_name: med.drug_name,
                        dosage: med.dosage,
                        frequency: med.frequency,
                        duration: med.duration,
                        quantity: med.quantity,
                    })),
                    refillsAllowed: allowed,
                    notes: notes.trim() || null,
                    previewNumber: prescriptionNumber,
                },
                {
                    forceOffline: typeof navigator !== "undefined" && navigator.onLine === false,
                },
            );
            const savedSearchItem = toSearchItem(saved);
            setPrescriptions((prev) => [savedSearchItem, ...prev.filter((rx) => rx.id !== saved.id)]);
            selectPrescription(saved.id);
            setPrescriptionNumber("");
            setPrescriberName("");
            setPrescriberLicense("");
            setPrescriberPhone("");
            setPrescriberFacility("");
            setNotes("");
            setRefillsAllowed("0");
            setShowAdditionalPrescriber(false);
            setShowCreate(false);
        } catch (err) {
            setFormError(parseApiError(err));
        } finally {
            setCreating(false);
        }
    };

    if (!customerId) {
        return (
            <div className="flex items-start gap-2 p-2.5 rounded-lg bg-amber-50 border border-amber-100">
                <AlertCircle className="w-3.5 h-3.5 text-amber-600 flex-shrink-0 mt-0.5" />
                <p className="text-xs text-amber-700">
                    Select a <strong>registered customer</strong> before linking a prescription.
                </p>
            </div>
        );
    }

    return (
        <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
                <p className="text-xs text-slate-500">
                    {selected ? `Selected ${selected.prescription_number}` : "Choose an active prescription for this customer."}
                </p>
                <button
                    type="button"
                    onClick={() => void load()}
                    className="p-1.5 rounded-lg text-slate-400 hover:text-ink hover:bg-slate-100"
                    title="Refresh prescriptions"
                >
                    <RefreshCw className="w-3.5 h-3.5" />
                </button>
            </div>

            {loading ? (
                <div className="flex items-center gap-2 p-3 rounded-lg border border-slate-200 text-xs text-slate-500">
                    <Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading prescriptions...
                </div>
            ) : loadError ? (
                <div className="p-3 rounded-lg border border-red-100 bg-red-50 text-xs text-red-600">{loadError}</div>
            ) : prescriptions.length > 0 ? (
                <div className="space-y-1.5">
                    {prescriptions.map((rx) => {
                        const isSelected = rx.id === prescriptionId;
                        return (
                            <button
                                key={rx.id}
                                type="button"
                                onClick={() => selectPrescription(rx.id)}
                                className={`w-full flex items-start gap-2.5 p-3 rounded-lg border text-left transition-colors ${
                                    isSelected
                                        ? "border-brand-200 bg-brand-50"
                                        : "border-slate-200 bg-white hover:bg-slate-50"
                                }`}
                            >
                                {isSelected ? (
                                    <CheckCircle2 className="w-4 h-4 text-brand-600 mt-0.5" />
                                ) : (
                                    <FileText className="w-4 h-4 text-slate-400 mt-0.5" />
                                )}
                                <div className="min-w-0 flex-1">
                                    <p className="text-sm font-semibold text-ink truncate">{rx.prescription_number}</p>
                                    <p className="text-xs text-slate-500 truncate">
                                        {rx.prescriber_name} · {rx.medications_count} med{rx.medications_count === 1 ? "" : "s"} · {formatRefillSummary(rx.refills_remaining, rx.refills_allowed)}
                                    </p>
                                    <p className="text-[10px] text-slate-400">Expires {new Date(rx.expiry_date).toLocaleDateString()}</p>
                                </div>
                            </button>
                        );
                    })}
                </div>
            ) : (
                <div className="p-3 rounded-lg border border-slate-200 bg-slate-50 text-xs text-slate-500">
                    No active prescription found for this customer.
                </div>
            )}

            {prescriptionId && (
                <button
                    type="button"
                    onClick={() => {
                        onSetPrescriptionId(null);
                        rxItems.forEach((item) => onSetPrescriptionVerified(item.drug.id, false));
                    }}
                    className="inline-flex items-center gap-1 text-xs font-semibold text-slate-500 hover:text-red-600"
                >
                    <X className="w-3 h-3" /> Clear selected prescription
                </button>
            )}

            <button
                type="button"
                onClick={() => setShowCreate((v) => !v)}
                className="inline-flex items-center gap-1.5 text-xs font-semibold text-brand-700 hover:text-brand-800"
            >
                {showCreate ? <X className="w-3.5 h-3.5" /> : <FilePlus2 className="w-3.5 h-3.5" />}
                {showCreate ? "Cancel new prescription" : "Record new prescription"}
            </button>

            {showCreate && (
                <div className="space-y-3 p-3 rounded-xl border border-brand-100 bg-brand-50/40">
                    <div className="grid grid-cols-2 gap-2">
                        <div>
                            <FieldLabel htmlFor="pos-rx-number">Prescription number *</FieldLabel>
                            <input
                                id="pos-rx-number"
                                value={prescriptionNumber}
                                readOnly
                                aria-readonly="true"
                                aria-describedby="pos-rx-number-help"
                                className={`${inputCls} bg-slate-50 font-mono text-slate-600`}
                                placeholder="Generating..."
                            />
                            <p id="pos-rx-number-help" className="mt-1 text-[10px] text-slate-500">
                                Generated automatically when saved and cannot be changed.
                            </p>
                            {fieldErrors.number && (
                                <p role="alert" className="mt-1 text-xs font-medium text-red-600">{fieldErrors.number}</p>
                            )}
                        </div>
                        <div>
                            <div className="flex items-center justify-between gap-2">
                                <FieldLabel htmlFor="pos-rx-prescriber">Prescriber name *</FieldLabel>
                                {user?.full_name && (
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setPrescriberName(user.full_name ?? "");
                                            setFieldErrors((prev) => ({ ...prev, prescriber: "" }));
                                        }}
                                        className="text-[10px] font-semibold text-brand-700 hover:text-brand-800"
                                    >
                                        Use my name
                                    </button>
                                )}
                            </div>
                            <input
                                id="pos-rx-prescriber"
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

                    <div className="rounded-lg border border-slate-200 bg-white">
                        <button
                            type="button"
                            aria-expanded={showAdditionalPrescriber}
                            onClick={() => setShowAdditionalPrescriber((value) => !value)}
                            className="w-full px-2.5 py-2 flex items-center justify-between text-left text-xs font-semibold text-slate-700"
                        >
                            <span>Additional prescriber details</span>
                            <span className="font-normal text-slate-500">{showAdditionalPrescriber ? "Hide" : "Show"}</span>
                        </button>
                        {showAdditionalPrescriber && (
                            <div className="px-2.5 pb-2.5 grid grid-cols-2 gap-2">
                                <div>
                                    <FieldLabel htmlFor="pos-rx-license">License # (optional)</FieldLabel>
                                    <input id="pos-rx-license" value={prescriberLicense} onChange={(e) => setPrescriberLicense(e.target.value)} className={inputCls} placeholder="e.g. MED-12345" />
                                </div>
                                <div>
                                    <FieldLabel htmlFor="pos-rx-phone">Phone (optional)</FieldLabel>
                                    <input id="pos-rx-phone" value={prescriberPhone} onChange={(e) => setPrescriberPhone(e.target.value)} className={inputCls} placeholder="e.g. 024 555 1234" />
                                </div>
                                <div className="col-span-2">
                                    <FieldLabel htmlFor="pos-rx-facility">Prescriber&apos;s facility (optional)</FieldLabel>
                                    <input
                                        id="pos-rx-facility"
                                        value={prescriberFacility}
                                        onChange={(e) => setPrescriberFacility(e.target.value)}
                                        className={inputCls}
                                        placeholder="Hospital or clinic, e.g. Korle Bu Teaching Hospital"
                                    />
                                </div>
                            </div>
                        )}
                    </div>

                    <div className="grid grid-cols-2 gap-2">
                        <div>
                            <FieldLabel htmlFor="pos-rx-issue">Issue date *</FieldLabel>
                            <input id="pos-rx-issue" type="date" value={issueDate} onChange={(e) => setIssueDate(e.target.value)} className={inputCls} aria-invalid={Boolean(fieldErrors.issueDate)} />
                            {fieldErrors.issueDate && (
                                <p role="alert" className="mt-1 text-xs font-medium text-red-600">{fieldErrors.issueDate}</p>
                            )}
                        </div>
                        <div>
                            <FieldLabel htmlFor="pos-rx-expiry">Expiry date *</FieldLabel>
                            <input id="pos-rx-expiry" type="date" value={expiryDate} onChange={(e) => setExpiryDate(e.target.value)} className={inputCls} aria-invalid={Boolean(fieldErrors.expiryDate)} />
                            <div className="mt-1 flex flex-wrap gap-1">
                                {EXPIRY_PRESETS.map((days) => (
                                    <button
                                        key={days}
                                        type="button"
                                        onClick={() => {
                                            setExpiryDate(addDaysTo(issueDate, days));
                                            setFieldErrors((prev) => ({ ...prev, expiryDate: "" }));
                                        }}
                                        className="px-1.5 py-0.5 rounded border border-slate-200 bg-white text-[10px] font-semibold text-slate-600 hover:border-brand-300 hover:text-brand-700"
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
                        {medications.map((med) => {
                            const prefix = `pos-med-${med.drug_id}`;
                            return (
                                <div key={med.drug_id} className="p-2 rounded-lg bg-white border border-slate-200 space-y-2">
                                    <p className="text-xs font-bold text-ink truncate">Drug: {med.drug_name}</p>
                                    <div className="grid grid-cols-[90px_1fr] gap-2">
                                        <div>
                                            <FieldLabel htmlFor={`${prefix}-quantity`}>Quantity *</FieldLabel>
                                            <input
                                                id={`${prefix}-quantity`}
                                                type="number"
                                                min={1}
                                                value={med.quantity}
                                                onChange={(e) => updateMedication(med.drug_id, { quantity: Math.max(1, Number(e.target.value) || 1) })}
                                                className="w-full h-8 px-2 rounded border border-slate-200 text-xs"
                                                aria-label={`Quantity prescribed for ${med.drug_name}`}
                                            />
                                            {fieldErrors[`${prefix}-quantity`] && (
                                                <p role="alert" className="mt-0.5 text-[10px] text-red-600">{fieldErrors[`${prefix}-quantity`]}</p>
                                            )}
                                        </div>
                                        <div>
                                            <FieldLabel htmlFor={`${prefix}-dosage`}>Dosage *</FieldLabel>
                                            <input
                                                id={`${prefix}-dosage`}
                                                value={med.dosage}
                                                onChange={(e) => updateMedication(med.drug_id, { dosage: e.target.value })}
                                                className="w-full h-8 px-2 rounded border border-slate-200 text-xs"
                                                placeholder="e.g. 500mg"
                                            />
                                            {fieldErrors[`${prefix}-dosage`] && (
                                                <p role="alert" className="mt-0.5 text-[10px] text-red-600">{fieldErrors[`${prefix}-dosage`]}</p>
                                            )}
                                        </div>
                                    </div>
                                    <div className="grid grid-cols-2 gap-1.5">
                                        <div>
                                            <FieldLabel htmlFor={`${prefix}-frequency`}>Frequency *</FieldLabel>
                                            <input
                                                id={`${prefix}-frequency`}
                                                value={med.frequency}
                                                onChange={(e) => updateMedication(med.drug_id, { frequency: e.target.value })}
                                                className="w-full h-8 px-2 rounded border border-slate-200 text-xs"
                                                placeholder="e.g. twice daily"
                                            />
                                            {fieldErrors[`${prefix}-frequency`] && (
                                                <p role="alert" className="mt-0.5 text-[10px] text-red-600">{fieldErrors[`${prefix}-frequency`]}</p>
                                            )}
                                        </div>
                                        <div>
                                            <FieldLabel htmlFor={`${prefix}-duration`}>Duration *</FieldLabel>
                                            <input
                                                id={`${prefix}-duration`}
                                                value={med.duration}
                                                onChange={(e) => updateMedication(med.drug_id, { duration: e.target.value })}
                                                className="w-full h-8 px-2 rounded border border-slate-200 text-xs"
                                                placeholder="e.g. 7 days"
                                            />
                                            {fieldErrors[`${prefix}-duration`] && (
                                                <p role="alert" className="mt-0.5 text-[10px] text-red-600">{fieldErrors[`${prefix}-duration`]}</p>
                                            )}
                                        </div>
                                    </div>
                                </div>
                            );
                        })}
                    </div>

                    <div>
                        <FieldLabel htmlFor="pos-rx-notes">Notes (optional)</FieldLabel>
                        <input id="pos-rx-notes" value={notes} onChange={(e) => setNotes(e.target.value)} className={inputCls} placeholder="Anything the pharmacist should know" />
                    </div>

                    <div className="p-2.5 rounded-lg border border-slate-200 bg-white space-y-1.5">
                        <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">Refill allowance</p>
                        <div className="grid grid-cols-[110px_1fr] gap-2 items-start">
                            <div>
                                <FieldLabel htmlFor="pos-rx-refills">Refills allowed (0–10)</FieldLabel>
                                <input
                                    id="pos-rx-refills"
                                    type="number"
                                    min={0}
                                    max={10}
                                    step={1}
                                    value={refillsAllowed}
                                    onChange={(e) => setRefillsAllowed(e.target.value)}
                                    className={inputCls}
                                    aria-invalid={Boolean(fieldErrors.refills)}
                                />
                            </div>
                            <div className="pt-4 text-[10px] text-slate-600 space-y-0.5">
                                <p>0 = initial fill only. A refill is an additional supply after the first fill.</p>
                                <p className="font-semibold text-slate-700">
                                    {describeRefillAllowance(Number.isFinite(Number.parseInt(refillsAllowed, 10)) ? Number.parseInt(refillsAllowed, 10) : 0)}
                                </p>
                            </div>
                        </div>
                        {fieldErrors.refills && (
                            <p role="alert" className="text-xs font-medium text-red-600">{fieldErrors.refills}</p>
                        )}
                    </div>

                    {formError && (
                        <p className="text-xs text-red-600 flex items-center gap-1">
                            <AlertCircle className="w-3 h-3" />{formError}
                        </p>
                    )}

                    <button
                        type="button"
                        onClick={() => void createPrescription()}
                        disabled={creating}
                        className="w-full h-10 rounded-lg bg-brand-600 text-white text-sm font-semibold hover:bg-brand-700 disabled:opacity-60 flex items-center justify-center gap-2"
                    >
                        {creating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
                        Save and Link Prescription
                    </button>
                </div>
            )}

            <p className="text-[10px] text-slate-400">
                Prescription must be active, unexpired, and have refills remaining. The server validates it again at checkout.
            </p>
            {error && (
                <p className="text-xs text-red-500 flex items-center gap-1">
                    <AlertCircle className="w-3 h-3" />{error}
                </p>
            )}
        </div>
    );
}
