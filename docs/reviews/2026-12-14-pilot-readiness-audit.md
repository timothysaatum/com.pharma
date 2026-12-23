# Laso Pilot Readiness Audit

Date: 2026-12-14
Environment: synthetic `Laso Pilot Pharmacy`, disposable PostgreSQL, backend on `127.0.0.1:8001`, Vite on `127.0.0.1:1420`.
No application code was modified. No production or real pharmacy data was used.

## Verdict

**NO-GO for pilot.** Two P0 blockers can corrupt inventory and prevent legitimate prescriptions from being dispensed. Two additional P1 defects consume or restore prescription refills incorrectly.

Use of the system for core pilot workflows is not safe until P0 and P1 findings are fixed and regression-tested.

## Findings

### P0-1: A prescription with zero refills can never be dispensed

Evidence:

- Created `RX-PILOT-ZERO-01` with `refills_allowed: 0`; creation returned 201. Current state is `status: active`, `refills_remaining: 0`.
- Sale `POST /api/v1/sales/` for that prescription returned 400: `"No refills remaining on this prescription."`
- This blocks the initial fill. A normal one-fill-only prescription is unusable.

Root cause:

- `backend.laso/app/services/sales/sales_service.py:510` rejects any prescription with `refills_remaining <= 0` before determining whether this is the initial dispense or a refill.
- The same sale path decrements `refills_remaining` at `sales_service.py:1152` even for the initial dispense.

Impact:

- Pharmacists cannot dispense a large class of legitimate prescriptions, including first fills with zero refills.

Required fix:

- Separate initial dispense from refill logic.
- Allow the first completed dispense when the prescription has no prior completed sale, regardless of `refills_allowed`.
- Require remaining refills only for subsequent dispenses.
- Keep `refills_remaining`, `status`, and `dispensed_count` consistent under both paths.

Regression tests:

- `refills_allowed=0`: initial dispense succeeds; second dispense rejected.
- `refills_allowed=1`: initial dispense succeeds and leaves exactly one refill; first refill succeeds; second refill rejected.
- `refills_allowed=2`: two refills remain after initial fill.
- Concurrency test proving two simultaneous refills cannot overdraw the counter.

### P0-2: Direct batch receipt creates a duplicate `branch_inventory` row

Evidence:

- Four direct batch creations produced duplicate `branch_inventory` rows for the same `(branch_id, drug_id)`.
- A sale decremented only one duplicate row. One row showed `98`, the other `100`, while the batch quantity was `98`.
- `GET /api/v1/inventory/branch/{branch_id}` returned `quantity: 96` and `sellable_quantity: 0`.
- Cleanup restored one row per pair. Final invariants: 0 duplicate pairs and 0 branch-inventory versus valid batch-remaining mismatches.

Root cause:

- `backend.laso/app/services/inventory/inventory_service.py:1291` adds a new `BranchInventory` but does not flush it.
- `_recalculate_inventory_quantity` at `inventory_service.py:2103` queries for the aggregate and cannot see the pending row.
- It creates a second row at `inventory_service.py:2154`.
- `ui.laso/src/components/inventory/AddBatchForm.tsx:209` uses `inventoryApi.createBatch`, so the direct UI stock-receipt path reaches the defect.
- The tested purchase-order receiving path did not duplicate stock.

Impact:

- Stock can diverge immediately after the first direct receipt of a new branch-drug pair.
- Sales, refunds, and reconciliation can operate on different duplicate rows.
- Inventory counts shown to staff can be wrong even when the total batch sum looks plausible.

Required fix:

- Flush the new `BranchInventory` before recalculation, or make the recalculation merge the pending row.
- Add a database uniqueness guarantee on `(branch_id, drug_id)`.
- Add a migration that deduplicates existing rows before adding the constraint.
- Do not rely only on a global `autoflush=True` change; add targeted regression coverage.

Regression tests:

- Direct API batch creation for a new `(branch, drug)` produces exactly one aggregate row.
- A second batch for the same pair still produces exactly one aggregate row and the correct sum.
- Concurrent batch receipts leave one row.
- UI `AddBatchForm` end-to-end test verifies one row and the expected quantity.
- Sale after direct receipt decrements the same aggregate row.

### P1-1: Initial fill consumes one allowed refill

Evidence:

- `RX-PILOT-TWO-01` with `refills_allowed: 2` had `refills_remaining: 1` after the initial sale.
- Its first refill took it to `0` with `status: filled`.
- A one-refill prescription would become `0` immediately after the initial fill and be unable to use its allowed refill.

Root cause:

- Same unconditional decrement at `sales_service.py:1152`.

Impact:

- Patients receive one fewer refill than prescribed.
- Refill authorization and compliance reporting are wrong.

Required fix:

- Do not decrement the refill counter on the initial fill, or redefine the counter explicitly as remaining total dispenses and migrate every caller to that meaning.

### P1-2: Any partial refund restores a full refill and reactivates the prescription

Evidence:

- Sale `MAIN-20261214-0002` (`bf4f8e41-a3d6-4051-99b8-80e2c66f610f`) was partially refunded for 1 of 3 units (`2.50` of `7.50`).
- The sale remains `partially_refunded` with `payment_status: partial`.
- Prescription `RX-PILOT-0001` is now `status: active`, `refills_allowed: 1`, `refills_remaining: 1`.
- The original dispense had reduced `refills_remaining` to `0`.

Root cause:

- `sales_service.py:1688-1689` increments `refills_remaining` whenever it is below `refills_allowed`, without checking whether the refund was full, whether the refund cancels a complete dispense, or whether the sale remains partially refunded.

Impact:

- A partial refund can grant a whole new refill.
- A partially refunded prescription becomes active again while part of the dispense remains with the patient.
- Regulatory and medication-safety exposure.

Required fix:

- Restore a refill only when the refund fully reverses the dispense that consumed it.
- Keep a partially refunded prescription `filled`; do not reactivate it.
- Define behavior for full refunds and multiple partial refunds against the same sale.
- Recompute or validate prescription state atomically with the sale refund.

Regression tests:

- Partial refund of one unit does not change `refills_remaining` or reactivate.
- Full refund of a refill restores exactly one refill.
- Full refund of an initial fill restores the initial-fill state without creating an extra refill.
- Multiple partial refunds cannot accumulate refills.
- Concurrent refunds cannot double-restore.

### P2-1: Idempotent sale replay returns 409 when the client omits the default contract

Evidence:

- First sale omitted `price_contract_id`; server resolved and stored the default contract.
- Replaying the same sale ID and same payload without `price_contract_id` returned 409 `"Checkout identity was reused with a different sale payload."`
- Replaying with the explicit default contract ID created/returned the same sale with 201.

Root cause:

- `sales_service.py:311` compares the persisted resolved `sale.price_contract_id` with the raw request value.
- An omitted request field becomes `None`, so the resolved default is treated as a different payload.

Impact:

- Lower than the P0/P1 findings because the normal UI sends an explicit contract.
- Any retry path that omits the default contract can turn a safe replay into a duplicate-charge conflict.

Required fix:

- Normalize the contract identity before comparison, or compare the resolved contract identity used on creation.
- Accept omission and explicit default as equivalent when they resolve to the same contract.

### P2-2: Contract availability endpoint does not enforce branch assignment

Evidence:

- `GET /api/v1/contracts/available/{branch_id}` returned 200 for a cashier assigned to `MAIN` when queried for unassigned `EAST`.
- Other branch-scoped endpoints tested returned 403 for unassigned branches.
- The fixture had only an all-branch default contract, so no branch-specific contract was exposed in this test.

Root cause:

- `backend.laso/app/api/v1/endpoints/price_contract_endpoints.py:576` lacks the `_ensure_branch_access` check used by branch inventory paths.
- The service filters by the requested branch but does not authorize the caller for that branch.

Impact:

- Contract metadata for another branch can be enumerated.
- Branch-specific contract names, rules, and eligibility could leak once such contracts exist.
- Sale authorization itself held, so this is metadata/visibility exposure, not a sale-scope bypass.

Required fix:

- Enforce branch assignment in the endpoint or service before querying contracts.
- Add role/branch authorization tests, including branch-specific contracts.

### P2-3: Prescription detail always reports `dispensed_count: 0`

Evidence:

- Prescription list with `status_filter=filled` returned `dispensed_count: 1` for `RX-PILOT-TWO-01`.
- `GET /api/v1/prescriptions/{id}` returned `dispensed_count: 0` for the same prescription after a completed sale.
- The real prescription page smoke loaded successfully but the detail value is wrong.

Root cause:

- `backend.laso/app/api/v1/endpoints/prescription_endpoints.py:752` builds the detail response without calling `_dispensed_counts`.
- The list path at line 595 does call it.

Impact:

- Staff can see conflicting dispense history between list and detail.
- Any UI or report using detail sees no dispenses.

Required fix:

- Populate `dispensed_count` in the detail response, or remove it from the detail schema if it is intentionally list-only.
- Add a test asserting list/detail consistency after sale and refund.

### P3-1: `sellable_quantity` is always 0 in branch inventory responses

Evidence:

- `GET /api/v1/inventory/branch/{branch_id}` returned `quantity: 96`, `reserved_quantity: 0`, `sellable_quantity: 0`.
- The inventory UI reads `available_quantity`, which is computed correctly and displayed 96.
- The reconciliation service computes sellable quantities separately and reported 4 drugs balanced with 0 drift.

Root cause:

- `backend.laso/app/schemas/inventory_schemas.py:47` defaults `sellable_quantity` to 0.
- `InventoryService.get_branch_inventory_paginated` does not populate it.

Impact:

- API consumers can read a false zero-sellable value.
- The current tested UI avoids the field, lowering immediate impact.

Required fix:

- Compute sellable quantity as quantity minus active reservations/leases.
- Make the schema field required or remove it from responses that cannot populate it.
- Add positive, reserved, and fully reserved cases.

### P3-2: `/reports` lacks a manager route guard

Evidence:

- `ui.laso/src/App.tsx:348` renders `/reports` without `RequireManager`.
- Report API calls still returned 403 for cashiers, so server-side authorization held.
- Only the route-level UI guard is missing.

Impact:

- Unauthorized users may see a broken or empty reports page instead of being redirected.
- No report data was exposed in the tested API.

Required fix:

- Wrap the route with `RequireManager` or remove it from the authenticated navigation for unauthorized roles.
- Add a route-level test.

## Verified Working

- Backend unit tests: 267 passed.
- Backend integration tests: 242 passed.
- Frontend test suite: passed.
- Frontend sale-projection eval: 1/1 passed.
- Frontend TypeScript check: clean.
- Custom online POS Playwright: passed. Sale `MAIN-20261214-0006` completed and stock decremented `98 -> 97`.
- Custom offline POS Playwright: passed. Offline sale persisted, reconnected, synced, outbox drained, server stock `97 -> 96`.
- Real cashier login page: `pilot_cashier` / `PilotStaff!456` reached `/pos`, branch `Pilot Main`.
- Real cashier `/sales`: showed `MAIN-20261214-0002`.
- Real cashier `/prescriptions`: showed `RX-PILOT-ZERO-01`.
- Manager inventory page with authenticated state: `Pilot Paracetamol 500mg`, quantity `96`, `In Stock`, `₵240.00`.
- Onboarding and staff flows: organization, branches, users, forced password change, old-password rejection, lockout/unlock.
- Authorization: cashier denied user management, drug creation, reports, audit logs, unassigned branch inventory, cross-organization access, registration escalation, and unassigned-branch sales.
- Prescription sale as cashier returned 403 `"Only pharmacists and above may process prescription sales."`
- Refund authorization: cashier refund 403; manager refund 200; mismatched amount correctly returned 400; valid partial refund created `REF-MAIN-20261214-0002-1a96a5b8` and restored stock.
- Purchase-order workflow: create, submit, approve, receive, inventory update; no duplicate through the PO path.
- Reports and exports: manager report endpoints and sales/inventory Excel exports returned 200 with correct content types. Reconciliation reported 4 drugs balanced and 0 drift. Sync health reported 6 synced, 1 pending refund projection, 0 stale, 0 integrity issues.
- Backup/restore: `pg_dump -Fc` produced a 295 KB dump; restore into `laso_pilot_audit_restore` matched all 37 table row counts and logical checksums.
- Worktree: no application code changed by this audit. Existing uncommitted security-hardening work remains untouched.

## Open Coverage Gaps

- Official in-repo POS Playwright suite is 1/3 and remains blocked by stale fixtures and missing local inventory seeding. It was not counted as product failure. The custom pilot specs covered equivalent online and offline flows.
- Manager/pharmacist real-login UI was not separately exercised; manager inventory used authenticated state injection because of the branch selector complexity. API and route authorization were covered.
- Cross-branch contract leak was proven only with the all-branch default contract. No branch-specific contract fixture was seeded.
- Refunded sale `MAIN-20261214-0002` remains `sync_status: pending`; sync health reported no stale records and no integrity issues. Eventual projection completion was not waited out.
- Prescription list default status remains `active`, so `filled` prescriptions are hidden unless filtered. This may be intentional behavior; it was not classified as a defect.

## Evidence

- `/tmp/laso-pilot-audit/final-report.md`
- `/tmp/laso-pilot-audit/backend-unit.log`
- `/tmp/laso-pilot-audit/backend-integration.log`
- `/tmp/laso-pilot-audit/e2e-pos3.log`
- `/tmp/laso-pilot-audit/pw-specs/`
- `/tmp/laso-pilot-audit/test_rx_refill.py`
- `/tmp/laso-pilot-audit/test_idempotency.py`
- `/tmp/laso-pilot-audit/test_idempotency_explicit_contract.py`
- `/tmp/laso-pilot-audit/sale_refund_results.json`
- `/tmp/laso-pilot-audit/branch_inventory_before_duplicate_cleanup.csv`
- `/tmp/laso-pilot-audit/laso_pilot_audit.dump`
- `/tmp/laso-pilot-audit/restore-checksums-src.txt`
- `/tmp/laso-pilot-audit/restore-checksums-dst.txt`

## Recommended Order

1. Fix P0-1 and P0-2 with regression tests.
2. Fix P1-1 and P1-2 with prescription state tests.
3. Fix P2 authorization and idempotency issues.
4. Fix P2/P3 response consistency issues.
5. Re-run backend unit/integration, frontend tests, custom online/offline POS, and the real UI smokes.
6. Re-run backup/restore after the migration that deduplicates branch inventory and adds the uniqueness constraint.
