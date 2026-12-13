# PharmaCare v1.2.39: 29-Question Investigation

- Repository: `/home/vermithor/Desktop/inventory/com.pharma`
- Branch: `fix/customers-sync`
- HEAD: `2623202`
- Version: `1.2.39`
- Investigation date: 2026-10-24/25
- Mode: read-only. No application code was changed. The only write is this report.
- Evidence: source reads, `git`, process inspection, `docker inspect`, live `psql` queries against local `atlasdb`, read-only copies of the SQLCipher device database, and the existing investigation documents in `docs/investigations/`.

## Short Answer

1. The price-contract problem is structural, not a transient UI failure. The server creates and edits contracts without emitting any event. The device only learns state through `/sync/events`. The device has local projectors for `price_contract_created`, `price_contract_updated`, and `price_contract_deleted`, but no such event is ever emitted, so the handlers are dead code.
2. The PharmaCare backend was not running during this inspection. Port 8000 has no host listener. PID 6230/6295 are the unrelated `kratos_backend` container, confirmed by `docker inspect` (`POSTGRES_DB=kratos_election`). The POS therefore correctly entered its offline path, but that does not explain why the contract cache was never populated while the backend was previously available.
3. Current local and server data both contain 2 sales for `BR001-20261024-0001` and `BR001-20261024-0002`, each totaling 5.00, so Today's Sales is 10.00 on both sides. The older 13-sale incident is not reproduced by the current rows.
4. The server's `sale_created` payload omits all contract fields. The local projector also omits `contract_type`. This is a second contract-data gap, independent of the missing contract events.
5. The device database reports `PRAGMA user_version = 37` while the application's `MAX_KNOWN_SCHEMA_VERSION` is 36. Migration 37 is invoked from `repairCrossOrgCustomers`, not from the normal migration chain. This is a latent upgrade/downgrade hazard.

---

## Part 1: System Map

### 1. What is this repository?

This is a two-application monorepo plus operational glue:

| Area | Directory | Purpose |
|---|---|---|
| Backend | `backend.laso/` | FastAPI, SQLAlchemy async, Alembic, PostgreSQL. Main API. |
| Desktop UI | `ui.laso/` | React 19 + Zustand + TanStack Query + Vite, wrapped in Tauri 2. |
| Local database bridge | `ui.laso/src-tauri/` | Rust commands that open SQLCipher and execute SQLite transactions. |
| Investigations | `docs/investigations/` | Existing incident and design reports. |
| Runtime scripts | `start_backend.sh`, `run_test.sh`, `docker-compose.yml` | Local backend, tests, and a production-style API container. |
| CI/release | `.github/workflows/` | Builds Tauri bundles and backend deployment. |

The backend and desktop app are separate release units. There is no root `package.json`, no shared workspace, and no shared schema package. The event envelope schema is duplicated: `backend.laso/app/schemas/event_envelope.py` and `ui.laso/src/lib/eventEnvelope.ts`.

### 2. What stack and versions?

| Layer | Technology | Version/source |
|---|---|---|
| UI framework | React | `19.1.0` (`ui.laso/package.json`) |
| UI state | Zustand | `5.0.11` |
| Server state | TanStack Query | `5.90.21` |
| Routing | react-router-dom | `7.18.0` |
| HTTP | axios | `1.18.1` |
| Validation | zod | `4.3.6` |
| Desktop shell | Tauri | API `2.11.1`, Rust crate `2.11.5` |
| Rust SQLite | rusqlite | `0.32.1`, `bundled-sqlcipher` |
| Tauri SQL | `@tauri-apps/plugin-sql` | `2.4.0` |
| Tauri store | `@tauri-apps/plugin-store` | `2.4.3` |
| Tauri updater | `@tauri-apps/plugin-updater` | `2.10.1` |
| Build | Vite / TypeScript | `7.3.6` / `~5.8.3` |
| Unit tests | Vitest | `4.1.7` |
| E2E | Playwright | `1.62.1` |
| Package manager | pnpm | `10.32.1` |
| Backend framework | FastAPI | `0.138.1` |
| ORM | SQLAlchemy | `2.0.51` |
| Async Postgres | asyncpg | `0.31.0` |
| SQLite | aiosqlite | `0.22.1` |
| Migrations | Alembic | `1.18.5` |
| Validation | pydantic / pydantic-settings | `2.13.4` / `2.14.2` |
| ASGI server | uvicorn | `0.49.0` |
| JWT | PyJWT | `2.13.0` |
| Password hashing | argon2-cffi | `25.1.0` |
| Background tasks | Celery / redis | `5.3.6` / `5.0.1` |
| Cryptography | cryptography | `48.0.1` |

There is no backend `pyproject.toml`; dependencies are pinned in `backend.laso/requirements.txt`. The app version is `1.2.39` in `ui.laso/package.json`, `ui.laso/src-tauri/Cargo.toml`, and `ui.laso/src-tauri/Cargo.lock`. The backend reports `VERSION=1.0.0` separately in `backend.laso/app/core/config.py`.

### 3. What processes and ports exist, and how do HTTP and IPC work?

Observed on 2026-10-24/25:

| Process/port | State | Evidence |
|---|---|---|
| Tauri dev launcher | Running | PID 50318 `pnpm tauri dev`; PID 50362 Tauri CLI |
| Desktop app binary | Running | PID 50492 `target/debug/pharmacare` |
| Vite | Running on `127.0.0.1:1420` | PID 50449; `ss -lntp` shows `node` listening on 1420 |
| HMR | Not listening on 1421 | `ss` shows no 1421 listener |
| PostgreSQL | Listening on `127.0.0.1:5432` | `ss`; live `psql` queries succeed |
| Redis | Listening on `127.0.0.1:6379` and `[::1]:6379` | `ss` |
| PharmaCare backend | Not running | No listener on 8000; `curl /health` fails |
| `kratos_backend` | Running inside Docker | PID 6230/6295; `docker inspect` confirms `POSTGRES_DB=kratos_election`, no published port |
| `kratos_database` | Running inside Docker | `postgres:15-alpine`, internal 5432 |
| `kratos_frontend` | Running | Published host port 80 |

The 6230/6295 command line says `uvicorn main:app`, which caused earlier confusion, but its cgroup and Docker environment identify it as the election-system backend, not PharmaCare.

HTTP path:

- Browser/desktop HTTP calls use axios through `ui.laso/src/api/client.ts`.
- Base URL is `VITE_API_URL` or `http://127.0.0.1:8000`; `localhost:8000` is normalized to `127.0.0.1:8000`.
- All API routes are under `${BASE_URL}/api/v1`.
- The packaged app defaults to `https://api.atlas.drive4health.org`.

Desktop IPC path:

- Tauri commands are invoked through `@tauri-apps/api/core` `invoke`.
- The database bridge exposes commands such as `db_execute_transaction`, `db_select`, `db_execute`, and secure-store commands.
- The SQLCipher key is held by the Rust side; the React side does not open the database with a plain browser SQLite API.

The POS is therefore a local-first desktop app: React uses HTTP for server reads/writes and Tauri IPC for all local SQLite operations.

### 4. How does the app choose the development versus production backend?

Selection is build-time, not runtime:

| Context | URL source | Effective URL |
|---|---|---|
| Default source fallback | `client.ts` | `http://127.0.0.1:8000` |
| `ui.laso/.env` | `VITE_API_URL` | `http://127.0.0.1:8001` |
| `ui.laso/.env.local` | `VITE_API_URL` | `http://127.0.0.1:8000` |
| `ui.laso/.env.production` | `VITE_API_URL` | `https://api.atlas.drive4health.org` |
| Release workflow | `VITE_API_URL` env | `https://api.atlas.drive4health.org` |

Additional rules in `ui.laso/src/api/client.ts`:

- Production builds reject a non-HTTPS remote URL.
- `http://localhost:8000` is rewritten to `http://127.0.0.1:8000`.
- The Tauri CSP allows localhost 8000, the production API host, `ipc:`, and `http://ipc.localhost`.

This means the packaged app and the development Vite app can point at different servers. A device can record a sale locally, push it to the production server, and later be inspected against a different local `atlasdb`. That is relevant to the accepted-event gap in Q15.

### 5. What datastores exist?

| Store | Location | What lives there |
|---|---|---|
| PostgreSQL | `postgresql+asyncpg://cassie1@localhost:5432/atlasdb` | Authoritative server read models and event log |
| Redis | `localhost:6379` | Optional cache and rate limiting |
| SQLCipher SQLite | `~/.local/share/com.vermithor.pharmacare/laso.db` | Device read model, outbox, offline sales, sync cursors |
| Tauri plugin-store | `laso.bin` | Cached branches, organization, offline metadata |
| OS keyring | Native credential store | Access and refresh tokens in Tauri |
| `sessionStorage` | Browser session | Tokens in browser-only builds |
| `localStorage` | WebView storage | Non-sensitive caches, `last_sync_at`, `laso_terminal_id` |
| Filesystem logs | `logs/`, `backend.laso/logs/`, root `backend.log` | Runtime logs |
| Backups | `/home/vermithor/backups/` and `/tmp/` copies | Database snapshots used for investigation |

There is no IndexedDB, no separate server-side local shadow database, and no client-side SQLite used directly by React.

Current evidence:

- `alembic_version = e7a8b9c0d1e4`.
- 37 server tables.
- 19 local tables.
- `PRAGMA user_version = 37`.
- Local `sync_meta` contains `event_pull_seq:cfa1d31b-bf34-46f5-b5e1-2da4ad9519d8 = 7`.
- Last sync recorded at `2026-10-24T22:49:34.936Z`.

---

## Part 2: Data Model and Identity

### 6. What are all the models/tables and their relationships?

#### Server tables (37)

Core organization and access:

`organizations`, `branches`, `users`, `roles`, `user_roles`, `user_sessions`.

Catalogue and inventory:

`drug_categories`, `drugs`, `drug_batches`, `branch_inventory`, `inventory_movements`, `stock_adjustments`, `stock_leases`, `suppliers`, `purchase_orders`, `purchase_order_items`.

Sales and pricing:

`sales`, `sale_items`, `sale_item_batch_allocations`, `price_contracts`, `price_contract_items`, `insurance_providers`.

Customers and prescriptions:

`customers`, `prescriptions`.

Audit and sync:

`audit_logs`, `aggregate_snapshots`, `crr_branch_sync_watermark`, `crr_customer_merge_audit`, `crr_renumber_audit`, `event_dead_letter`, `event_log`, `pending_projections`, `sync_operation_receipts`, `sync_queue`, `system_alerts`, `unresolved_conflicts`.

Key relationships:

- `Organization` owns `branches`, `users`, `roles`, `drugs`, `customers`, `sales`, and contracts.
- `Branch` owns inventory, batches, sales, prescriptions, users through `assigned_branches`, and branch-specific contract applicability.
- `Sale` belongs to an organization and branch, optionally to a customer and prescription, and has `sale_items`.
- `SaleItem` belongs to a sale and a drug; `sale_item_batch_allocations` records FEFO batch consumption.
- `Prescription` belongs to a customer and branch, contains medication lines, and tracks refills.
- `PriceContract` belongs to an organization, optionally to an insurance provider, and has `price_contract_items`.
- `BranchInventory` is the per-branch stock row for a drug, with batch-derived sellable quantity.
- `DrugBatch` is the expiring stock lot consumed FEFO.
- `Customer` optionally references an insurance provider and a preferred contract.
- `EventLog` stores immutable envelopes with per-organization sequence and hash chain.
- `PendingProjections` parks events whose dependencies have not arrived.
- `EventDeadLetter` quarantines events whose projector permanently rejected them or exhausted attempts.
- `UnresolvedConflicts` stores server-side vector-clock conflicts, primarily customer updates.

Important constraints:

- `sales` has non-negative subtotal/discount/tax/total checks and `discount_amount <= subtotal` (`backend.laso/app/models/sales/sales_model.py:343-371`).
- `sale_items` has positive quantity, non-negative refunded quantity, and `refunded_quantity <= quantity` (`:557-566`).
- `sale_item_batch_allocations` has positive quantity and quantity limits (`:645-651`).
- `customers` has date, insurance, and contact checks (`backend.laso/app/models/customer/customer_model.py:187-192`).
- `price_contracts` constrains type, discount type, discount range, status, date range, and usage limits (`backend.laso/app/models/pricing/pricing_model.py:320-345`).

#### Local tables (19)

`_migration_lock`, `applied_events`, `audit_logs`, `branch_inventory`, `crr_renumber_audit`, `customers`, `drug_batches`, `drug_categories`, `drugs`, `event_outbox`, `offline_sales`, `pending_conflicts`, `prescriptions`, `price_contracts`, `purchase_orders`, `sales`, `stock_leases`, `sync_event_failures`, `sync_meta`.

The local schema is a working subset, not a full server mirror. It has no `organizations`, `branches`, `users`, `roles`, `user_sessions`, `suppliers`, `purchase_order_items`, `insurance_providers`, `price_contract_items`, `sale_item_batch_allocations`, `inventory_movements`, `stock_adjustments`, `event_log`, `pending_projections`, or `event_dead_letter`.

Local tables that matter to sync:

- `event_outbox`: pending device-originated events.
- `offline_sales`: queued offline sale payloads and retry state.
- `applied_events`: replay guard for non-idempotent projections.
- `pending_conflicts`: local mirror of conflict rows.
- `sync_event_failures`: pulled events that could not be projected.
- `sync_meta`: cursors, CRR flags, device metadata.

The SQLCipher database currently reports `user_version = 37`, but `localDb.ts` declares `MAX_KNOWN_SCHEMA_VERSION = 36` and `runMigrations` returns early for a database at or above that version. Migration 37 is called separately from `repairCrossOrgCustomers` (`ui.laso/src/lib/localDb.ts:175`, `:243`, and the v37 function around `:3030`).

### 7. How are records identified, scoped, and protected from offline conflicts?

Identifiers:

- Server domain rows use UUID primary keys.
- Offline sale IDs are UUIDs generated on the device and used as the server sale ID, giving idempotent checkout.
- Event IDs are 26-character ULIDs (`backend.laso/app/schemas/event_envelope.py:35`, `ULID_LENGTH = 26`).
- Sale numbers are human-readable branch/date sequences, for example `BR001-20261024-0001`.
- Batch, prescription, customer, drug, and contract IDs are UUID strings.
- Local event outbox IDs are also ULIDs.

Tenant and branch scoping:

- Almost every server query filters by `organization_id` from the authenticated user.
- Branch-scoped resources also filter by `branch_id`.
- JWT claims carry user, organization, role, and session identity.
- `assigned_branches` controls branch access, with super-admin bypass.
- The event pull is organization-wide; the device applies events into branch-scoped local tables and reads filter by branch.

Device identity:

- A device ID helper exists in `ui.laso/src/lib/localDb.ts`, stored in `sync_meta`, but it is not sent with events and there is no server device registry.
- A `laso_terminal_id` in `localStorage` is used for stock leases.
- There is no server table that maps devices to branches or last-seen state.

Offline conflict handling:

- Server customer updates use per-branch vector clocks (`backend.laso/app/services/sync/eventlog/vector_clock.py`).
- The customer projector compares incoming and existing clocks. Concurrent edits create an `unresolved_conflicts` row and skip applying the incoming update (`backend.laso/app/services/sync/eventlog/projectors/customer.py:444-550`).
- The local customer projector does not perform this comparison; it applies the incoming payload and persists the incoming vector (`ui.laso/src/lib/localProjectors.ts:347-388`).
- Other local projectors are last-writer or insert-on-conflict. Only customers use vector clocks.
- `syncEngine.resolveConflict` is a no-op stub (`ui.laso/src/lib/syncEngine.ts:590`); conflict resolution is exposed through the Conflicts page and direct server API, not through the engine's stub.

Offline sale idempotency:

- `recordSaleTransaction` writes an `offline_sales` row keyed by `idempotency_key`.
- The same UUID is used as the server sale ID when the sale is pushed.
- The server treats a repeated `client_sale_id` as an idempotent replay and returns the existing sale (`backend.laso/app/services/sales/sales_service.py:410-440`).

---

## Part 3: Modules, Permissions, and Branch Scope

### 8. What are the main modules, endpoints, and business rules, including controlled substances and prescriptions?

Frontend routes (`ui.laso/src/App.tsx`):

| Route | Page |
|---|---|
| `/login` | `LoginPage` |
| `/setup` | `SetupRequiredPage` |
| `/change-password` | `ChangePasswordPage` |
| `/onboarding` | `OnboardingPage` |
| `/pos` | `POSPage` |
| `/customers` | `CustomersPage` |
| `/sales` | `SalesHistoryPage` |
| `/prescriptions` | `PrescriptionsPage` |
| `/users` | `UsersPage` |
| `/audit-logs` | `AuditLogPage` |
| `/settings/:tab` | `SettingsPage` |
| `/reports` | `ReportsPage` |
| `/admin/:tab` | `AdminPage` |
| `/conflicts` | `ConflictsPage` |

Legacy route aliases: `/drugs` to `/admin/drugs`, `/inventory` to `/admin/inventory`, `/purchases` to `/admin/purchases`, `/contracts` to `/admin/contracts`, `/branches` to `/settings/branches`.

Backend endpoint groups:

| Prefix | Main operations |
|---|---|
| `/auth` | login, refresh, logout, change password, permissions |
| `/organizations` | onboarding, organization settings |
| `/branches` | create/list/update, `my-branches` |
| `/drugs` | catalogue CRUD, categories |
| `/inventory` | branch stock, batches, adjustments, leases, movements |
| `/sales` | create sale, list, get, void, refund |
| `/purchase-orders` | create, approve, receive |
| `/suppliers` | supplier CRUD |
| `/customers` | customer CRUD, search, loyalty |
| `/prescriptions` | create, list, verify, refill |
| `/contracts` | CRUD, approve, activate, suspend, available-for-POS, eligibility |
| `/insurance-providers` | provider CRUD |
| `/sync` | legacy push/pull/full sync/status |
| `/sync/events` | event push and pull |
| `/sync/recovery` | recovery/status helpers |
| `/users`, `/roles` | user and role management |
| `/reports`, `/export` | reporting and CSV export |
| `/audit` | audit log reads |
| `/conflicts` | list/resolve server conflicts |
| `/stats` | branch dashboard statistics |

Sale rules:

- Requires `process_sales` permission.
- Requires an assigned branch unless super-admin.
- Validates customer, prescription, stock, batches, contract, insurance, and payment.
- Prescription sales additionally require `manage_prescriptions` unless super-admin (`backend.laso/app/services/sales/sales_service.py:525-532`).
- Prescription must belong to the same customer and branch, be `active`, have refills remaining, and not be expired (`:470-523`).
- Allergy checks run against the customer profile (`:563`, `check_customer_allergies`).
- Stock is validated and consumed FEFO across non-expired batches.
- Contract validation checks active status, organization, date range, branch applicability, role, registered customer, and verification/approval token.
- Sale creation writes the sale, items, batch allocations, inventory movements, loyalty changes, prescription refill decrement, audit log, and event log.

Controlled substances:

- `Drug.controlled_substance_schedule` exists (`backend.laso/app/models/inventory/inventory_model.py:189`).
- `DrugForm.tsx` requires a schedule when `drug_type` is `controlled` and sets `requires_prescription` (`ui.laso/src/pages/admin/DrugForm.tsx:33-63`, `:172-174`).
- The sale path does not branch on `controlled_substance_schedule`. It treats a controlled drug exactly like any other prescription-required drug.
- I found no schedule-specific quantity cap, register, witness requirement, or extra authorization check in `sales_service.py` or `sale_validators.py`.

Prescriptions:

- Prescription creation validates customer, branch, prescriber, medication lines, and date range.
- Sale validation checks prescription ownership, branch, status, refills, and expiry.
- A selected prescription must cover every prescription-required drug in the cart; the frontend blocks uncovered items before checkout (`ui.laso/src/pages/POSPage.tsx:365-383`).
- Refill count is decremented in the same sale transaction.
- The server emits `prescription_refill_used` for the refill event, and the device records the server echo in `applied_events` to avoid double-decrementing.

Key rule gap: controlled-substance handling is metadata plus prescription enforcement, not a distinct dispensing workflow.

### 9. How are roles and permissions enforced?

Permissions are fixed strings (`backend.laso/app/models/user/user_model.py:23-43`):

`manage_users`, `manage_branches`, `manage_drugs`, `view_drugs`, `manage_suppliers`, `approve_purchase_orders`, `manage_inventory`, `view_inventory`, `process_sales`, `process_refunds`, `view_reports`, `export_data`, `manage_customers`, `manage_prescriptions`, `view_audit_logs`, `manage_organization`, `manage_pricing`.

Roles are organization-specific rows with a hierarchy level and an array of permissions. `RoleService` enforces that a user cannot create or assign a role at or above their own level, and only a super-admin can use the `*` wildcard. `User.has_permission` returns true for super-admin and checks effective role permissions (`user_model.py:274-280`).

Backend enforcement:

- `require_permission(permission)` returns 403 if the authenticated user lacks it (`backend.laso/app/core/deps.py:185-201`).
- `require_any_permission` accepts one of several (`:203-215`).
- `require_super_admin` gates platform-level operations (`:218-227`).
- Branch access is checked separately in endpoints and services.
- Prescription sales add the `manage_prescriptions` check inside `process_sale`.

Frontend enforcement:

- `RequireAuth`, `RequireSuperAdmin`, and `RequireManager` guard routes (`ui.laso/src/App.tsx`).
- `RequireManager` currently permits any authenticated user, because it calls `useAuthStore` without checking role.
- `AppShell` hides some navigation based on role, with legacy role handling (`owner`, `manager`, `admin`, `super_admin`).
- Pages such as Users and Audit rely on backend 403s in addition to UI checks.

The backend is the enforcement boundary. The frontend guards are convenience and can be incomplete.

### 10. How is branch selection and branch scope handled?

- `GET /branches/my-branches` returns branches from the user's `assigned_branches`.
- Super-admin sees all branches.
- Empty `assigned_branches` is treated as "all branches" by the event sync helper `_user_can_use_branch`, but not by sales or inventory. `process_sale` requires the branch ID to be in `assigned_branches` unless super-admin (`sales_service.py:380-390`). `_ensure_branch_access` in inventory does the same (`backend.laso/app/api/v1/endpoints/inventory_endpoints.py:29-45`).
- The frontend setup state machine is `ready`, `needs_branch`, `needs_onboard`, or `needs_pw_change`.
- Super-admin with no organization goes to onboarding. Other users with no branch go to branch selection.
- The active branch is stored in the auth store and passed to the sync engine via `syncEngine.start(branchId, orgId)`.
- `BranchSelector` filters the list to assigned branches.
- The sync pull is organization-wide, but local reads filter by the active branch.

Known inconsistency: an organization-level user with no explicit branch assignments can pass the sync helper's empty-list check but fail sale and inventory branch checks.

---

## Part 4: Offline Operation and Synchronization

### 11. How does the app detect online/offline, and what does the UI show?

Detection has three inputs:

1. `navigator.onLine`.
2. The last backend reachability probe (`ui.laso/src/api/client.ts:9-65`).
3. HTTP errors classified by `isOfflineError`.

The sync engine sets `offline` when the browser fires `offline` or when a sync attempt fails with an offline-classified error (`ui.laso/src/lib/syncEngine.ts:181-190`, `:616-622`). It sets `syncing`, `idle`, or `error` for the other cases. `SyncStatus` is `idle | syncing | error | offline` (`ui.laso/src/types/index.ts:1649`).

The app shell shows a small amber `offline` badge when `status === "offline"` (`ui.laso/src/components/layout/AppShell.tsx:485-490`).

Critical classification rule in `ui.laso/src/api/client.ts:305-320`:

```ts
if (err.response.status >= 500) {
    return true;
}
```

Every HTTP 5xx response is treated as offline. A server-side validation bug, database failure, or projector failure that returns 500 will cause the POS to fall back to offline sale recording instead of surfacing the server error. That can create a local sale that the server never accepted.

### 12. What triggers pull and push, which entities move, and how are deletes handled?

Pull and push triggers:

- Initial sync on `syncEngine.start`.
- A 30-second interval (`ui.laso/src/lib/syncEngine.ts:330-350`).
- Browser `online` and `offline` events.
- `BACKEND_CONNECTIVITY_EVENT`.
- Manual retry through the sync status UI.
- After an offline sale, the next cycle ships the outbox.

Push:

- Reads pending outbox events, up to 500 per batch.
- Sends envelopes to `POST /api/v1/sync/events`.
- Marks results `accepted`, `accepted_deferred`, `rejected_permanent`, or `failed`.
- Accepted events are terminal and are not re-sent.
- Deferred events stay pending and are retried.

Pull:

- Calls `GET /api/v1/sync/events?after_seq=<cursor>&limit=<n>`.
- Cursor is per organization.
- Pages up to 50 times per cycle.
- Applies events through local projectors.
- Skips events this device authored, using outbox authorship checks.
- Advances the cursor to the highest successfully applied sequence.
- Records projection failures in `sync_event_failures` for retry.

Entities on the event spine (`AggregateType` in `backend.laso/app/schemas/event_envelope.py:43-57`):

`sale`, `prescription`, `customer`, `stock`, `stock_transfer`, `drug`, `drug_category`, `drug_batch`, `branch_inventory`, `purchase_order`, `price_contract`.

Deletes:

- Customer deletes are soft deletes and come through `customer_deleted`.
- Contract deletes have a local projector for `price_contract_deleted`, but the server emits no such event.
- There is no generic tombstone protocol; each aggregate defines its own event.
- Sale voids come through `sale_voided` and restore stock locally.

### 13. What is the outbox schema, status lifecycle, retry behavior, and idempotency model?

Local `event_outbox` fields:

`event_id`, `aggregate_id`, `aggregate_type`, `event_type`, `org_id`, `branch_id`, `authored_by`, `authored_at`, `schema_version`, `payload`, `dependencies`, `hash_prev`, `hash_self`, `status`, `attempts`, `error_code`, `error_message`, timestamps.

Selection for push (`ui.laso/src/lib/localDb.ts:2279`):

```sql
WHERE status IN ('pending', 'failed', 'accepted_deferred')
```

Statuses:

| Status | Meaning |
|---|---|
| `pending` | Newly queued, not yet attempted or retryable. |
| `failed` | Transient push failure, eligible for retry. |
| `accepted_deferred` | Server stored the event but a dependency/projector is unresolved. |
| `accepted` | Server stored and applied the event. Terminal. |
| `rejected_permanent` | Server rejected the event permanently. Not re-sent. Local row is left pending by reconcile. |

Retry:

- Exponential backoff starts at 1 second, doubles to 60 seconds, with jitter (`ui.laso/src/lib/syncRetryBackoff.ts`).
- Every failed attempt increments `attempts`.
- There is no device-side maximum attempt count for accepted events because accepted events are no longer selected.
- Pull projection retries are separate and capped by server/device projection attempt logic.

Idempotency:

- Event ID is a ULID and is unique per organization. The server append path detects an existing event ID and returns its existing sequence rather than appending twice.
- The server verifies the client hash chain using `hash_prev` and recomputes `hash_self`.
- Sale checkout also has an application-level `client_sale_id` idempotency key.
- `sync_operation_receipts` exists for legacy table sync receipts; the event path relies on event ID uniqueness and the hash chain.

Hash chain:

- `hash_prev` is the previous event's `hash_self`.
- `hash_self` covers the immutable envelope and payload.
- The server rejects a mismatched client hash.
- Per-organization sequence assignment uses a PostgreSQL advisory lock (`backend.laso/app/services/sync/eventlog/append_service.py:145-185`).

### 14. What does "accepted" actually mean?

Server statuses (`EventStatus` in `backend.laso/app/schemas/event_envelope.py:58-65`):

- `accepted`: the envelope was appended to `event_log` and its projector applied successfully.
- `accepted_deferred`: the envelope was appended, but a dependency or projector could not be resolved yet; it is parked in `pending_projections`.
- `rejected_permanent`: the envelope was not accepted, or was accepted and then permanently quarantined. The server does not append validation-rejected events.
- `rejected_transient`: a transient server-side failure; the client may retry.

Device meaning:

- `accepted` means the device can stop sending that event.
- The local read model is marked synced by `reconcileAcceptedAggregate`.
- There is no post-acceptance verification that the server read model still contains the row.
- `accepted_deferred` remains retryable and is still in the pending set.

The router quarantine path confirms that a permanently rejected parked event goes to `event_dead_letter` and is removed from `pending_projections` (`backend.laso/app/services/sync/eventlog/router.py:544-640`, `:700-740`).

### 15. How does reconciliation work, and how did 13 sales go missing?

`markOutboxResult` updates the outbox row and, on `accepted`, calls `reconcileAcceptedAggregate` (`ui.laso/src/lib/localDb.ts:2306-2330`).

`reconcileAcceptedAggregate` (`ui.laso/src/lib/localDb.ts:2406-2460`):

- Maps aggregate types to local tables: `prescription`, `customer`, `sale`, `drug_batch`, `branch_inventory`.
- Returns immediately for unmapped aggregates such as `purchase_order`.
- Reads the outbox event's aggregate ID.
- Checks whether any other event for the same aggregate is still in `('pending', 'failed', 'accepted_deferred')`.
- If yes, returns without marking the row synced.
- If no, marks the local row `sync_status = 'synced'`.

What it does not do:

- It does not check whether the server actually has the row.
- It does not re-push an accepted event.
- It does not create a new event for a server-missing row.
- It does not verify the event is present in the server event log.

The 13-sale incident path:

1. Device records an offline sale and queues a `sale_created` outbox event.
2. Device pushes the event and receives `accepted`.
3. Device marks the outbox event accepted and the local sale row synced.
4. The server later loses that row, or the device pushed to a different server/database than the one under inspection.
5. The device never re-sends the accepted event; accepted is terminal.
6. `retryFailedProjections` only retries pulled events that failed to project on the device. It does not repair device-originated events missing on the server.
7. The prior incident documentation records 14 device sales accepted against 1 server row for 2026-10-07, consistent with this path.

Current state: local has 2 sales, server has the same 2 sales, and the local outbox is empty. The current database does not reproduce the 13-sale gap. The earlier incident remains explained by the terminal-accepted design plus a server-side loss or environment mismatch, not by an automatic repair path.

The practical consequence: once local outbox rows are accepted and no longer selectable for push, a server restore to an earlier point is not self-healing. The device considers the sale synced and will not republish it.

### 16. What are the conflict rules, and where are the gaps?

Server-side customer conflict rule (`backend.laso/app/services/sync/eventlog/projectors/customer.py:444-550`):

- Read the existing row's `version_vector`.
- Compare incoming and existing vectors.
- If incoming is concurrent, insert into `unresolved_conflicts` and skip the update.
- If incoming is dominated by existing, skip the stale update.
- If incoming dominates or no vector exists, apply the update and persist the incoming vector.

Only customers use this path. Drug, category, inventory, sale, and contract projectors do not implement vector-clock comparison.

Local conflict rule (`ui.laso/src/lib/localProjectors.ts:347-388`):

- Parses `version_vector` from the payload.
- Applies every field present in the payload.
- Falls back to a full insert if the row does not exist.
- Persists the incoming vector.
- Does not compare with the local vector and does not create a local conflict.

`syncEngine.resolveConflict` is a stub (`ui.laso/src/lib/syncEngine.ts:590`). The Conflicts page has a direct API, but the engine's promise-based resolver does not implement a merge.

Gaps:

- A server-side concurrent customer update is parked as a conflict, but the device projector still applies the event when it pulls it. The device can diverge from the server's read model.
- Local customer edits bump the vector (`ui.laso/src/lib/localWrite.ts:369-391`), but local creates do not; a created customer has no vector base.
- `applied_events` is only used for projections that need replay protection, such as refill events, not for all event types.
- There is no generic conflict outcome negotiation on the device.

---

## Part 5: Price Contracts and the Current Failure

### 17. What is the contract schema, its relationships, and the default contract?

`PriceContract` (`backend.laso/app/models/pricing/pricing_model.py:18`):

- Identity: `id`, `organization_id`, `contract_code`, `contract_name`, `description`.
- Classification: `contract_type` in `insurance`, `corporate`, `staff`, `senior_citizen`, `standard`, `wholesale`, `promotional`.
- Default flag: `is_default_contract`.
- Discount: `discount_type` in `percentage`, `fixed_amount`, `custom`; `discount_percentage`.
- Applicability: `applies_to_prescription_only`, `applies_to_otc`, `applies_to_all_branches`, `applicable_branch_ids`.
- Date range: `effective_from`, `effective_to`.
- Limits: `minimum_purchase_amount`, `maximum_purchase_amount`, daily and per-customer usage limits.
- Verification: `requires_verification`, `requires_approval`, verification metadata.
- Lifecycle: `status` in `draft`, `active`, `suspended`, `expired`, `cancelled`; `is_active`; approval and creator fields.
- Insurance linkage: optional `insurance_provider_id`.
- Items: `price_contract_items` with drug-specific overrides and exclusions.

Relationships:

- `PriceContract.organization` back-populates `Organization.price_contracts`.
- `PriceContract.insurance_provider` back-populates `InsuranceProvider.contracts` (`pricing_model.py:311`).
- `PriceContract.contract_items` has `cascade="all, delete-orphan"` (`:312`).
- `Customer.preferred_contract` references a contract.
- `Sale.price_contract` references the applied contract.

Constraints (`pricing_model.py:320-345`) include:

- contract type enumeration,
- discount type enumeration,
- discount percentage range,
- status enumeration,
- `effective_to >= effective_from`,
- positive usage limits,
- indexes on organization and code.

Default seed:

`OrganizationOnboardingService._create_default_price_contract` (`backend.laso/app/services/org/organization_onboarding_service.py:359-380`) creates:

- code `STANDARD`,
- name `Standard Pricing`,
- type `standard`,
- `is_default_contract=True`,
- 0% percentage discount,
- all branches,
- active,
- effective today.

The call site is `organization_onboarding_service.py:180`.

The seed is a direct `db.add` plus `flush`. It does not append an event, does not call `server_emitter`, and does not create an outbox row. The contract therefore exists in Postgres and is invisible to the event-only device sync path.

Current server row:

`9ce66829-e694-4d2e-b16d-dedabecd214c | STANDARD | Standard Pricing | standard | active | is_default=true | is_active=true | effective_from=2026-10-24 | effective_to=NULL`

Current device contract table: 0 rows.

### 18. What exactly produces "Select a price contract", and what validates a contract?

Frontend path:

1. `POSPage.loadContracts` calls either local reads or `GET /contracts/available/{branch_id}` (`ui.laso/src/pages/POSPage.tsx:182-240`).
2. If offline and local list is empty, it sets `contractsIssue.kind = "offline"` and the message:
   `Offline, and no price contract is stored on this device for this branch.`
3. If the server returns an empty list and the cache is empty, it sets `kind = "empty"` and:
   `The server has no active price contract for this branch. Check Settings -> Price Contracts.`
4. On error with an empty cache, it sets `kind = "error"` and includes the HTTP status.
5. `CartPanel` returns early from auto-selection when `contracts.length === 0` (`ui.laso/src/components/pos/CartPanel.tsx:525`).
6. `useCart.validateCart` then adds:
   `{ field: "contract", message: "Select a price contract" }` (`ui.laso/src/hooks/useCart.ts:369`).
7. Checkout is disabled while `validationErrors.length > 0` (`CartPanel.tsx:1210-1217`).
8. `buildSaleCreate` also throws `No contract selected` if called directly (`useCart.ts:513-515`).

Contract validation on the server (`backend.laso/app/services/sales/validators/sale_validators.py:157`, `load_and_validate_contract`):

- Contract ID is optional in the sale schema.
- If present, the contract must exist, be in the same organization, be active, be within its date range, and be applicable to the branch.
- `applies_to_all_branches` bypasses branch list checks; otherwise the branch must be in `applicable_branch_ids`.
- Role restrictions must allow the user.
- Insurance, corporate, and wholesale contracts require a registered customer (`:268-280`).
- Verification-required, insurance, or approval-required contracts require a valid short-lived verification token (`:283-330`).
- If no contract ID is supplied, the service falls back to the organization's default contract (`:198-205`).

The frontend is stricter than the backend: the UI requires a contract selection, while the backend can process a sale without one by using the default contract.

### 19. How is the price calculated when no explicit contract is chosen?

`backend.laso/app/services/sales/pricing/pricing_calculator.py` is pure pricing logic with no database I/O.

Unit price resolution order (`resolve_unit_price`):

1. `BranchInventory.selling_price` if set.
2. FEFO `DrugBatch.selling_price` if set.
3. Drug default `selling_price`.

Contract logic:

- If a contract is supplied, it applies contract exclusions, item overrides, caps, floors, and contract type rules.
- If no contract is supplied, server-side `process_sale` resolves the organization default and passes it into pricing.
- The default Standard Pricing contract has 0% discount, so the total is catalogue price plus tax, less any permitted discount.
- Insurance copay logic caps patient copay at the total and computes `amountDue`.
- The frontend `computeTotals` mirrors discount, tax, patient copay, and amount due for display (`ui.laso/src/hooks/useCart.ts:283-327`).

If there is no default contract and no explicit contract, sale processing has no successful contract path. The seed exists specifically because the service does not skip contract resolution (the seed docstring says this).

### 20. What is the contract lifecycle, how is the contract cached, and how is it synchronized?

Lifecycle (`PriceContractService`):

- Create: `create_contract` (`:75`) writes a draft or active row.
- Update: `update_contract` (`:481`) protects status/approval fields and explicit false branch applicability.
- Delete: `delete_contract` (`:610`).
- Approve: `approve_contract` (`:690`) only allows `draft -> active`, sets approver and timestamps.
- Suspend: `suspend_contract` (`:723`) only allows active contracts, forbids suspending the default, and appends the reason to `description`.
- Activate: `activate_contract` (`:772`) allows `suspended` or `draft -> active` after date validity checks.
- Read/POS: `get_available_contracts_for_pos` (`:812`) filters active, in-range, branch-applicable, role-allowed contracts.
- Verification: `verify_contract_eligibility` (`:862`) returns eligibility and a token when needed.

Endpoints (`backend.laso/app/api/v1/endpoints/price_contract_endpoints.py`):

`POST /contracts`, `GET /contracts`, `GET /contracts/{id}`, `GET /contracts/{id}/details`, `PATCH /contracts/{id}`, `DELETE /contracts/{id}`, `POST /contracts/{id}/approve`, `POST /contracts/{id}/suspend`, `POST /contracts/{id}/activate`, `GET /contracts/available/{branch_id}`, `POST /contracts/verify-eligibility`, `POST /contracts/{id}/duplicate`, `GET /contracts/check-code`.

Caching:

- Local table `price_contracts` exists.
- Local read path `getAvailableContractsForPos` queries it.
- The only writers are the three local projectors for contract events.
- The server has no `PriceContractProjector` in `backend.laso/app/services/sync/eventlog/projectors/__init__.py`. The registry imports customer, sale, prescription, stock, stock transfer, drug, drug category, drug batch, branch inventory, and purchase order only.
- The server's `AggregateType.PRICE_CONTRACT` enum exists, but no server code emits a contract event.
- Contract create, update, delete, approve, activate, and suspend do not append events.
- Organization onboarding seeds the default contract directly and does not emit an event.

Legacy path:

- `backend.laso/app/services/sync/sync_service.py` has contract handling in its pull path (`:115-126`, `:626-630`).
- No UI code calls that legacy pull for contracts.

Current result:

- Server contract exists and is active.
- Server event log has 7 events, none for contracts.
- Device contract cache has 0 rows.
- Device local contract projectors are unreachable dead code.
- The POS cannot offer the contract offline, and if the server is up but the event stream has no contract event, the cache never fills.

The three mechanisms that would normally fix this are all absent: no event emission, no server projector, and no startup REST hydration for the device contract table.

### 21. What is the offline contract message, and how is retry wired?

Exact message (`ui.laso/src/pages/POSPage.tsx:199`):

`Offline, and no price contract is stored on this device for this branch.`

Exact retry UI (`ui.laso/src/components/pos/CartPanel.tsx:955-962`):

- A `role="alert"` block with `data-testid="contract-load-issue"`.
- A `Retry` button with `data-testid="contract-retry"`.
- `onRetryContracts` is passed from `POSPage.tsx:721`.

Retry behavior:

- Calls `loadContracts` again.
- Does not create a contract.
- Does not hydrate from a non-event API.
- If the backend is up but no contract event was ever emitted, retry still returns an empty device cache and the server's available-contracts endpoint is only used when online. The online path does fetch `/contracts/available/{branch_id}` and would show the contract, but the offline path cannot.

The retry button is correctly wired. The missing data path is upstream of it.

### 22. How are offline sales recorded and synchronized?

Entry point: `ui.laso/src/lib/offlineSalesManager.ts:57 recordSaleTransaction`.

Call flow:

1. Validate the sale (`validateTransaction`, `:333`).
2. Build the sale and item records.
3. Compute inventory deltas.
4. Allocate batches FEFO across non-expired lots (`allocateBatchesForDrug`, around `:300-318`).
5. Build a single SQLite transaction statement list (`buildTransactionStatements`, `:123`).
6. Execute the transaction through the Tauri Rust bridge.
7. Refresh sellable quantity after commit.
8. Append the `sale_created` outbox event through `appendOutboxEvent`.

The transaction includes:

- `offline_sales` row,
- `sales` row,
- `drug_batches` decrements,
- `branch_inventory` quantity update,
- prescription refill decrement and `applied_events` marker for the refill echo,
- audit row.

Critical ordering issue: `appendOutboxEvent` is called after `db.executeTransaction` returns (`offlineSalesManager.ts:134-144`). The outbox insert is not part of the sale transaction. A process crash, power loss, or Tauri bridge failure between the committed sale and the outbox append leaves a durable local sale with no event in the outbox. That sale will never sync, and `reconcileAcceptedAggregate` will never see it.

The outbox envelope `buildSaleCreatedEnvelope` (`ui.laso/src/lib/localWrite.ts:212-262`) contains:

- sale identity, organization, branch, customer, cashier, pharmacist,
- payment fields,
- prescription ID,
- status,
- items array with drug, batch, quantity, prices, discount, subtotal, total.

It does not contain:

- `price_contract_id`,
- `contract_name`,
- `contract_type`,
- `contract_discount_percentage`.

Even though the local offline sale object has those fields (`POSPage.tsx:410-420`), they are stripped before the event is built and before `buildLocalSalePayload` picks from `SALE_COLUMNS`. `SALE_COLUMNS` does include `contract_type` (`localWrite.ts:61`), but the envelope payload itself omits the contract fields.

Sync after offline sale:

- The next sync cycle reads the outbox.
- `sale_created` is pushed.
- On `accepted`, the outbox row is updated, the sale row is marked synced, and `reconcileAcceptedAggregate` may mark it synced if no other unsent event exists.
- The server applies the sale through `SaleProjector`.

Online sale path:

- `POSPage` attempts `POST /sales` first.
- On an offline-classified error, it falls back to `recordOfflineSale`.
- If the backend is reachable, the online sale is not written to the local SQLite database at POST time. It appears locally only when the server event is pulled and projected.

This means an online sale can be absent from local Today's Sales until the next pull, and a server 500 can be misclassified as offline and recorded only locally.

### 23. What is the current local/server state and what do the logs show?

Current runtime:

- Backend not running on host port 8000.
- Tauri app and Vite dev server running.
- PostgreSQL and Redis running.
- `kratos_backend` running separately inside Docker, not PharmaCare.

Current local device database:

| Item | Value |
|---|---|
| `PRAGMA user_version` | 37 |
| `sales` rows | 2 |
| `price_contracts` rows | 0 |
| `event_outbox` rows | 0 |
| `event_pull_seq:cfa1d31b...` | 7 |
| `last_sync_at:521ef6b1...` | `2026-10-24T22:49:34.936Z` |
| `crr_enabled_*` flags | 0 |

Local sale rows:

| Sale | Total | Contract ID | Contract name | Contract type | Items count | Items JSON |
|---|---:|---|---|---|---:|---|
| `BR001-20261024-0001` | 5.00 | `9ce66829-e694-4d2e-b16d-dedabecd214c` | Standard Pricing | NULL | 1 | `[]` |
| `BR001-20261024-0002` | 5.00 | `9ce66829-e694-4d2e-b16d-dedabecd214c` | Standard Pricing | NULL | 1 | `[]` |

Current server database:

- 2 sales with the same numbers and totals.
- 1 price contract: `STANDARD`, `Standard Pricing`, type `standard`, active, default, effective 2026-10-24.
- 7 events:
  - `drug_category_created`
  - `drug_created`
  - `branch_inventory_created`
  - `drug_batch_created`
  - `branch_inventory_updated`
  - `sale_created` for `BR001-20261024-0001`
  - `sale_created` for `BR001-20261024-0002`
- Zero `price_contract_*` events.

Server `sale_created` payload facts:

- `items` is an array of length 1.
- `items_count` is absent.
- `price_contract_id` is absent.
- `contract_name` is absent.
- `contract_type` is absent.
- `contract_discount_percentage` is absent.

Local projection issue:

- `_saleCreated` returns early if the sale ID already exists (`ui.laso/src/lib/localProjectors.ts:405-412`).
- Therefore a local row created before the server event is never reconciled with the authoritative event.
- The current rows have `items_json = []` despite `items_count = 1`. That is consistent with pre-existing local rows being skipped by the projector, not with a fresh projection from the server payload, which contains one item.
- Even a fresh projection would leave `contract_type` NULL because the projector's INSERT column list omits it (`localProjectors.ts:416-430`).
- The server payload also omits all contract fields, so no local projector could reconstruct them from the current event.

Logs:

- `backend.laso/logs/app.log`: 0 bytes.
- `backend.laso/logs/error.log`: 0 bytes.
- `logs/app.log`: 0 bytes.
- `logs/error.log`: 0 bytes.
- `backend.log`: 40,569 bytes, last modified 2026-09-21, not current.

There are no current backend logs to confirm the last server startup or contract API activity.

### 24. Why does Today's Sales show 10.00?

The POS computes Today's Sales in `fetchTodaySales` (`ui.laso/src/pages/POSPage.tsx:65-86`):

- If online, reachable, and not offline, it calls `statsApi.getBranchStats(activeBranchId)` and uses `total_sales_today`.
- If offline or unreachable, it calls `localRead.searchSales` for the current date, status `completed`, and sums `total_amount` for up to 1000 rows.

Current local rows are 2 sales at 5.00 each. Current server rows are the same 2 sales at 5.00 each. Both paths therefore produce 10.00.

The display is consistent with the data. It does not prove that all historical sales are present; the local query is capped at 1000 rows and local rows can lag until a pull.

### 25. What does git history show about v1.2.39 and this branch?

- Current branch: `fix/customers-sync`.
- HEAD: `2623202` (`docs(loyalty): both outcomes...`).
- Tag `v1.2.39` points to commit `898c05a` (`Fix offline CRR sync and POS fallbacks`), dated `2026-07-15 18:59:00 +0000`.
- There are 155 commits from `v1.2.39` to HEAD.
- The app version is still `1.2.39` after those 155 commits.
- The worktree has one modified source file, `ui.laso/src/stores/authStore.ts`, plus untracked investigation/test files. Those are pre-existing and were not changed by this investigation.

The version tag is not a reliable description of the code currently on this branch. The branch contains substantial post-release work while still declaring 1.2.39.

---

## Part 6: Tests, Quality, Build, and Release

### 26. What tests exist, how are they run, and what is the coverage?

Backend:

- 61 `test_*.py` files under `backend.laso/tests/unit` and `backend.laso/tests/integration`.
- `pytest.ini` uses `testpaths=tests` and `asyncio_mode=auto`.
- There is no coverage threshold configuration.
- 2 eval files under `backend.laso/evals`: `test_catalog_seed_quality.py` and `test_offline_sales_resilience.py`.

Frontend:

- 70 `*.test.ts` / `*.test.tsx` files.
- 551 `it`/`test` call sites.
- 9 Playwright specs under `ui.laso/tests/e2e`.
- One SQLite bridge test script, `test_sqlite_bridge.mjs`.
- Vitest excludes `tests/e2e`.
- Playwright is configured separately.

Commands:

- Backend: `pytest` (with test database and `SECRET_KEY`).
- Frontend unit: `pnpm test` (`vitest run`).
- Frontend build: `pnpm build` (`tsc && vite build`).
- E2E: Playwright config.
- Rust: `cargo test` in `ui.laso/src-tauri`.
- Root convenience: `run_test.sh`, which requires `SECRET_KEY` and `DATABASE_URL`, starts/kills a uvicorn instance on 8001, and runs the suites.

Coverage:

- No global coverage threshold.
- No enforced minimum in CI.
- No published coverage report in the repository.
- Coverage directories are excluded from Vite/Vitest build output.

The test inventory is substantial. The absence of coverage gates means the suites do not prove behavior outside their cases, and the contract-event gap has no test that asserts a server contract event exists after onboarding.

### 27. What is fragile, unfinished, or silently caught?

Severity-ordered findings:

1. **Contracts are never evented.** `organization_onboarding_service.py:359-380` seeds a contract directly. Contract CRUD in `price_contract_service.py` commits rows without appending events. There is no `PriceContractProjector` in `projectors/__init__.py`. Device handlers for contract events are unreachable. This is the direct cause of the empty device contract cache.
2. **Offline sale and outbox are not atomic.** `offlineSalesManager.ts:134-144` commits the sale, then calls `appendOutboxEvent` outside the transaction. A crash between the two leaves a durable unsyncable sale.
3. **Accepted events are terminal.** `markOutboxResult` and `reconcileAcceptedAggregate` mark local rows synced but never verify server presence or republish. A server restore or environment mismatch creates permanent missing sales.
4. **Server sale events omit contract data.** The `sale_created` payload contains no `price_contract_id`, `contract_name`, `contract_type`, or `contract_discount_percentage`. `_saleCreated` expects those fields.
5. **Local sale projection skips existing rows.** `_saleCreated` returns early if the sale ID exists (`localProjectors.ts:405-412`). This prevents authoritative event repair of local rows. It also leaves the current `items_json = []` rows untouched.
6. **Local sale projector omits `contract_type`.** The INSERT column list does not include it, so even a fresh projection leaves it NULL.
7. **Local customer projector ignores vector-clock conflicts.** It applies incoming updates that the server may have parked as concurrent (`localProjectors.ts:347-388`).
8. **`syncEngine.resolveConflict` is a no-op stub.** The Conflicts page may work through its own API, but the engine's resolver does not.
9. **All HTTP 5xx responses are classified as offline.** `client.ts:305-320` turns server faults into local offline sales. This can create local-only sales and hide backend bugs.
10. **Local reads can lag online sales.** Online sales are not written locally at POST time. They appear only after a pull.
11. **Schema version mismatch.** `MAX_KNOWN_SCHEMA_VERSION = 36`, `runMigrations` returns early at `>=36`, and the live database is at 37 via `repairCrossOrgCustomers`. The downgrade guard is unreachable for versions at or above 36.
12. **`purchase_order` is not reconciled.** `AGGREGATE_TABLES` omits it, so accepted purchase-order events do not mark local purchase-order rows synced.
13. **Rejected permanent events are left pending locally.** `markOutboxResult` records the rejection but the local row remains pending, which conflicts with the outbox's terminal status model.
14. **There is no device registry or server-side device identity.** Device ID is generated and stored but not used. Server recovery cannot target a device.
15. **Legacy contract pull has no caller.** Contract support exists in `sync_service.py` but no UI path invokes it.
16. **The local contract cache has no REST hydration.** Even when online, the POS fetches the contract list for display but does not persist it to `price_contracts`, so the next offline launch is still empty. This is the operational consequence of the event gap.

Silent catches worth noting:

- `UpdateManager` catches updater check failures and continues.
- `storage.ts` silently falls back from keyring/plugin-store to browser storage.
- `syncEngine.pullEvents` catches database-open failures and returns without surfacing a hard error.
- `repairCrossOrgCustomers` migrations are called from an auth repair path, which explains the unusual schema version.
- `loadContracts` catches errors and falls back to an empty local list, but does set an error band. The failure is visible, not fully silent.

### 28. How is the app built, packaged, released, updated, and migrated?

Frontend build:

- Vite 7 with a fixed dev port 1420 and `strictPort`.
- HMR port 1421 only when `TAURI_DEV_HOST` is set.
- Production build runs `tsc && vite build`.
- Tauri packages the frontend from `../dist`.

Tauri configuration:

- Identifier: `com.vermithor.pharmacare`.
- Window: 800x600.
- CSP allows local IPC, localhost 8000, and `https://api.atlas.drive4health.org`.
- Updater endpoint: `https://github.com/timothysaatum/com.pharma/releases/latest/download/latest.json`.
- Updater is checked at runtime through the Tauri updater plugin; dev mode skips the check.

Release workflow (`github/workflows/build-tauri.yml`):

- Triggered by tags matching `v*` and by manual dispatch with a tag.
- `validate-version` runs `node scripts/check-version.mjs "$RELEASE_TAG"`.
- Builds:
  - Linux x64 on `ubuntu-22.04`
  - Windows x64 on `windows-latest`
  - macOS Apple Silicon on `macos-latest` with `aarch64-apple-darwin`
  - macOS Intel with `x86_64-apple-darwin`
- Uses Node 24, pnpm 10, and Rust.
- Default `VITE_API_URL` is `https://api.atlas.drive4health.org`.
- Has `contents: write` permission for release artifacts.
- `ci.yml` and `deploy-backend.yml` exist but were not exercised in this investigation.

Versioning:

- `ui.laso/package.json` declares `1.2.39`.
- `ui.laso/src-tauri/Cargo.toml` declares `1.2.39`.
- `Cargo.lock` contains the matching package version.
- `tauri.conf.json` reads the version from `../package.json`.
- `scripts/check-version.mjs` cross-checks package, Cargo, lockfile, and release tag.
- The branch is 155 commits past the `v1.2.39` tag while still declaring `1.2.39`. The release identity is stale for this code.

Migrations:

- Server is Alembic-managed; the live database reports `e7a8b9c0d1e4`.
- `start_backend.sh` runs `alembic upgrade head` before uvicorn.
- The Docker API service runs migrations before starting.
- Device migrations are hand-coded in `ui.laso/src/lib/localDb.ts`.
- `MAX_KNOWN_SCHEMA_VERSION` is 36.
- The live device database is at 37.
- Migration 37 was applied through `repairCrossOrgCustomers`, not the normal chain.

Updater:

- The updater points at GitHub releases `latest.json`.
- `UpdateManager` dynamically imports the updater plugin, downloads and installs, then relaunches through `plugin-process`.
- Dev mode skips update checks.
- Signing/notarization details were not verified.

---

## Part 7: Hypotheses

### 29. What are the top two or three hypotheses for the current behavior, with evidence for and against?

No fix is proposed.

#### Hypothesis 1: The contract cache is empty because contracts have no event path (highest confidence)

Evidence for:

- Device sync is event-only (`syncEngine.pullEvents`).
- Server contract seed and CRUD emit no events.
- Server projector registry has no contract projector.
- Server event log has zero contract events.
- Device contract table has zero rows.
- Device has local projectors for contract events, proving the intended design, but they are unreachable.
- Legacy `/sync/pull` contract support exists but has no caller.

Evidence against:

- None found. The only counterargument is that the server's available-contracts REST endpoint exists, but the device does not persist its response.

Assessment: this is effectively proven as the direct cause of the empty local contract table, independent of the backend being down.

#### Hypothesis 2: The backend was down during the observed failure, so the POS was in a legitimate offline state (secondary, contributing)

Evidence for:

- No host listener on port 8000.
- `curl /health` fails.
- Tauri app and Vite are running, so the UI is usable.
- The UI shows the offline badge and uses local contracts.
- The local contract table is empty, so the offline message is exactly what the code should show.

Evidence against:

- Being offline explains the immediate offline banner, not why the cache was empty. If the app had ever successfully pulled or hydrated contracts, the offline path would have data.
- The contract event gap would still leave the cache empty even with the backend running.

Assessment: contributing runtime condition, not the root cause of the empty cache.

#### Hypothesis 3: The device read model has additional projection/payload drift, visible in the sale rows (moderate confidence)

Evidence for:

- Local sale rows have `contract_type = NULL`, `items_json = []`, and `items_count = 1`.
- Server `sale_created` payload has an items array but no contract fields.
- Local `_saleCreated` skips existing rows, so pre-existing local rows are never repaired.
- Local `_saleCreated` omits `contract_type` from the INSERT.
- The local sale data therefore cannot be treated as a faithful copy of the server event.

Evidence against:

- The rows' totals and sale numbers match the server.
- The exact origin of the pre-existing local rows is not documented in the available logs.
- The anomaly does not by itself explain the contract cache being empty.

Assessment: strong evidence of read-model drift, but it is a separate defect from the missing contract event path. It matters for any diagnosis based on local sales data.

---

## Things I could not verify

- Whether production `https://api.atlas.drive4health.org` has the same contract and event state. Only the local `atlasdb` was inspected.
- Whether the contract event backfill was ever run against production, or whether `backend.laso/scripts/backfill_stock_events.py` has a contract-specific mode that was used.
- Whether any packaged device still holds accepted outbox events whose sales are missing from the production server.
- The exact historical cause of the 13 missing sales from the 2026-10-07 incident.
- The exact origin of the current local sale rows with `items_json = []`; the rows appear to predate the server event and were skipped by the idempotency guard, but no historical log proves the sequence.
- Live backend endpoint behavior, because the backend was not running.
- Current backend logs, because the app/error logs are zero bytes and the root `backend.log` is from September.
- Numeric test coverage percentages, because no coverage tool or threshold is configured.
- Updater signing, notarization, and whether `latest.json` is currently published and valid.
- The schema version installed on deployed devices other than the inspected local database.
- Whether the production database was restored, reseeded, or rebuilt after the missing-sale incident.
- Whether any client-side path other than the event pull writes `price_contracts`. No such path was found in the source, but a plugin or older build could behave differently.
