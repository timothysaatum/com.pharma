# PharmaCare End-to-End Walkthrough: Drugs, Inventory, Point of Sale

**Date:** 2026-10-01
**Scope:** How the app works across three areas — DRUGS (catalogue), INVENTORY (stock), POINT OF SALE — plus the sync spine that connects them. Written for the owner, before deciding what to fix.
**Method:** Static read of the full code path for each area, plus read-only `SELECT` queries against PostgreSQL `atlasdb` (org `2d060ef8-a302-447c-91f4-b2fd30268341`, branch `Apomuden Pharmacy` / `APOMUDEN-PHARMACY` / `72b2433d-120b-42a2-918b-e6dfcf176b1a`). No code, migration, or data was modified. No tests were run. The device's `laso.db` was never opened; the local SQLite schema is described from the DDL in `ui.laso/src/lib/localDb.ts`.
**Status:** Explanation only. No fixes applied. §7 is an observation list, deliberately without solutions.

**Evidence convention.** Every claim carries a `file:line` or a SQL result, and is tagged **VERIFIED** (read in code or returned by a query) or **INFERRED** (reasoned from verified facts, not directly observed). Where code and live data disagree, both are stated.

---

## 0. Repo state

**VERIFIED** — `git status -b`, `git log`, `git diff`.

- Branch `main`, tracking `origin/main`.
- 3 modified files, uncommitted. None of them touches the three changes asked about:
  - `ui.laso/src/components/layout/SyncIndicator.tsx` (+14/−1) — makes the `health` prop optional.
  - `ui.laso/src/hooks/useSyncStatus.ts` (+21/−4) — defaults `health` to a local `IDLE_HEALTH` constant instead of reading the `syncEngine` singleton.
  - `ui.laso/src/lib/__tests__/sellableQuantityWriter.test.ts` (−3) — removes two unused locals.

| hash | date | subject |
|---|---|---|
| ad97405 | 2026-10-01 | fix bug in sales |
| 3037608 | 2026-10-01 | fix(localdb): give sellable_quantity a real writer |
| a323575 | 2026-09-24 | docs: audit offline-first data paths |
| a13d02b | 2026-09-24 | test: add local E2E runner and baseURL checks |
| 1b9bccc | 2026-09-24 | fix: restore inventory and offline startup behavior |
| a837234 | 2026-09-20 | Bug fixes |
| 8790902 | 2026-09-19 | fix(offline): startup backend probe + heartbeat fix blank pages when offline |
| 7b3fc1c | 2026-09-19 | fix(offline): harden sync engine, local DB resilience, and E2E stability |
| dcb7b97 | 2026-08-26 | fix(conflicts): parse JSONB strings from DB before passing to merge/resolve |
| aae6bc0 | 2026-08-16 | fix(offline): resolve isBackendReachable crash and audit offline data flows |
| 52aed71 | 2026-08-16 | fix(localRead): support sellable_quantity fallback to quantity in getSellableQuantity |
| 04605a4 | 2026-08-16 | feat(offline-first): audit and standardize all read paths to SQLite with event spine projection and E2E verification |
| 3f1b67e | 2026-08-16 | fix(seed): load DATABASE_URL from settings in seed_e2e.py |
| dad0d52 | 2026-08-16 | fix(sync): remove orphaned CR-SQLite triggers in migration v30 and fix pull cursor contiguous advancement |
| cd32283 | 2026-08-16 | fix(lifecycle): resolve navigation rebootstrap, sync flash, and active branch loading flickers |

**(a) `sellable_quantity` writer — PRESENT, committed.** `3037608` added `ui.laso/src/lib/sellableQty.ts` and wired it into `localProjectors.ts:321, 363, 578, 622, 623, 878, 921` and `localWrite.ts:887`. The helper writes the column at `sellableQty.ts:168`. Local schema declaration at `localDb.ts:1507`; one-time backfill in migration v32 at `localDb.ts:2584`.

**(b) Per-event failure accounting — PRESENT, committed.** `syncEngine.ts:436-482` is a per-envelope loop with an inner `try/catch`, calling `recordEventProjectionFailure` (`:473`) and **advancing the cursor past failures** (`:478-480`). The comment at `:460-466` records the prior break-on-first-error behaviour and why it was replaced. The uncommitted `useSyncStatus.ts` edit is unrelated: it stops the hook reading a possibly-undefined `syncEngine.syncHealth`.

**(c) Schema change to `reorder_quantity` — ABSENT.** `git log -S "reorder_quantity" -- backend.laso/app/schemas/drugs_schemas.py` returns only `ce5f745` (the initial import). The `ge=1` constraints are original: `drugs_schemas.py:45` (create) and `:103` (update). No migration touches the column; `4a8c7a6b5ba3:374` created it as a plain `Integer NOT NULL`.

**How the app is launched — VERIFIED** (`ps aux`, `ss -lntp`).

- `pnpm tauri dev` is live (pid 28435) → `vite` on `127.0.0.1:1420` (pid 28625) → `target/debug/pharmacare` (pid 28675). This is a **dev build, not a packaged install**. `tauri.conf.json:8` sets `devUrl: http://localhost:1420`, so the app loads the Vite dev server, which serves `src/` directly with HMR. Every committed frontend change is already in the running app.
- Backend: `uvicorn main:app --port 8000 --workers 2` (pid 13971), launched by `alembic upgrade head && uvicorn …` (pid 4368) — **no `--reload`**, so backend Python changes need a restart.
- `VITE_API_URL` is `http://127.0.0.1:8000` in `ui.laso/.env.local`; `.env` says `:8001`. Vite's env precedence gives `.env.local` priority, so 8000 is live. The CSP in `tauri.conf.json:21` also only allows 8000, confirming 8000 as the dev target.
- Binary mtime `Sep 19 23:17`, `dist/` mtime `Sep 21 21:25` — both stale relative to `3037608`/`ad97405`, and irrelevant because `tauri dev` bypasses `dist/`.

---

## 1. Architecture map

```
┌──────────────────────────────────────────────────────────────────────────┐
│  Tauri desktop shell  (target/debug/pharmacare)                          │
│  ┌────────────────────────────────────────────────────────────────────┐  │
│  │  React SPA — served by Vite dev server on :1420                    │  │
│  │  /pos  /sales  /prescriptions              (RequireAuth)          │  │
│  │  /admin/{drugs,inventory,purchases,contracts}  (RequireManager)   │  │
│  └───────┬──────────────────────────────────┬─────────────────────────┘  │
│          │ HTTP (axios)                   │ local read/write           │
│          │ baseURL = $VITE_API_URL/api/v1 │ (better-sqlite3, sync)     │
│          ▼                                  ▼                           │
│  ┌───────────────────────┐   ┌──────────────────────────────────────┐  │
│  │ FastAPI  uvicorn :8000│   │  Local SQLite  (laso.db, in          │  │
│  │  /drugs /inventory    │   │  OS-keystore-backed store plugin)    │  │
│  │  /sales /purchase-    │   │   drugs, drug_categories,            │  │
│  │  orders /contracts    │   │   branch_inventory, drug_batches,    │  │
│  │  /sync/events (pull   │   │   sales, prescriptions, customers,    │  │
│  │  and push, same path) │   │   price_contracts, purchase_orders,  │  │
│  └───────┬───────────────┘   │   event_outbox, sync_meta,           │  │
│          │ SQLAlchemy        │   stock_leases, sync_event_failures  │  │
│          ▼                   └───────────▲──────────────────────────┘  │
│  ┌───────────────────────┐               │ replay                     │
│  │ PostgreSQL  atlasdb   │   ┌───────────┴──────────────────────────┐  │
│  │  drugs, branch_       │◄──┤  localProjectors.ts  (device)        │  │
│  │  inventory, drug_     │   │  applyEventLocally(envelope)         │  │
│  │  batches, sales,      │   │  25 event types; unknown types are   │  │
│  │  prescription_items,  │   │  console.warn and dropped while the   │  │
│  │  price_contracts      │   │  cursor still advances               │  │
│  │  event_log  ◄── spine │   └──────────────────────────────────────┘  │
│  │  (org-scoped seq,     │                                          │
│  │   SHA-256 chained)    │   ┌──────────────────────────────────────┐  │
│  │  inventory_movements  │   │  syncEngine.ts (device)              │  │
│  │  stock_adjustments    │   │   push: outbox → POST /sync/events   │  │
│  │  sale_item_batch_     │   │   pull: GET /sync/events?after_seq=  │  │
│  │  allocations          │   │   cursor: sync_meta.event_pull_seq   │  │
│  └───────────────────────┘   └──────────────────────────────────────┘  │
│                                ┌──────────────────────────────────────┐  │
│                                │  Server projectors (same events)     │  │
│                                │   sale, drug, drug_category,         │  │
│                                │   customer, prescription,             │  │
│                                │   drug_batch, branch_inventory,      │  │
│                                │   stock, stock_transfer, po           │  │
│                                └──────────────────────────────────────┘  │
└──────────────────────────────────────────────────────────────────────────┘
```

**Arrow types.** React → FastAPI is HTTP. React → SQLite is a local synchronous call through `getDb()` (`localDb.ts`), no network. FastAPI → Postgres is SQLAlchemy. Device → server and server → device both use `/api/v1/sync/events`; the HTTP method determines the direction.

### 1.1 The rule that decides server vs local

There is no single switch. Two independent mechanisms — **VERIFIED**.

1. A module-level reachability flag in `api/client.ts`:
   - `isBackendReachable()` (`:32-37`) — false if `!navigator.onLine`, else the cached `backendReachable`.
   - `isBackendKnownUnreachable()` (`:40-45`) — the inverse test.
   - `markBackendOffline()` (`:52-59`) is called from exactly one place, the axios response interceptor (`:108-110`), when `isOfflineError(err)` is true. `markBackendOnline()` (`:61-68`) fires on **every** successful response (`:104`).
   - `isOfflineError()` (`:277-289`) returns **true for any 5xx**. A 4xx with a body returns false. `ECONNABORTED` (timeout) returns false.
   - `probeBackendNow()` (`:328-343`) hits `/health` at startup; `startBackendHeartbeat()` re-probes every 15 s (`:353-358`).
2. A `withTimeout` wrapper (`lib/withTimeout.ts:42-130`) that, on `isBackendKnownUnreachable()` or a thrown error, returns the local-SQLite result with `isFromCache: true`. Per-page timeouts: Drugs 10 s, Contracts 12 s, Inventory and Sales History 15 s.

| Page / view | Server first? | Local fallback? | On 4xx | On 5xx | Network down | What the user sees |
|---|---|---|---|---|---|---|
| POS product list | yes, `GET /inventory/branch/{id}` (`DrugSearchPanel.tsx:181`) | yes, `localRead.getBranchInventory` (`:154`) | red banner (`:239`) | silently local (`:211-233`) | local | `No drugs match your search` (`:339`) |
| POS cart stock check | **never** — local SQLite only | n/a | n/a | n/a | n/a | cart validation errors, §4.3 |
| POS contract list | yes (`:180`) | yes (`:170`) | silent | silent | local | `— Select contract —` |
| POS checkout | yes, `POST /sales/` (`:535`) | offline path (`:516`) | server `detail` in red banner | **recorded offline** | recorded offline | green "Sale Complete" |
| Drugs list | yes (`:148`) | yes | red banner **+** "No drugs found" | silently local, amber clock badge | local | "No drugs found. Add your first drug…" (`:415`) |
| Inventory · All Stock | yes (`:1021`) | yes (`:1000`) | red banner (`:1376`) | silently local | local | `No inventory data available offline…` (`:1410`) |
| Inventory · Low Stock | yes (`:1081`) | yes (`:1074`) | **swallowed**, `console.debug` (`:1090`) | swallowed | swallowed | `All stock levels are healthy ✓` (`:1552`) |
| Inventory · Expiring | yes (`:1113`) | yes (`:1102`) | **swallowed** (`:1126`) | swallowed | swallowed | `No batches expiring within 90 days ✓` (`:1633`) |
| Inventory · Valuation | yes (`:1144`) | yes (`:1138`) | visible banner (`:1691`) | banner after one local try | banner | `Could not load valuation report` |
| Purchases list | yes (`usePurchaseOrders.ts:94`) | yes (`:112`) | red banner | local fallback | local | `No purchase orders` (`:274`) |
| Purchases receive | yes, `POST /purchase-orders/{id}/receive` | **none** | red banner in modal | red banner | red banner | red banner (`ReceiveGoodsModal.tsx:140`) |
| Contracts list | yes (`:141`) | yes | red banner (`:333`) | silently local | local | `No contracts found` (`:353`) |
| Prescriptions list | yes (`:164`) | yes (`:169`) | red banner (`:644`) | local | local | `No prescriptions found.` (`:676`) |
| Sales History list | yes (`:925`) | yes (`:952`) | red banner (`:1161`) | silently local | local | `No sales found` (`:1218`) |

### 1.2 The tenant model

Three levels — **VERIFIED** (`models/user/user_model.py`, `core/deps.py`).

- **Organization** — the tenant. `Drug.organization_id` is a non-null FK with `ON DELETE CASCADE` (`inventory_model.py:113-118`). Every catalogue and inventory query filters on `current_user.organization_id`, e.g. `drug_service.py:191`. A user can never see another org's rows.
- **Branch** — a physical location inside the org. This org has exactly one. Access is enforced by `verify_branch_access` (`deps.py:271-298`): super admins pass any branch; a user with an **empty** `assigned_branches` array gets 403 "No branches assigned. Contact an administrator." (`:286-291`); anyone else must have the branch id in the list.
- **User** — `assigned_branches` is a `UUID[]` column (`user_model.py:162`); `has_branch_access()` does a string comparison (`:305-307`).

**Active branch.** Stored at key `session.branch_id` (`lib/storage.ts:136`), written only by `setActiveBranch` / `clearTokens` (`:231`, `:221`); in Tauri it lives in the store plugin, in a browser it is JSON in `localStorage` (`:83-107`). Held in Zustand as `activeBranchId` (`stores/authStore.ts:23`). Auto-selected when the user has exactly one assigned branch (`authStore.ts:206-212`); restored on start only when `setupState === "ready"` (`:139`); otherwise chosen via `BranchSelector`, filtered to `user.assigned_branches` (`components/auth/BranchSelector.tsx:20-22`). `setActiveBranch` (`authStore.ts:259-268`) persists the id, then calls `syncEngine.stop()` + `syncEngine.start(branchId, organization_id)`. **It does not verify the user is assigned that branch** — only the two pickers filter. Changing branch wipes the cart and shows "Branch changed — cart cleared. Please review stock at the new branch." (`POSPage.tsx:604`).

**What a user with `assigned_branches` sees.** Server-side, only queries for a branch in their list. Client-side, the switcher in `AppShell` lists only assigned branches for non-managers (`AppShell.tsx:130-165`). One inconsistency: `canEdit` on the Drugs page grants edit rights to a user with **zero** assigned branches (`DrugListPage.tsx:69-72`, `DrugForm.tsx:113-116`), which the Purchases page treats as an error state instead (`PurchasesPage.tsx:66-67`).

---

## 2. Drugs

### 2.1 What a "drug" is

The model is `Drug` in `backend.laso/app/models/inventory/inventory_model.py:90-322` — **not** in `pharmacy_model.py`, which supplies only `Organization` and `Branch`. The `drugs` table was created in `migrations/versions/4a8c7a6b5ba3_initial_tables.py:352-428`; `drug_categories` in the same file at `:205-236`. Later drug-touching migrations: `7e8f9a0b1c2d` and `fa1b2c3d4e5f` (org-scoped unique sku/barcode), `b2c3d4e5f6a7` (adds `version_vector`).

| Purpose | Columns |
|---|---|
| Identity | `id` (uuid PK), `organization_id` (FK cascade), `name` (varchar 255, required), `generic_name`, `brand_name`, `sku` (100), `barcode` (100), `ndc_code` (50) |
| Pricing | `unit_price` (numeric 10,2, required, DB CHECK `>= 0`), `cost_price` (nullable, CHECK `>= 0`), `markup_percentage` (5,2, nullable), `tax_rate` (5,2, NOT NULL, app default 0) |
| Classification | `category_id` (FK `SET NULL`), `drug_type` (varchar 50, DB CHECK IN `prescription/otc/controlled/herbal/supplement`), `dosage_form`, `strength`, `manufacturer`, `supplier`, `controlled_substance_schedule` (10), `unit_of_measure` (default `'unit'`) |
| **Stock rules** | `reorder_level` (int NOT NULL, no DB default), `reorder_quantity` (int NOT NULL, no DB default), `max_stock_level` (int, **nullable**) |
| Flags | `requires_prescription` (bool, default false), `is_active` (bool, default true), `is_deleted` (bool, default false) |
| Sync | `sync_version` (bigint), `sync_status` (varchar 20), `last_synced_at`, `sync_hash` (64), `version_vector` (text, default `'{}'`) |
| Audit / search | `created_at`, `updated_at`, `deleted_at`, `deleted_by`, `search_vector` (text) |

**The three stock-rule columns, and what actually reads them:**

| Column | Default | Read by | Drives |
|---|---|---|---|
| `reorder_level` | 10 (`inventory_model.py:222`, `drugs_schemas.py:44`, `DrugForm.tsx:42`) | `drug_service.py:272, 283`; `inventory_service.py:358, 423, 1718, 1732, 1764, 2005-2022, 2139, 2160`; `sales_service.py:1063, 1084`; `reports_service.py:215-240`; `branch_service.py:474` | The low-stock threshold. `inventory_service.py:1732` filters `combined_available <= reorder_level`; `DrugWithInventory.needs_reorder` is `total_quantity <= reorder_level` (`drugs_schemas.py:138-142`). |
| `reorder_quantity` | 50 (`inventory_model.py:229`, `drugs_schemas.py:45`, `DrugForm.tsx:43`) | `inventory_service.py:1719, 1765-1767, 2156, 2161`; `sales_service.py:1080, 1085` | Displayed as "recommended order quantity" in the low-stock report and embedded in alert text. **It never blocks or triggers anything.** |
| `max_stock_level` | none | `purchase_order_service.py:826-832`, and nowhere else in the repo | A soft warning appended to the receive response. The guard is `if drug and drug.max_stock_level and inventory:` — a truthiness test, so `0` and `NULL` both mean "no cap". It never rejects a receipt. |

**Never-read fields.** `search_vector` is populated by a SQLAlchemy `before_insert`/`before_update` listener (`inventory_model.py:326-338`) that builds a plain space-joined string; live values are literally `Amoxicilin Amoxicilin Amoxicilin`. A GIN trigram index `idx_drug_search` sits on it, but the search path uses `ILIKE` (`drug_service.py:199-210`), so nothing queries it. `ndc_code`, `description`, `usage_instructions`, `side_effects`, `contraindications`, `storage_conditions` are stored and length-validated and never read by any feature. There are **zero DB triggers** on `drugs` or `drug_categories` (VERIFIED: `pg_trigger WHERE NOT tgisinternal` returns nothing).

### 2.2 Lifecycle

| Action | Route | Endpoint | Service | DB write | Event? |
|---|---|---|---|---|---|
| Create | `POST /api/v1/drugs` | `drug_endpoints.py:115` | `drug_service.py:56` | `Drug(id=uuid4(), …)` `:132-137`, `mark_as_pending_sync()` `:139`, commit at endpoint `:146` | **yes**, `drug_created` `:148` |
| Update | `PATCH /api/v1/drugs/{id}` | `:554` | `:292` | `setattr` loop `:359-360`, commit `:365` then again at `:593` | **yes**, `drug_updated` `:584` |
| Deactivate | no dedicated route — `PATCH` with `is_active: false` | — | same as update | same | same |
| Soft delete | `DELETE /api/v1/drugs/{id}` | `:598` | `:428` | `is_deleted=True, deleted_at, deleted_by` `:471-475` | **no event** |
| Hard delete | `DELETE …?hard_delete=true` | `:598` | `:468-469` | `db.delete` | **no event** |
| Bulk update | `POST /api/v1/drugs/bulk-update` | `:361` | `:370` | `setattr` loop `:410-411` | **no event** |
| Import | `POST /api/v1/drugs/import` | `:393` | `:481` | savepoint `:501`, then `create_drug` per row | **no event** |
| List | `GET /api/v1/drugs` | `:162` | `search_drugs` `:171` | read only | — |
| Categories | `POST` `:234`, `PATCH` `:316`, `DELETE` `:346` | — | `:529, 610, 701` | — | create + update **yes**; **delete no** |

**How the device learns.** The four drug events reach a device via the pull loop and land in `localProjectors.ts:628` (`_drugCreated`, 32-column insert) and `:687` (`_drugUpdated`, full-column update). Deletes and bulk operations never arrive.

**UI paths.** Create/edit `components/drugs/DrugForm.tsx:176` → `POST /drugs` (`api/drugs.ts:58`) / `PATCH` (`:63`); deactivate toggle `DrugListPage.tsx:241-257`; import `components/drugs/DrugImportWizard.tsx:33-64`. **None writes to local SQLite and none authors an outbox event** — the device has no drug event builder at all (`localWrite.ts` has 7 builders; none is for drugs). A drug created while offline cannot be created; the request fails.

`drugApi.remove` (`drugs.ts:68`), `bulkUpdate` (`:77`), `searchAdvanced` (`:94`) and `removeCategory` (`:141`) have **no UI caller**.

### 2.3 Validation

`BaseSchema` (`base_schemas.py:19-27`): `from_attributes`, `validate_assignment=True`, `str_strip_whitespace=True`. `Money` (`:11-15`) is `Annotated[Decimal, ge=0, 2dp, 12 digits]`.

`DrugBase` (`:18-58`) is shared by `DrugCreate` (**input**) and `DrugResponse` (**output**). Notable: `name` 1-255; `drug_type` is a **regex pattern**, not a `Literal` (`:24-28`); `reorder_level` `ge=0` (`:44`); **`reorder_quantity` `ge=1` (`:45`)**; `max_stock_level` `Optional[int] ge=0` (`:46`).

`DrugCreate` (`:60-76`) adds `organization_id` required plus two validators: SKU/barcode must match `^[A-Za-z0-9\-_]+$` (`:64-69`), and prices capped at 1,000,000 (`:71-76`).

`DrugUpdate` (`:79-112`) **extends `BaseSchema` directly, not `DrugBase`**. Consequences, VERIFIED by class inheritance:
- No SKU/barcode character validator. `PATCH {"sku": "A B"}` succeeds where `POST` returns 422.
- No price cap.
- `reorder_level` `ge=0` (`:102`), `reorder_quantity` `ge=1` (`:103`), but **`max_stock_level` has no `ge=0`** (`:104`) — negatives accepted.
- `tax_rate` has `le=100` (`:101`) while `DrugBase` does not — POST accepts 500, PATCH rejects it.

`DrugResponse` (`:115-128`) is output-only and does **not** include `is_deleted`, `deleted_at`, `deleted_by`, `version_vector`, `sync_hash`. The client type expects the first three and fabricates `is_deleted: false` (`DrugSearchPanel.tsx:101-103`).

`DrugWithInventory` (`:131-142`) is output-only, with `@computed_field needs_reorder` at `:138-142`.

Client-only rules with no server equivalent: `DrugForm.tsx:40-41` caps markup and tax at 100; `superRefine` at `:54-63` requires a DEA schedule when `drug_type === "controlled"`; `:170-174` force-enables `requires_prescription` for prescription/controlled. **The server enforces none of these.**

`BulkDrugImport` (`:198-200`) has `min_length=1` and **no upper bound**; `BulkDrugUpdate` is capped at 100 (`:194`).

### 2.4 How the catalogue list is built

**Online.** `DrugListPage.tsx:148` → `withTimeout(10s)` → `GET /api/v1/drugs?page&page_size&search&drug_type&category_id&is_active&branch_id` → `drug_service.search_drugs:171`. Predicates: org match (`:191`), `is_deleted == False` (`:194`), `is_active` (`:196-197`), `ILIKE` across name / generic / brand / sku / barcode / manufacturer (`:199-210`), category (`:213`), drug_type (`:216`), requires_prescription (`:219`), min/max price (`:222, :225`), manufacturer (`:228`), supplier (`:231`). Ordered `Drug.name` (`:233`). **Pagination is in Python, not SQL** — `paginate_list` loads every matching row then slices a list (`pagination.py:234-238`), and `total` is `len(items)`.

**Offline.** `localRead.searchDrugs:312-368`. `is_deleted = 0` (`:319`); a `branch_id` argument triggers a `LEFT JOIN branch_inventory` that **filters the list** (`:323-327`) — the server does not. Ordered `updated_at DESC` (`:363`).

**Why it can show zero drugs** — all ten verified:

1. Org mismatch (not UI-controllable).
2. `is_deleted = true` — no endpoint overrides it; `include_deleted` is not exposed over HTTP and defaults false (`drug_service.py:183`).
3. The "Active & Inactive" dropdown option (`DrugListPage.tsx:371`) sends no `is_active` param, so the backend default `is_active=True` (`drug_endpoints.py:168`) applies. The label promises both; online you get active only, offline both.
4. `?is_active=` (empty) → 422, not "all".
5. A filter combination matching nothing — the empty state says "No drugs found" with no mention that a filter caused it (`:412-421`).
6. Search string matching nothing.
7. Offline / 5xx / timeout **and** the active branch has no `branch_inventory` rows → the offline join filter empties the list, with the generic message, unlike Inventory which has an explicit offline string.
8. A 4xx such as 403 → red error banner **and** "No drugs found" simultaneously (`:181-186`, `:412`).
9. 5xx or timeout → `withTimeout` returns local with `isFromCache: true` (`withTimeout.ts:100-120`); the only signal is an amber clock badge reading "just now" (`DataFreshnessIndicator.tsx:65-74`).
10. The category tree failed to load → `filterCategory` is empty and `useCategories.ts:238-244` never surfaces the error.

### 2.5 Live data — all 6 drugs

`SELECT … FROM drugs WHERE org_id='2d060ef8-a302-447c-91f4-b2fd30268341'`:

| name | unit_price | cost | markup | category | drug_type | Rx | active | reorder_level | reorder_quantity | max_stock | sync_status | sync_version | created |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Amoxicilin | 30.00 | 25.00 | 20.00 | Antibiotic | prescription | t | t | 10 | 500 | 0 | pending | 3 | 09-19 04:21 |
| Gebedol | 5.00 | 3.00 | 66.67 | Analgesic | otc | f | t | 10 | 300 | 0 | pending | 1 | 09-19 04:19 |
| Ibuprofen-0561 | 25.00 | null | null | — | otc | f | t | **0** | **0** | null | synced | 1 | 09-24 06:26 |
| Minoxidil Oil | 120.00 | 100.00 | 20.00 | Supplement | supplement | f | t | 10 | 50 | 0 | pending | 1 | 09-19 04:24 |
| Paracetamol 500mg | 10.00 | 7.00 | 42.86 | Analgesic | otc | f | t | 10 | 200 | 0 | pending | 2 | 09-19 04:16 |
| Paracetamol-9014 | 20.00 | null | null | — | otc | f | t | **0** | **0** | null | synced | 1 | 09-24 06:25 |

All six: `tax_rate 0.00`, `is_deleted f`, `barcode` null or empty. Categories: 3, all level-0 roots, all `sync_status pending`.

**Two rows violate the API rule.** `Ibuprofen-0561` and `Paracetamol-9014` have `reorder_quantity = 0`, which `ge=1` (`drugs_schemas.py:45, :103`) would reject. Both also have **zero `event_log` rows** for their aggregate ids, so they did not come through `POST /drugs` — a direct SQL or fixture insert. No DB CHECK exists on the column. See §7.1.

---

## 3. Inventory

**The headline finding for this area: `sellable_quantity`, `valid_batch_qty`, `combined_qty` and `available_quantity` are not columns.** `\d branch_inventory` returns 14 columns and none of them is any of those. Each is computed on the fly, from different sources, with different expiry boundaries. There are **zero triggers** on `branch_inventory`, `drug_batches`, `inventory_movements`, `stock_leases`, `drugs` or `drug_categories`.

### 3.1 The model

| Table | Purpose | Key columns | Written by | Read by |
|---|---|---|---|---|
| `branch_inventory` | Per (branch, drug) on-hand aggregate. Docstring: "optimized for fast queries and offline sync" | `id`, `branch_id`, `drug_id`, `quantity`, `reserved_quantity`, `location`, `selling_price`, `version_id`, sync columns | **16 writers, no single owner.** Re-sum from batches: `create_batch:1266`, `update_batch:1421`, `consume_from_batch:1546`, `_apply_adjustment:2378`, `refund_sale:1693`. Blind increment/decrement: `receive_goods:666`, `transfer_stock:1009/1013`, `process_sale:1036`, `_push_drug_batch:2942/2961`, all 5 projectors. Client value verbatim: `_push_branch_inventory:3270` | 11 read paths, §3.2 |
| `drug_batches` | Per-lot stock; FEFO source of truth. Docstring: "critical for regulatory compliance" | `id`, `branch_id`, `drug_id`, `batch_number` (**indexed, not unique**), `quantity`, `remaining_quantity`, `expiry_date` (NOT NULL, indexed), `cost_price`, `selling_price`, `supplier`, `purchase_order_id` | `create_batch:1229`, `update_batch:1409`, `consume_from_batch:1520`, `transfer_stock:890/906`, `_apply_adjustment:2189/2200/2275/2329`, `refund_sale:1605-1628`, `receive_goods:731-764`, `process_sale:971`, 4 projectors | FEFO allocation, every stock report, all re-sums |
| `inventory_movements` | Immutable audit ledger. Docstring: "the durable explanation for every stock change" | `movement_type` (11-value CHECK), signed `quantity_change`, before/after for aggregate and batch, `unit_cost`/`unit_price`, `source_type`/`source_id`, `reference_number`, `occurred_at`, `context_metadata` | **exactly one function**, `_record_inventory_movement` (`inventory_service.py:104-159`), plus raw SQL in 3 projectors | **nothing. Zero SELECTs anywhere in the app.** |
| `stock_leases` | Offline terminal claim. Docstring: "prevents offline multi-terminal overselling" | `branch_id`, `drug_id`, `terminal_id`, `leased_quantity`, `consumed_quantity`, `expires_at`, `status` | `lease_service.py:66` only | `_sellable_qty.py:44-56`, `reconciliation_service.py:68-78` |
| `reserved_quantity` | a column on `branch_inventory`, not a table | int, CHECK `0 <= reserved <= quantity` | `reserve_inventory:1069` `+=`, `release_reserved_inventory:1115` `-=`, sale `+=` then `-=` in one transaction (`sales_service.py:675, 1037`) | every `available_quantity` |

Two further tables that matter and were not in the original brief:

- **`stock_adjustments`** (16 rows) — the "who did it" log. But `sales_service.py:1051` writes `adjustment_type="correction"` for **every sale**, with reason `f"Sale {sale_number}"` and a comment at `:1044` saying "'correction' is the model-valid type for sale-driven deductions". So 11 of 16 rows are sales, and you cannot tell a stocktake correction from a sale by type.
- **`sale_item_batch_allocations`** (11 rows) — the sale→lot trace, which is what lets a refund restock the exact lot it came from.

`branch_inventory` deliberately has **no UNIQUE on (branch, drug)** — `branch_inventory.py:93-94` explains that CRR conflict resolution must retain concurrent offline rows. Duplicates are possible by design, and every read path uses `scalar_one_or_none()`.

`stock_leases` has **no FKs and no CHECKs in the live database**: migration `f7a8b9c0d1e2:19-33` creates it with raw `op.execute` and no `REFERENCES`/`CHECK` clauses, while the model declares 2 FKs and 4 CHECKs (`stock_lease.py:26, 32, 71-77`). The table has 0 rows.

### 3.2 Every stock number, with its formula

| Name | Formula | Where |
|---|---|---|
| `quantity` | none — a stored mutable int, 16 writers, only invariant `>= 0` | `branch_inventory.quantity` |
| `valid_batch_qty` | `SUM(drug_batches.remaining_quantity) WHERE same drug+branch AND remaining_quantity > 0 AND (expiry_date IS NULL OR >= today)` | SQL scalar subquery `inventory_service.py:296-308`, labeled `:321`. **Never stored, never returned** — `BranchInventoryWithDetails` (`:403-427`) does not set it. |
| `combined_qty` | `COALESCE(NULLIF(valid_batch_sum, 0), branch_inventory.quantity)` | `inventory_service.py:315-318`, written into the response as `quantity` at `:408` |
| `available_quantity` | `max(0, quantity − reserved_quantity)` | Python `@computed_field`, `inventory_schemas.py:49-53`. Inlined identically at `inventory_service.py:798, 1059` and `sales_service.py:163, 653`. **Never subtracts expired lots or other terminals' leases.** |
| `reserved_quantity` | stored int | see above |
| `sellable_quantity` | `MAX(0, SUM(unexpired non-empty batch remaining) − SUM(leased−consumed for OTHER terminals, active, not past expires_at))` | `_sellable_qty.py:23-38` + `:44-56` + Python clamp at `:62-66`. **Not a server column** — a wire field declared `sellable_quantity: int = 0` at `inventory_schemas.py:47` with no ORM attribute behind it, so `model_validate(row)` always yields 0. Only `/sync/pull` injects a real value (`sync_service.py:653-661`). |
| low-stock "available" | `combined_qty − reserved_quantity` | `inventory_service.py:1708-1711` — a **third** formula |
| valuation "value" | `cost_price × quantity` and `selling_price × quantity`, where `quantity` is the **stored** `BranchInventory.quantity` and `cost_price` is **`Drug.cost_price`** (the catalogue average), not `DrugBatch.cost_price` | `inventory_service.py:1944-1964`, `:1931` |
| POS "N available" | `item.valid_batch_quantity ?? item.available_quantity ?? item.quantity`. Online the server sends neither of the first two, so it is `combined_qty`. Offline `valid_batch_quantity` is aliased to the raw `bi.quantity` and always wins over the correctly-computed `available_quantity` | `DrugSearchPanel.tsx:174`; `localRead.ts:958, 997, 998` |

**What happens when batches and `quantity` disagree.** Nothing rejects the disagreement — no trigger, no constraint spans the two tables. Then six read paths resolve it **six different ways**:

| Read path | Source of truth |
|---|---|
| `GET /inventory/branch/{id}` (All Stock) | batches win if `valid_batch_sum > 0`, else stored `quantity` |
| `GET /inventory/low-stock` | batches win if `> 0`, minus reservations |
| POS cart `sellable_quantity` (via `/sync/pull`) | **batches always win**; `quantity` is never consulted |
| `GET /inventory/reports/valuation/{id}` | **stored `quantity` always wins**; batches never consulted |
| `POST /sales` | both checked independently, two separate 400s |
| `POST /inventory/reserve`, `/transfer` | stored `quantity` only |

So with `quantity=150` and batches summing 100, the owner sees **100** on All Stock, **100** in the POS cart, and **150 units of value** on Valuation, from one row, in one minute.

Worse, `_recalculate_inventory_quantity` (`inventory_service.py:2037-2042`) re-sums **with no expiry filter** and writes **no ledger row of its own** — the caller records the *recalc* as if it were the user's operation. A batch edit that snaps 150→100 shows up in `inventory_movements` as a `correction` of −50 against a lot nobody opened. The docstring's promise at `ledger.py:26-30` is not kept.

### 3.3 How stock gets IN

| Path | Route | Service | `branch_inventory` | `drug_batches` | `inventory_movements` | Event? |
|---|---|---|---|---|---|---|
| Add stock (manual) | `POST /inventory/batches` (`inventory_endpoints.py:327`) | `create_batch:1128` | re-sum `:1266` | find-or-append by (branch, drug, batch_number) `:1229` | `purchase_receipt` `:1305` | **no** |
| PO create | `POST /purchase-orders` (`:221`) | `create_purchase_order:167` | **none** — a PO is an intention, not stock | none | none | no |
| PO receive | `POST /purchase-orders/{id}/receive` (`:447`) | `receive_goods:530` | `+= quantity_received` blind `:666` | find-or-append `:711-764` | `purchase_receipt` `:786` | **no** |
| Adjustment (+, return / correction) | `POST /inventory/adjust` (`:231`) | `_apply_adjustment:2064` | `+= delta` then re-sum `:2129, :2378` | earliest-expiry unexpired lot `:2175`; if none, fabricates `ADJ-YYYYMMDD` expiring in 10 years `:2200` | yes | **no** |
| Transfer | `POST /inventory/transfer` (`:274`) | `transfer_stock:737` | `src = prev − qty`, `dst = prev + qty` `:1009/1013` | FEFO across source lots, dest clone `:890-927` | **two rows per lot** | **no** |
| Import / seed | — | `catalog_seed/service.py:286-321` | insert | insert, `today + 730 days` | **none** | no |
| Offline push (legacy) | `POST /sync/push` | `sync_service.py:2927` | `+= qty` only when `sync_protocol_version == 2` (`:2942`) | batch row only | `purchase_receipt` `:2985` | n/a |
| Offline push (row) | — | `sync_service.py:3200` | **client value verbatim** `:3270` | **none** | **none** | n/a |

**Not one inventory endpoint in the entire API emits an event.** `ServerEventEmitter` is called from exactly three modules: `customer_endpoints.py:125, 376, 421`, `drug_endpoints.py:148, 255, 329, 584`, and `sales_service.py:1284`. The `branch_inventory`, `drug_batch`, `stock` and `stock_transfer` projectors exist and are registered, but on the server they can only ever be fed by a *client* push. **Every server-side stock change is invisible to every other terminal.** Live `event_log` confirms: 8 `branch_inventory_updated`, 1 `drug_batch_created`, 10 `sale_created`, and **zero** `stock_adjusted` and zero `stock_transfer`, against 16 `stock_adjustments` rows in the database.

Two more gaps on the receive path: `receive_goods` never sets `DrugBatch.selling_price` (`:748-762`), so PO-received lots have `selling_price = NULL` and are skipped by the price resolver — **VERIFIED live**: Amoxicilin lot `23442` (the only lot with a `purchase_order_id` and a `supplier`) is NULL while the manual lot `BATCH2026` is 30.00. And it overwrites `Drug.cost_price` with a weighted average (`:815-823`), the only place that column ever moves after creation.

### 3.4 How stock goes OUT

| Path | Route | Batch selection | Writes | Event? |
|---|---|---|---|---|
| Sale (online) | `POST /sales/` (`sales_endpoints.py:34`) | **FEFO**: earliest `expiry_date` first, `remaining_quantity > 0 AND expiry_date > date.today()`, under `FOR UPDATE` (`sales_service.py:937-947`). Spills across lots, `take = min(remaining, need)` (`:964`). First lot touched becomes `SaleItem.batch_id` (`:1033`). | aggregate reserved `+=` `:675` then `= running − qty` `:1036`; `batch.remaining -= take` `:971`; `stock_adjustments` `correction` `:1046`; `sale_item_batch_allocations` `:977`; `inventory_movements` `sale` `:997` | **yes**, `sale_created` `:1284` |
| Sale (offline) | `POST /sync/events` → `SaleProjector` | FEFO, but against `authored_at` not projection time (`_fefo.py:39-41`). The projector applies the **client's** allocations rather than `fefo_allocate`'s output. | batch `:485-490`, aggregate `:549`, movements, adjustments, lease `consumed_quantity` `:682` | n/a |
| Sale return | `POST /sales/{id}/refund` (`:278`) | **exact reversal**, not FEFO — allocations come from `sale_item_batch_allocations` (`:1540-1567`) so each unit returns to the identical lot; if the lot is gone it fabricates `RETURN-{sale}-{item8}` (`:1605-1623`) | restores both tables, `refund` movements | **no** |
| Expiry write-off | `POST /inventory/adjust` with type `expired` | two phases: already-expired lots first (`:2256-2306`, `expiry_date <= today`), then unexpired (`:2310-2321`) | aggregate re-sum `:2378` | **no** |
| Batch consume | `POST /inventory/batches/{id}/consume` (`:456`) | **none — the client names the lot**; 400 if `expiry_date <= today` (`:1503`) | batch `:1520`, aggregate re-sum `:1546`, movement `batch_consume` `:1552`. **No `stock_adjustments` row.** | **no** |

**The expired-batch boundary is inconsistent by design.** The dispensing path uses strict `> date.today()`, so a lot expiring *today* is already invisible to a sale. Reporting uses `>= today` so it appears in warnings. The convention is documented at `inventory_service.py:26-28`.

**There is no scheduled expiry job.** No cron, no APScheduler, no `create_task` outside the rate-limit cleanup (`app/middleware/rate_limit.py:40`). Expired stock is never auto-written-off, and only `adjustment_type="expired"` can clear an expired lot (`_apply_adjustment:2256` gates phase 1 on the type; phase 2 requires `expiry_date > today`). A drug whose only lot has expired keeps displaying its full old quantity forever, and no other adjustment type can remove it. Nothing warns except `GET /inventory/expiring/{id}`.

### 3.5 The Inventory page tabs

Tabs are declared once at `InventoryPage.tsx:1250-1255`. There is **no** Movements tab and **no** Alerts tab on this page; the ledger lives on the Audit Log page, and the three alert chips sit at `:1289-1313`. `low_stock` and `expiring` are fetched on mount regardless of which tab is visible (`:1174-1180`).

| Tab | Source | Rule | Offline? | Value column |
|---|---|---|---|---|
| **All Stock** | `GET /inventory/branch/{id}?page_size=25` | `combined_quantity > 0` (`inventory_service.py:342-344`); `search` ILIKE on name/generic/sku/barcode (`:346-355`); `low_stock_only` → `combined_quantity <= Drug.reorder_level` (`:357`); ordered by name (`:372`) | yes, `localRead.getBranchInventory:902`; offline order is `updated_at DESC` (`:962`) and offline search omits `generic_name` (`:919-926`) | **client-side only**: `available × effective_unit_price` (`InventoryPage.tsx:1438`). Offline the price resolver skips the batch step (`localRead.ts:993`). |
| **Low Stock** | `GET /inventory/low-stock` | `COALESCE(NULLIF(batch_sum,0), quantity) − reserved <= reorder_level` (`inventory_service.py:1708, 1732`); plus `is_active AND NOT is_deleted`; status `out_of_stock` if 0 else `low_stock` (`:1750`); `recommended_order_quantity = reorder_quantity` (`:1767`). No pagination. | yes, `localRead.getLowStock:1065` — but offline filters on `bi.quantity` (`:1072`), **ignores `reserved_quantity` and batches**, has no active filter, computes `recommended = max(0, reorder_quantity − quantity)` (`:1081`) which is a **different formula**, and hard-codes `branch_name = ""` (`:1088`) so the Branch column is blank | — |
| **Expiring Soon** | `GET /inventory/expiring/{id}?days_threshold=90` | `remaining_quantity > 0 AND expiry_date >= today AND expiry_date <= today + 90` (`inventory_service.py:1796, 1813-1818`); `cost_value = cost_price × remaining`, `selling_value = selling_price × remaining`, missing price → 0 (`:1836-1837`) | yes, `localRead.getExpiring:1108`, same 90-day window. Offline `selling_value` is **null** for a priceless lot (`:1139`) and the UI does `Number(item.selling_value ?? item.cost_value ?? 0)` (`InventoryPage.tsx:1669`), so offline a priceless batch shows its **cost** as "Value at Risk" | per-row, from the above |
| **Valuation** | `GET /inventory/reports/valuation/{id}` | `BranchInventory.quantity > 0` (`inventory_service.py:1911-1914`) — **stored quantity, batches never consulted**; price = branch override → FEFO batch → catalogue (`:1932-1943`); `profit_margin = profit / total_cost_value × 100` (`:1967`) — margin on **cost** | yes, `localRead.getValuation:1258` — **no `quantity > 0` filter** (`:1268`), `selling_price = coalesce(d.unit_price, 0)` so the branch override is read but unused (`:1265, 1283, 1285`), and `profit_margin_percentage = profit / total_selling_value × 100` (`:1304`) — margin on **price**. A 20% markup reads 20% online and 16.7% offline. | totals from the response; rows paged client-side 25/page (`:1699-1701`) |

The 90-day expiring window is hard-coded in both paths (`InventoryPage.tsx:1102, 1114, 1115`). No UI control.

### 3.6 Live data

| drug | `bi.quantity` | reserved | `bi.selling_price` | lot | lot remaining | expiry | batch Σ | `valid_batch_qty` | `combined_qty` | `available` | `sellable` | agree? |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Amoxicilin | 247 | 0 | 30.00 | BATCH2026 | 147 | 2030-09-26 | 247 | 247 | 247 | 247 | 247 | **yes** |
| | | | | 23442 (PO, Kinapharma) | 100 | 2033-09-19 | | | | | | |
| Gebedol | 117 | 0 | 5.00 | CAE32423 | 117 | 2032-09-19 | 117 | 117 | 117 | 117 | 117 | **yes** |
| Ibuprofen-0561 | 40 | 0 | 25.00 | BATCH-0564 | 40 | 2028-12-31 | 40 | 40 | 40 | 40 | 40 | **yes** |
| Minoxidil Oil | 100 | 0 | 120.00 | CVDE2435 | 100 | 2032-09-19 | 100 | 100 | 100 | 100 | 100 | **yes** |
| Paracetamol 500mg | 198 | 0 | **11.00** | BATCH2026 | 198 | 2030-09-19 | 198 | 198 | 198 | 198 | 198 | **yes** |
| Paracetamol-9014 | 50 | 0 | 20.00 | BATCH-9015 | 50 | 2028-12-31 | 50 | 50 | 50 | 50 | 50 | **yes** |

**All six agree on every number.** Drift is 0, no expired units, no reservations, no leases. Nothing expires for 822 days, so there is no near-expiry scenario in this data at all.

Two data observations:

- Paracetamol 500mg's branch override is 11.00 while the catalogue says 10.00 and the lot says 10.00. The branch price wins (`inventory_service.py:205-209`), so two sources of truth are live at once.
- `stock_adjustments` totals +673 while `Σ drug_batches.remaining_quantity` is 752 — a **90-unit gap with no ledger row**, matching exactly the 90 units the seed path writes with no audit (`catalog_seed/service.py:286-321`). The arithmetic is verified; attributing the gap to seeding is **INFERRED**.

---

## 4. Point of sale

### 4.1 One sale end to end — online

| Step | What happens | file:line |
|---|---|---|
| Page load | 3 parallel calls: `GET /stats/{branch}` (`:72`), `GET /contracts/available/{branch}` (`:180`), `GET /inventory/branch/{branch}?page_size=30&include_zero_stock=false` (`DrugSearchPanel.tsx:181`). The first two are skipped when unreachable (`:71, :175`); the third switches to local SQLite (`:154`). | `POSPage.tsx:72, 180`; `DrugSearchPanel.tsx:154, 181` |
| Search drug | 300 ms debounce → `fetchDrugs` (`DrugSearchPanel.tsx:125, 256`). Customer typeahead fires only when online and not known-unreachable, 3 s timeout (`CartPanel.tsx:141-151`). | |
| Add to cart | whole row is a `<button>`; click → `onAdd(drug, stockQty)` (`:358`) → `handleAddToCart` (`POSPage.tsx:576`) → reducer `ADD_ITEM` (`useCart.ts:118-144`) sets qty 1, `prescriptionVerified: false`, `batchId: null`. Then `handleAddToCart` **overwrites** POSPage's sellable entry with the search panel's raw figure (`:585-589`). | |
| Stock check | **No HTTP.** 100 ms-debounced `refreshStock` re-runs on every cart/branch change; each line calls `localRead.getSellableQuantity` (`POSPage.tsx:111-114, 121`), pure SQLite (`localRead.ts:1165-1256`). Results → `cart.setStockQuantities` (`:137`). | |
| Price contract | auto-select `is_default` else first (`CartPanel.tsx:384-390`). Side effects on the cart: insurance contract forces `paymentMethod="insurance"`, corporate forces `"credit"`, switching away resets to `"cash"`, both force `amountPaid = 0` (`useCart.ts:189-217`). | |
| Quantity change | `−` → `onSetQuantity(id, q-1)` (`CartPanel.tsx:515`); input → `parseInt(v) || 1` (`:527`); `+` → `Math.min(q+1, maxQty)` (`:532`). Reducer deletes at 0, hard-caps at 1000 (`useCart.ts:152-167, 160`). | |
| Checkout pre-flight | all local, in order: in-flight guard (`:212`), no branch (`:213`), `cart.isValid` (`:218`); then re-query sellable per line and abort on not-stocked (`:234`) / zero sellable (`:240`) / over-available (`:246`); a throw becomes "Unable to verify stock availability. Ensure you are online or synchronize inventory first." (`:253`); then if an Rx is linked, read the **local** `prescriptions` row via a dynamic `import("@/lib/localDb")` (`:292-296`) and check exists / `active` / `refills > 0` / drug coverage (`:298-332`). | |
| Complete Sale | `client_sale_id` from a per-checkout intent (`:260-275`). Exactly **two** HTTP calls: `POST /contracts/verify-eligibility` (`:519-525`), then `POST /sales/` (`:535`). | |
| Server write | `sales_service.process_sale:333` — re-prices from scratch, FEFO under `FOR UPDATE` (`:937-947`), writes `sales`, `sale_items`, `sale_item_batch_allocations` (`:977`), `inventory_movements` (`:997`), `stock_adjustments` (`:1046`), decrements batches (`:971`) and the aggregate (`:1036`), creates `SystemAlert`s, emits `sale_created` (`:1284`). | |
| Receipt number | server-generated `{BRANCH_CODE}-{YYYYMMDD}-{NNNN}` from the latest sale number for that branch/day (`sale_helpers.py:75-110`, called at `sales_service.py:809`). The POS never generates it online. | |
| UI refresh | `setSuccessResult(result)` then `appEvents.emit("inventory:changed")` and `"sales:changed"` (`:538-541`). **The cart is not cleared** — only "New Sale" clears it (`:592-597`). The modal shows the **server's** numbers: "Total charged" = `sale.total_amount` (`SaleSuccessModal.tsx:212`). | |

### 4.2 One sale end to end — offline

The path is chosen before any HTTP: `shouldUseOfflineSalePath` returns true if *any* of `!navigator.onLine`, app-offline, or `!backendReachable` (`offlineFallback.ts:12-18`, called at `POSPage.tsx:507-511`). If the contract needs verification or approval, or is insurance, the path is refused with "This contract requires online verification before checkout." (`:276-284, 513-515`).

One atomic local transaction (`offlineSalesManager.recordSaleTransaction:53-151`), after FEFO allocation computed up front (`:247-278`; it throws before any write if the batches cannot cover the quantity):

| Statement | file:line |
|---|---|
| `INSERT INTO offline_sales` (idempotency key, `sync_status='pending'`) | `:185-189` |
| `INSERT INTO sales` (`items_json`, `sync_status='pending'`) | `:190-194` |
| `UPDATE drug_batches SET remaining_quantity = remaining_quantity - qty WHERE id = ? AND remaining_quantity >= qty` | `:200-210` |
| `UPDATE branch_inventory SET quantity = quantity + delta WHERE … AND quantity + delta >= reserved_quantity`, `expectedRows: 1` | `:214-224` |
| `UPDATE prescriptions SET refills_remaining = refills_remaining - 1` (Rx only) | `:227-241` |

After commit: recompute sellable per drug (`:119-121`) and append one `sale_created` outbox event under a hash-chain lock (`:124-126`). The offline receipt number is invented client-side: `OFFLINE-{branchId8}-{base36 timestamp}-{8 random}` (`POSPage.tsx:266`). The cashier sees "Sale recorded offline - will sync when connection is restored" (`:499`).

**On reconnect:** the engine runs every 30 s and on the `online` window event (`syncEngine.ts:153, 168-176`), pushes up to 500 outbox events to `POST /sync/events` (`:341-369`), and records a per-event verdict (`:382-399`). Because the envelope sets `sync_version: 2` (`localWrite.ts:242`), the server re-runs FEFO itself at projection time (`projectors/sale.py:300, 336-356`) rather than trusting the client. A stuck sale surfaces in the SyncIndicator and can only be abandoned through the manager-gated void dialog.

### 4.3 The product list

**Source:** `GET /inventory/branch/{branch_id}` when online (`DrugSearchPanel.tsx:181`), else `localRead.getBranchInventory` (`:154`). If the HTTP call fails it retries local and shows an error only if that also fails (`:211-238`). Both filter `include_zero_stock=false`.

**"N available"** is rendered at `:394` as `{stockQty} available`, red "Not stocked at this branch" at zero (`:392`). `stockQty` comes from a **separate state map inside the search panel** (`:116`), populated from `item.valid_batch_quantity ?? item.available_quantity ?? item.quantity` (`:174`). Online the server sends neither of the first two, so it is `combined_qty` (batch sum, falling back to stored quantity). Offline `valid_batch_quantity` is aliased to the raw `bi.quantity` (`localRead.ts:958`) and always wins over the correctly-computed `available_quantity` (`:997`) — which nothing reads. **So the green number ignores reserved stock, online and offline, and the cart's `/N` is a different number from a different state map with a different rule.**

The price on each row is not a catalogue row. `inventoryItemToDrug` (`:52-110`) builds a synthetic `Drug` from the inventory response, priced `effective_unit_price ?? selling_price ?? drug_unit_price ?? row.unit_price ?? 0` (`:58-64`).

**The "+" button** at `:407-409` calls `onAdd` only when `canAdd = !isDisabled && hasValidStock` (`:354`). It always adds quantity 1, and because the row is disabled once the drug is in the cart, `+` can never bump quantity — that only happens in the cart panel.

**"In cart"** is the literal string at `:402-403`, shown when `disabledDrugIds.has(drug.id)` (`:349`); the set is built at `POSPage.tsx:617`. Other row states: "Unavailable" in red at zero stock (`:405`), a purple shield when `requires_prescription` (`:375-379`), price `₵{unit_price.toFixed(2)}` (`:399-401`). Keyboard: ↑/↓ move a highlight, Enter adds under the same `canAdd` conditions (`:262-275`).

### 4.4 The cart stock check, in full

All of it reads **local SQLite only**. `localRead.getSellableQuantity` (`:1165-1256`) reads `branch_inventory.sellable_quantity` falling back to `quantity` (`:1189`), optionally sums non-expired batches when there is no inventory row (`:1199-1220`), and adds this terminal's own lease when online (`:1223-1253`).

**Validation footer** (`CartPanel.tsx:846-855`), produced by `validateCart` (`useCart.ts:337-493`):

| Exact string | Condition | line |
|---|---|---|
| `Cart is empty` | no items | `useCart.ts:344` |
| `Stock information for {name} is not loaded. Try again.` | `stockQuantities[id] === undefined` | `:358` |
| `Insufficient stock for {name}. Requested {q}, available {a}.` | `item.quantity > available` | `:363` |
| `Select a price contract` | no contract | `:369` |
| `Enter customer name or select a registered customer` | insurance/corporate/wholesale, or Rx items, or insurance payment, and no customer | `:379` |
| `Registered customer required for corporate contract` | corporate, no customerId | `:386` |
| `Registered customer required for wholesale contract` | wholesale, no customerId | `:387` |
| `Registered customer required for insurance payment` | insurance, no customerId | `:388`, `:402` |
| `Insurance must be verified before processing` | insurance and not verified | `:409` |
| `Insurance claim number is required` | blank claim number | `:415` |
| `Patient copay of ₵{copay} must be collected` | `amountPaid < copay` | `:424` |
| `Verify prescription for: {names}` | Rx item not verified | `:438` |
| `Prescription ID required for prescription drugs` | Rx unverified, no prescriptionId | `:445` |
| `Amount paid (₵{paid}) is less than total (₵{total})` | cash, `0 < paid < total` | `:459` |
| `Split payment requires at least 2 payment methods` | split, fewer than 2 non-zero | `:471` |
| `When using insurance in split, collect at least copay (₵{copay}) from patient` | split with insurance below copay | `:486` |

**Stock errors injected by POSPage** (`:116-144`):

| Exact string | Condition | line |
|---|---|---|
| `{name} is not stocked at the active branch.` | `info.notStocked` | `POSPage.tsx:123` |
| `{name} — stock details not synced to this device yet. Sync to sell.` | `info.noBatchData` | `:129` — **unreachable**: `noBatchData` is only set true inside the `notStocked` branch, and `notStocked` is tested first at `:122` |
| `{name} — No valid non-expired batches. Cannot sell.` | `sellable <= 0` | `:130` |
| `Insufficient stock for {name}. Requested {q}, available {s}.` | `item.quantity > sellable` | `:132` |

**Red checkout banner** (`CartPanel.tsx:856-864`): `Select an active branch before completing a sale.` (`:214`); first validation message else `Complete the required checkout fields.` (`:219`); `{name} is not stocked at the active branch and cannot be sold.` (`:234`); `{name} has no sellable stock at this branch. Cannot complete sale.` (`:240`); `Insufficient stock for {name}. Requested {q}, but only {s} available.` (`:246`); `Unable to verify stock availability. Ensure you are online or synchronize inventory first.` (`:253`); the four prescription messages (`:299, 305, 310, 327`); `This contract requires online verification before checkout.` (`:514`); and whatever `parseApiError` returns (`:565`).

**Inline in the cart:** `Only {resolvedStock} available (requested {quantity})` (`:558`); `Rx required` plus a `Verified` checkbox (`:573, :581`).

**The "/N" and the stepper maximum.** `/{resolvedStock ?? "?"}` at `CartPanel.tsx:540`, where `resolvedStock` resolves in order: `stockQuantities[id]` → `drug.available_quantity` → `drug.valid_batch_quantity` → `drug.quantity` → `undefined` (`:505-508`). The `+` button caps at `maxQty = resolvedStock ?? 1000` (`:509, :532`); the input's `max` is only a browser hint (`:524`) and the reducer hard-caps at 1000 (`useCart.ts:160`); `−` is uncapped and deletes the line at 1 (`:515`).

### 4.5 Pricing, and the 36.00 / 5.00 question

**Server precedence at sale time** (`pricing_calculator.py:48-85`): `branch_inventory.selling_price` → FEFO batch `selling_price` → `drugs.unit_price`. `drug_batches.cost_price` is never used as a customer price (`:64-65`).

**Client precedence** (`DrugSearchPanel.tsx:58-64`): `effective_unit_price` → `selling_price` → `drug_unit_price` → `unit_price`. Online the server computes `effective_unit_price` with all three steps; **offline `localRead.ts:993` computes only `selling_price ?? drugs.unit_price`**, silently dropping the batch step. The cart can therefore show a different unit price online vs offline for the same drug.

**Contract discounts.** The contract carries no unit price, only a discount. The server applies, per line, in order (`pricing_calculator.py:161-244`): exclusions → 0%; contract-item `fixed_price` (implied discount back-calculated); `override_discount_percentage`; `fixed_amount` (the percentage field read as a flat amount); `custom` → 0; else `contract.discount_percentage`; cap `maximum_discount_amount`; floor `minimum_price_override`; then copay.

**The UI knows only `contract.discount_percentage` and applies it flat to the whole cart** (`useCart.ts:290-293`). Tax is estimated from the **arithmetic mean** of item tax rates, not per line (`:296-305`; the comment admits it). Client total (`useCart.ts:283-328`):

```
subtotal       = Σ (unit_price × qty)
discountAmount = round2(subtotal × discountPct / 100)
taxAmount      = round2(taxable × r / 100)          r = mean tax_rate
total          = taxInclusive ? taxable : round2(taxable + taxAmount)
patientCopay   = copay_amount, else round2(total × copay_percentage / 100), clamped to total
change         = max(0, amountPaid − amountDue)     amountDue = copay if insurance else total
```

This org has one contract: `STANDARD-PRICE`, type `standard`, `discount_percentage 0.00`, no copay, `minimum_price_override` and `maximum_discount_amount` both NULL — so the discount and floor steps are inert in this data.

**The 36.00 vs 5.00 mismatch: not reproducible, and the code says it cannot happen.** The sticky footer Total is `₵{totals.total.toFixed(2)}` at `CartPanel.tsx:835`; the button is `` `Complete Sale · ₵${totals.total.toFixed(2)}` `` at `CartPanel.tsx:890` — the same expression, on the same prop (`totals={cart.totals}` at `POSPage.tsx:666`), inside the same `{!isEmpty && …}` block (`:812`). `totals` is a single `useMemo` on `[state, taxInclusive]` (`useCart.ts:500`) and `CartPanel` is not memoized. All 23 commits that have touched `CartPanel.tsx` back to the initial import render the same expression. The built bundle in `dist/` has the same expression.

Two real, reproducible places where two different numbers legitimately coexist on that screen:

1. **Cart estimate vs server total.** The footer shows the client's `totals.total`; the success modal shows the server's `sale.total_amount` as "Total charged" (`SaleSuccessModal.tsx:212`). These diverge whenever the server applies anything the client cannot see — per-item tax instead of average, contract exclusions, `fixed_price`, `minimum_price_override`, `maximum_discount_amount`, `fixed_amount`, or the FEFO batch selling price.
2. **Total vs amount tendered.** `Amount Tendered` is a separate field (`CartPanel.tsx:772-786`) that auto-syncs to `totals.total` only while `paymentMethod` is `cash` or `split` and the cashier has not typed in it (`:407-413`). If the cashier typed 5.00, that box reads 5.00 while Total reads 36.00, and the red error `Amount paid (₵5.00) is less than total (₵36.00)` appears (`useCart.ts:459`). With an insurance contract, Total is the full amount while `Patient copay` is what the patient owes and `amountDue` becomes the copay (`useCart.ts:311-324`); selecting an insurance contract forces `amountPaid = 0` (`:208`), so the copay field shows 0 until "Set as Amount Paid" is pressed (`CartPanel.tsx:697`).

The screenshot at the repo root (`Pasted image.png`) is a different case entirely: the POS page in **offline** state, empty cart, "No drug data available offline. Connect to the server to sync." in the left panel, "DAY'S SALES ₵30.00", an `offline` badge, app version v1.2.39, and four console errors `Failed to load resource: Could not connect to 127.0.0.1: Connection refused` against `http://127.0.0.1:8000/health`. That state is consistent with case 1, since the client total is the only number on screen when the server is unreachable. See §9.1.

### 4.6 Rules that block a sale

| Rule | UI | Local | Server |
|---|---|---|---|
| Prescription-only | per-line `Rx required` + `Verified` checkbox (`CartPanel.tsx:567-584`); two `useCart` messages | pre-flight reads the local `prescriptions` row and checks exists/active/refills/drug coverage (`POSPage.tsx:291-337`) | no Rx → 400 `'{name}' requires a valid prescription…'` (`sales_service.py:189`); not active `:490`; no refills `:497`; expired `:503`; **non-pharmacist → 403** `:514` |
| Controlled substances | **nothing.** `controlled` is a colour and a filter pill only (`DrugSearchPanel.tsx:35, :43`); `controlled_substance_schedule` is hard-coded `null` in the POS object (`:84`) | nothing | nothing found in `sales_service.py` or `sale_validators.py` |
| Expired batches | `No valid non-expired batches. Cannot sell.` (`POSPage.tsx:130`) | non-expired filter in `getSellableQuantity` (`localRead.ts:1203`) and offline FEFO (`offlineSalesManager.ts:254`) | 400 `Insufficient non-expired batch stock…` (`sales_service.py:665`); `No valid (non-expired) batches available…` (`:954`) |
| Insufficient stock | `Insufficient stock for {name}…` plus a disabled CTA (`useCart.ts:363`, `CartPanel.tsx:874`) | `getSellableQuantity`; the transaction guard with `expectedRows: 1` rolls the whole sale back (`offlineSalesManager.ts:214`) | 400 `No inventory record for '{name}'…` (`sales_service.py:643`); `Insufficient stock for '{name}'. Available: {a}, Requested: {q}.` (`:652`) |
| Customer required | `useCart.ts:379, 386-388, 402`; the customer widget is locked to registered-only for insurance/corporate/wholesale (`CartPanel.tsx:417, 657`) | — | 400 `{Type} contracts require a registered customer.` (`sale_validators.py:277`) |

The pharmacist-only Rx rule and `process_sales` itself are invisible until the sale fails: the CTA is enabled and both HTTP calls are made first.

### 4.7 Stock leases

`lib/leaseEngine.ts` runs a loop every 60 s (`:33, :41-43`), reads up to 100 drugs with `sellable_quantity > 0` from local `branch_inventory`, requests `min(10, sellable)` units each, and POSTs to `/inventory/branch/{branchId}/leases/acquire` with a 3600 s TTL (`:67-93`). The endpoint exists (`inventory_endpoints.py:627-652`).

**It is never started.** The only references to `leaseEngine` outside its own file are a `vi.mock` in one test (`lib/__tests__/offlineSalesManager.test.ts:38-42`). Nothing in `POSPage.tsx`, `App.tsx`, `authStore.ts` or `AppShell.tsx` imports it. Server-side, `LeaseService.expire_stale_leases` (`lease_service.py:88-102`) and `LeaseService.release_lease` (`:73-85`) are also never called, so `status` never becomes `expired` or `released` — only `_sellable_qty.py:51`'s `expires_at > now` saves the sellable number, and `reconciliation_service.py:68-75` has no such filter.

**Leases influence exactly one number**: the `sellable_quantity` delivered by `GET /sync/pull`, which is the number the POS cart shows. They do **not** affect `branch_inventory.quantity`, batch `remaining_quantity`, `available_quantity`, `combined_qty`, the valuation report, FEFO allocation, or either online sale stock gate. An online sale never consults `stock_leases` and will sell units another terminal holds a lease on. Live: 0 rows, so all of it is inert.

### 4.8 Failure behavior

**Server down.** The first call fails `ECONNREFUSED` with no `err.response` → `isOfflineError` true (`client.ts:280-283`) → `markBackendOffline()` (`:109`). Every guard testing `isBackendKnownUnreachable()` then takes the local path with no further network attempts. Checkout goes offline. The cashier sees a local product list, a local contract list, and a normal green success modal reading "Sale recorded offline - will sync when connection is restored".

**`navigator.onLine === false`.** Identical, one step earlier: both `isBackendReachable` and `isBackendKnownUnreachable` short-circuit on `!navigator.onLine` (`client.ts:33, :41`).

**Local DB has no stock rows.** `getSellableQuantity` finds no `branch_inventory` row → tries `drug_batches` → `[]` → `noBatchData = true` (`localRead.ts:1199-1216`). `POSPage.tsx:122` wins first, so the cart shows `{name} is not stocked at the active branch.` and the CTA is disabled. The search panel shows `No drugs available` or `No drug data available offline. Connect to the server to sync.` (`DrugSearchPanel.tsx:338-343`).

**Local DB query throws.** `POSPage.tsx:138-143` catches and calls `cart.setStockQuantities({}, {})`. Every line then hits `available === undefined` and shows `Stock information for {name} is not loaded. Try again.`, which blocks the CTA. The comment at `:139-141` says "fail open is safer"; in practice it fails **closed**.

**4xx.** `isOfflineError` false (`client.ts:286-289`), no `markBackendOffline`, `shouldFallbackToOfflineSaleAfterError` returns false on its first line (`offlineFallback.ts:27`). `setCheckoutError(parseApiError(err))` shows the server's `detail` verbatim in the red banner, nothing is written locally, the cart survives. Correct behavior.

**5xx.** `isOfflineError` returns **true** for any status ≥ 500 (`client.ts:286-288`). So `markBackendOffline()` fires, the whole app now believes the backend is down, **and** `shouldFallbackToOfflineSaleAfterError` returns true — the sale is **silently recorded offline** instead of reporting the error. The cashier sees a green "Sale Complete" for a sale the server rejected. This is the most dangerous single line in the POS.

**Timeout.** `apiClient` timeout is 30 s (`client.ts:73`). Axios reports `ECONNABORTED` with no response and `isOfflineError` explicitly returns **false** for it (`:281`), so no offline fallback and no offline flag. Banner: `Request timed out. Try again.` (`:219`).

**Where an error becomes an empty list** — five places: POS product list (`DrugSearchPanel.tsx:224-233`), POS with no active branch (`:131-135`), POS contracts (`POSPage.tsx:190`, comment at `:189` "cashier can still proceed with empty list"), Prescriptions customer and drug search (`PrescriptionSelector.tsx:152-155`, `PrescriptionsPage.tsx:315-317, 377-381`), and POS customer search (`CartPanel.tsx:130, 157-164`).

---

## 5. Sync

### 5.1 The event model

`event_log`, DDL at `migrations/versions/e1f2a3b4c5d6_add_event_sourced_sync_spine.py:42-80`. Primary key `(org_id, event_id)`; `UNIQUE (org_id, seq)`; index on `(org_id, seq)`. There is **no `created_at` column** — the timestamps are `authored_at` and `received_at`.

- `event_id` — client ULID, the idempotency key (`eventEnvelope.ts:97-120`).
- `seq` — **per-org** position, assigned by the app as `tail + 1` (`append_service.py:163-179, 239`). No Postgres sequence object exists.
- `hash_self` / `hash_prev` — SHA-256 chain; field list `eventEnvelope.ts:172-184`, computed `:186-201`, verified server-side `append_service.py:216-236`. The server is lenient: it accepts the client's hash if it matches either the claimed or the real tail, then stores its own chain (`:239-241`).
- `branch_id` — nil UUID `00000000-…` for org-level events (`server_emitter.py:37`).
- A `pg_advisory_xact_lock` on `org_id` (`append_service.py:144-152`) prevents two branches getting the same seq.

`event_type` is **free text with no enum and no CHECK**. The 25 types the device dispatches on are listed at `localProjectors.ts:35-125`; anything unmatched hits a `console.warn` at `:123-124` and is silently dropped **while the cursor still advances**.

**Every server-side emitter — the complete list of 8 call sites:**

| file:line | event_type |
|---|---|
| `backend.laso/app/services/sales/sales_service.py:1284` | `sale_created` |
| `backend.laso/app/api/v1/endpoints/customer_endpoints.py:125` | `customer_created` |
| `…/customer_endpoints.py:376` | `customer_updated` |
| `…/customer_endpoints.py:421` | `customer_deleted` |
| `backend.laso/app/api/v1/endpoints/drug_endpoints.py:148` | `drug_created` |
| `…/drug_endpoints.py:255` | `drug_category_created` |
| `…/drug_endpoints.py:329` | `drug_category_updated` |
| `…/drug_endpoints.py:584` | `drug_updated` |

`ServerEventEmitter.emit` swallows all exceptions (`server_emitter.py:83-90`), so a failed notification never rolls back the primary write — the row exists, the event does not, and nothing retries. Create and update use a **two-commit** pattern (row commit at `drug_endpoints.py:146`, emit at `:148`, second commit at `:157`), so a crash between them leaves a committed row with `sync_status='pending'` and no event. 4 of 6 live drugs are stuck at `pending`.

**Device emitters** (`localWrite.ts`): `buildSaleCreatedEnvelope:212`, `buildPrescriptionEnvelope:295`, `buildCustomerEnvelope:357`, `buildStockAdjustedEnvelope:423`, `buildDrugBatchEnvelope:471`, `buildBranchInventoryEnvelope:528`, `buildPurchaseOrderEnvelope:579`. All route through `appendOutboxEvent:201`. **There is no drug or drug-category builder** — a drug edited offline cannot reach the server through sync.

**Consumers.** Pull endpoint `GET /api/v1/sync/events` (`event_sync_endpoints.py:145-264`), params `after_seq` (default 0), `limit` (default 200, max 500), `aggregate_types`; response `{server_clock, events, has_more, next_after_seq}`. `org_id` comes **solely from the JWT** (`:174`). Device loop `syncEngine.ts:413-520`, up to 50 pages per cycle (`:424`), skipping locally-authored events (`:439-449`). Server projectors: 10 registered (`projectors/__init__.py:20-31`), each event in its own savepoint so one failure cannot block the next (`router.py:112`).

### 5.2 Coverage per entity

| Entity | create emits? | update emits? | device projector? | server projector? |
|---|---|---|---|---|
| drugs | yes, `drug_endpoints.py:148` | yes, `:584` | yes, `localProjectors.ts:80, 83` | `drug.py:85` (registered, but `apply()` is never called in normal operation — `drug.py:1-13`) |
| drug_categories | yes, `:255` | yes, `:329` | yes, `:88, 91` | `drug.py:246` |
| customers | yes, `customer_endpoints.py:125` | yes, `:376` + delete `:421` | yes, `:37, 40, 43` | `customer.py:100` |
| sales | yes, `sales_service.py:1284` | **no `sale_voided` emitter** | yes, `:48, 51` | `sale.py:61` |
| branch_inventory | **no** | **no** | yes, `:102, 103` | `branch_inventory.py:28` |
| drug_batches | **no** | **no** | yes, `:96, 97` | `drug_batch.py:28` |
| purchases | **no** | **no** | yes, `:108, 109` | `purchase_order.py:30` |
| prescriptions | **no** | **no** | yes, `:56-65` | `prescription.py:66` |
| contracts | **no** | **no** | yes, `:113-121` | **none** |
| stock_adjustments / transfers | **no** | **no** | yes, `:70, 75` | `stock.py:89`, `stock_transfer.py:67` |
| inventory_movements, users, branches | n/a | n/a | none | none |

**The gap that matters:** 7 of 11 aggregate types have a server projector but no server emitter. An offline terminal pushes an event, the server projector applies it, and **no other terminal is ever told**. Drugs, categories and customers work end to end because they are the only three with server emitters. `price_contract` has device projectors but no server projector, so a pushed contract would be rejected `no_projector` (`router.py:160-173`). `sale_voided` has two projectors and no emitter at all.

### 5.3 The sync cursor, and the 225

Stored as a single row in a flat key/value bag: `sync_meta`, DDL `localDb.ts:569-573`, key constant `EVENT_PULL_SEQ_KEY = "event_pull_seq"` at `localDb.ts:2332`, read `:2335-2342`, written `:2344-2350`. **It carries no `org_id` and no `branch_id`.** The same file demonstrates the correct pattern for `last_sync_at` — `syncMetaKey(table, branchId)` at `localDb.ts:2044-2049` — so the cursor is the one value left unscoped.

It advances at `syncEngine.ts:486-494` to `max(response.next_after_seq, lastSuccessSeq)`, monotonically. There is **no contiguity rule** — it advances past events that failed to project, by design (`:484-485`). `syncEngine.stop()` resets in-memory health on branch/org switch (`:198-209`) but never touches the persisted row.

**`seq` is per-org.** Three proofs: `UNIQUE (org_id, seq)`; the app assigns `tail + 1` per org; and live data — org `2d060ef8…` has `min=1, max=69, count=69`, org `11111111…` has `min=1, max=14, count=14`. **Both start at 1.**

```sql
SELECT max(seq), count(*) FROM event_log WHERE org_id='2d060ef8-a302-447c-91f4-b2fd30268341';
 max | count
-----+-------
  69 |    69
```

Event mix for this org, with no gaps (`count 69 = span 69`):

| aggregate_type | event_type | count | seq range |
|---|---|---|---|
| drug | drug_created | 12 | 2-65 |
| drug | drug_updated | 3 | 3-8 |
| drug_category | drug_category_created | 11 | 1-64 |
| customer | customer_created | 9 | 13-67 |
| sale | sale_created | 10 | 11-21 |
| prescription | prescription_created | 8 | 27-69 |
| price_contract | price_contract_created | 8 | 26-68 |
| branch_inventory | branch_inventory_updated | 8 | 24-66 |

**Is 225 beyond the server head? Yes — 225 does not exist in this database.** Neither org reaches above 69. The consequence is fully explained by three cited lines:

1. `event_sync_endpoints.py:257` — an empty page returns `next_after_seq = after_seq`, i.e. the server **echoes the client's own cursor back**. The response cannot say "you are past my head".
2. `syncEngine.ts:499` — the device adopts that echo as `_serverHeadSeq`.
3. `syncEngine.ts:672` — `stalled = … || this._pulledSeq < this._serverHeadSeq`, i.e. `225 < 225` → false.

So a device at 225 pulls zero events, sets its server head to 225, computes itself fully caught up, and `SyncIndicator.tsx:56-58` shows `behindBy = 0`. It is permanently blind to all 69 events and reports nothing wrong. Worse, `SyncIndicator.tsx:54-55` computes `isProjectionStalled` from the two failure counts only, **dropping the lag term entirely** — so even a correct `stalled` would be invisible.

**Where 225 came from is INFERRED.** Both mechanisms visible in the code are: (a) the unscoped cursor carrying a high-water mark from a busier org or a prior environment onto this device, with `stop()` never resetting it, or (b) a rebuilt or reseeded `event_log` (the test-seed UUIDs in the data indicate this has happened). 225 appears nowhere in `docs/`, `backend.log` or `logs/`. What can be stated without qualification: **the design has no mechanism that recovers from a cursor ahead of the head.** The only reset in the codebase is migration v30 (`localDb.ts:2535-2542`), a once-per-device event. Clearing browser storage is the only available remedy.

The value that would fix it exists and is returned: `next_pull_seq`, computed server-side as `SELECT COALESCE(MAX(seq),0) FROM event_log WHERE org_id = :org_id` (`event_sync_endpoints.py:284-297`), sent on the **push** response (`:130-139`), typed at `event_envelope.py:143` and `eventEnvelope.ts:80` — and **never read by the device**. There is no other head endpoint.

### 5.4 Initial load

**There is no snapshot or bootstrap endpoint.** Grep for `snapshot|bootstrap|initial_load|full_sync` across all endpoints returns only an Excel export and unrelated hits. An `aggregate_snapshots` table **was created** (`e1f2a3b4c5d6:188-222`) with `snapshot_seq`, `schema_version`, `state` — and is fully dead: zero code references, 0 rows. The legacy `PullRequest`/`PullResponse` schemas (`sync_schemas.py:85-194`) and their service code (`sync_service.py:515-594`) survive with **no mounted route**.

A new device: `getEventPullSeq()` returns 0 when the key is absent (`localDb.ts:2341`), so it pulls from `after_seq=0` and replays the entire history, 200 per page, up to 50 pages per cycle = 10,000 events per cycle. Everything it knows, it learns by replay. Because the cursor advances past failures, a new device that hits one un-projectable event on its first sync silently omits it while showing green.

### 5.5 Per-event failure accounting

`syncEngine.ts:436-482` is a per-envelope `try/catch` inside the loop: on success it advances and clears any prior failure (`:455-458`); on failure it `console.warn`s, calls `recordEventProjectionFailure` (`:473`), logs if that itself throws (`:474-477`), and **still advances the cursor** (`:478-480`). The comment at `:460-466` records the prior break-on-first-error behaviour and why it was replaced. Push behaves the same way — per-event verdicts (`:382-405`), only a network throw breaks the batch (`:379`).

There is no separate queue and no quarantine table on the device; status lives in `event_outbox.status`. Verdicts: `accepted` → leaves the retry set; `accepted_deferred` → **still retried, forever**, until the server's 25-evaluation cap quarantines it (`router.py:76, 382-393`); `rejected_permanent` → never retried, never inspected again; `rejected_transient` → retried. `attempts` is incremented on every call (`localDb.ts:2309-2315`) and **read by nothing**, so there is no client-side retry budget. Projection retries are bounded at 3 by `MAX_PROJECTION_ATTEMPTS` (`localDb.ts:2635`); on reaching it the row flips to `quarantined` and is never retried. Network backoff: 1, 2, 4, 8, 16, 32, 60 s with jitter (`syncRetryBackoff.ts:20-50`).

---

## 6. How the three areas connect

**Gebedol, `8d4cc1a7-03c7-4a6a-8080-2bda5def026f`, one branch, no reservations, no leases:**

| View | Shows | Reads from |
|---|---|---|
| Drug Catalogue | name, unit_price 5.00, reorder_level 10, reorder_quantity 300, type otc, no Rx flag | **Postgres `drugs`** via `GET /drugs`; offline the device's local `drugs` table |
| Inventory · All Stock | quantity 117, Value = 117 × 5.00 = 585.00 | **Postgres** `branch_inventory` LEFT JOIN `drug_batches`, `combined_qty`; offline local `branch_inventory` |
| Inventory · Low Stock | **absent** — 117 > reorder_level 10 | Postgres `inventory_service.py:1708-1732` |
| Inventory · Expiring | **absent** — lot expires 2032-09-19, 2180 days out | Postgres `inventory_service.py:1813-1818`, 90-day window |
| Inventory · Valuation | 117 units, cost 3.00 → 351.00, sell 5.00 → 585.00, margin 66.67% | Postgres `inventory_service.py:1908-1964` |
| POS product list | "117 available", price ₵5.00 | Postgres `GET /inventory/branch/{id}` → `combined_qty`; offline local `branch_inventory.quantity` |
| POS cart `/N` and stepper max | 117 (after `3037608`; was 0 before) | **Local SQLite only** — `localRead.getSellableQuantity` → `branch_inventory.sellable_quantity` |
| Sales History | 5 sales of 1 unit at 5.00 each (seq 0001, 0005, 0006, 0008, 0009) | Postgres `sales` + `sale_items`; offline the local `sales` table |

Today all five numbers agree at 117. They agree because they all ultimately trace to the same batch row (`CAE32423`, remaining 117). That agreement is a property of this data, not of the design — §3.2 lists six read paths that resolve a disagreement six different ways.

### 6.1 "I add a new drug and receive stock for it, until a cashier can sell it on a second terminal"

| # | Step | Where | Where it can silently fail |
|---|---|---|---|
| 1 | Create the drug | `POST /drugs` → `drug_created` | Two-commit gap: row commits at `drug_endpoints.py:146`, emit at `:148`. Emit exceptions are swallowed (`server_emitter.py:83-90`). Result: a drug that exists and is stuck at `sync_status='pending'` forever. This is the live state of 4 of 6 drugs. |
| 2 | Create a category | `POST /drugs/categories` → `drug_category_created` | Same gap. Category **delete** and **reparent** emit nothing, so a client tree drifts. |
| 3 | Create a PO | `POST /purchase-orders` | **No event at all**, and no stock effect. |
| 4 | Approve the PO | `POST /purchase-orders/{id}/approve` | No event. |
| 5 | Receive goods | `POST /purchase-orders/{id}/receive` | **No event.** The server's `branch_inventory`, `drug_batches`, `stock_adjustments`, `inventory_movements` and `Drug.cost_price` all change and **no terminal is notified**. `DrugBatch.selling_price` is never set on this path, so the lot's price falls back to the catalogue. Uses `+=` not a re-sum, so pre-existing drift survives. |
| 6 | Terminal 1 syncs | pull `/sync/events?after_seq=N` | If terminal 1's cursor is already ahead of the head (§5.3), it receives nothing and reports healthy. |
| 7 | Terminal 1 sees the drug | `localProjectors._drugCreated` → local `drugs` | Fine, if step 1 emitted. |
| 8 | Terminal 1 sees the stock | **no event exists** | This is the wall. There is no `drug_batch_created` or `branch_inventory_updated` from a server-side receipt. |
| 9 | Cashier on terminal 2 opens POS | `GET /inventory/branch/{id}` if online — **works**, because the POS product list is a direct HTTP read, not a sync read | |
| 10 | Cashier adds it to cart | cart stock check reads **local SQLite only** | Terminal 2 has no `branch_inventory` row → `notStocked` → "Gebedol is not stocked at the active branch." and the CTA is disabled. With `DrugSearchPanel.tsx:154` falling back to local on a 5xx or timeout, the left panel can also be empty: "No drug data available offline." |
| 11 | Checkout | `shouldUseOfflineSalePath` sees the backend reachable → online path | `POST /contracts/verify-eligibility` then `POST /sales/`. The server re-prices, FEFO-allocates from its own batches, and emits `sale_created`. So the **sale would succeed server-side while the cart said the drug was unstocked** — but the cashier cannot get past the disabled button. |
| 12 | Terminal 1 learns of the sale | pull → `_saleCreated` → batch and aggregate decrement (`:296-318`) | Terminal 1's sellable goes stale if the cursor is stuck. |
| 13 | Terminal 2's own stock after its sale | the `sale_created` event | Terminal 2 authored it, so `isLocallyAuthored` skips it (`:439-449`). Correct. |

**The single sentence:** a new drug reaches a second terminal's *catalogue* but not its *stock*, because receiving goods emits no event, and the POS cart reads stock exclusively from the local database that never receives one.

---

## 7. Things that look wrong

Observations only, no fixes proposed.

### Data vs rule

1. `reorder_quantity = 0` on `Ibuprofen-0561` and `Paracetamol-9014`, forbidden by `ge=1` at `drugs_schemas.py:45, :103`. No DB CHECK, and both rows have zero `event_log` entries, so they bypassed the API.
2. `max_stock_level = 0` on 4 of 6 drugs. The only reader guards on truthiness (`purchase_order_service.py:826`), so 0 silently means "unlimited" while `ge=0` at `drugs_schemas.py:46` presents it as a valid cap.
3. `Drug.cost_price` is NULL on 2 drugs, so the valuation report values their 90 units at 0.00 cost and inflates `total_potential_profit` (`inventory_service.py:1931`).
4. 90 units of stock exist with no `inventory_movements` or `stock_adjustments` row — the seed path (`catalog_seed/service.py:286-321`) writes both tables with no audit.
5. `markup_percentage 66.67` on Gebedol while the API's `profit_margin` computed field returns `66.66666666666667` (`drugs_schemas.py:120-126` vs `drug_service.py:356`). Both ship in the same payload.
6. `search_vector` holds `Amoxicilin Amoxicilin Amoxicilin` — a plain concatenation (`inventory_model.py:326-338`), indexed with a GIN trigram index, queried by nothing.
7. `inventory_movements.context_metadata` is `JSONB` in the model (`ledger.py:128`) and `text` in the live database.

### 4xx/5xx swallowed into an empty state

8. `InventoryPage.tsx:1090-1093` and `:1126-1129` — `catch { console.debug(...) }` on the Low Stock and Expiring Soon fetches, comment "Silently fail for secondary reports". Both render a green tick: `All stock levels are healthy ✓` and `No batches expiring within 90 days ✓`. A fetch failure and genuine good news are indistinguishable.
9. `client.ts:286-288` — any 5xx returns `true` from `isOfflineError`, so a server fault flips the whole app to offline and the POS records the sale locally instead of reporting it (`POSPage.tsx:543-551`).
10. `POSPage.tsx:190` — contract load failure ends with `setContracts(await loadLocalContracts())` and the comment "Non-blocking — cashier can still proceed with empty list". The real cause is never shown; the cart just blocks on `Select a price contract`.
11. `PrescriptionSelector.tsx:152-155` — sets `setLoadError(...)` **and** `setPrescriptions([])`, rendering `No active prescription found for this customer.`
12. `PrescriptionsPage.tsx:315-317` and `:377-381` — bare `catch {}` on the customer and drug typeaheads → silently empty dropdowns.
13. `DrugSearchPanel.tsx:224-233` and `DrugListPage` via `withTimeout.ts:100-120` — a 5xx or timeout becomes the local result with a clock badge reading "just now", no "cached"/"stale" wording (`DataFreshnessIndicator.tsx:65-74`).

### Write paths that skip events

14. No inventory endpoint emits an event. Complete: 8 server emitters, all drugs / customers / sales. Receiving goods, adjustments, transfers, refunds, batch creates and batch updates are all invisible to other terminals.
15. `drug_endpoints.py:598` (soft delete), `:361` (bulk update), `:393` (import), `:346` (category delete) — no `ServerEventEmitter` call, though it is imported at `:25`.
16. `drug_service.py:689-694` rewrites `path` and `level` on every descendant category, but only the parent emits (`drug_endpoints.py:329`).
17. `sales_service.py` has no `sale_voided` emitter, though both the device (`localProjectors.ts:51`) and the server (`projectors/sale.py:69`) have projectors.
18. `refund_sale` (`sales_service.py:1323`) emits nothing.
19. `BranchInventoryProjector` (`projectors/branch_inventory.py:140-141`): `# We don't touch quantity, just metadata`. Eight `branch_inventory_updated` events exist for this org and their payloads carry `"quantity":250` — **every one is discarded.** An offline stock count is silently thrown away while the event is marked applied and `sync_status` set to `synced`.
20. `DrugBatchProjector` writes no `inventory_movements` row, while `StockProjector` does. Offline lot receipts are absent from the ledger.
21. `_push_branch_inventory` (`sync_service.py:3200-3284`) writes `quantity` and `reserved_quantity` verbatim from the client with no batch row, no adjustment, no ledger row.

### Sync

22. The pull cursor is one unscoped `sync_meta` row (`localDb.ts:2332`) with no org or branch, while the same file scopes `last_sync_at` correctly (`:2044-2049`).
23. `event_sync_endpoints.py:257` echoes the client's cursor on an empty page, `syncEngine.ts:499` adopts it as the server head, and `syncEngine.ts:672` compares it to itself. A device past the head reports healthy forever with no recovery path.
24. `SyncIndicator.tsx:54-55` computes `isProjectionStalled` from the two failure counts only, dropping the lag term that `:56-58` computes.
25. `next_pull_seq` is computed correctly server-side (`event_sync_endpoints.py:284-297`), returned on the push response (`:130-139`), typed in both codebases, and read by nothing.
26. `localProjectors.ts:123-124` — an unknown event type is a `console.warn`, and `syncEngine.ts:478-480` advances the cursor past it. An event type added server-side and not yet device-side is permanently invisible.
27. `accepted_deferred` re-pushes every cycle with no backoff and no budget (`localDb.ts:2275`); only the server's 25-evaluation cap (`router.py:76`) eventually stops it.
28. `attempts` is written and never read (`localDb.ts:2309-2315`). `syncErrorCodes.ts` is not imported anywhere in `ui.laso/src`.
29. `aggregate_snapshots` (`e1f2a3b4c5d6:188-222`) is a fully dead table; `sync_schemas.py:85-194` and `sync_service.py:515-594` are dead code with no mounted route.
30. `localProjectors.ts:610-618` decrements `drug_batches` for every `batch_changes` entry on a transfer but never credits the destination's batches, while `branch_inventory` is credited at both ends (`:594-606`). **INFERRED** from the asymmetry; no emitter exists so it is untested.

### Pricing and totals

31. `useCart.ts:296-305` estimates tax from the **mean** of item tax rates with a comment admitting it, while the server taxes per line (`pricing_calculator.py:161-244`). The client also knows only `contract.discount_percentage`, so contract exclusions, `fixed_price`, `minimum_price_override`, `maximum_discount_amount` and `fixed_amount` are all invisible until the server answers.
32. `localRead.ts:993` computes the offline price as `selling_price ?? drugs.unit_price`, dropping the batch-selling-price step the server applies (`pricing_calculator.py:79-82`). The same drug can price differently online and offline.
33. `localRead.getValuation` (`localRead.ts:1265, 1283, 1304`) reads the branch `selling_price` but never uses it, and divides by `total_selling_value` where the server divides by `total_cost_value`. A 20% markup reads 20% online and 16.7% offline.
34. `localRead.getLowStock` (`localRead.ts:1072, 1078, 1081`) filters on `bi.quantity` while the server filters on `combined_qty − reserved`, ignores `reserved_quantity` and batches, and computes `recommended_order_quantity` as `max(0, reorder_quantity − quantity)` where the server returns `reorder_quantity` raw.
35. `localRead.getBranchInventory` (`:997`) computes the only `available_quantity` that subtracts reservations, and nothing reads it because `valid_batch_quantity` is always non-null and wins at `DrugSearchPanel.tsx:174`.
36. `CartPanel.tsx:47` — `Split` is in the payment dropdown and `useCart.ts:471` requires at least two non-zero components, but the cart has no split inputs. The only way to populate them is the Insurance panel's "Apply as Split" button (`:699-711`). A cashier who picks Split on a cash sale has a permanently disabled CTA.
37. `localRead.getExpiring` returns `selling_value = null` for a priceless lot (`:1139`) and the UI does `Number(item.selling_value ?? item.cost_value ?? 0)` (`InventoryPage.tsx:1669`) — offline, "Value at Risk" shows the cost value.
38. The two stock numbers on one screen come from two state maps with two rules: the search panel's (`DrugSearchPanel.tsx:116`, raw quantity) and POSPage's (`POSPage.tsx:108`, sellable rule). `handleAddToCart:585-589` overwrites POSPage's entry with the search panel's raw figure and passes a stale `cart.state.stockErrors`, so for ~100 ms (`:154-156`) the cart is validated against the wrong number.
39. **The 36.00 / 5.00 case could not be reproduced**, and the code says it is impossible in a single render: `CartPanel.tsx:835` and `:890` are the same expression on the same prop in the same block, and all 23 historical commits agree. Two reproducible near-misses exist, both detailed in §4.5. **Unresolved.**

### Other

40. `POSPage.tsx:23` — the file comment says "Only users with process_sales permission reach this page (RequireAuth)". `/pos` sits under `RequireAuth` (`App.tsx:312`), which checks authentication and setup state only (`App.tsx:45-58`). `RequireManager`'s own comment says "Basically all authenticated users for now" (`App.tsx:90`). Any logged-in user can open the POS.
41. `RequireManager` (`App.tsx:88-96`) is not a manager check at all, yet `/admin/*` and `/users` are wrapped in it.
42. Controlled substances are enforced **nowhere** in the sale flow — not UI, not local, not server. `drug_type === "controlled"` is a colour and a filter (`DrugSearchPanel.tsx:35, :43`).
43. `POSPage.tsx:129` — the "stock details not synced" message is unreachable; `noBatchData` is only set inside the `notStocked` branch, and `notStocked` is tested first at `:122`.
44. `POSPage.tsx:139-141` — the comment says "fail open is safer than blocking sales"; the code calls `setStockQuantities({}, {})` which makes every item read as `undefined` and produces a **blocking** validation error. It fails closed.
45. `leaseEngine.ts` is never started. `lease_service.py:73-85` (`release_lease`) and `:88-102` (`expire_stale_leases`) are never called, so lease `status` never leaves `'active'`.
46. `stock_leases` has no FKs and no CHECKs in the live database (`f7a8b9c0d1e2:19-33` uses raw SQL without them) despite 4 CHECKs and 2 FKs in the model.
47. `stock_lease.py:76` declares `Index('idx_lease_branch_terminal', …)`; the migration creates `ix_stock_leases_branch_terminal_drug` on the same columns plus `drug_id`. The ORM's index does not exist.
48. Dead functions with no callers: `InventoryService.set_inventory` (109 lines, `inventory_service.py:445-553`), `get_branch_inventory` (`:253-271`), `get_batches_for_drug` (`:1584-1612`), `pendingConflicts`/`pendingFailures` and their no-op handlers (`syncEngine.ts:105-106, 524-525`), `pushEvents`' batching loop (`syncEngine.ts:341` reads 500 then loops with `offset += 500` — exactly one iteration ever runs), and `offlineSalesManager`'s entire retry surface (`getPendingSales:343`, `markSynced:357`, `markFailed:371`, `getSalesReadyForRetry:413`, `clearSaleRecord:431`, `getAuditTrail:442`), so `offline_sales.sync_status` stays `'pending'` forever and `MAX_RETRIES = 5` never runs.
49. `drug_service.py:376-389` — `bulk_update_drugs`' docstring promises a single savepoint, full atomicity, and "the whole batch is rolled back". The code has none of those: no `begin_nested`, no rollback, no raise. It collects `errors` and commits whatever succeeded (`:419-421`). `drug_endpoints.py:375` correctly says "Partial success possible" — the two docstrings contradict each other.
50. `bulk_update_drugs` (`:394-414`) skips the SKU/barcode uniqueness check and the category existence check that `update_drug` performs (`:317-347`), so a duplicate SKU raises an unhandled `IntegrityError` → 500. `update_drug` never validates `category_id` at all (`:360` is a bare `setattr`), so a bad UUID also 500s.
51. `drug_endpoints.py:600` exposes `hard_delete=true`, guarded only by `SUM(BranchInventory.quantity) > 0` (`drug_service.py:453-466`). It does not check `drug_batches`, `sale_items` or `purchase_order_items`, which are `ON DELETE RESTRICT` — a hard delete of a drug with sales raises an unhandled `IntegrityError` → 500.
52. `drug_endpoints.py:295` declares `parent_id` as a plain signature default and hardcodes `parent_id=None` in the service call at `:309`. The parameter has no effect. `get_category_tree` also caps at 3 levels (`drug_service.py:598-602`).
53. `drug_categories` has **no unique index on `name`**, so duplicate category names within an org are possible and are not prevented.
54. 27 indexes on 42 columns: `idx_drug_name` and `ix_drugs_name` are both on `name`, and the same duplication exists for sku, category, generic_name, is_active, drug_type, organization_id. The model declares both `index=True` on the column and an explicit `Index(...)` (`inventory_model.py:295-315`).
55. `drug_endpoints.py:34-66` — `_drug_payload` omits `image_url`, `is_deleted`, `deleted_at`, `deleted_by`, `version_vector`, `sync_status`, `sync_version`. An offline `drug_updated` therefore overwrites its row without ever clearing a locally-set `image_url`.
56. `InventoryService._apply_adjustment:2175-2185` picks the earliest-expiry unexpired lot with **no `remaining_quantity > 0` filter** — the only batch query in the file that omits it. A positive return credits a drained lot.
57. `ADJ-` lot numbers collide: `inventory_service.py:521` uses `%Y%m%d-%H%M%S`, `:2204` uses `%Y%m%d`. `drug_batches` has no unique constraint on (branch, drug, batch_number) — deliberately removed for CRR (`:189`) — so two same-day positive adjustments produce two rows with the same number, and `create_batch:1209-1217` / `receive_goods:711-719` then hit `MultipleResultsFound` → 500. Lot traceability depends entirely on `scalar_one_or_none()` calls that throw 500s instead of clean 400s.
58. `InventoryMovement`'s docstring promises "the durable explanation for every stock change" (`ledger.py:26-30`), but `_recalculate_inventory_quantity:2037-2042` writes no ledger row of its own and the caller records the recalc as the user's operation. And nothing anywhere reads the table.
59. `sales_service.py:1044-1051` writes `adjustment_type="correction"` for every sale, so 11 of 16 `stock_adjustments` rows are sales. You cannot answer "how much stock went to theft vs sales" from that table.
60. `consume_from_batch:1475-1581` writes a `batch_consume` movement but **no `stock_adjustments` row** — the only stock-out path invisible in the adjustment audit.
61. `_sellable_qty.py` subtracts other terminals' leases but **not `reserved_quantity`**, so a drug with 100 units of which 90 are reserved reports `sellable = 100`. Meanwhile `available_quantity` subtracts reservations off a different base, and the low-stock report subtracts them off a third. Three numbers, three rules.
62. `reconciliation_service.py:68-75` sums leases with no `expires_at` filter, while `_sellable_qty.py:51` has one. Its comment at `:97-99` claims it uses the canonical `compute_sellable_quantities` "so the report matches exactly what the POS displays to the cashier" — it does not call that function and re-derives the value inline.
63. `DrugResponse` omits `is_deleted`, `deleted_at`, `deleted_by` (`drugs_schemas.py:115-128`), but the client type expects them and `DrugSearchPanel.tsx:101-103` fabricates `is_deleted: false`.
64. `DrugForm.tsx:40-41` caps markup and tax at 100 client-side; the server does not for POST (`DrugBase` has no `le=100` on `tax_rate`, only `DrugUpdate` does at `:101`). `:54-63` requires a DEA schedule for controlled drugs; the server does not.
65. `list_drugs` paginates in Python (`pagination.py:234-238`) — every matching row is loaded into memory then sliced; `total` is `len(items)`, not a `COUNT`.
66. `BulkDrugImport` (`drugs_schemas.py:200`) has no size cap; `BulkDrugUpdate` is capped at 100 (`:194`).
67. `DrugListPage.tsx:69-72` and `DrugForm.tsx:113-116` — `canEdit` grants edit rights to a user with **zero** assigned branches. `PurchasesPage.tsx:66-67` treats the same state as an error.
68. `PurchaseOrderDetailPanel.tsx:38-46` checks `user.roles[].permissions` and ignores `effective_permissions`, unlike `usePermissions.ts:9-16`. A user who inherits `approve_purchase_orders` through role hierarchy never sees the button.
69. `PurchasesPage` never emits `inventory:changed` after a receive. Every other mutation path does (`POSPage.tsx:540, 559`; `SalesHistoryPage.tsx:302`; `DrugListPage.tsx:238`; `InventoryPage.tsx:1217, 1224, 1238`). The events `"purchases:changed"` and `"customers:changed"` exist in the type union (`lib/events.ts:19-20`) and are never emitted or subscribed.
70. `usePurchaseOrders.ts:149` fetches suppliers separately; offline `localRead.ts:272-300` fabricates a supplier whose `name` is the raw supplier UUID, so the Supplier column and dropdown show UUIDs.
71. `localRead.ts:1088` hard-codes `branch_name = ""` in `getLowStock`, so the Branch column on the Low Stock tab is blank offline.
72. `InventoryPage.tsx:327` — `canSubmit` on the adjustment form only checks `qty > 0 && !submitting`. You can enter 10,000 against 3 available; only the server stops it.
73. `localDb.ts:2233` orders the outbox tail by `created_at DESC, event_id DESC` while `localDb.ts:2276` sends in `ASC, ASC`. Two events in the same millisecond can chain out of order.
74. `InventoryPage.tsx:288-292` offers Damage / Expired / Theft / Return / Correction, but "Expired" is a single-lot write-off. There is no bulk "write off all expired stock" anywhere in the UI, and no scheduled job.
75. `AddBatchForm.tsx` has no duplicate-batch-number check; two lots with the same number at the same branch are accepted from the UI.
76. `DrugImportWizard.tsx:185-197` — when `results.successful === 0 && results.failed === 0` (a silent no-op) it renders two green/red zeros with no explanation.
77. `SalesHistoryPage.tsx:884-885` defaults both date filters to today, so historical sales are invisible until the dates change. `clearFilters` sets them to `""` (`:1041-1042`), which the API layer drops, so clearing means all-time — asymmetric with the default.
78. `SalesHistoryPage.tsx:1004` caches the sale **list** to local (`localDb.cacheSales`) but never the detail or receipt, so opening a sale offline depends on `items_json` having been written by the sale itself.
79. `localRead.ts:201` hard-codes `cashier_name = null`, so the cashier shows as `—` offline. `:208-209` hard-codes `customer_phone` and `customer_email` to null. `POSPage.tsx:426` writes `batch_number: null` into `items_json`, so offline receipts have no lot number.
80. `localRead.ts:1205` uses `expiry_date > today` (strict) while `sellableQty.ts:107`, `offlineSalesManager.ts:258` and the server (`inventory_service.py:303-306`) all use `>=`. A batch expiring today is unsellable in exactly one of four places.
81. `projectors/drug.py:1-13` states its `apply()` is never called in normal operation — it is registered solely so the router does not reject the type.
82. `PriceContractProjector` does not exist (`projectors/__init__.py:20-31` has 10 entries) while `AggregateType.PRICE_CONTRACT` is a live enum value (`event_envelope.py:56`) and the device has three projectors for it.
83. `syncEngine.ts:428-434` sits at 8-space indent inside a 4-space block.
84. `localProjectors.ts:33` binds `let p = envelope.payload` and discards it at `:127` (`void p`).
85. `update_batch:1393-1405` — the duplicate check only finds the first match, so it can report "no duplicate" for one that exists.

---

## 8. Glossary

**Aggregate** — the business row an event is about (a sale, a drug). **Aggregate type** — the category of that row, from an 11-value enum (`event_envelope.py:43-56`).

**Assignment / `assigned_branches`** — the list of branch UUIDs a user may act in (`user_model.py:162`). Empty means 403 on every branch.

**Active branch** — the branch the session is currently working in, stored at `session.branch_id` and held in Zustand as `activeBranchId`.

**Available quantity** — `max(0, quantity − reserved_quantity)`, computed in Python (`inventory_schemas.py:49-53`). Ignores expiry and leases.

**Batch / lot** — one delivery's worth of a drug at a branch, with its own expiry (`drug_batches`). **FEFO** (First Expired, First Out) — the rule that picks the earliest-expiring valid lot first.

**Branch** — a physical location inside an organization. **Organization** — the tenant; the top-level isolation boundary.

**Cart / line item** — a drug plus quantity plus prescription state, held in a reducer (`useCart.ts`).

**Catalogue** — the list of drugs you can sell, independent of stock.

**Combined quantity** — `COALESCE(NULLIF(unexpired batch sum, 0), stored quantity)`. Batches win unless they sum to exactly zero.

**CRR (conflict resolution and replication)** — the machinery that let the database drop unique constraints so concurrent offline rows could both be retained.

**Discount** — a percentage or amount a contract takes off; never a price. A contract carries a discount, not a unit price.

**Event / outbox / projector** — an immutable record of something that happened; the local queue of not-yet-pushed events; the code that replays events into tables.

**Hash chain** — each event stores a SHA-256 of itself plus the previous event's hash, so tampering is detectable.

**Inventory movement** — the audit ledger row for a stock change. Write-only: nothing reads it.

**Lease** — a time-limited claim on stock by one terminal, to stop two offline tills selling the same units.

**Local SQLite / `laso.db`** — the device's own database, held in the OS-keystore-backed store plugin. The POS cart reads stock only from here.

**Offline sale** — a sale recorded entirely in local SQLite with a client-invented receipt number, queued for later push.

**Pull / push** — the device fetching events from the server / sending its own events to the server. Same HTTP path, opposite directions.

**Reorder level / reorder quantity / max stock level** — the three per-drug stock rules: the threshold below which the drug is "low", the suggested order size when it is, and a cap on how much to hold (never enforced).

**Receipt number / sale number** — the per-branch, per-day, per-sequence number the server generates, e.g. `APOMUDEN-PHARMACY-20260920-0001`.

**Reserved quantity** — a stored count of stock held for an in-flight operation.

**Sellable quantity** — what one terminal believes it may sell: unexpired batch stock minus other terminals' leases. Not a server column; a wire field, and a real column on the device.

**Sequence number (`seq`)** — a per-organization, gap-free, 1-based position in the event log. **Cursor** — a device's saved position in that log.

**Server head** — the highest `seq` the server holds for your org. The correct value is computed and returned as `next_pull_seq`; the device never reads it.

**Stock adjustment** — the "who changed what" audit row. Sale deductions are written as `correction`.

**Stalled** — a device health flag meaning "should be behind but isn't, or has failures". The UI does not display it.

**Valid batch quantity** — the sum of non-expired, non-empty lot stock. Computed in SQL, never stored, never returned by the API.

**Validation / 4xx / 5xx** — input rejection rules; client errors (4xx) which the app shows you; server faults (5xx) which this app treats as "the backend is down".

**Vector clock** — a per-branch version map used to detect concurrent edits. Currently bookkeeping only.

---

## 9. Open questions

1. **The 36.00 / 5.00 screenshot.** The code cannot produce two totals in one render (`CartPanel.tsx:835` and `:890`, same prop, same block, all 23 commits). Needed: which panel the 5.00 was in — Amount Tendered, Patient copay, the success modal's "Total charged", or an earlier build. The `Pasted image.png` at the repo root is a different screenshot (offline POS, empty cart, backend refused on `:8000`).
2. **Where `after_seq=225` came from.** Mechanism and consequence are VERIFIED from three cited lines; the value is not reproducible from this database (both orgs top out at 69 and 14) and appears nowhere in `docs/`, `backend.log` or `logs/`. **Would settle it:** the device's own `laso.db` value for `sync_meta.event_pull_seq` plus its `event_outbox` contents, and the seeding history of `event_log`. The device database was not opened, per instruction.
3. **Whether `cancel_sale` restores batch stock on the server.** The offline void path does (`projectors/sale.py:826` restores the aggregate). The online `POST /sales/{id}/cancel` path was not traced end to end. **Would settle it:** reading `sales_service.py`'s cancel path in full.
4. **Whether `fefo_allocate` is actually called.** `_fefo.py:4-5` calls itself "the authoritative implementation of batch selection for offline sales", but `SaleProjector` appears to apply the client's pre-computed allocations instead. **Would settle it:** `grep -n "fefo_allocate" backend.laso/app`.
5. **The 90 units of stock with no ledger row.** Arithmetic verified (`Σ batch remaining` 752 vs `Σ movements` 662; `Σ batch quantity` 763 vs 673). Attributing it to the seed path is **INFERRED**. **Would settle it:** checking whether any `stock_adjustments` or `inventory_movements` rows were deleted, or whether a second write path exists.
6. **Whether `inventory_movements.context_metadata` round-trips.** The model says `JSONB`, the live column is `text`. No transfer was executed to see whether the dict at `inventory_service.py:965` writes or throws. **Would settle it:** one real inter-branch transfer, which requires a second branch — this org has one.
7. **The provenance of `Ibuprofen-0561` and `Paracetamol-9014`.** They have `reorder_quantity = 0` (forbidden by the API), NULL cost, NULL category, `sync_status = synced`, and zero `event_log` rows. A test fixture or a direct SQL insert, presumably. **Would settle it:** `audit_logs` for those aggregate ids, and the current contents of the seed scripts.
8. **Whether the drug, category, customer and sale emitters fire reliably.** 4 of 6 drugs are stuck at `sync_status='pending'`, and 2 rows show `synced` with no event. Both are consistent with the two-commit pattern plus swallowed emit exceptions, but no concrete instance was found in the data. **Would settle it:** the backend log at DEBUG for `ServerEventEmitter`, plus `audit_logs` around the drug create timestamps.
9. **What `is_deleted` and `deleted_at` should be in the client `Drug` type.** The type declares them and fabricates values the API never sends. Whether the client is meant to learn them from a future `drug_deleted` event, or whether the type is simply wrong, is a design question the code cannot answer.

---

*Read-only investigation. No code, migration, or data was modified. No tests were run. The device's `laso.db` was never opened; the local SQLite schema is described from the DDL in `ui.laso/src/lib/localDb.ts`.*
