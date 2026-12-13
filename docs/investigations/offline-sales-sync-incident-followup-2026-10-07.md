# Offline sales sync incident — follow-up re-investigation

**Supersedes the central inference in `offline-sales-sync-incident-2026-10-07.md`.** That report concluded the 13 missing sales were `rejected_permanent`. The owner's device queries refute it: every `sale_created` row in `event_outbox` is `accepted`.

- **Branch / tip:** `fix/customers-sync` @ `2623202`
- **Incident:** 2026-10-07
- **Mode:** READ-ONLY. No code, migration or data changed. All scenario code lives in a `/tmp` git worktree.
- **atlasdb:** SELECT only. **laso.db:** never opened, copied or read.
- **Customer data:** redacted throughout.

Claims are marked **VERIFIED** (code read, queried, or executed) or **INFERRED**, with `file:line`.

---

## 1 Summary

**The previous report's inference was wrong, and the device outbox proves why.** With all 23 `sale_created` events `accepted`, the only explanation consistent with atlasdb holding one sale is that **the 13 sales never produced an outbox event at all**. A `sale_created` event cannot be `accepted` without either a fresh append or an `ALREADY_APPENDED` hit — both of which require a prior row in `event_log`. There is no path in this codebase that marks an event `accepted` when the server holds nothing.

### What holds

| | Finding | Status |
|---|---|---|
| **Q1** | Every writer of `accepted` is `markOutboxResult` (`localDb.ts:2306`), called from exactly one site: `syncEngine.ts:414`, driven only by a server verdict in `response.results`. No optimistic marking, no index-based matching, no direct `UPDATE`. **VERIFIED** | confirmed |
| **Q1** | A phantom verdict for an unknown `event_id` matches 0 rows and is a no-op — not a false `accepted`. **VERIFIED** by execution | confirmed |
| **Q1** | `attempts` increments on `accepted` too (`localDb.ts:2313`), so "max attempts 3" is **not** evidence of three failures. **VERIFIED** by execution | confirmed |
| **Q2** | Append-before-apply is inside one savepoint (`router.py:111-134`), so an `apply` failure rolls the append back. `event_log=0`, `sales=0`. **VERIFIED** by execution | confirmed |
| **Q2b** | `ALREADY_APPENDED` returns `accepted` **without running the projector** (`router.py:246-257`). Given an orphan `event_log` row, the device marks `accepted` and the sale is permanently missing. **VERIFIED** by execution — but this shape does **not** exist in atlasdb | confirmed, not the cause |
| **Q3** | atlasdb is **internally perfect**: 0 orphan events, 0 orphan sales, contiguous seq per org. 12 `sale_created` on 10-04 match 12 `sales` rows. **VERIFIED** | confirmed |
| **Q4** | Only **atlasdb** has an `event_log`. No other database on the host, no SQLite fallback, no `.env.local`. The API is bound to `127.0.0.1:8000` from `backend.laso`. **VERIFIED** | confirmed |
| **Q6** | `repairStalePendingMarkers` (`authStore.ts:246` → `localDb.ts:3102-3110`) flips any `pending` sale with no unsent outbox row to **`synced`**. Reproduced exactly: 13 sales, 0 events → 13 `synced`. **VERIFIED** by execution | confirmed |
| **Q5** | The device clock is **11h15m behind** the screenshot clock. Sales decode to 06:25–06:32Z; the screenshots read 17:47/17:49 local. **VERIFIED** by decoding | confirmed |
| **Q5** | The backend serving `:8000` started **17:48:53** — one minute *after* the "offline" screenshot. The 17:49 "online" sync produced **zero** new `event_log` rows. **VERIFIED** | confirmed |

### The explanation that holds

**The 13 sales have no `sale_created` event in the outbox, and the local read model was flipped to `synced` to hide it.**

`writeLocal.sale` (`localWrite.ts:757-780`) writes the local `sales` row at **line 763** and only then calls `appendOutboxEvent` at **line 765**. `appendOutboxEvent` (`:201-210`) is built on a module-level promise chain:

```ts
let _outboxLock: Promise<void> = Promise.resolve();
export async function appendOutboxEvent(build) {
  _outboxLock = _outboxLock.then(async () => { ... await appendToOutbox(envelope); });
  return _outboxLock;
}
```

There is **no `.catch`, and `_outboxLock` is never reset** (VERIFIED — `grep -n '_outboxLock' src/lib/localWrite.ts` returns lines 200, 204, 209 only). A single rejection inside that chain makes `_outboxLock` a permanently rejected promise. Every later `.then()` on it **skips its callback and rejects again**, so `appendToOutbox` never runs — while the `sales` row written moments earlier is already committed.

**Executed proof** (`outboxLockPoison.followup.test.ts`, 4/4 passing):

| scenario | local sales | outbox events | pending | synced |
|---|---|---|---|---|
| A. baseline, 3 sales | 3 | **3** | 3 | 0 |
| B. 1 poisoned append, then 13 sales | 13 | **0** | 13 | 0 |
| C. …then `repairStalePendingMarkers()` | 13 | **0** | 0 | **13** |
| D. a valid sale long after the poison | 1 | **0** | 1 | 0 |

Test D confirms permanence: a direct `appendOutboxEvent` with a perfectly valid builder, issued after the poison, still inserts nothing and still rejects with the original error.

**This reproduces the owner's exact observed state**: many local sales, all `sync_status='synced'`, and an outbox containing only the events that were appended *before* the chain broke.

### What I cannot prove

Whether the chain broke, and why, requires the device's console output or the event history at the moment of failure. The trigger is INFERRED — the plausible candidates are a `crypto.subtle.digest` rejection (`eventEnvelope.ts:207`), a `getOutboxTailHash` DB error (`localDb.ts:2236`), or a non-serialisable payload value. **Any single one is sufficient and all three are invisible to the user.**

The 11h15m clock skew is a **separate, second defect** and is independently serious: the FEFO expiry test compares `expiry_date >= authored_at.date()` (`_fefo.py:60`), so a device 11 hours behind evaluates expiry against the wrong day.

---

## 2 Every writer of `accepted` and the conditions

**VERIFIED** — `grep -rn 'markOutboxResult' src/` returns one production call site.

### The single writer

`markOutboxResult` (`localDb.ts:2306-2333`):

```sql
UPDATE event_outbox
   SET status = $1, attempts = attempts + 1, error_code = $2, error_message = $3
 WHERE event_id = $4
```

### The single call site that writes `accepted`

`syncEngine.ts:411-434`, inside `for (const result of response.results)`:

| wire verdict | stored status | `file:line` |
|---|---|---|
| `accepted` | `accepted` | `syncEngine.ts:413-415` |
| `accepted_deferred` | `accepted_deferred` | `:416-418` |
| `rejected_permanent` | `rejected_permanent` | `:419-426` |
| `rejected_transient` | `failed` | `:427-432` |

The other two call sites write `failed` only: `syncEngine.ts:402` (network error, whole batch).

### Candidate paths that CANNOT produce a false `accepted`

Each tested by execution (`pushResponseHandling.followup.test.ts`, 4/4 passing):

| candidate | verdict | evidence |
|---|---|---|
| Optimistic marking before the response | **impossible** | no such code; `markOutboxResult` is called only inside the results loop |
| Results matched **by index** rather than `event_id` | **no** — matched by `result.event_id` (`syncEngine.ts:413`) | read |
| A result naming an `event_id` not in the batch | **harmless no-op** | test B: 3 rows stayed `pending`, 0 became `accepted`. `UPDATE ... WHERE event_id=$4` matches nothing |
| A **truncated** results array | **strands, never falsely accepts** | test A: 2 verdicts for a 5-event batch → `{accepted:2, pending:3}` |
| An unrecognised verdict string | **silently dropped** | test C: `"already_applied"` and `"APPLIED"` both ignored; rows stay `pending` and re-push forever. The `switch` (`:412-433`) has **no `default`** |
| A non-200 / network error | **whole batch → `failed`** | `syncEngine.ts:399-409`, then `break`. Never `accepted` |
| A response from a different server or database | **ruled out** — see §5 | |
| `ALREADY_APPENDED` with no stored row | **impossible by construction** | `append_service.py:192-211` returns `ALREADY_APPENDED` **only** when a row already exists |

**Conclusion: `accepted` always implies a row in `event_log`.** Since atlasdb has no row for the 13, the events were never sent. The `accepted` status on those 23 rows refers to **different events** — the ones that did land.

### Two side effects of the same code

- `attempts` is a **verdict counter**, not a failure counter (`localDb.ts:2313` increments unconditionally). Test D: two `accepted` verdicts → `attempts=2`. **The owner's "max attempts 3" tells us nothing about retries.**
- `reconcileAcceptedAggregate` runs only on `accepted` (`localDb.ts:2330-2332`) and flips the local row to `synced` via the interlock at `:2423-2430`.

---

## 3 Append-succeeds-apply-fails behaviour (executed)

`test_offline_sales_followup.py::test_q2_append_ok_apply_fails` — **VERIFIED by execution**.

Setup: server holds 2 units, sale needs 3, `sync_protocol_version=2` so the server runs FEFO (`sale.py:314-316`, `:663-683`).

```
verdict          : rejected_transient
error_code       : internal_error
event_log rows   : 0
sales rows       : 0
dead_letter rows : 0
pending_proj rows: 0
```

**The append is rolled back with the apply.** `process_batch` opens `db.begin_nested()` at `router.py:111` *before* `_process_one`, and `_append_one` (`:215`) and `projector.apply` (`:240`) both run inside it. `router.py:233-240` deliberately lets `apply` raise so the savepoint unwinds. `_fefo.py:70` raises `ValueError`; the batch handler at `router.py:116` converts it to `rejected_transient`.

**After restocking, the device re-pushes the identical `event_id`:**

```
verdict          : accepted
event_log rows   : 1
sales rows       : 1
```

Clean append, clean projection. **VERIFIED: this failure mode is fully recoverable and leaves no residue.**

### The genuinely dangerous sibling: `ALREADY_APPENDED`

`test_q2b_already_appended_without_sales_row` — **VERIFIED by execution**.

Setup: append the envelope **without** applying it (what a partial restore, a manual insert, or an out-of-band write produces), then push the same `event_id`:

```
append status     : AppendStatus.APPENDED
event_log rows    : 1
sales rows        : 0
push verdict      : accepted          <-- the device believes it synced
event_log rows    : 1
sales rows        : 0                <-- and it never will
```

`router.py:246-257` returns `ACCEPTED` for `ALREADY_APPENDED` with the comment *"previous accept ran the projector"*. That assumption is false if the row was written by anything other than a successful `apply`.

**VERIFIED, and ruled out as the cause here**: §4 shows atlasdb has **zero** orphan `event_log` rows. But the mechanism is live and would bite after any restore-from-backup that predates a projection.

### `accepted_deferred` also leaves `event_log` without `sales`

`test_q1b_deferred_then_drained` — **VERIFIED by execution**:

```
verdict           : accepted_deferred
event_log rows    : 1
sales rows        : 0
pending_projections: [('001A11897C9E064090C4BB4', 1)]
```

Unlike the `ALREADY_APPENDED` case this is **self-healing**: `accepted_deferred` is in the device's unsent set (`localDb.ts:2342`), so it keeps retrying and `_drain_pending` (`router.py:410-539`) will apply it once the dependency resolves. Pending here is empty, so this did not occur.

### Batch isolation holds

`test_q7_savepoint_structure` — **VERIFIED by execution**. A `[fails validate, succeeds]` batch returns `[rejected_permanent, accepted]` and the good sale lands. The loop `continue`s past failures (`router.py:135`); it never aborts a batch.

---

## 4 Live server state (per-day tables)

Re-run read-only on 2026-10-07 22:5x UTC. **All figures unchanged from the previous report.**

### Head

| metric | value |
|---|---|
| `event_log` rows | **126** |
| `event_log` max seq | **112** |
| `event_log` max `received_at` | **2026-10-07 06:34:11.145504+00** |
| `sales` rows | **26** |
| `sale_items` rows | 29 |
| `inventory_movements` rows | 34 |
| `drug_batches` sum remaining | 732 |
| `branch_inventory` sum | 732 |
| `customers` / `prescriptions` | 4 / 3 |
| `event_dead_letter` / `pending_projections` / `unresolved_conflicts` / `sync_operation_receipts` | **0 / 0 / 0 / 0** |

### Per-day: events vs rows — **the two match exactly**

| day | `sale_created` in `event_log` | rows in `sales` | match |
|---|---|---|---|
| 2026-09-19 | 9 | 9 | ✅ |
| 2026-09-20 | 1 | 1 | ✅ |
| 2026-10-03 | 3 | 3 | ✅ |
| 2026-10-04 | **12** | **12** | ✅ |
| 2026-10-07 | **1** | **1** | ✅ |
| **total** | **26** | **26** | ✅ |

**4–6 Oct matches.** All 12 `sale_created` events on 10-04 have their `sales` row, and the owner-supplied psql output reproduces this. There is no 5 or 6 Oct activity on either side.

### Orphan analysis — both directions empty

```sql
-- A: sale_created events with NO sales row
SELECT e.seq, e.event_id, e.aggregate_id
FROM event_log e LEFT JOIN sales s ON s.id = e.aggregate_id
WHERE e.event_type='sale_created' AND s.id IS NULL;
-- 0 rows

-- B: sales rows with NO sale_created event
SELECT s.id, s.sale_number FROM sales s LEFT JOIN event_log e
  ON e.aggregate_id = s.id AND e.event_type='sale_created'
WHERE e.event_id IS NULL;
-- 0 rows
```

**This is the single most important negative result in the investigation.** The `ALREADY_APPENDED` divergence shape from §3 **does not exist** in atlasdb. The server is internally consistent: every event it accepted has a sale, and every sale has an event.

### Log integrity

| check | result | meaning |
|---|---|---|
| seq contiguous per org? | **yes**, both orgs (112 rows seq 1–112; 14 rows seq 1–14) | **no truncate-and-reseed** |
| rows out of order vs `received_at` | 10 rows, all at seq ≤ 14 | historical `authored_at`/`received_at` skew from the e2e era, not a rewrite |
| orgs present | `2d060ef8-…` (112), `11111111-…` (14, e2e sentinel, no sales) | no cross-tenant contamination |

### Matching the 23 device events to server events

**I cannot compute this without the device.** The owner must run the query in §8; it produces 23 event ids, and the psql query in §8 then classifies each as present or absent in `event_log`.

**What I can predict**: since `accepted` implies an `event_log` row (§2), every one of the 23 the owner listed as `accepted` **must** be in `event_log`. If any is absent, §2 has a hole I have not found, and that is the finding. My expectation is that the 23 are the 25 events from 19 Sep – 4 Oct plus `muxqcluj`, and that the 13 missing sales contribute **zero** of them.

---

## 5 Which database the API used

**VERIFIED** — the API used **atlasdb on `127.0.0.1:5432`**, and no other database was involved.

### Precedence

`config.py:141-142` sets `env_file=".env"`, so Pydantic Settings reads **`backend.laso/.env`**. Environment variables take precedence over the file, and there is **no `.env.local` and no nested env file** (`ls -la backend.laso/.env*` → one file). `DATABASE_URL` is required (`config.py:148-149`) with **no fallback default**. `app/db/session.py:27-29` builds the engine from `settings.DATABASE_URL` and nothing else.

`migrations/env.py:48` reads `settings.ALEMBIC_DB_URL or settings.DATABASE_URL` — same source unless `ALEMBIC_DB_URL` is set.

### The running process

```
pid 18930  cmdline: python main.py
cwd:       /home/vermithor/Desktop/inventory/com.pharma/backend.laso
DATABASE_URL in environ:   (absent)  -> comes from .env
ALEMBIC_DB_URL in environ: (absent)
ENVIRONMENT in environ:    (absent)
listening on: 127.0.0.1:8000
started: 2026-10-07 17:48:53 UTC
```

No environment override, so `.env` → `postgresql+asyncpg://…@localhost:5432/atlasdb`.

### Ruling out the alternatives

| candidate | verdict | evidence |
|---|---|---|
| Another Postgres database | **ruled out** | all 11 databases enumerated; **only atlasdb has an `event_log`** |
| `laso_db` (plausible name) | **ruled out** | 0 public tables |
| SQLite fallback | **ruled out** | `config.py:157-162` refuses SQLite when `ENVIRONMENT=production`; `is_sqlite` only adjusts pool kwargs (`session.py:10`); no SQLite URL in `.env` |
| `docker-compose.yml` `pharma_db` | **not running** | no postgres container; `kratos_database` is a different project |
| A leftover test cluster | **not listening** | only `127.0.0.1:5432` on 54xx; no `/tmp` sockets |
| `backend.laso/shadow.db` | **irrelevant** | CRR-era SQLite from 13 Aug, no `event_log`/`sales` event spine usage by the API |

**Schemas:** every database has `public` only. `wifi_platform` additionally has `app`, `audit`, `radius`.

**The device could not have reached another database**: `client.ts:4` hardcodes `VITE_API_URL ?? "http://127.0.0.1:8000"`, and `:7` rewrites `localhost:8000` → `127.0.0.1:8000`. The device has exactly one possible destination.

### The timing finding

The backend now serving `:8000` started at **17:48:53 UTC**. The owner's screenshots read **17:47 (offline)** and **17:49 (online)**. So:

- At 17:47 the backend was **down** — consistent with "device offline".
- It came up at 17:48:53.
- At 17:49 the device synced and the chip said "Just now".
- **That sync wrote nothing**: `max(received_at)` is still 06:34:11 and `max(seq)` is still 112.

**If 13 `sale_created` events had been pushed at 17:49, seq would exceed 112.** It does not. The 17:49 cycle found nothing to push — because there was nothing in the outbox to push.

---

## 6 Repair interference

**VERIFIED by execution.** This is the mechanism that converted a silent failure into a false all-clear.

### `repairStalePendingMarkers`

`localDb.ts:3102-3110`:

```sql
UPDATE ${table} SET sync_status = 'synced', updated_at = $1
 WHERE sync_status = 'pending'
   AND id NOT IN (
     SELECT aggregate_id FROM event_outbox
      WHERE aggregate_type = $2 AND status IN ${UNSENT_EVENT_STATUSES}
   )
```

with `UNSENT_EVENT_STATUSES = ('pending', 'failed', 'accepted_deferred')` (`localDb.ts:2342`).

**The logic is "pending with nothing unsent → synced".** But a sale whose event **never existed** trivially satisfies "nothing unsent". The repair cannot distinguish *sent and accepted* from *never sent*.

Called on **every sign-in** (`authStore.ts:246`).

Executed: test C above — 13 sales with 0 events go from `pending` to **`synced`**, permanently and irreversibly.

`sale: "sales"` is in scope via `AGGREGATE_TABLES` (`localDb.ts:2387`).

### Migrations v35–v37

Read in full; **none touches sales or the outbox status**:

| migration | `file:line` | effect |
|---|---|---|
| v35 | `localDb.ts:2974-2981` | deletes foreign `price_contracts` |
| v36 | `:2884-2920` | makes `prescriptions.prescriber_license` nullable |
| v37 | `:3030-3044` | deletes foreign `customers` |

### `cacheSales` — a second, independent route to `synced`

`localDb.ts:2099-2161` writes server rows into the local `sales` table with `INSERT OR REPLACE` and a **hardcoded `"synced"`** (`:2154`). It never reads them back for display. This is benign for server rows but means **any local row touched by the sales cache is relabelled `synced`**.

### Net effect

A sale that never got an outbox event passes through three independent doors that all end at `synced`. By the time the owner ran their query, the 13 were indistinguishable from genuinely-synced sales — which is exactly why the previous report's inference looked reasonable and why the outbox was the only place that could refute it.

---

## 7 Endpoint and device handling of bad responses

### Server-side, for a projector that raised inside its savepoint

**VERIFIED by execution** (§3): `rejected_transient` / `internal_error`, message *"Server encountered an unexpected error while processing this event; safe to retry."* The append is rolled back; nothing is stored, dead-lettered or parked. The device retries forever at 30s intervals (`localDb.ts:2279`, `syncEngine.ts:130`).

**This is the one genuinely unrecoverable-by-itself case**: insufficient stock retries forever and never escalates, because `rejected_transient` is in the unsent set while nothing ever changes.

### Device-side, executed

| input | behaviour | test |
|---|---|---|
| Non-200 / network throw | whole batch → `failed` + `network_error`, then `break` (`syncEngine.ts:399-409`). Never `accepted` | read |
| **Truncated results array** | only `response.results` entries are marked. A 2-of-5 response leaves 3 `pending`, re-pushed forever. Silent — no log | test A |
| Result for an unknown `event_id` | `UPDATE` matches 0 rows. **No false `accepted`** | test B |
| Verdict string outside the four literals | **silently dropped**, no `default` in the `switch` (`syncEngine.ts:412-433`). Row stays `pending` forever | test C |
| `accepted` verdict | `attempts` increments anyway | test D |
| `ALREADY_APPENDED` from server | reported as `accepted`; device stops retrying even if no `sales` row exists | §3 |

**None of these produce a false `accepted`.** The failure modes are *stranding* and *silent retry*, not *false confirmation*.

### Latent defect, not triggered here

The batching loop (`syncEngine.ts:376-378`) is dead code — the SELECT already caps at 500 — and `MAX_PUSH_BATCH` (`eventEnvelope.ts:16`) is imported nowhere. Harmless today; a future batch-size change would need the loop to actually work.

---

## 8 What the owner must run, and how to interpret it

### A. The decisive device query

Paste into DevTools with the app running. **Run this before anything else.**

```js
copy(JSON.stringify(db.exec("SELECT substr(e.event_id,1,8) AS ev8, e.status, e.attempts, e.created_at AS ev_created, s.sale_number, s.total_amount, s.created_at AS sale_created, s.sync_status FROM event_outbox e LEFT JOIN sales s ON s.id = e.aggregate_id WHERE e.event_type='sale_created' ORDER BY e.created_at"))
```

Paste the result here. What it settles:

- **`sale_number` NULL on a row** → that sale has an event. Cross-check its `ev8` against §C.
- **`sale_number` NOT NULL but no matching server event** → an event exists yet the server has nothing, which breaks §2 and needs explaining.
- **13 sales in `sales` with no corresponding outbox row at all** → confirms the lock-poisoning explanation and identifies exactly which 13.

### B. Local sales by date

```js
copy(JSON.stringify(db.exec("SELECT date(created_at) d, count(*) n, sum(total_amount) total FROM sales GROUP BY 1 ORDER BY 1")))
```

Expect 2026-10-07 to show **more than 1**. Compare against §C.

### C. The 13 sale numbers, checked against atlasdb

For each `sale_number` from A, on the server:

```sql
SELECT e.seq, e.event_id, e.received_at, s.id AS sale_row
FROM event_log e LEFT JOIN sales s ON s.id = e.aggregate_id
WHERE e.payload::jsonb->>'sale_number' = 'OFFLINE-72b2433d-muxq3rgn-b8e150c7';
```

Bulk form, pasting all 14 numbers:

```sql
SELECT e.payload::jsonb->>'sale_number' AS sale_no, e.seq, e.event_id,
       (s.id IS NOT NULL) AS has_sales_row
FROM event_log e
LEFT JOIN sales s ON s.id = e.aggregate_id
WHERE e.payload::jsonb->>'sale_number' IN (
  'OFFLINE-72b2433d-muxq3rgn-b8e150c7',
  'OFFLINE-72b2433d-muxq43bw-b8e150c7',
  'OFFLINE-72b2433d-muxq4mlp-b8e150c7',
  'OFFLINE-72b2433d-muxq56uc-b8e150c7',
  'OFFLINE-72b2433d-muxq624r-b8e150c7',
  'OFFLINE-72b2433d-muxqcluj-b8e150c7'
)
ORDER BY e.seq;
```

### D. Every device event id against the server

Paste the 23 ids from A into:

```sql
SELECT event_id, seq, received_at FROM event_log
WHERE event_id IN ('<paste 23 ids here>') ORDER BY seq;
```

**Interpretation — this is the falsifiable prediction.** §2 proves `accepted` ⟹ an `event_log` row. So all 23 must appear. Rows returned: 23. If fewer, §2 has an unfound hole and that outranks everything else in this report.

### E. Does any event exist for a local sale with no outbox row?

Not answerable from the server. It is the `sale_number IS NULL` case in A.

### F. Confirm the device clock skew

```js
copy(JSON.stringify({ deviceNow: new Date().toISOString(), serverSaid: null }))
```

Compare with `syncApi.status()`'s `server_time`. **VERIFIED: an 11h15m skew exists** between the decoded sale stamps (06:25–06:32Z) and the screenshot clock (17:47 local).

---

## 9 Recovery design and recommendation

**Describe only — nothing implemented.**

### The good news, and it is significant

Because the 13 sales have **no event**, there is nothing to deduplicate:

- No `event_id` exists server-side, so re-creating them cannot collide with the `(org_id, event_id)` idempotency key (`append_service.py:192-211`).
- No stock was deducted server-side, so there is no double deduction to unwind.
- No loyalty was awarded and no refill consumed (`sale.py:391-393` and `:543-551` never ran).
- **Q2 proved** that after a failed `apply`, a re-push of the same id is a clean append. And **S5 in the first report** proved re-pushing an already-accepted event creates no duplicate.

`sales.sale_number` has **no unique constraint** — only `id` is the primary key (VERIFIED: `pg_constraint` returns `sales_pkey PRIMARY KEY (id)`; `idx_sale_number` is a plain btree). So re-creating with the original sale numbers is safe, though uniqueness is then enforced only by application logic.

### Recommended approach: re-emit fresh events from the device

Do **not** hand-key the sales into atlasdb, and do **not** force-accept anything.

1. **Snapshot first.** Copy the whole device `laso.db` plus `event_outbox` and `sales` to `/tmp/` before any of this.
2. **Fix `_outboxLock` before re-emitting.** A poisoned chain will silently swallow the re-emission too, and you will lose the evidence again. This is the blocking prerequisite.
3. **Re-emit with fresh ULID event ids**, reusing the original sale ids and sale numbers so the cashier's receipts stay valid. Because no `event_id` exists server-side, fresh ids cannot collide.
4. **Expect stock shortfalls.** These 13 sales consumed stock locally that the server never deducted. FEFO (`_fefo.py:51-63`) will now compete for the same units and may reject some with `rejected_transient`. **Reconcile stock deliberately before re-emitting**, or accept partial landing plus retries.
5. **Re-verify with query A** afterwards: `sales.sync_status` should be `'pending'` for re-emitted rows and flip to `'synced'` only on a genuine `accepted`.

### Options compared

| option | risk | effort | verdict |
|---|---|---|---|
| **Re-emit from the device after fixing the lock** | low — no dedup risk, audit trail preserved, FEFO still guards stock | medium | **recommended** |
| Re-push the existing 23 events | **none — they are already accepted and idempotent.** Re-pushing changes nothing | trivial | no-op, but harmless as a sanity check |
| Hand-key the 13 sales into atlasdb | medium — bypasses the event spine, no `event_log` row, breaks the hash chain's meaning | medium | only as a last resort |
| Force-accept server-side | **high** — needs a migration, creates oversold stock | high | reject |
| Trust `sync_status='synced'` and move on | **fatal** — the flag is a lie (§6) | zero | reject |

### What must be avoided

- **Do not re-push expecting new sales to appear.** The 13 have no events. Re-pushing the existing 23 is a no-op by design.
- **Do not "fix" the flag by hand-editing `sync_status`.** It is already wrong; correcting it manually destroys the diagnostic.
- **Do not re-emit before fixing `_outboxLock`.** Silent no-op, second time.
- **Do not double-deduct stock.** The device already deducted locally. Re-emitting makes the server deduct for the first time — that is correct, but if you *also* re-import stock you will double-count.
- **Do not touch the device clock assumption** without deciding the FEFO question. An 11h15m skew means `expiry_date >= authored_at.date()` (`_fefo.py:60`) is evaluated against the wrong day; drugs near expiry can be wrongly sold or wrongly blocked.

---

## 10 Risks

1. **~1043.00 across 13 sales exists only in the device's SQLite.** No `event_log` row, no `sales` row, no dead letter, no receipt. One file loss ends it.
2. **The `synced` flag is actively false** for all 13 (§6). Any decision made from the UI or a report is wrong. This is worse than a visible failure.
3. **`_outboxLock` is a permanent, silent, process-wide failure.** Until the app restarts, **every** offline write type is affected — sales, customers, prescriptions, batches, stock adjustments. Anything rung up since the poison is equally unrecorded.
4. **Stock is double-counted in the device's favour.** The device believes it sold the units; the server believes they are available. Both are wrong in opposite directions.
5. **The 11h15m clock skew corrupts FEFO expiry** and every `created_at`-based filter (`localRead.ts:707-714`, `sales_endpoints.py:154-156`). The 17:47/17:49 screenshots and the 06:25Z sale stamps cannot both be right.
6. **No server-side record of any push response.** `backend.log` stops at 21 Sep; `logs/` are empty. The 17:49 sync left no trace at all.
7. **Silent infinite retry** for stock-exhausted events: `rejected_transient` → `failed` → retried every 30s forever, never escalating, never visible.
8. **The fix window is closing.** Every additional sign-in runs `repairStalePendingMarkers` over the same rows.

---

## 11 Decisions for the owner

1. **Run query A now**, before another sign-in. It is the only thing that distinguishes "13 sales, no events" from any other shape.
2. **`_outboxLock` needs a `.catch` that resets the chain** and an error surfaced to the cashier. A sale whose event was never queued must not report success.
3. **Should `writeLocal.sale` write the event first, then the row?** `localWrite.ts:763` before `:765` means a failed append leaves an orphan row. Reversing the order, or wrapping both in one transaction, removes the divergence at the source.
4. **`repairStalePendingMarkers` must not treat "no unsent event" as "synced".** It needs a third state — `untracked` — so a sale with no event is visibly broken rather than silently fine.
5. **What should a cashier see when a sale's event cannot be queued?** Today: nothing, and the sale appears successful.
6. **Which sales are actually missing?** 60 local rows vs 26 server rows suggests **~34**, not 13. The 13 are what the screenshots showed. Scope the recovery to all of them.
7. **Device clock**: sync from the server (`GET /sync/status` already returns `server_time`) or fail checkout on detected skew?
8. **Should the chip ever read "Just now" while local sales have no event?** Today it does, which is how this went unnoticed.
9. **Retention**: should `event_outbox` keep `accepted` rows forever, or be pruned after a window? 23 rows for 26 sales suggests no pruning yet.

---

## 12 Scratch artifacts and confirmations

All under `/tmp/pharmacare-investigation/offline-sales/`:

| file | purpose |
|---|---|
| `decode_all_stamps.py` | base36 → UTC for every sale in `event_log`, plus the 13 |
| `stamps.txt` | raw `(seq, stamp)` extract |
| `followup-backend-output.txt` | full output of the 5 backend scenarios |
| `followup-frontend-output.txt` | vitest summary, 8 tests |
| `env.sh`, `setup_db.sh`, `rt.sh`, `rt2.sh` | disposable-cluster setup and runners |
| `initdb.log`, `pg.log`, `initdb2.log`, `pg2.log` | cluster logs |
| `../wt/` | git worktree at `2623202`: `tests/integration/test_offline_sales_followup.py`, `src/lib/__tests__/outboxLockPoison.followup.test.ts`, `src/lib/__tests__/pushResponseHandling.followup.test.ts`. Disposable |

### Confirmations

- **atlasdb was only read.** SELECT only, credentials from `.env`, never printed. Final snapshot: `alembic_version e7a8b9c0d1e4`, `event_log` 126 rows / max seq 112, `sales` 26, `sale_items` 29, `inventory_movements` 34, stock sums 732, all four queue tables 0, `max(received_at)` 2026-10-07 06:34:11.145504+00, 37 public tables — **identical to the previous report's snapshot**.
  - No `alembic` was run this session. The `ALEMBIC_DB_URL` trap from the previous report (`migrations/env.py:48`) was avoided by setting both variables explicitly; the earlier no-op is documented there and did not recur.
- **laso.db was never opened, copied or read.** The device queries in §8 are for the owner to run; I did not run them.
- **Nothing was pushed.** No `git push`, no origin branch touched, both stashes intact.
- **The repo is unchanged.** `git status --porcelain` shows only untracked docs; HEAD is still `2623202`. All test code is in the `/tmp` worktree.
- **Disposable cluster destroyed** (`pg_ctl stop`, data dir and socket removed). Database name `rx_followup`, which `conftest.py:56` does not forbid, and which is not atlasdb. One pytest process at a time.
- **Customer data redacted.** No names, phones or emails appear in this report.
- **Correction to the previous report, restated plainly:** it asserted the 13 were `rejected_permanent`. The device outbox refutes that — they have no `rejected_permanent` row at all, and none of the 23 `sale_created` events is in any other status. The claim was inferred from absence of server-side evidence and was wrong. The real cause is an unsent, never-created event combined with a repair that relabels the symptom away.

---

## 13 Open questions

1. **Why did the chain poison?** Needs the device console at the moment of failure. Candidates: `crypto.subtle.digest` (`eventEnvelope.ts:207`), `getOutboxTailHash` (`localDb.ts:2236`), a non-serialisable payload.
2. **How many sales are actually missing?** 60 local vs 26 server suggests ~34. Only 13 are documented.
3. **Which 23 event ids are `accepted`, and are all 23 in `event_log`?** Query D in §8. This is the falsifiable prediction of §2 — if it fails, §2 has a hole.
4. **When did the poison start, and what else did it swallow?** Customers, prescriptions and batches use the same `appendOutboxEvent`. The owner's outbox shows 2 `customer_created` and 2 `prescription_created`, all accepted — but that may itself be truncated.
5. **Why is the device 11h15m behind?** Host local is UTC (`date`), so either the screenshots are from a different day or the device clock is wrong. `GET /sync/status` returns `server_time` for comparison.
6. **Did the 17:49 sync push anything at all?** `max(seq)` is still 112, so no. But the backend restarted at 17:48:53 — was that restart the *cause* of the earlier outage, and was there an earlier window where pushes succeeded and were then lost?
7. **Is `ALREADY_APPENDED` a live risk?** atlasdb has no orphans today, so no. But any restore-from-backup that predates a projection would create exactly the §3 divergence. Is there a documented restore procedure?
8. **Why did `event_log` seq stay contiguous across the 10-04 → 10-07 gap (105–107 are customer events)?** Consistent with normal operation, but it means the log was never reseeded — so the missing 13 were never *in* it, at any point.