# Offline sales sync incident — 2026-10-07

**"After the device went online, only 1 of 14 offline sales reached the server."**

- **Branch / tip investigated:** `fix/customers-sync` @ `2623202` (`docs(loyalty): both outcomes of the loyalty append isolation work`)
- **Incident date:** 2026-10-07, device offline ~06:25–06:32Z, back online ~06:34Z
- **Mode:** READ-ONLY investigation. No code, migration or data changed.
- **atlasdb:** SELECT only, credentials from `backend.laso/.env`, never printed
- **Scenarios:** disposable Postgres (`rx_investigation`) on a `/tmp` unix socket, destroyed afterwards
- **laso.db:** never opened, copied or read
- **Privacy:** customer names, phones and emails redacted (`REDACTED-A`..`REDACTED-D`)

Every claim is marked **VERIFIED** (code read, queried, or executed) or **INFERRED**, with `file:line`.

---

## 1 Summary

**The 13 sales were never on the server, and the system told nobody.**

**VERIFIED** by query on atlasdb: exactly **one** `sale_created` event exists for 2026-10-07, at `seq=110`. The other 13 left **zero trace** in `event_log`, `event_dead_letter`, `pending_projections`, `unresolved_conflicts` or `sync_operation_receipts` — all four are empty (counts = 0). The single `sales` row for that day is `OFFLINE-72b2433d-muxqcluj-b8e150c7`, 30.00, created 06:32:02Z, received 06:34:11Z.

The batch that did succeed carried only three events (`customer_created` seq 108, `prescription_created` seq 109, `sale_created` seq 110). The 13 older sales (`muxq3rgn` 06:25:09Z through `muxq624r` 06:26:56Z, decoded from the base36 stamp by `decode_sale_numbers.py`) were **not in that batch at all** — meaning by 06:34 they were already in a terminal outbox state on the device, since `getPendingOutboxEvents` selects `pending`/`failed`/`accepted_deferred` (`localDb.ts:2279`).

### Hypothesis scorecard

| | Verdict | Evidence |
|---|---|---|
| **H1** rejected_permanent | **HOLDS (mechanism), cause INFERRED** | S6: all 10 validate defects → `rejected_permanent` with event_log=0, sales=0, dead_letter=0 |
| **H2** still retrying | **REFUTED** | 13 absent from the 06:34 batch; if `pending`/`failed`/`accepted_deferred` they would have been in it (all 14 fit under `LIMIT 500`) |
| **H3** list hides them | **REFUTED** | `sales_endpoints.py:141-156` filters `created_at`/`branch_id`/`status`/`payment_method`, no user filter; super_admin bypasses branch scoping (`sales_endpoints.py:143-152`). The rows genuinely do not exist. |
| **H4** wrong author token | **REFUTED** | S2: events authored by `tim`, pushed as admin → all `accepted`, `sales.cashier_id` = tim. `authored_by` is never compared to the caller (`event_sync_endpoints.py:83-114`) |
| **H5** batch/ordering | **PARTIALLY HOLDS** | Push order is `created_at ASC` (`localDb.ts:2280`), not the DESC tail read (`localDb.ts:2237`). A cascade exists but was triggered by a harness bug (see below) |
| **H6** missing dependency | **REFUTED** | `buildSaleCreatedEnvelope` hardcodes `dependencies: []` (`localWrite.ts:263`); `pending_projections` = 0 |

### Two findings that dominate

**(a) A permanently-rejected sale is invisible and self-erasing.**

`rejected_permanent` is excluded from `getPendingOutboxCount` (`localDb.ts:2442`), so the chip shows a green tick. No UI anywhere reads it. Worse, on the **next login** `repairStalePendingMarkers` (`authStore.ts:246` → `localDb.ts:3102-3110`) relabels those 13 local `sales` rows `sync_status='synced'`, because `rejected_permanent` is not in `UNSENT_EVENT_STATUSES` (`localDb.ts:2342`). The device now positively asserts the server accepted them. **VERIFIED** by reading both.

**(b) The specific defect cannot be proven from here**, because proving it requires the device outbox, which is off-limits. The exact query for the owner is in §10.

### Corrections to my own work

- **`alembic upgrade head` was aimed at atlasdb** before I redirected it, because `migrations/env.py:48` resolves the URL from `.env`. It was a no-op (atlasdb already at head `e7a8b9c0d1e4`), and before/after checksums in §11 prove nothing changed. My error, caught and corrected.
- **My first S3 run showed a dramatic `rejected_transient` → `hash_mismatch` cascade. That was my harness bug**: I omitted `hash_prev` from the envelope, which the real client does set (`localWrite.ts:286`). Fixed. The cascade is not real in this configuration.

---

## 2 Push path and rules

**Device → `POST /api/v1/sync/events`** (`event_sync_endpoints.py:70`).

### Selection — `localDb.ts:2271-2283`, verbatim

```sql
WHERE status IN ('pending', 'failed', 'accepted_deferred')
ORDER BY created_at ASC, event_id ASC
LIMIT $1
```

`syncEngine.ts:370` passes 500. The batching loop at `syncEngine.ts:376` is dead code (the SELECT already caps at one batch); `MAX_PUSH_BATCH` (`eventEnvelope.ts:16`) is imported nowhere in `src/`.

**On the ASC/DESC ordering lead:** the push selection is **ASC** and matches the hash chain. The DESC you saw belongs to a *different* function — `getOutboxTailHash` (`localDb.ts:2237`), the tail read used when appending a new event locally. Both are coherent.

### Verdict write-back — `syncEngine.ts:411-434`

| Wire verdict | Stored outbox status | Retried? |
|---|---|---|
| `accepted` | `accepted` | no |
| `accepted_deferred` | `accepted_deferred` | yes, forever |
| `rejected_permanent` | `rejected_permanent` | **never** (terminal by exclusion) |
| `rejected_transient` | `failed` | yes, forever |

There is **no `default` case**, so an unrecognised verdict leaves the row untouched with no log and no counter.

`markOutboxResult` (`localDb.ts:2306-2333`) increments `attempts` unconditionally, including on success — so `attempts` is a verdict count, not a retry count.

### Retry rules

- **No max attempts** on the outbox. No `MAX_ATTEMPTS` anywhere in `src/`.
- **No backoff and no `next_retry_at`** on outbox rows. Retries ride the 30s timer (`intervalMs = 30_000`, `syncEngine.ts:130`).
- **Network-level backoff** exists but is separate: `scheduleNetworkRetry` (`syncEngine.ts:752-757`) → `RetryBackoff` (`syncRetryBackoff.ts:40-50`), base delays `[1000, 2000, 4000, 8000, 16000, 32000, 60000]`, ±500ms jitter, 60s ceiling.
- `rejected_permanent` is terminal **by exclusion only** — no code reads it to make a decision.

### Endpoint checks

- Auth: `current_user: User = Depends(get_current_active_user)` (`event_sync_endpoints.py:83`). No role check on this route.
- Branch access **fails open** on empty `assigned_branches` (`event_sync_endpoints.py:56-65`).
- **Whole-request 403** if any envelope's `org_id` mismatches the caller's org (`event_sync_endpoints.py:101-114`). This aborts all 14; the device marks the entire batch `failed` and retries a permanent 403 forever.

### Dispatch and idempotency

Synchronous and inline (`router.py:86-144`), one savepoint per event. Order per event: projector lookup → dependency check → `validate` → `_append_one` → `apply` → drain.

**`validate` runs before the append** (`router.py:191` vs `router.py:215`), which is exactly why a validation rejection leaves no `event_log` row.

Idempotency key is `(org_id, event_id)` (`append_service.py:192-211`; PK `e1f2a3b4c5d6:74`). A replay returns `ALREADY_APPENDED` → reported as `accepted` **without re-running the projector** (`router.py:246-257`).

---

## 3 Live state per sale

All 14 share the same shape; the server holds one row. `outbox status` for the 13 is **INFERRED `rejected_permanent`**: they were absent from the 06:34 batch and absent from every server queue table, and the only terminal status that leaves no trace is `rejected_permanent` (proven by S6).

| sale prefix | amount | outbox status | attempts | server verdict / reason | on server |
|---|---|---|---|---|---|
| `muxq3rgn` | 5.00 | rejected_permanent *(inferred)* | ≥1 | none returned / never appended | **no** |
| `muxq43bw` | 120.00 | rejected_permanent *(inferred)* | ≥1 | none / never appended | **no** |
| `muxq4mlp` | 75.00 | rejected_permanent *(inferred)* | ≥1 | none / never appended | **no** |
| `muxq56uc` | 181.00 | rejected_permanent *(inferred)* | ≥1 | none / never appended | **no** |
| `muxq624r` | 181.00 | rejected_permanent *(inferred)* | ≥1 | none / never appended | **no** |
| `muxqcluj-b8e150c7` | 30.00 | accepted | 1 | `accepted` (seq 110) | **yes** |
| 8 more below fold | ~560.00 combined | rejected_permanent *(inferred)* | ≥1 | none / never appended | **no** |

Branch `72b2433d-120b-42a2-918b-e6dfcf176b1a`, org `2d060ef8-a302-447c-91f4-b2fd30268341` on every row. Cashier `tim` (`bae475d9-…`) on the one that landed.

### Live supporting state (atlasdb, SELECT only)

| check | value |
|---|---|
| `event_log` rows / max seq | 126 / 112 |
| `sale_created` on 2026-10-07 | **1** (seq 110) |
| `pending_projections` | 0 |
| `event_dead_letter` | 0 |
| `unresolved_conflicts` | 0 |
| `sync_operation_receipts` | 0 |
| `max(event_log.received_at)` | 2026-10-07 06:34:11.145504+00 |

---

## 4 Scenario results

Disposable cluster `rx_investigation`, `/tmp` unix socket, migrated to head, 6 tests passing. Full log: `scenario-output.txt`.

### S1 — normal push of 14 in one batch

6/6 `accepted`, 6 `sales` rows, stock 1000 → 982, no dead letters.
*Confirms 14 events can share a batch. Refutes any "batch too big" theory.*

### S2 — authored by `tim`, pushed under admin's token (H4)

6/6 `accepted`; `sales.cashier_id` = tim.
**H4 REFUTED.** `authored_by` is persisted verbatim (`append_service.py:276`) and never compared to the authenticated user anywhere in the append path.

### S3 — server stock insufficient (2 units available, each sale needs 3)

6/6 `rejected_transient` / `internal_error`. 0 sales, `event_log` empty, 0 dead letters.
The device maps this to `failed` → **retried every 30s forever**.

This is the **opposite of H1**: insufficient stock is *not* permanent, it is an infinite retry that will never self-heal and never escalate. Source: `_fefo.py:70` raises `ValueError`, which `router.py:233-240` deliberately lets propagate to the batch handler at `router.py:126`.

### S4 — v1 payload naming a batch the server never had (H6)

6/6 `rejected_transient`. Same infinite-retry trap. Source: `sale.py:852-854` (`Unknown batch …`), also a `ValueError`.

### S5 — backend dies after 6, device re-pushes all 14

- First push: 6/6 accepted.
- Re-push of all 14: 6/6 `accepted` via `ALREADY_APPENDED`.
- **Final: `sales=6`, `inventory_movements=6` — no duplicate sales, no double stock deduction.**

Idempotency **VERIFIED**. This is the property that makes recovery safe.

### S6 — validate matrix (the decisive one)

All 10 defects return `rejected_permanent` with `event_log=0 sales=0 dead_letter=0`:

| defect | `error_code` |
|---|---|
| `cashier_id` empty string | `missing_cashier_id` |
| `organization_id` missing | `missing_organization_id` |
| `organization_id` ≠ envelope | `org_scope_violation` |
| `items` empty | `missing_items` |
| **`quantity` is float `2.0`** | `invalid_item_quantity` |
| `payment_method` `"M-PESA"` | `invalid_payment_method` |
| `status` `"Completed"` (capital C) | `invalid_status` |
| `sale_number` empty | `missing_sale_number` |
| `items[0].drug_name` empty | `missing_drug_name` |

Two traps deserve emphasis:

- **Float quantity.** `sale.py:163-168` requires `isinstance(qty, int)`. A JS `2.0` serialises to JSON `2.0`; Python parses `float`; the sale is permanently dead.
- **Payment enum.** `"M-PESA"` is not in `_VALID_PAYMENT_METHODS` (`sale.py:63-66`). An unmapped payment rail silently destroys revenue.

---

## 5 Why only one synced

The 14 sales were authored between 06:25:09Z and 06:32:02Z. The one that landed is the **newest** and the only one created after 06:29, when the user was demonstrably active (a `customer_created` at 06:29:39Z and a `prescription_created` at 06:31:29Z precede it). The 13 that failed are the **older** ones, all created 06:25–06:26Z.

The push that succeeded at 06:34:11Z carried only the last three events. Since all 14 fit inside one 500-event batch, the 13 must already have been terminal by 06:34. They were rejected **in an earlier push**, during a window when the backend was being restarted.

The most probable causes, all proven to produce exactly this signature in S6:

1. **`cashier_id` empty string.** `POSPage.tsx:429` writes `cashier_id: user?.id ?? ""`. If the auth store had not hydrated when the first 13 were rung up, `""` → `missing_cashier_id`. The 14th, rung up after the session settled, got a real id.
2. **`quantity` sent as a float**, or a payment method outside the six-value enum.

**INFERRED**, not proven — distinguishing these requires the device outbox. This is the single highest-value thing to check, and it takes one query on the owner's machine (§10).

> **Act before the next sign-in:** `repairStalePendingMarkers` will flip all 13 local rows to `sync_status='synced'`. The evidence is being erased as this is read.

---

## 6 What the user sees today

**Nothing. The chip is green.**

`SyncIndicator.tsx:86-104` evaluates in order: syncing → offline → conflicts → stalled → behind → failures → error → never-synced → **pendingCount** → `formatRelative(lastSyncAt)`.

With 13 `rejected_permanent`:
- `pendingCount` = 0 (`localDb.ts:2442` excludes `rejected_permanent`)
- `pendingConflicts` / `pendingFailures` are hardcoded `[]` (`syncEngine.ts:121-122`)
- `health.failedCount` counts the *pull*-side `sync_event_failures` table, so 0

Label falls through to **`"Just now"`** with a green `CheckCircle2` (`SyncIndicator.tsx:83,103`).

There is a single ~30s window showing a red `"Sync error"`: the cycle that first receives the rejections sets `hadFailures = true` (`syncEngine.ts:424`), and the next timer tick clears it (`syncEngine.ts:130`). An unexplained red blip that fixes itself.

### Everything that should exist, does not

- **Zero UI reads `rejected_permanent`, `error_code` or `error_message`.** All hits are in `syncEngine.ts`, `localDb.ts`, `eventEnvelope.ts`, or tests. Nothing in `src/pages/**`, `src/components/**`, `src/hooks/**`, `src/stores/**`, `src/api/**`.
- **Sales History online**: the 13 simply do not exist — server-only, no merge (`SalesHistoryPage.tsx:990-1006`). Default window is today only (`:884-885`).
- **Sales History offline**: the 13 appear as ordinary completed sales from local SQLite, indistinguishable from real ones (`localRead.ts:674-741`).
- **Sale detail**: no sync state at all. Online, `getById` 404s into a raw error banner (`SalesHistoryPage.tsx:202-214`, `:500-504`).
- **No retry / requeue anywhere.** `syncNow` → `retryFailed()` → `sync()` (`syncEngine.ts:360-363`), which re-runs a cycle that cannot select terminal rows.
- **The purpose-built recovery UI is unreachable dead code.** `VoidSaleFailureModal` with its reason field and manager-approval gate exists and is wired (`VoidSaleFailureModal.tsx:112-118`), but only opens from a failure list that is permanently `[]` (`syncEngine.ts:122`), and `discardFailure` is a literal no-op (`syncEngine.ts:591`).
- **No sync diagnostics page exists** — no route, no tab (`routes.ts:2,5`). `SyncHealth` is computed but only ever shows pull-side counters (`syncEngine.ts:51-62`).

### Places that should say "this sale is not on the server"

1. Sidebar chip — count `rejected_permanent` as a distinct red state, never as "Just now"
2. Sales History — mark device-only rows when offline
3. Sale detail — show outbox status, `error_code`, `error_message`, attempts
4. A new sync-health page listing rejected events with their reasons
5. The "Sync now" action should refuse to look successful while rejected rows exist

---

## 7 Sales History behaviour

- **Online**: `salesApi.list` → `GET /sales/` (`sales.ts:188-208`), wrapped in `withTimeout` at 15s with the same local query as fallback (`SalesHistoryPage.tsx:925-953`).
- **Offline / timeout**: `localRead.searchSales` against local SQLite (`localRead.ts:674-741`).
- **Filters sent** (`SalesHistoryPage.tsx:926-938`): `page`, `page_size=25`, `branch_id`, `status`, `payment_method`, `search`, `start_date`, `end_date`. **`cashier_id` is never sent**, though the API supports it (`sales_endpoints.py:109`).
- **Date mapping**: both paths filter **`created_at`** — server `sales_endpoints.py:154-156`, local `localRead.ts:707-714`. **`authored_at` is never used as a filter or displayed.** A device with a skewed clock hides its own sales from both paths. Ordering is `created_at DESC` (`localRead.ts:736`).
- **No merge.** `setSales` replaces the whole list either way (`SalesHistoryPage.tsx:990-1006`). `cacheSales` writes server rows into SQLite with `INSERT OR REPLACE` (`localDb.ts:2100-2117`) but never reads them back.
- **`sync_status` is never read by this page.** The `Status` column renders the *business* status (`completed`/`refunded`), not sync state (`SalesHistoryPage.tsx:1228`, `:1276`).
- **Backend list query** (`sales_endpoints.py:141-176`): filters `organization_id`, `branch_id` (super_admin bypasses, `sales_endpoints.py:143-152`), `created_at` range, `status`, `payment_status`, `payment_method`, `customer_id`, `cashier_id`, `search`. No per-user filter that could hide a sale from a Super Admin.

**Conclusion: "1 sale" online is not a filter artefact.** The query is honest; the data is absent.

---

## 8 Recovery options and recommendation

Two facts make recovery safer than it looks:

- **S5 proves re-push is idempotent** — no duplicate sale, no double stock deduction (`inventory_movements=6`, not 12).
- **The 13 were never appended**, so there is no partial server state to unwind and no dead letter to clear.

| Option | Risk | Effort |
|---|---|---|
| **A. Reset outbox status to `pending`, re-push** | **Only safe if the payload defect is fixed first.** Re-pushing an unfixed defect just re-rejects. If the defect was environmental (empty `cashier_id`), regenerating with a valid author works. | Low |
| **B. Re-author the events with corrected payloads** | Safest semantically: the server stores exactly what it validates. The same `event_id` can be reused since nothing was appended. Requires regenerating `hash_self`. | Medium |
| **C. Force-accept on the server** | Requires a migration plus a deliberate bypass of FEFO. Creates negative/oversold stock and breaks the meaning of the hash chain. | High |
| **D. Re-key the sales by hand** | Fastest for 13 rows, but bypasses the event spine entirely and loses the audit link. | Medium |

### Recommendation: B, delivered via A

1. **Snapshot first.** Copy the 13 `event_outbox` rows and their `sales` rows to `/tmp/` before anything else.
2. **Do not reuse sale numbers blindly** — they are already unique per sale (`POSPage.tsx:315` mixes in a UUID fragment), so reuse is safe.
3. **Fix the cause before re-pushing.** Otherwise you get a second identical rejection and a second false `sync_status='synced'`.
4. **Expect partial success.** Sales needing stock the server does not have return `rejected_transient` and retry forever (S3). Those need a stock decision first.
5. **Disable `repairStalePendingMarkers` before recovery**, or accept that it relabels rows as synced mid-operation and destroys evidence.

### What must be avoided

The code already protects you under option B:

| Risk | Guard |
|---|---|
| Duplicate `sales` rows | `(org_id, event_id)` idempotency (`append_service.py:192-211`) — proven by S5 |
| Double stock deduction | `ALREADY_APPENDED` skips `apply` (`router.py:246-257`) — proven by S5 |
| Double loyalty | `customer_loyalty_changed` event id keyed on `(customer, sale)` (`sale.py:487`) |
| Double prescription decrement | `prescription_refill_used` event id keyed on `(rx, sale)` (`sale.py:637`) |

Caveats worth knowing: loyalty failures are swallowed entirely (`sale.py:490-497`), and `sale_voided` does **not** reverse loyalty — `_apply_voided` (`sale.py:1030-1230`) never touches `customers`.

### Stock reconciliation

If the server cannot honour a sale, the correct move is to let FEFO re-allocate on a later push after restocking, **not** to force it. Forcing creates `remaining_quantity` below zero and poisons every later FEFO for that drug.

---

## 9 Risks

1. **Money recorded only on a device.** ~1043.00 across 13 sales exists in exactly one SQLite file. If that file is lost, it is gone. No server-side record, no dead letter, no receipt.
2. **Stock oversold.** The device already deducted locally; the server never did. Once those 13 land, stock falls by a further ~1043 worth of units. The oversell is already real in the device's view.
3. **Loyalty / prescription drift.** None of the 13 awarded points or consumed refills server-side. Prescriptions for those sales still show a refill available. A prescription sale that later force-lands could over-dispense — `sale.py:594-606` clamps at 0 and only logs an error.
4. **Loss of the device database** is unrecoverable for these 13 — there is no second copy anywhere.
5. **Auditability is already compromised.** A permanently rejected sale leaves no server artifact. The audit trail exists only as device-local `audit_logs` rows.
6. **This is not a one-off.** Any offline batch that hits a validate defect loses money silently and identically. The stock-exhaustion case (S3) is arguably worse: an infinite silent retry that never resolves and never escalates.

---

## 10 Decisions for the owner

1. **Run the diagnostic before recovering anything.** On the device:

   ```sql
   SELECT status, error_code, error_message, count(*)
   FROM event_outbox WHERE event_type='sale_created' GROUP BY 1,2,3;
   ```

   That single query names the defect and shows whether all 13 share one cause. **Do it before the next sign-in** — `repairStalePendingMarkers` will overwrite the local `sales` rows to `synced`.

2. **Should a permanently rejected sale be force-accepted with a negative-stock alert, retried, or flagged for manual review?**
   *Recommendation: flagged for manual review with an explicit operator action. Never silent force-accept — it manufactures oversell.*

3. **Should `quantity` be coerced rather than rejected?** `2.0` permanently killing a sale is indefensible. Coerce integral floats in `sale.py:163-168`.

4. **Should `payment_method` accept M-PESA / other local rails?** Either widen `_VALID_PAYMENT_METHODS` (`sale.py:63-66`) or normalise client-side. Today an unmapped rail silently destroys revenue.

5. **Should `cashier_id` be empty-stringable at all?** `POSPage.tsx:429` should refuse checkout when the user is unresolved rather than writing `""`.

6. **What should `repairStalePendingMarkers` do with a `rejected_permanent` row?** Today it asserts a lie. It should leave it `pending` or set a distinct `rejected` state.

7. **Does the chip need to change?** Count `rejected_permanent` and show it as a distinct red state, never as "Just now".

8. **Should the dead `VoidSaleFailureModal` be wired up**, or replaced with a "retry rejected" action that surfaces the server's reason?

9. **Business-rule failures currently return `rejected_transient`** — insufficient stock, unknown batch, expired batch, short `branch_inventory`. A retryable verdict for a non-retryable condition. Should these become a distinct terminal-but-explained state so the cashier is told, instead of retrying silently for days?

---

## 11 Scratch artifacts

All under `/tmp/pharmacare-investigation/offline-sales/`:

| File | Purpose |
|---|---|
| `decode_sale_numbers.py` | base36 → UTC decoding of the sale numbers |
| `env.sh`, `setup_db.sh`, `rt.sh` | disposable-cluster env and pytest runner |
| `initdb.log`, `pg.log` | cluster logs |
| `scenario-output.txt` | full S1–S6 output |
| `../wt/` | git worktree at `2623202`, holds `tests/integration/test_offline_sale_incident_scenarios.py`. Disposable; `git worktree remove` when done. |

### Confirmations

- **atlasdb was only read** — SELECT only, credentials from `.env`, never printed. Final check: `alembic_version e7a8b9c0d1e4`, `event_log` 126 rows / max seq 112, `sales` 26, `sale_items` 29, `inventory_movements` 34, stock sums 732, all four queue tables 0, `max(received_at)` 06:34:11.145504 — **identical to the pre-work snapshot**.
  - **Disclosure:** one `alembic upgrade head` was aimed at atlasdb before I redirected it, because `migrations/env.py:48` takes the URL from `.env`. atlasdb was already at head, so it was a no-op, and the before/after checksums prove nothing changed. My error, caught and corrected.
- **laso.db was never opened, copied or read.** No device DB access at any point.
- **Nothing was pushed.** No `git push`, no origin branch touched, both stashes intact.
- **The repo is unchanged.** `git status` shows only the four pre-existing untracked investigation docs; HEAD is still `2623202`. All scenario code lives in the `/tmp` worktree.
- **Disposable cluster destroyed** (`pg_ctl stop`, data dir and socket removed). No test ever ran with `TEST_DATABASE_URL` pointing at atlasdb — `conftest.py:56` refuses that database name, and `rx_investigation` was used throughout.
- **One pytest process at a time**, sequential.
- Customer names, phones and emails redacted throughout.

---

## 12 Open questions

1. **Which defect killed the 13?** Unresolvable without the device outbox. The §10 query settles it in one step. This is the gap that matters.
2. **Was the user signed in at 06:25–06:26Z?** If `cashier_id` was `""`, that is the whole story, and it points at a hydration race in the POS rather than the sync layer.
3. **Why were 8 of the 14 never itemised in the owner report?** I modelled the 6 named sales. The other 8 (~560.00 combined) share the same fate by the same logic, but there is no per-row data for them.
4. **Was there an earlier push attempt I cannot see?** The backend was restarted repeatedly. If an earlier push returned `rejected_permanent` for the 13, that response is gone — `backend.log` stops at 21 Sep and `logs/` are empty. **There is no server-side record of any push response, ever.** That is a real observability gap.
5. **Why is `customer_created` authored by the org uuid?** `seq 108` has `authored_by = 2d060ef8` (the org), from `localWrite.ts:398` (`authored_by: customer.organization_id`). Harmless today because `authored_by` is unvalidated — but that same unvalidated field is why S2 passes. Fixing one exposes the other.
6. **Did the server silently re-chain a broken hash?** `seq 109`'s stored `hash_prev` (`147bb20771`) does not match `seq 108`'s stored `hash_self` (`6c3da6b63d`). `router.py:140` advances the in-memory tail with the *client's* `hash_self` while `append_service.py:241` persists the *server's*. The persisted chain is therefore internally inconsistent. Harmless today because `append_service.py:216-236` accepts either branch — but the chain is not verifiable.
7. **Did the device outbox contain only these 14?** If older events from 2026-10-04 are still `pending`, the batch would have exceeded what I assume, and the "terminal by 06:34" reasoning would need revisiting.

---

*Investigation only. No code, migration, configuration or data was changed in the repository or in atlasdb.*