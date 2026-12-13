# Prescriptions in PharmaCare — read-only investigation

Date: 2026-10-04. Branch `scratch/port-stock-emitter` @ `86f00ac`. Not pushed.
Nothing in the repo was modified. `atlasdb` was read through a `READ ONLY` session only.

Every claim is tagged **VERIFIED** (I read the code, queried, or executed it) or **INFERRED**.
File paths are relative to the repo root. Line numbers were read on 2026-10-04.

---


## 1. Summary

Ten facts that matter.

1. **VERIFIED — Nothing in the server emits a prescription event. Ever.** `PrescriptionProjector`
   (`backend.laso/app/services/sync/eventlog/projectors/prescription.py:64-99`) handles four event
   types, but the only emitters in the whole backend are `sale_created`
   (`app/services/sales/sales_service.py:1268`), `branch_inventory_*`
   (`app/services/inventory/inventory_service.py:619`, `app/services/sync/eventlog/stock_emitter.py:326,360`),
   `customer_*` (`app/api/v1/endpoints/customer_endpoints.py:125,376,421`), `drug_*`
   (`app/api/v1/endpoints/drug_endpoints.py:154,261,335,594`) and purchase-order events
   (`app/services/sales/purchase_order_service.py:803,837`). `prescription_endpoints.py` imports no
   emitter (`:14-31`). The prescription projector is **consumer-only**.

2. **VERIFIED — `prescription_refill_used` and `prescription_cancelled` are dead code on the write
   side.** Both have projectors on both sides; neither has an emitter anywhere in
   `backend.laso/app` or `ui.laso/src`. The device's offline cancel emits `prescription_updated` with
   `status:"cancelled"` (`ui.laso/src/pages/PrescriptionsPage.tsx:223-228`), never
   `prescription_cancelled`.

3. **VERIFIED (executed) — H1 holds. An online sale changes the prescription on the server only and
   the device is never told.** Executed on the real device stack: after applying a `sale_created`
   event, the local row was still `status=active refills=3/3 last_refill=- ` while `sales=1`. The
   server decrements `sales_service.py:1136-1142`; the device's `_saleCreated`
   (`ui.laso/src/lib/localProjectors.ts:281-376`) runs only INSERTs against `sales`,
   `drug_batches`, `branch_inventory` and `stock_leases` and **never touches `prescriptions`**.

4. **VERIFIED (executed) — H2 holds, and it is worse than "may decrement again": the server never
   decrements at all for an offline sale.** Executed against a disposable Postgres with the real
   `SaleProjector` and `sync_protocol_version: 2`: the sale row was created and
   `refills_remaining` stayed at **2**. `sale.py` imports no `Prescription` model and every SQL
   target in the file is `sales`, `sale_items`, `sale_item_batch_allocations`, `drug_batches`,
   `branch_inventory`, `inventory_movements`, `stock_adjustments` or `stock_leases`.

5. **VERIFIED (executed) — The two counters diverge permanently, in both directions, and double
   dispensing is accepted.** Executed `refills_allowed=2`: device went 2 → 1 (offline) → 1 (online,
   no change) → 0 (offline), i.e. **3 dispenses on a prescription the server still believes has 1
   refill left**. On the server, two stale devices each dispensed the same prescription and **both
   were accepted** (2 sale rows, refills still 2).

6. **VERIFIED (executed) — H3 holds, and it is a missing event type, not a missing subscription.**
   `ui.laso/src/pages/PrescriptionsPage.tsx` subscribes to nothing (`@/lib/events` is not imported,
   `:1-13`) and `ui.laso/src/lib/events.ts:15-20` has **no prescription event at all**
   (`drugs|inventory|sales|purchases|customers :changed`). So a subscription cannot even be written
   today. The page does refetch on mount/filter change (`:185-188`), after save (`:578`) and via a
   manual Refresh button (`:604-610`).

7. **VERIFIED — The page never displays a "used" figure.** It renders raw
   `{rx.refills_remaining} / {rx.refills_allowed}` (`PrescriptionsPage.tsx:703`). There is no
   "dispensed" indicator, and `last_refill_date`, `verified_by`, `verified_at` are **written but
   never rendered anywhere** — grep of `ui.laso/src` finds zero `.tsx` render sites. That is exactly
   why P1 "looks completely unused": the four fields that would prove a dispense are invisible, and
   the two that are visible were never updated on the device.

8. **VERIFIED — No dispense ledger exists, on either side.** No table with `fill`, `dispense`,
   `rx_fill` or `dispensing` in its name exists in the server or in `localDb.ts`. Medications are a
   JSONB array (`prescription_model.py:68-72`) / JSON TEXT (`localDb.ts:1597`). There is no
   `prescription_items` table. The only record of a dispense is `sales.prescription_id`
   (`sales_model.py:181-185`) plus the mutable counter.

9. **VERIFIED (executed) — Idempotency of a refill rests **only** on `event_log`'s primary key
   `(org_id, event_id)` (`migrations/versions/e1f2a3b4c5d6:74`). A true replay is deduped at ingest
   (executed: stored once). But **two distinct events describing the same dispense decrement twice**
   (executed on a fresh `refills=5`: 5 → 4 → 3). This is the single fact that decides the design
   options: any scheme where the server and a device both emit a refill-used event will
   double-decrement unless the event id is derived from the sale.

10. **VERIFIED — P1's live instance is in atlasdb.** Two prescriptions exist. The second,
    `dacf6f6e-…` (`RX-202610041042291`), is `filled`, `0/1`, `last_refill_date 2026-10-04`, linked to
    sale `APOMUDEN-PHARMACY-20261004-0003` which has a `pharmacist_id` — the online-only path
    (`sales_service.py:515-523,873`). It arrived as `event_log` **seq 97** with
    `authored_by = 2d060ef8…` (the org id, matching `authored_by = verified_by ?? organization_id`
    at `localWrite.ts:303`), i.e. it was created offline on a device and synced. The first
    prescription has **no** event_log row at all (API-created).

**Hypotheses H1-H3: all three hold.** H1 confirmed by execution, H2 confirmed and understated
(no decrement at all, not a double one), H3 confirmed with the added finding that the event type
does not exist.

---

## 2. Data model

### 2.1 Server (`backend.laso`)

`app/models/prescriptions/prescription_model.py:22`, `__tablename__='prescriptions'`. One model, one
file. (There is a stray empty directory `app/models/precriptions/` — a typo, `__pycache__` only.)

| Column | Type | Null | Default | Line |
|---|---|---|---|---|
| `id` | UUID | PK | `uuid4` | 24-28 |
| `organization_id` | UUID | NOT NULL | — | 30-35 |
| `branch_id` | UUID | NOT NULL | — | 37-43 |
| `prescription_number` | String(100) | NOT NULL | — | 45-48 |
| `customer_id` | UUID | NOT NULL | — | 50-55 |
| `prescriber_name` | String(255) | NOT NULL | — | 58 |
| `prescriber_license` | String(100) | NOT NULL | — | 59 |
| `prescriber_phone` | String(20) | null | — | 60 |
| `prescriber_address` | Text | null | — | 61 |
| `issue_date` | Date | NOT NULL | — | 64 |
| `expiry_date` | Date | NOT NULL | — | 65 |
| `medications` | JSONB | NOT NULL | — | 68-72 |
| `diagnosis` | Text | null | — | 75 |
| `notes` | Text | null | — | 76 |
| `special_instructions` | Text | null | — | 77 |
| `refills_allowed` | Integer | NOT NULL | 0 | 80-84 |
| `refills_remaining` | Integer | NOT NULL | 0 | 86-90 |
| `last_refill_date` | Date | null | — | 92 |
| `status` | String(50) | NOT NULL | `'active'` | 95-101 |
| `verified_by` | UUID | null | — | 104-108 |
| `verified_at` | DateTime tz | null | — | 110 |

Plus `TimestampMixin` (`created_at`, `updated_at`) and `SyncTrackingMixin` (`sync_version`,
`sync_status`, `last_synced_at`, `sync_hash`) — `app/models/core/mixins.py:22-67`. **No `is_deleted`**
(`SoftDeleteMixin` is not applied). No `refills_used`, no `expires_at`, no `dispensed_at`.

Constraints (`prescription_model.py:115-134`):
- `check_prescription_status`: `status IN ('active','filled','expired','cancelled')` — `:116-119`
- `check_refills_remaining`: `refills_remaining >= 0` — `:120`
- `check_refills_valid`: `refills_remaining <= refills_allowed` — `:121`
- unique index `uq_prescription_org_number (organization_id, prescription_number)` — `:123-128`
- **no ORM relationship to Sale** (`:113` only back-populates from Customer)

Status values are defined **three times** with no shared enum: the CheckConstraint `:117`, the
endpoint set at `prescription_endpoints.py:878`, and the projector set at
`projectors/prescription.py:45`.

Link to sales — `app/models/sales/sales_model.py:181-189`:
`prescription_id` UUID FK `prescriptions.id` **ON DELETE SET NULL**, nullable, plus denormalised
`prescription_number`, `prescriber_name`, `prescriber_license`. `sale_items` has **no** FK to
prescriptions, only `requires_prescription` / `prescription_verified` booleans
(`sales_model.py:489-500`).

Migrations touching `prescriptions` — head of the whole chain is `a8b9c0d1e2f3`:
`4a8c7a6b5ba3` (CREATE, `:810-859`), `7e8f9a0b1c2d` (org-scoped unique index), `8a9b0c1d2e3f`
(CRR rename), `15a1c14d1b9b` (add `branch_id`), `f0a1b2c3d4e5f` (merge), `fa1b2c3d4e5f` (repair),
`a8b9c0d1e2f3` (uuid cast, Postgres only). **No migration has ever touched
`prescriber_license`, `refills_*` or `status`.**

### 2.2 Device (`ui.laso/src/lib/localDb.ts`)

`MAX_KNOWN_SCHEMA_VERSION = 35` (`:175`). Created in `migrate_v10` (`:671-704`), but the schema a
device actually ends up with is the **v22 rebuild** (`:1581-1617`), 27 columns:

```
id TEXT PK, organization_id, branch_id, prescription_number, customer_id,
prescriber_name, prescriber_license, prescriber_phone, prescriber_address,
issue_date, expiry_date, diagnosis, notes, special_instructions,
medications TEXT DEFAULT '[]', refills_allowed, refills_remaining,
last_refill_date, status, verified_by, verified_at, created_offline_at,
is_deleted INTEGER DEFAULT 0, sync_status, sync_version, synced_at,
updated_at, created_at
```

Differences from the server, all VERIFIED:

| Difference | Server | Device |
|---|---|---|
| `expiry_date` | `NOT NULL` | **nullable** (`localDb.ts:1593`, relaxed at v22; v10 `:684` had NOT NULL) |
| `is_deleted` | **absent** | **present** (`:1605`) — and no `Prescription` TS field maps it (`types/index.ts:1065-1092`) |
| `prescription_number` | unique per org | **no unique constraint** (v10 `:677` had UNIQUE, removed at v16 `:1025-1026`) |
| indexes | 8 | **none at all** — `searchPrescriptions` full-scans (`localRead.ts:1398,1404-1413`) |
| `last_refill_date` | written by online sale | write-only locally: set at `offlineSalesManager.ts:232`, **absent from** `buildPrescriptionEnvelope` payload (`localWrite.ts:305-324`), **absent from** device `UPDATABLE` (`localProjectors.ts:464-468`) |
| `verified_at` | written | same story |
| CRR | — | in `KNOWN_CRR_TABLES` (`:1930`) but `crsql_as_crr` only runs for 4 tables (`:1376`), so `crr_enabled_prescriptions='0'` on a fresh device |

Local `sales` has `prescription_id`, `prescription_number`, `prescriber_name`, `prescriber_license`
(`:1671-1674`) and **no** refill columns. `offline_sales` has **no** Rx columns at all — the link
survives only inside the opaque `sale_data` JSON (`offlineSalesManager.ts:171`).

`applied_events` (`:2680-2688`, v34) and `event_outbox` (`:2180-2199`, v24) as quoted in
`/tmp/pharmacare-investigation/rx/device-scenarios.out`.

### 2.3 Live atlasdb (SELECT only, read-only session)

2 prescriptions:

| id | number | status | allowed/remaining | last_refill | has verifier | issue | expiry |
|---|---|---|---|---|---|---|---|
| `a08d5548-…` | RX-20260919044345 | filled | 3 / 0 | 2026-09-20 | yes | 2026-09-19 | 2026-10-19 |
| `dacf6f6e-…` | RX-202610041042291 | filled | 1 / 0 | 2026-10-04 | yes | 2026-10-04 | 2026-11-03 |

4 sales carry a `prescription_id`: three against `a08d5548` (2 on 09-19, 1 on 09-20) and one
against `dacf6f6e` (10-04). All four have `pharmacist_id` set, i.e. **all were online sales**. Both
counters are internally consistent — 3 dispenses against allowed=3, 1 against allowed=1 — which
confirms the semantics: **`refills_allowed` is the total number of dispenses, not the number of
repeats after the first.**

`event_log` prescription events — **E2E residue, 9 of 10**:

| seq | event_type | aggregate_id | authored_by | received |
|---|---|---|---|---|
| 10 | prescription_created | `aaaaaaaa-…-aaaaaaaa` | `44444444…` | 2026-09-24 |
| 11 | prescription_updated | `aaaaaaaa-…` | `44444444…` | 2026-09-24 |
| 27,33,39,45,51,57,63,69 | prescription_created | `aaaaaaaa-…` | `44444444…` | 2026-09-21/24 |
| **97** | **prescription_created** | **`dacf6f6e-…`** | **`2d060ef8…` (the org)** | **2026-10-04** |

The `aaaaaaaa-…` / `44444444…` pairs are test fixtures that leaked into atlasdb by running the
integration suite against it (the known conftest hazard). Only **seq 97** is real, and it is the
offline-created prescription from P1. **VERIFIED**: the other prescription has no event at all.

Also worth recording: `prescriptions` has **no `version_vector`** column (v25 adds it only to
`customers`, `drugs`, `drug_categories`, `localDb.ts:2395`), so prescription conflict resolution has
no vector-clock input.

---

## 3. Lifecycle table

| Action | Online path | Offline path | Event emitted? | Updates server row | Updates device row |
|---|---|---|---|---|---|
| **Create** | `POST /prescriptions/` `prescription_endpoints.py:206-352` | `PrescriptionsPage.tsx:565` / `PrescriptionSelector.tsx:231` → `writeLocal.prescription` (`localWrite.ts:988-1008`) | **Device only**: `prescription_created` (`localWrite.ts:302,1007`). Server endpoint emits **nothing**. | yes, direct ORM insert `:319-340` | yes, `upsertLocal` + outbox (`:1005,1007`) |
| **Edit** | `PATCH /prescriptions/{id}` `:747-906` | `PrescriptionsPage.tsx:516-523,528-535` | Device only: `prescription_updated` | yes, sparse patch `:832-888` | yes, via `_prescriptionUpdated` on pull, or locally |
| **Cancel** | `PATCH /{id}/cancel` `:355-414` (sets `status='cancelled'` `:394`). `DELETE /{id}` `:417-434` is an alias for it | `PrescriptionsPage.tsx:223-228,237-242` | Device emits **`prescription_updated`** with `status:"cancelled"` — **not** `prescription_cancelled` | yes | locally; `prescription_cancelled` projector exists (`localProjectors.ts:487-493`) but is **never invoked** |
| **Expire** | **no writer.** `status='expired'` is in the CheckConstraint and both status sets, but nothing sets it. `is_expired` is computed at read time (`prescription_endpoints.py:156,551`) | **nothing.** No device code computes expiry | none | no | **no** — `expiry_date` is not even selected by the POS pre-flight (`POSPage.tsx:343`) |
| **Refill used / dispensed** | `process_sale` inlines the decrement: `sales_service.py:1135-1144` — `refills_remaining -= 1`, `last_refill_date`, `verified_by`, `verified_at`, `status='filled'` when 0, `mark_as_pending_sync()` | `offlineSalesManager.ts:227-242` inside the sale transaction: same five fields but `sync_status='synced'` (`:233`) and **no** `verified_by`/`verified_at` | **Device: nothing.** The outbox gets `sale_created` only (`offlineSalesManager.ts:124-126`), whose payload carries `prescription_id` and **no refill field** (`localWrite.ts:240-243`). **Server: only `sale_created`** (`sales_service.py:1268`). | **online yes / offline NO** (`sale.py` never touches `prescriptions`) | **offline yes / online NO** (`_saleCreated` never touches `prescriptions`) |
| **Refund** | `refund_sale` restores a refill, capped at `refills_allowed` (`sales_service.py:1509-1524`) | none | only `sale_voided`-class events | yes | no |

The two decrement paths are the whole problem: **each writes the field the other side does not.**

---

## 4. Coupling with sales

### 4.1 Cart → sale request

- `PrescriptionSelector` (`ui.laso/src/components/pos/PrescriptionSelector.tsx`): loads via
  `prescriptionsApi.listForCustomer` (`:124-128`, `GET /prescriptions/customer/{id}`) with an offline
  fallback to `localRead.searchPrescriptions` (`:140-150`). Load effect deps are **`[customerId]`
  only** (`:161-165`), so changing the cart does not re-filter. Choosing calls
  `onSetPrescriptionId` + sets `prescriptionVerified=true` on **every** rx cart item (`:112-114,167-171`).
- `useCart`: `prescriptionId` set only by `SET_PRESCRIPTION_ID` (`useCart.ts:238-239,614-617`) and
  cleared **only** by `CLEAR_CART` (`:260-261`). **`SET_CUSTOMER_ID` does not clear it**
  (`useCart.ts:222-223`) — switching customer keeps the previous patient's prescription attached.
  VERIFIED bug.
- Validation (`useCart.ts:430-449`): `prescription_id` is demanded **only while an rx item is
  unverified**. Once `markVerified` has ticked every rx item, `prescriptionId` is no longer required
  at all, and ticking an item manually in `CartPanel.tsx:850-862` clears the whole gate.
- POS pre-flight (`POSPage.tsx:335-386`, note: drifted from the `:291-337` in the brief) reads the
  **local SQLite** row: `SELECT medications, refills_remaining, status, prescription_number,
  prescriber_name, prescriber_license FROM prescriptions WHERE id = $1` (`:342-345`). Checks row
  exists, `status='active'` (`:353`), `refills_remaining>0` (`:358`), medication coverage (`:371-381`).
  **No expiry check, no `branch_id` in the WHERE, no customer/org check, no quantity check.**
  This block sits **above** the online/offline fork (`:556-585`), so even a fully online sale is
  gated on the never-decremented local row.
- What the request carries, exhaustively: `prescription_id`
  (`useCart.ts:539`), `items[].requires_prescription` (`:532`), `items[].prescription_verified`
  (`:533`). Nothing else. The offline payload adds the denormalised snapshot
  (`POSPage.tsx:425-428`) and a per-item `prescription_id` (`:496`).

### 4.2 Online sale — what changes, what comes back

Validation, all under `if sale_data.prescription_id:` at `sales_service.py:460-523`:
per-item required/mismatch/quantity checks (`:191-224`, error types `prescription_required`,
`prescription_drug_mismatch`, `prescription_quantity_exceeded`), active (`:491-498`), refills
(`:500-504`), expiry (`:506-513`), pharmacist-only 403 (`:515-523`).

Mutation, inside the savepoint before commit — **`:1135-1144`**:
```
refills_remaining -= 1 ; last_refill_date = today ; verified_by = user.id ;
verified_at = now(utc) ; status = 'filled' if refills_remaining == 0 else 'active' ;
updated_at = now(utc) ; mark_as_pending_sync()
```
No fill/dispense record (no such table). `mark_as_pending_sync()` sets `sync_status='pending'` and
bumps `sync_version` (`mixins.py:69-76`) — **with no event behind it**.

Response: `ProcessSaleResponse` (`sales_schemas.py:578-649`) and `SaleWithDetails` (`:550-575`) have
**no prescription field at all**. `build_sale_with_details()` (`utils/sale_helpers.py:121`) never
joins `Prescription`. The caller gets `sale.prescription_id` and nothing about the new state.
**VERIFIED** — a device cannot learn the outcome from the response even if it wanted to.

### 4.3 Offline sale — the transaction and the event

`offlineSalesManager.ts:153-245` builds one statement list, executed in a single
`TransactionBehavior::Immediate` transaction (`src-tauri/src/db.rs:950,946-982`):
`offline_sales` (`:185`) → `sales` (`:190`) → per-batch `drug_batches` (`:200-211`) → per-drug
`branch_inventory` (`:215-225`) → **`UPDATE prescriptions`** (`:228-241`).

```sql
UPDATE prescriptions
   SET refills_remaining = refills_remaining - 1,
       status = CASE WHEN refills_remaining - 1 = 0 THEN 'filled' ELSE 'active' END,
       last_refill_date = $1, sync_status = 'synced', updated_at = $2
 WHERE id = $3 AND branch_id = $4 AND status = 'active' AND refills_remaining > 0
```
with `expectedRows: 1` (`:238`).

Two structural facts:
- The guards are **only** in the WHERE clause. `validateTransaction` (`:296-330`) never reads the
  `prescriptions` table. **No expiry term exists.**
- The `sale_created` outbox append is **outside** the transaction (`:124-126`, after the commit at
  `:113`), so a crash in between loses the event while keeping the local decrement.

The event carries `prescription_id` and **nothing else about the refill** — verified by execution:
`outbox sale_created rx keys: prescription_id`. No `refills_remaining`, no `refills_allowed`, no
delta. `sync_protocol_version: 2` is stamped at `localWrite.ts:242-243` and is the **only** such
stamp in the whole device codebase (grep: one hit).

### 4.4 Server SaleProjector (sync_version 2)

**Does not touch `prescriptions` — definitive.** Verified two ways: by code (`sale.py:26-44` imports
no `Prescription`; every SQL target is one of the eight tables above; `prescription*` appears only
as columns written on `sales`/`sale_items` at `:213,233,278-281,377,407-408`) and **by execution**
(`server-scenarios.out`: sale row created, `refills_remaining` unchanged at 2).

`sync_protocol_version` gates **only** the batch-allocation source (`:299-301,336-359`: v≥2 uses
server-side `fefo_allocate`, v<2 trusts client allocations). It has zero influence on prescriptions.

The legacy non-event path behaves differently and **does** decrement (`sync_service.py:1975-2021`,
guarded `!= "active"` → error, idempotent via `sync_operation_receipts`). So the two offline sync
paths disagree with each other too. No device code uses `/sync/push` (zero hits in `ui.laso/src`).

### 4.5 Device `_saleCreated`

Runs exactly six kinds of statement — `sales` (idempotency read `:288-291`, insert `:295-350`),
`drug_batches` (`:355-360`), and `refreshQuantitiesForPairs` (`:375`) touching `drug_batches`,
`branch_inventory`, `stock_leases`. **`prescriptions` never appears as a target.** VERIFIED by
execution. No occurrence of `refills_remaining` anywhere in `localProjectors.ts:281-376`.

### 4.6 What refreshes the device's local prescription row after an online sale

**Nothing.** The exhaustive list of writers to the local `prescriptions` table is
`writeLocal.cachePrescriptions` (`localWrite.ts:937-986`, only as a side effect of a
`GET /prescriptions` from 3 call sites), `writeLocal.prescription` (`:988-1008`, offline
create/edit only), the offline refill decrement (`offlineSalesManager.ts:227-242`), and the four
projectors (`localProjectors.ts:422-508`). None of them runs on the online sale path. And
`GET /sync/events` serves only `event_log`, which has no prescription row for a server-side sale.

### 4.7 Idempotency and replays

`REPLAY_GUARDED_TYPES = {sale_voided, prescription_refill_used, stock_adjusted, stock_transfer}`
(`localProjectors.ts:148-153`), enforced by `shouldSkipReplay` (`:163-186`) against `applied_events`.

| Event | Device guard | Server guard |
|---|---|---|
| `prescription_created` | no — but `INSERT OR IGNORE` makes it idempotent (`:425`) | no — but `ON CONFLICT (id) DO NOTHING` (`prescription.py:220`) |
| `prescription_updated` | no — idempotent **only because the payload is absolute, not delta** (`:480-484`) | no, same reason (`:286-292`) |
| `prescription_cancelled` | no — idempotent because it sets an absolute value (`:489-492`) | `status != 'cancelled'` (`:296-312`) |
| `prescription_refill_used` | **YES** (`:498,507`) — a raw decrement needs it | **only** `event_log` PK `(org_id,event_id)` |

The `applied_events` "same transaction as the projection" claim at `localDb.ts:2670-2671` and
`localProjectors.ts:158-161` is **not implemented**: `markEventApplied` is a bare INSERT
(`localDb.ts:2719-2742`) and `applyEventLocally` wraps nothing in BEGIN/COMMIT.

`_prescriptionCreated` also **invents data** for missing fields (`:440-446`):
`prescription_number` → `RX-<8 hex>`, `prescriber_name` → `"Unknown Prescriber"`,
`prescriber_license` → `""`, `expiry_date` → **now + 90 days**.

---

## 5. Scenario results

Device scenarios: `/tmp/pharmacare-investigation/rx/scenarios/device-scenarios.test.ts`, 10/10 pass,
output in `device-scenarios.out`. Real `installRealDb()` (replays the production migration chain into
in-memory SQLite) and the real projectors and `offlineSalesManager`. The device's `laso.db` was never
opened.

Server scenarios: `/tmp/pharmacare-investigation/rx/server-scenarios.py`, all checks pass, output in
`server-scenarios.out`. Disposable Postgres 16 cluster, `initdb` in `/tmp`, unix-socket only,
`alembic upgrade head`, real `PrescriptionProjector` and `SaleProjector` in-process. **Destroyed
afterwards**; atlasdb never targeted.

> **Harness limit, stated plainly.** `installRealDb`'s `db_execute_transaction` mock
> (`ui.laso/src/lib/__tests__/realDb.ts:77-93`) collects `rowsAffected` but never compares it to
> `expected_rows`, so `recordSaleTransaction` **cannot** be used to prove the refill guard fires.
> Production Rust **does** enforce it (`src-tauri/src/db.rs:961-971`) and returns `Err`, rolling the
> transaction back. The device scenarios therefore assert the guard's SQL semantics directly.

### S-A — create offline → sync → online sale → device offline (**this is P1**)

| Step | Server row | Device row | Linked sale on device |
|---|---|---|---|
| after `prescription_created` | active, 3/3, last_refill `null` | active, 3/3, last_refill `-`, sync `synced` | 0 |
| after the **online** sale (`sale_created` applied) | **3/3 → server had already gone to 2/3, status active** | **active, 3/3, last_refill `-` — UNCHANGED** | **1** |
| (counterfactual) if a `prescription_refill_used` had arrived | — | would have gone to 2/3 | 0 |

Expected: the device learns the decrement. Actual: it does not. **Confirms H1.** The device row and
the sale row now disagree — the sale says the prescription was consumed, the prescription row says
nothing happened. `PrescriptionsPage` offline reads exactly that row.

### S-B — create online → offline sale on device 1 → sync → server row

| Step | Result |
|---|---|
| `prescription_created` applied on server | `[PASS] refills_remaining 2` |
| `sale_created` (v2) applied by `SaleProjector` | `[PASS] sale row created: 1` |
| server `refills_remaining` | **`[PASS] unchanged: 2`** |

Expected: the server learns a refill was consumed. Actual: it does not. **Confirms H2** — and
corrects it: the server does not decrement *twice*, it does not decrement **at all**. The device
shows 1/3; the server shows 2/3; the device is permanently more conservative.

### S-C — device 1 sells online, device 2 (stale) uses the same prescription

| Step | Server | Device |
|---|---|---|
| device 2 first dispense syncs in | sale 1 created, refills **2/2** | 2/3 → 1/3 locally |
| device 2 second dispense syncs in | **`[PASS] both dispenses accepted: 2 sale rows`** | — |
| server `refills_remaining` | **`[PASS] still 2/2`** | — |

**Nothing stops a second dispense.** The server never counted the first one, so its guard
(`refills_remaining <= 0`, `sales_service.py:500-504`) cannot fire. What stops it is only the
*device's* local counter — which is exactly the number P1 shows going stale.

### S-D — `refills_allowed = 2`, mixed online/offline

| Sale | Path | Device refills | Server refills | Note |
|---|---|---|---|---|
| start | — | 2 | 2 | |
| 1 | **offline** | **1** | 2 | device decrements, server blind |
| 2 | **online** | 1 | **1** | server decrements, device blind |
| 3 | **offline** | **0** | 1 | **DOUBLE USE** — 3 dispenses, server thinks 1 remains |
| final | — | `status=filled refills=0/2`, **3 linked sales** | 1/2 | |

Expected: 2 dispenses, both counters 0. Actual: **3 dispenses.** **Confirms H1 + H2 combined.**

Guard semantics, asserted directly (the harness limit above):
- dispense 1 → `rows_affected = 1`; dispense 2 → **0**; dispense 3 → **0**. On a real device the
  `expectedRows:1` check aborts and rolls the whole sale back.
- foreign `branch_id` → **0** (aborts); correct `branch_id` → 1.
- **`expiry_date` is not in the guard at all** → an expired prescription returns `rows_affected = 1`
  and is dispensed.

### S-E — cancel and expiry to a stale device

| Step | Result |
|---|---|
| `prescription_cancelled` applied on device | `[PASS] status → cancelled` — the projector works |
| what the device's offline cancel actually emits | `[PASS] ` `prescription_updated` only; **no** `prescription_cancelled` |
| expired prescription (expiry 2020-01-01) on device | `status=active`, `refills=3/3` — nothing computed `is_expired` |
| dispensing it offline | **`[PASS] accepted`** |

So cancel propagates *if* the event arrives, but the device never emits that event type and the
server never emits it either — cancel reaches other devices only because the server's own
`prescription_updated` path happens to carry `status`. Expiry is unenforced on the device, and
`_prescriptionCreated` grants a fabricated **+90 days** to any event missing an expiry
(`localProjectors.ts:446`).

---

## 6. Prescriptions page: what it shows and why

Data source, runtime-branched — `PrescriptionsPage.tsx:156-183`:
offline → `localRead.searchPrescriptions` (`:161`); online → `prescriptionsApi.list` (`:164`) then
`writeLocal.cachePrescriptions` (`:165`); **and** any `isOfflineError` falls back to local
(`:169-176`). So "online" can silently render local SQLite.

Cache: one layer, the local `prescriptions` table, written from 3 call sites
(`PrescriptionsPage.tsx:165,569`, `PrescriptionSelector.tsx:207`), skipping rows whose local
`sync_status` is `pending`/`conflict` (`localWrite.ts:949-952`). `@tanstack/react-query` is mounted
(`App.tsx:390`) but `useQuery(` appears **zero** times in `src/` — dead weight.

Refetch triggers: mount + filter change, 250 ms debounce (`:185-188`); after save (`:578`); manual
Refresh (`:604-610`). **Not** on focus, `visibilitychange`, an app event, or any timer.

What is displayed:

| Element | Source | Line |
|---|---|---|
| Status badge | `STATUS_STYLE[rx.status]`, silent `?? active` fallback | `:707`, `:59-68`, `:23-28` |
| Refills | raw `{rx.refills_remaining} / {rx.refills_allowed}` | `:703` |
| Expiry | `rx.expiry_date`, amber when `rx.is_expired` | `:698-700` |
| Origin badge | `created_offline_at` + `sync_status` | `:708`, `:70-100` |

**There is no detail view** — `startEdit` (`:252-282`) opens the editable form; the edit form does
not expose `refills_remaining` at all.

Why a prescription looks "completely unused", field by field:

| Field | Rendered | Written by an ONLINE sale (server) | Written to the DEVICE by an online sale |
|---|---|---|---|
| `refills_remaining` | yes `:703` | **yes** `sales_service.py:1136` | **NO** |
| `status='filled'` | yes `:707` | only at 0 `:1140-1142` | **NO** |
| `last_refill_date` | **never** | yes `:1137` | **NO** |
| `verified_by` | **never** | yes `:1138` | **NO** |
| `verified_at` | **never** | yes `:1139` | **NO** |
| `is_expired` | yes `:698` | derived `:551` | **NO — column absent locally** |

So the two visible fields are never updated and the three that would tell the story are never
displayed. Both halves of P1 are the same defect seen from different ends.

No polling, no `refetchInterval`, no `prescriptions:changed` event. The reference fix already
exists in this codebase for a sibling page: `DrugSearchPanel.tsx:294-316`.

Two extra UI facts found on the way:
- `last_refill_date` / `verified_by` / `verified_at` have **zero** `.tsx` render sites in the whole
  app, and `SaleSuccessModal.tsx` contains no prescription field at all.
- The POS-created offline path never sets `created_offline_at` (`PrescriptionSelector.tsx:212-230`),
  so `OriginBadge` renders **`Online`** for a prescription created offline at the POS. Separate bug.

---

## 7. Admin tab routing and options

The hub is `ui.laso/src/pages/AdminPage.tsx` (96 lines). Tabs are listed **twice**:
`ADMIN_TABS` in `ui.laso/src/lib/routes.ts:5` and a labels map in `AdminPage.tsx:50-56`.

Every tab goes through one handler, `AdminPage.tsx:58-65`:

```ts
if (nextTab === 'prescriptions') {
  navigate('/prescriptions');   // leaves Admin entirely
  return;
}
setActiveTab(nextTab);
navigate(nextTab === 'drugs' ? '/admin' : `/admin/${nextTab}`);
```

A second, URL-driven redirect sits in the mount effect, `AdminPage.tsx:23-33` (`:26`). There is **no
`<Link>` and no `<NavLink>`** for any tab.

Routes reaching the page — all in `App.tsx`:

| Route | Element | Line | Guard |
|---|---|---|---|
| `/prescriptions` | `<PrescriptionsPage />` | 315 | `RequireAuth` |
| `/admin/prescriptions` | `<Navigate to="/prescriptions" replace />` | 370 | `RequireAuth` |
| `/` | `<Navigate to={getHomePath(user)} />` | 378-381 | `RequireAuth` |
| sidebar `<NavLink to="/prescriptions">` | — | `AppShell.tsx:33`, rendered `:416-429` | none (`roles` unset, so `visibleNav` always includes it, `:285`) |

Admin routes: `/admin` `:349-356` and `/admin/:tab` `:357-364`, both `RequireManager`.

**`RequireManager` is a no-op.** `App.tsx:88-95`: its own comment says "Basically all authenticated
users for now", and the body only checks `if (!user)`. So `/admin/*` and `/prescriptions` admit
exactly the same population today; the real gate is server-side
(`require_any_permission("manage_prescriptions","process_sales")`, `prescription_endpoints.py:210`).

**Why does it leave Admin?** No comment anywhere explains it. Git shows the tab and both redirects
were introduced in the same commit (`4e60eb1`) that created `PrescriptionsPage.tsx` and its sidebar
link. **INFERRED**: a deliberate shortcut — the page was built standalone, then added to the shared
`ADMIN_TABS` array and papered over with a redirect. The tab bar's contract ("switch the panel
below") is silently violated. Under normal react-router ranking, `/admin/prescriptions` (static,
`:370`) outranks `/admin/:tab` (dynamic, `:358`), so `:370` is what fires on a deep link and
`AdminPage.tsx:26` is a belt-and-braces fallback.

### Options

**(a) Remove the tab.** `routes.ts:5`, `AdminPage.tsx:23-33,50-56,58-65`, delete `App.tsx:370`.
`AdminPage.test.tsx` (44 lines) asserts Drugs + Inventory only, so it passes unchanged.
Guard unchanged. **~15 min, 4 files, zero new tests.** Risk: very low. The page stays one click
away in the sidebar, which is more prominent than a tab.

**(b) Render `PrescriptionsPage` inside the Admin layout.** **Viable with near-zero risk, and this is
the recommendation.** `PrescriptionsPage`'s root is `<div className="flex flex-col h-full bg-surface">`
(`:587`) — byte-identical to the four pages that already work in the tab
(`DrugListPage.tsx:280`, `PurchasesPage.tsx:173`, `ContractsPage.tsx:249`), and it renders its own
`<h1>` exactly as they do (`:590` vs `:285`, `:254`). It uses **no router hooks at all** (no
`useNavigate`/`useParams`/`Outlet`), only `useAuthStore()` (`:103`). `AdminPage.tsx:88` is a
definite-height flex container so `h-full` resolves. Changes: add the branch at `AdminPage.tsx:89-92`,
delete both redirects, import at `:12-15`, mock + assert in `AdminPage.test.tsx`.
Guard-neutral (see above). **~30 min including tests.** Risks: two URLs mount two instances of the
same page (two independent `load()` calls), and the sidebar highlights "Admin" rather than
"Prescriptions" at `/admin/prescriptions` — both cosmetic.

**(c) Keep it as a link, label the escape.** Relabel `AdminPage.tsx:50-56` (e.g. "Prescriptions ↗"),
add an outbound-affordance style variant at `:70-84`, and **write down the rationale** at `:59` so
this is not re-filed. Guard unchanged. **~20 min, 1-2 files.** Low risk, but it does not fix the
inconsistency — it trades a silent surprise for a visible one.

---

## 8. Form inventory, licence and facility change list

### 8.0 There are TWO forms, not one

| # | Location | Save |
|---|---|---|
| 1 | `ui.laso/src/pages/PrescriptionsPage.tsx:745-945` (modal), state `:119-142`, save `:462-584` | `:564-574` |
| 2 | `ui.laso/src/components/pos/PrescriptionSelector.tsx:341-396` (inline), state `:86-94`, save `:177-247` | `:205-232` |

**Every P2 change must be applied to both.** Form 2 has no `diagnosis`, no `special_instructions`,
no `prescriber_address` (hardcoded `null`, `:217`), and its own duplicated licence check at `:180-183`.

**Neither is a `<form>`.** Zero matches for `<form|onSubmit|required|zodResolver|useForm` in either
file. So every `*` in a placeholder is **cosmetic** — there is no HTML5 `required` anywhere.
Validation is imperative inside `savePrescription` (`:462-495`) / `createPrescription` (`:177-187`).
`react-hook-form`, `zod` and `@hookform/resolvers` are already dependencies and already used at
`components/inventory/AddBatchForm.tsx:324`, so a proper rewrite is available.

### 8.1 Every field (form 1), layer by layer

| Field | Label? | Control | Client validation | Server schema | DB column | Local DDL | Event payload | Device projector |
|---|---|---|---|---|---|---|---|---|
| `selectedCustomer` | **visible `<p>Customer</p>`** `:766` | typeahead `:783-788` | required `:464-467` | `customer_id` `:66` | UUID NOT NULL `:50-55` | `TEXT NOT NULL` `:1587` | `:309` | `:439` |
| `prescriptionNumber` | placeholder `"Prescription number *"` `:819` | input | required `:468-471` | `:62-65` | `String(100) NOT NULL` `:45` | `:1586` | `:308` | `RX-<8hex>` `:440` |
| `prescriberName` | placeholder `"Prescriber name *"` `:820` | input | required `:468-471` | `:73` | `String(255) NOT NULL` `:58` | `:1588` | `:310` | `"Unknown Prescriber"` `:441` |
| **`prescriberLicense`** | placeholder `"License number *"` `:821` | input | **required** `:468-471` | **`:74` required** | **`String(100) NOT NULL`** `:59` | **`NOT NULL DEFAULT ''`** `:1589` | `:311` no default | `""` `:442` |
| `prescriberPhone` | placeholder `:822` | input | none | `Optional` `:75` | `String(20)` null `:60` | `TEXT` `:1590` | `?? null` `:312` | `:443` |
| `issueDate` | **NOTHING** `:823` | `type=date` | **none** | `date` `:79` | `Date NOT NULL` `:64` | `:1592` | `:314` | today `:445` |
| `expiryDate` | **NOTHING** `:824` | `type=date` | **none** | `date` `:80` | `Date NOT NULL` `:65` | **`TEXT` nullable** `:1593` | `:315` | **+90 days** `:446` |
| `medications[].drug_id` | dynamic placeholder `:847` | typeahead | required `:485-486` | `:51` | JSONB `:68-72` | `:1597` | `:316` | `:450` |
| `medications[].quantity` | **NOTHING** `:888-894` | number | `min=1`, clamp `:892`, `:490` | `gt=0` `:56` | JSONB | JSONB | JSONB | JSONB |
| `dosage`/`frequency`/`duration` | placeholder `"… *"` `:903-905` | input | required `:487-489` | `:53-55` | JSONB | JSONB | JSONB | JSONB |
| `notes` | placeholder `"Notes"` `:912` | input | none | `Optional` `:98` | `Text` null `:76` | `:1595` | `?? null` `:318` | `:448` |
| **`refillsAllowed`** | **`title="Refills allowed"` only** `:913` | number | `min0 max10`, clamp | `ge=0 le=10` `:89-94` | `Integer NOT NULL` `:80-84` | `:1598` | `:320` | `?? 0` `:451` |

Form 2 differences: `prescriptionNumber` is **not validated at all** (`:180-183` checks only name +
licence); placeholders lack the `*`; no `diagnosis`/`special_instructions`/`prescriber_address`.

**Fields that lose their meaning once filled (placeholder-only or nothing):** `issueDate`,
`expiryDate`, `refillsAllowed`, `medications[].quantity`, `prescriberPhone` have **no persistent
label at all** — the only genuinely labelled controls in the whole form are the "Customer" and
"Medications" section headers (`:766`, `:829`), the search label (`:633-641`) and the table headers
(`:655-661`). `expiryDate` is the worst: the only cue distinguishing it from `issueDate` is
**grid position** (`:823` left, `:824` right).

**The unlabeled "0" beside Notes** — `PrescriptionsPage.tsx:911-914`:
```tsx
<div className="grid grid-cols-[1fr_120px] gap-3">
  <input value={notes} … placeholder="Notes" />
  <input type="number" min={0} max={10} value={refillsAllowed}
         onChange={…} title="Refills allowed" />
</div>
```
It is **`refillsAllowed`**, `useState(0)` at `:125`, rendered in a fixed 120px column beside a
flexible Notes field, labelled only by a hover `title` — invisible on the Tauri touch kiosk. Its
value then appears in the table as the denominator of `x / y` (`:703`). Duplicated at
`PrescriptionSelector.tsx:377` (grid `[1fr_96px]`).

**Dates.** `<input type="date">` yields `yyyy-mm-dd`; sent raw (`:506-507`); server expects pydantic
`date`. Defaults come from `toISOString()` (`:39-47`) — **UTC, not local** — so at a timezone
behind UTC after midnight `today()` returns tomorrow. **No client-side `issue < expiry` validation
exists** (verified by grep: no comparison anywhere in `ui.laso/src`), while the server enforces both
rules at `prescription_endpoints.py:256-267` and `:816-830`. `formatDate` (`:55-57`) does
`new Date("2026-01-01").toLocaleDateString()` — parsed as UTC, rendered local, so any device west of
UTC shows the previous day.

### 8.2 Prescriber licence — every place it is required

| # | Layer | Line | Current |
|---|---|---|---|
| 1 | Form 1 input | `:121`, `:821` | no `required` attr, no `<form>` |
| 2 | Form 1 validation | `:468-471` | **hard block** |
| 3 | Form 2 validation | `PrescriptionSelector.tsx:180-183` | **hard block** |
| 4 | `PrescriptionCreate` | `prescription_endpoints.py:74` | `str = Field(...)` — required, **no `min_length`**, so `""` passes |
| 5 | `PrescriptionUpdate` | `:109` | already `Optional[str]` |
| 6 | create write | `:326` | |
| 7 | update write | `:836-837` | `if … is not None:` — **`None` is a no-op, so a PATCH can never clear it** |
| 8 | **`PrescriptionResponse`** | **`:150`** | **`str`, non-Optional — the landmine, see below** |
| 9 | ORM | `prescription_model.py:59` | `nullable=False` |
| 10 | origin migration | `4a8c7a6b5ba3:816` | `nullable=False`, never altered |
| 11-13 | local DDL v10/v16/v22 | `:680`, `:1045`, `:1589` | `NOT NULL` / `NOT NULL DEFAULT ''` |
| 14 | `PRESCRIPTION_COLUMNS` | `localWrite.ts:110` | whitelisted |
| 15 | envelope payload | `localWrite.ts:311` | **raw pass-through, no `?? null`** unlike `:312-313` |
| 16 | **server projector validate** | **`projectors/prescription.py:118-121`** | **`if not p.get(field)` → `REJECTED_PERMANENT`, `missing_prescriber_license`. Rejects `""` AND `None`.** Verified by execution. |
| 17 | server projector apply | `prescription.py:229` | `p["prescriber_license"]` — hard subscript |
| 18 | server `_UPDATABLE_FIELDS` | `:49` | included |
| 19 | device projector | `localProjectors.ts:442` | defaults to `""` |
| 20 | device `UPDATABLE` | `:465` | included |
| 21 | legacy sync whitelist | `sync_service.py:244` | 4th whitelist |
| 22 | list view | `PrescriptionsPage.tsx:694` | `{rx.prescriber_license}` — **no null guard** |
| 23 | edit repopulate | `:269` + `:121` | `useState<string>`; `null` → `.trim()` at `:468` **throws** |
| 24-25 | types | `types/index.ts:1072`, `api/prescriptions.ts:23` | non-nullable |
| 26-30 | POS offline sale, `sales.prescriber_license`, `sales_service.py:868-869`, `projectors/sale.py:214/234/281`, `sync_service.py:189` | already nullable / `.get` |
| 31 | search | `prescription_endpoints.py:503`, `localRead.ts:1370-1371` | licence is **not searched** |

**Print / PDF / receipt / export consumers: NOT FOUND** (exhaustive grep). No prescription print
view, no PDF generation, `SaleSuccessModal.tsx` has no prescription field, `ReportsPage.tsx:283-301`
CSV is daily-sales only, `export_endpoints.py:20/51/82` have no prescriptions endpoint,
`reports_endpoints.py` has zero prescription hits. **That is why this change is cheaper than it
looks.**

**Exact change list** (the three landmines first):

1. **`prescription_endpoints.py:150` → `Optional[str] = None`.** This is the documented failure
   class from `app/schemas/drugs_schemas.py:121-142`: once the column is nullable and a row is
   `NULL`, a non-Optional response field raises a pydantic `ValidationError`, the generic handler
   turns it into **422 on a perfectly valid read**.
2. **`projectors/prescription.py:118-119`** — drop `"prescriber_license"` from the required tuple →
   `("prescription_number", "customer_id", "prescriber_name")`; and `:229` `p["…"]` → `p.get("…")`.
3. **Normalise `""` vs `NULL` at the envelope boundary.** Canonical form should be SQL `NULL`.
   `localWrite.ts:311` → `prescription.prescriber_license || null`; `localProjectors.ts:442` →
   `p.prescriber_license || null`; endpoint `:326` → `prescription_data.prescriber_license or None`.

Then: `PrescriptionPage.tsx:468-471` (drop the check, reword), `:504` (`|| null`), `:269` (`?? ""`),
`:694` (`|| "—"`), `:821` (placeholder); `PrescriptionSelector.tsx:180-183,196,346`;
`prescription_endpoints.py:74` (`Optional`), ORM `:59` (drop `nullable=False`);
new alembic revision `down_revision = "a8b9c0d1e2f3"` with the Postgres-only guard used at
`a8b9c0d1e2f3:19-21`; **new `migrate_v36`** in `localDb.ts` — SQLite cannot `DROP NOT NULL`, so the
table must be rebuilt with the `copyKeepingBoth` / `BEGIN IMMEDIATE` pattern at `:785` and
`:1474-1883`, plus registration at `:306` and the v22 DDL at `:1589`; `types/index.ts:1072` and
`api/prescriptions.ts:23` → `string | null`.

**Existing rows:** no row can be `NULL` today (NOT NULL since creation). `''` is reachable only via a
direct API call, since the schema has no `min_length` — both UIs and the projector block it. So the
migration should be a pure `SET NOT NULL → NULL` with **no data backfill**; treat `''` and `NULL` as
equivalent on read (existing falsy checks already do) and normalise on next write. Do not try to
distinguish them; nothing needs to.

**No `PrescriptionsPage` test file exists** (verified: `ui.laso/src/pages/__tests__/` has none).
Per the gate-test rule this ships with new tests: submit with empty licence succeeds;
`buildPrescriptionEnvelope` emits `null` for `""`; `_validate_created` accepts a payload with no
licence; `PrescriptionResponse` serialises a `NULL` row without 422. Existing coverage that will
need its fixture updated: `tests/integration/test_prescription_stock_projectors.py:188` hardcodes
`"prescriber_license": "MED-12345"`.

### 8.3 Facility

**No facility entity exists.** Grep for `facility|hospital|clinic` in `backend.laso/app`: 14 hits,
all either the `hospital_pharmacy` org type or the word used as a **synonym for `branch_id`**
(`prescription_model.py:42` "Branch/facility that created/owns this prescription";
`prescription_endpoints.py:69,386,460,643,724,808,946` "branch access (facility isolation)").

> **Naming collision the owner must settle.** In this codebase "facility" already means *your own
> dispensing branch*. P2 asks for the *prescriber's* place of work. Recommend the column be
> `prescriber_facility`, and say so in its description.

Candidates rejected: `branches.name` (that is *your* branch, and it would collide with
`prescription_model.py:37-43`); `insurance_providers.name` (an insurer, and reusing it would
pollute `uq_insurance_org_code`, `pricing_model.py:585-589`, and the POS contract picker);
`customers` (that is the patient, already FK'd at `:50-55`).

**Strongest recommendation: do not add a column. Promote the existing `prescriber_address`.** It is
already `Optional[Text]` on the server (`:61`), `Optional` in Create (`:76`) and Update (`:111`),
present in `PrescriptionResponse` (`:152`), in `_UPDATABLE_FIELDS` (`projectors/prescription.py:50`),
in the device `UPDATABLE` (`localProjectors.ts:465`), in `PRESCRIPTION_COLUMNS`
(`localWrite.ts:112`), in the v22 DDL (`:1591`), in the envelope (`localWrite.ts:313`), and in
`_PRESCRIPTION_WRITABLE` (`sync_service.py:245`). It is plumbed through **every** layer and simply
has no UI — both forms hardcode it to `null` (`PrescriptionsPage.tsx:550`,
`PrescriptionSelector.tsx:217`). Giving it a labelled input is a UI-only change.

If a structured facility (name + address) is genuinely required, these are **all** the layers:

*Backend (9):* new alembic revision `down_revision = "a8b9c0d1e2f3"` (VERIFIED head) with the
Postgres-only guard; ORM `prescription_model.py` next to `:61`; `PrescriptionCreate` next to `:76`
(`Optional[str]`, `max_length=255`); `PrescriptionUpdate` next to `:111`; create handler `:325-328`;
update handler `:833-843`; `_UPDATABLE_FIELDS` `projectors/prescription.py:47-61`; `_apply_created`
**three coordinated blocks** — column list `:191-203`, VALUES `:204-219`, params dict `:222-246`
(`"prescriber_facility": p.get("prescriber_facility")` — **`.get`, not subscript**, or every
already-queued `prescription_created` in a device outbox raises `KeyError`); and
`_PRESCRIPTION_WRITABLE` `sync_service.py:242-250` (miss it and the legacy path drops the field
**silently**, `_whitelist` at `:263-265` has no warning). `search_customer_prescriptions` builds items
by explicit field list at `:670-682`, so it needs it too if the POS picker should show it.

*Device (9):* `_prescriptionCreated` INSERT — column list and positional placeholders are both
hardcoded (`:425-434`), so adding a column shifts **every** `$n` and every entry in the params array
`:435-458`; this is the single most error-prone edit in the change. Device `UPDATABLE` `:464-468`;
`buildPrescriptionEnvelope` `:313` (`?? null`); `PRESCRIPTION_COLUMNS` `:103-131` — **the silent
failure gate**, `pickColumns` (`:156-163`) filters with no warning, so missing it means the event
carries the field and SQLite never does; new `migrate_v36` (current MAX is 35, confirmed at
`:2779`, `:306`) plus `ensurePrescriptionSchema` `columnsToAdd` `:2916-2921` (runs every boot at
`:308`); v22 DDL `:1588-1591` **and** the `cols` copy list `:1612-1616` (both, or the row copy
breaks) — note the v16 CRR DDL at `:1045` is dead for this; `types/index.ts:1071-1074`;
`api/prescriptions.ts` Create `:18-33` and Update `:35-48` (note `PrescriptionSearchItem` `:4-16`
carries no prescriber field but `prescriber_name`).

*Views/search:* list cell `PrescriptionsPage.tsx:692-695` (third line under Prescriber); server
search `prescription_endpoints.py:494-517` (add to the `or_(...)`, and update the param description
at `:449`); **local search `localRead.ts:1364-1394`** — the two clauses must stay equivalent or the
same query returns different rows online vs offline, which defeats the offline-first architecture;
both forms (5 touch points each: state, input, payload, reset, offline object).

*Payload hashing:* `hash_self` is computed over the payload at `localWrite.ts:326-334,349`, so a
payload-shape change alters the hash of every subsequent event. `schema_version` is `1` at `:329,341`.
Whether an additive key needs a version bump is an open question against
`docs/decisions/0007-event-schema-hash-chain-dependencies.md`.

*Consumers that would need it* (everything else NOT FOUND): POS pre-flight `POSPage.tsx:342-345`
(SELECT), `:352` (destructure), `:383-385`, `:426-428` (write) — and the inline row type at `:342`
must be widened; `PrescriptionSelector.tsx:304-306` summary. **Insurance claims:** the claim is
per-sale, so facility on a claim needs a denormalised `sales.prescriber_facility` — a further
migration plus 5 more layers (model, local `sales` DDL, `SALE_COLUMNS`, `buildSaleEnvelope`, device
sale projector, `_SALE_WRITABLE`, `projectors/sale.py`). Recommend against it for P2: the claim
already carries `prescription_id`, so the facility is one join away server-side.

*Autocomplete:* **NOT FOUND — there is no previously-used-value autocomplete anywhere in this
codebase.** Three copyable patterns do exist: server-search typeahead with local fallback
(`PrescriptionsPage.tsx:284-326` + `:789-813`, 2-char gate, 250 ms debounce); per-row typeahead with
`Promise.all` (`:332-402`); and the only "distinct previously used" query, `getCachedSuppliers`
(`localRead.ts:842-855`) — ID-only, rehydrated through an entity, backing a filter dropdown, **not**
autocomplete. So an autocomplete is **net-new work (~1 day)**, needing a new local
`SELECT DISTINCT prescriber_facility … WHERE prescriber_facility IS NOT NULL AND TRIM(…) <> ''
GROUP BY … ORDER BY MAX(created_at) DESC LIMIT 10` scoped to `branch_id`, a new server endpoint
sibling to `search_customer_prescriptions`, and Pattern B's dynamic-placeholder substitution
(`:847`) so a chosen value stays visible. Tests must cover offline parity.

### 8.4 What the form saves offline, and the "Offline N" chip

Offline save, form 1 (`:564-565`, payload `:544-562`): `writeLocal.prescription({...data, id,
branch_id, organization_id, prescriber_address: null, diagnosis: null, special_instructions: null,
refills_remaining: refillsAllowed, last_refill_date: null, status:"active", verified_by: null,
verified_at: null, created_offline_at: now, synced_at: null, created_at: now, updated_at: now})`.
Form 2 (`:212-231`) is the same minus `created_offline_at` and with explicit `sync_status:"pending"`
(`:225-226`). The writer (`localWrite.ts:988-1008`) does two unawaited-together side effects:
`upsertLocal` (`:1005`, forcing `sync_status="pending"` at `:662`) then `appendOutboxEvent` (`:1007`) —
a crash between them leaves a `pending` row with no queued event.

**The "Offline N" chip: NOT FOUND as described.** The literal `Offline` + count does not exist. The
real components are `SyncIndicator.tsx` (mounted `AppShell.tsx:435`): the bare count badge at
`:142-150` and the label cascade at `:86-104` — where **`status === "offline"` short-circuits at
`:88` before the `N pending` branch at `:102`**, so while offline you see the word "Offline" and an
unlabelled amber number. The count comes from
`SELECT COUNT(*) FROM event_outbox WHERE status IN ('pending','failed','accepted_deferred')`
(`localDb.ts:2322-2328`), scoped to **nothing** — not branch, org, aggregate or event type. A
prescription contributes exactly 1, indistinguishable from a sale or a drug event. The
prescription-specific offline state lives in `OriginBadge` (`PrescriptionsPage.tsx:70-100`:
Online / Offline pending / Offline conflict / Offline synced).

---

## 9. Design options and recommendation

### P1 — making the device's prescription agree with the server

**(1) Server emits `prescription_refill_used` inside the sale transaction.**
Add a `StockEventEmitter`-style emission next to `sale_created` at `sales_service.py:1268`, reusing
the existing emitter (`app/services/sync/eventlog/stock_emitter.py:326`) and the existing
projectors on both sides — no new consumer needed.
- Online sale: server decrements (`:1136`), emits, every device pulls and applies. Solves P1 outright.
- Offline sale: the device decrements locally **and** the server, on sync, must decrement too. If the
  server also emits a `prescription_refill_used` when it applies the `sale_created`, devices would
  apply a second decrement for their own action unless it is filtered. Needs a rule.
- Two devices: both pull the same event, both converge. **Good.**
- Replay: deduped by `event_log` PK. **Good.**
- Old events: the projector already exists, so nothing to build. **Good.**
- Effort: **small** (~1 day + tests). Risk: the offline round-trip needs care; the emitter must be
  inside the same transaction, and per fact 9 the event id must be derived from the sale id or two
  devices will double-count.

**(2) Device `_saleCreated` also applies the prescription effect idempotently.**
Extend `localProjectors.ts:281-376` to decrement the local row when the sale carries a
`prescription_id`, guarded by `applied_events`.
- Fixes P1 for sales the device made. Does **nothing** for a sale made on **another** device, which
  is the more common case in a multi-branch clinic and the exact S-C scenario.
- Effort: **small**. Risk: moderate — it would double-decrement against a future option (1) unless
  the guard is keyed on something both paths share.

**(3) Derive "used/filled" from linked sales instead of a mutable counter.**
`SELECT count(*) FROM sales WHERE prescription_id = $1` is already available — the FK exists on both
sides (`sales_model.py:182`, `localDb.ts:1671`).
- Kills the entire class of bug: counters cannot drift if there is no counter. Naturally idempotent,
  replay-proof, two-device-safe, and needs no new event.
- Fixes the *display* half of P1 immediately and truthfully.
- Cost: a count query per list row (N+1 unless batched); the POS pre-flight needs it inside the
  offline transaction (doable — `sales` is in the same SQLite DB); the server needs an index on
  `sales.prescription_id` (there is none).
- Effort: **medium** (~2-3 days). Risk: low technically, but it changes the *meaning* of
  `refills_remaining`, which the CheckConstraints, the offline guard SQL and the UI all read.

**(4) Hybrid — server emits the authoritative refill event, device derives "used" from linked sales
for display.**
- Single writer (the server) for the counter; derived value for the UI.
- Handles every case in (1) plus a truthful display. Effort: **medium-high** (~3-4 days).

**Recommendation: (1), with (3) adopted for display only.**

(1) is the smallest change that makes the counter converge, because both projectors and both
whitelists already exist and are already correct — the entire defect is that nobody emits. It also
gives you the audit trail (`last_refill_date`, `verified_by`, `verified_at`) that is currently
written and thrown away. Pair it with (3) for the *display* so the page can show "dispensed N times"
and stop relying on a number that a stale device may have wrong.

Whatever is chosen, one invariant must be written down first: **the refill-used event id must be a
deterministic function of the sale id** (e.g. `sha256(sale_id + ":rx_refill")`). Per fact 9, two
distinct events for one dispense decrement twice, and that is the failure mode that turns a
convenience fix into a controlled-drug incident.

### Facility

- **Free text on `prescriber_address` (recommended).** Zero migrations, zero schema risk, already
  plumbed through all 18 layers. Effort: **~2 hours + tests**. Downside: no structure, no dedupe.
- **Free text on a new `prescriber_facility` column.** 18 layers, one migration each side, plus the
  hardcoded positional-placeholder INSERT at `localProjectors.ts:425-434`. Effort: **~2-3 days**.
  Cleaner semantics; matches the naming the reporter used.
- **A `facilities` table.** Full CRUD, org-scoped, FK. Effort: **~1 week**, plus autocomplete
  (already net-new per 8.3). Not justified until facilities must be validated, reported on, or
  matched to prescribers across devices.

Recommend starting with `prescriber_address`, and only introducing the column if the owner confirms
they want the prescriber's employer as a first-class, reportable field.

### Admin tab

Recommend **(b)**, rendered inside the Admin layout: the page already satisfies the tab contract, the
change is ~30 minutes, and it is the only option that makes the tab bar mean what it says. Keep
`/prescriptions` and the sidebar link so existing deep links keep working. Take (a) instead if the
owner would rather Prescriptions live in exactly one place — then delete the tab and the redirect
together, never one without the other.

---

## 10. Risks

1. **Double dispense from a stale device — the top risk, and it is already reachable.** VERIFIED by
   execution: 3 dispenses against `refills_allowed=2`, and the server accepted two devices dispensing
   the same prescription while its own counter still read 2. There is **no server-side uniqueness on
   (prescription_id, dispense)** and no dispense ledger. Until the server is the single writer, any
   second device is an open double-dispense.
2. **Controlled drugs.** `drugs.controlled_substance_schedule` exists
   (`app/models/inventory/inventory_model.py`). A schedule II+ prescription double-dispensed is a
   regulatory event, not a data-quality one. **Recommendation: treat any prescription for a
   controlled drug as server-authoritative — refuse to dispense it from a stale device, and say so,
   rather than silently allowing the offline path.**
3. **Expiry is unenforced on the device.** VERIFIED by execution: an expired prescription dispenses.
   `expiry_date` is not in the guard SQL, not in the POS pre-flight SELECT, and
   `_prescriptionCreated` fabricates **+90 days** for any event missing one (`localProjectors.ts:446`).
4. **Idempotency by event id only.** VERIFIED by execution. Any design where two producers emit a
   refill event must derive the id from the sale, or refills silently vanish.
5. **Event schema versioning.** Adding a payload key changes `hash_self` (`localWrite.ts:326-334`).
   Old events already sitting in device outboxes will be applied by a new `_apply_created`; `.get()`
   with a default is mandatory (a hard subscript raises `KeyError` on replay of an old event).
   `prescription_schema_version` is `1` on both sides today (`:329,341` and `projectors/prescription.py`
   reads `schema_version`). Whether an additive key requires a bump is unresolved — see
   `docs/decisions/0007-event-schema-hash-chain-dependencies.md`.
6. **Pre-change prescriptions.** 2 live rows, both `filled`, both consistent. The
   `prescriber_license` migration needs no backfill (§8.2). The `prescriber_facility` column is
   additive and nullable, so old rows read `NULL` — every consumer must tolerate that, and the
   autocomplete query must exclude `NULL` and `''` (§8.3).
7. **`prescription_updated` is idempotent only because payloads are absolute.** VERIFIED
   (`localProjectors.ts:480-484`, `projectors/prescription.py:286-292`). The day anyone makes it
   carry a delta, both projectors become replay-unsafe and only `prescription_refill_used` is
   guarded.
8. **The offline local decrement is marked `sync_status='synced'`** (`offlineSalesManager.ts:233`) —
   a local mutation declared already-reconciled. It also sets `last_refill_date`, which never leaves
   the device (absent from the envelope, `localWrite.ts:305-324`).
9. **The outbox append is outside the sale transaction** (`offlineSalesManager.ts:124-126`), so a
   crash loses the event while keeping the decrement.
10. **Stale-device enforcement is only as good as the guard SQL.** The device guard checks
    `status='active' AND refills_remaining > 0` and branch, but **not expiry**, customer, or
    organization. And the pre-flight `SELECT` at `POSPage.tsx:342-345` is not scoped by `branch_id`,
    unlike the transactional guard at `offlineSalesManager.ts:235`.
11. **atlasdb carries E2E residue.** 9 of 10 prescription events in `event_log` use fixture UUIDs
    (`aaaaaaaa-…`, author `44444444…`). Any metric derived from that table is wrong until the
    integration suite is stopped from pointing at atlasdb.

---

## 11. Decisions the owner must make

1. **Refills semantics.** Today `refills_allowed` is the **total dispenses** (live data: allowed 3 /
    3 sales → 0 remaining). Most prescribers and regulators mean *repeats after the first*. Changing
    it is a data migration. Confirm the intended meaning before writing any UI.
2. **P1 approach — (1) server emits, (3) derive for display, or (4) hybrid?** Recommendation: (1)
    + (3)-for-display. Whichever is chosen, confirm the event id will be derived from the sale id.
3. **Controlled drugs: server-authoritative?** Recommendation yes — refuse stale-device dispense for
    any drug with a `controlled_substance_schedule`. Needs your call; it changes offline behaviour.
4. **Should the device be allowed to dispense at all when the server is unreachable?** Today yes,
    guarded only by the local counter. A "fail closed for controlled drugs, fail open for ordinary
    Rx" policy is a policy decision, not a technical one.
5. **Facility: reuse `prescriber_address`, or add `prescriber_facility`?** And confirm the name —
    "facility" already means *our branch* in this codebase.
6. **Admin tab: (b) render inside Admin, or (a) remove?** Recommendation (b).
7. **`schema_version` bump for the additive payload key?** Needs checking against
   `docs/decisions/0007-…`.
8. **Do we fix the four adjacent defects found on the way**, or keep this change narrow?
    `SET_CUSTOMER_ID` not clearing `prescriptionId` (`useCart.ts:222-223`); `OriginBadge` showing
    `Online` for POS-created offline prescriptions (`PrescriptionSelector.tsx:212-230`); UTC date
    defaults (`PrescriptionsPage.tsx:39-47`) and the `formatDate` off-by-one (`:55-57`); no client-side
    `issue < expiry` check.
9. **atlasdb test pollution** — 9 residue prescription events. Should the suite be fenced off from
    atlasdb as part of this work, or separately?

---

## 12. Scratch artifacts created

All under `/tmp/pharmacare-investigation/rx/`. **Nothing was written inside the repo.**

| Path | What it is |
|---|---|
| `rxq.py` | SELECT-only atlasdb helper. Refuses write-shaped SQL and runs every statement in a `READ ONLY` session. Credentials read from `backend.laso/.env`, never printed. |
| `vitest.scenario.config.ts` | Scratch vitest config: `root` stays the UI package, `include` points at /tmp. Plain object export because a /tmp config cannot resolve repo `node_modules`. |
| `scenarios/device-scenarios.test.ts` | 10 device scenarios (S-A, S-B/S-C, S-D ×4, S-E ×3) on real `installRealDb()` + real projectors + real `offlineSalesManager`. |
| `device-scenarios.out` | Captured output of the above (10/10 pass). |
| `server-scenarios.py` | Server scenarios against a disposable Postgres: S-B, S-C, replay semantics (a) true replay and (b) two distinct events, and the P2 empty-licence probe. Real projectors in-process. |
| `server-scenarios.out` | Captured output (all checks pass). |

Also used, pre-existing and outside this directory: `/tmp/pharmacare-investigation/pg.sh` for the
disposable cluster. The cluster's `pgdata` and `pgsock` were **destroyed** after the run
(`pg_ctl stop -m immediate` + `rm -rf`), along with the `rx_scratch` database.

**Safety confirmations.** atlasdb was touched only through `rxq.py` in a `READ ONLY` transaction —
final state re-checked: 2 prescriptions, `event_log` head 104 (growth from the user's own device
activity during the investigation, not from this work; the helper cannot write). The device's
`laso.db` was never opened, copied or read. Repo state unchanged: branch
`scratch/port-stock-emitter` @ `86f00ac`, working tree clean apart from the two pre-existing
untracked investigation docs, 2 stashes untouched, `origin/fix/stock-sync` still `f2ef1b7`. No push.

---

## 13. Open questions

1. **Was P1's prescription actually created offline?** Strongly implied (event seq 97,
   `authored_by` = org id, the `RX-202610041042291` auto-number, and a linked same-day online sale),
   but I did not observe the original session. Worth confirming with Julien.
2. **Is `refills_allowed` = total dispenses intended?** Live data says yes; convention says no. See
   decision 1.
3. **Why did the reporter see "Offline 1"?** No such chip exists (§8.4). Most likely the
   `OriginBadge` "Offline pending" state, or the unlabelled `SyncIndicator` count.
4. **Is there a real double-dispense in production already, or only the counter drift?** The server
   counter is *conservative* for offline sales (it never decrements) and *correct* for online ones, so
   the server has never authorised an over-dispense by itself. The exposure is the **device** guard
   passing a stale count to an offline sale, and the server then accepting it. **This has not been
   audited against actual sale volume.**
5. **`_prescriptionCreated` fabricating +90 days** (`:446`) — is any real event missing
   `expiry_date`, or is this purely defensive? If defensive, it is inventing clinical validity dates.
6. **Should the offline device block or warn on an expired prescription** (currently: neither), and
   does the POS pre-flight's missing `branch_id` scope matter in practice for a single-branch
   install?
7. **Is the legacy `/sync/push` path (`sync_service.py:1975-2021`, which *does* decrement) still
   reachable by any deployed client?** No device code references it, but the endpoint exists.
8. **Does anything outside this repo write `prescriptions`** — a report, an integration, another
   service? Only 9 emitters exist server-side and none is a prescription.
9. **Event schema versioning policy** for additive payload keys — see
   `docs/decisions/0007-event-schema-hash-chain-dependencies.md`.
10. **Should `refills_used` become a real column?** It is currently derived ad hoc as
    `refills_allowed - refills_remaining` at `prescription_endpoints.py:863` and is never displayed.
