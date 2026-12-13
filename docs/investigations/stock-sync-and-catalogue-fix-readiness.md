# Investigation: preparing a safe fix for stock sync and the Drug Catalogue

**Date:** 2026-10-02
**Scope:** Root-cause work for three reported symptoms — (1) the POS cart says "not stocked at the active branch" and "/0" while the POS product list and Inventory show 117 for Gebedol, (2) the Drug Catalogue shows 0 drugs and `GET /api/v1/drugs?...&branch_id=…` returns a 422 on `reorder_quantity`, (3) the device polls `GET /sync/events?after_seq=225` while the org's `max(seq)` is 69.
**Method:** Static trace of every code path, plus executed scratch harnesses. The 69 real events were exported read-only from `event_log` and replayed through the **real** device projectors against an in-memory SQLite created by the **real** `localDb` migration chain. The 422 was reproduced end to end with the **real** FastAPI exception handlers. Emit atomicity was demonstrated against a **disposable** PostgreSQL cluster. Finally, the live device's local database was read through the app's own already-open IPC connection (§4a), **without ever opening `laso.db`**.
**Status:** Read-only investigation. No fix applied, no fix proposed as ready. §10 lists the decisions still open.
**Revision:** §4a and the affected risk rows in §9 were added after the live device was read on 2026-10-02. Four of the ten open questions in §12 are now closed; see §12a for the resolved state and what it changed.

**Owner decisions carried into this work (treated as given, not re-litigated):**
- `reorder_quantity` is a guide; **0 is valid**.
- The catalogue is **org-wide**.
- A branch carries only the drugs it chose to add, then stocks them.
- A drug added but not stocked must appear in Inventory › Low Stock as out of stock.
- The POS cart stays offline-first; the sync must be fixed.

**Evidence convention.** Every claim carries a `file:line`, a SQL result, or an executed scratch test, and is tagged **VERIFIED** or **INFERRED**. Where the brief's context is contradicted by what I found, it is stated first.

**Scratch and safety.** All artifacts live under `/tmp/pharmacare-investigation/`, outside the repository. Nothing in the repo was created, modified, staged, or committed. `atlasdb` was **SELECT-only**. No backend test was run with `TEST_DATABASE_URL` pointing at it. The device's `laso.db` was never opened, copied, or read. A disposable PostgreSQL cluster was created for §6 and destroyed afterwards. Full inventory in §11.

---

## 1. Summary

**First, three contradictions with the brief — stated up front as instructed.**

1. **The 422 is a response-serialization failure, not a request-validation failure.** VERIFIED. Reproduced byte-for-byte: `GET /drugs` returns HTTP 422 with `{"detail":"Validation error","errors":[{"loc":["reorder_quantity"],"msg":"Input should be greater than or equal to 1","type":"greater_than_equal"}],"request_id":...}`. The mechanism is `DrugResponse` inheriting `ge=1` from `DrugBase` (`backend.laso/app/schemas/drugs_schemas.py:45`) and applying it to an **output** model.
2. **The device is not "not stocked" because of the cursor — the cursor is irrelevant to that symptom.** VERIFIED, executed. Replaying all 69 real events through the real `applyEventLocally` gave **69/69 applied, 0 failures**, cursor 0→69, and `getSellableQuantity` still returned `notStocked: true`. The reason: **no `drug_batch_created` event exists for this org at all**, and the only 8 `branch_inventory_updated` events reference sentinel drug `66666666-…`, which does not exist in `drugs`.
3. **A cursor of 225 is real and harmful, but it is not the cause of the missing stock.** VERIFIED by execution: with cursor 225 against head 69 the engine pulled 0 events, adopted 225 as the server head, and reported `stalled: false` with an **empty** device `drugs` table. Scenario B (cursor 0, same 69 events) produced the same broken stock state. **A cursor reset is necessary but not sufficient.**

| # | Fact | Status |
|---|---|---|
| 1 | `DrugResponse` and `DrugWithInventory` inherit `reorder_quantity: int = Field(default=50, ge=1)` from `DrugBase`. 2 of the 6 live drugs hold `reorder_quantity = 0`, so **every** endpoint serializing a drug through those models 422s. | VERIFIED — `drugs_schemas.py:45, 115, 131`; scratch run |
| 2 | Affected: `GET /drugs`, `POST /drugs/search`, `GET /drugs/{id}`, `GET /drugs/{id}/with-inventory`, `PATCH /drugs/{id}`, `POST /drugs`. `GET /inventory/*` and POS are **not** affected — `BranchInventoryResponse` carries no `reorder_quantity`. | VERIFIED — grep + scratch |
| 3 | The 422 body has **no `input` key**, which only the `RequestValidationError` handler adds (`exception_handlers.py:51`). That proves it is the Pydantic handler (`:77-105`), i.e. a *response*-side `ValidationError` caught by `@app.exception_handler(ValidationError)` and returned as 422 instead of falling through to the 500 handler. | VERIFIED — scratch reproduces the exact body |
| 4 | Replaying all 69 real events: **69 OK, 0 failed**, cursor 0→69, `sync_event_failures` empty. There is no poison event. | VERIFIED — executed |
| 5 | The org's event log contains **zero** `drug_batch_created` and **zero** `stock_adjusted` events. The single `drug_batch_created` in the whole database belongs to the other org (`11111111-…`, seq 13). | VERIFIED — SELECT |
| 6 | All 8 `branch_inventory_updated` events carry `drug_id = 66666666-6666-6666-6666-666666666666`, and `aggregate_id` equals that same id. That drug has no `drugs` row, no `branch_inventory` row, no batches. They come from the Playwright helper `insertServerEvent` (`ui.laso/tests/e2e/helpers/backend-db.ts:147`) via `offline-first-spine.spec.ts` and `offline-all-pages.spec.ts`. | VERIFIED — SELECT + file read |
| 7 | After a full replay the device holds 5 drugs, 1 `branch_inventory` row (the sentinel, qty 250), **0 batches**, and Gebedol `notStocked: true`. The stock gap is a **missing-events** problem, not a replay problem. | VERIFIED — executed |
| 8 | The cursor is `sync_meta.event_pull_seq`, a single **unscoped** row (`localDb.ts:2332`). Only two writers: the pull loop (`syncEngine.ts:491`) and migration v30's reset-to-0 (`localDb.ts:2535-2542`). Nothing resets it on org, branch, or login change. | VERIFIED |
| 9 | Cursor 225 / head 69: pull returns 0 events, `next_after_seq` echoes 225 (`event_sync_endpoints.py:257`), the client adopts it (`syncEngine.ts:499`), and `stalled = 225 < 225 = false` (`syncEngine.ts:672`). Executed and confirmed. | VERIFIED |
| 10 | `ServerEventEmitter.emit` swallows all exceptions (`server_emitter.py:83-90`) and is called **after** the caller's commit. Executed against a disposable Postgres: a failing emit leaves a committed row and 0 events. The **same** emit inside the caller's open transaction commits or rolls back with the row. | VERIFIED — `p4_atomicity.py` |
| 11 | Replay is **not** uniformly idempotent. `stock_adjusted`, `stock_transfer`, `sale_voided`, `prescription_refill_used` double-apply. `sale_created` is guarded and safe. | VERIFIED — executed per projector |
| 12 | The offline catalogue is branch-filtered **only** when `branch_id` is passed. `DrugListPage.tsx:127` always passes it. Dropping it returns all 5 drugs. The local `drugs` table does have `organization_id`, populated by the projector. | VERIFIED — executed |
| 13 | A quantity-0 `branch_inventory` row is creatable today, and it already produces the owner's desired behaviour offline: Low Stock lists it as `out_of_stock`; All Stock hides it unless "include zero stock" is on. | VERIFIED — executed + `inventory_service.py:588-598` |
| 14 | `reorder_quantity` has **no DB CHECK**. The only rules are Pydantic `ge=1` on create and update, and zod `.min(1)` on the client form. `reorder_level` has `ge=0`; `max_stock_level` has `ge=0` on create and **nothing** on update. | VERIFIED — `pg_constraint` + file read |
| 15 | **The live device holds zero real data.** Its entire local database is E2E test residue: 1 sentinel drug, 1 sentinel inventory row, 9 batches all belonging to a different org's drug and branch. No Gebedol, no `72b2433d-…` row. | VERIFIED — read live via IPC, §4a |
| 16 | The cursor is **225 on the live device right now**, and the device is completing sync cycles hourly against it (`last_sync_at:72b2433d-…` = `2026-10-02T05:07:43Z`). The 225 came from E2E runs against org `11111111-…` via the single unscoped `event_pull_seq` row. | VERIFIED — read live + `localDb.ts:2332`; exact provenance INFERRED |
| 17 | `event_outbox = 0` and `sync_event_failures = 0` on the live device. A cursor reset therefore cannot collide with anything pending. | VERIFIED — read live |

---

## 1a. Live device state (added 2026-10-02)

Read through the app's own open IPC connection, **without opening `laso.db`**:

```js
window.__TAURI_INTERNALS__.invoke('db_select',{sql:"…",values:[]})
  .then(r=>console.log("RESOLVED",JSON.stringify(r))).catch(e=>console.log("REJECTED",e))
```

This goes through the exact same `db_select` Tauri command (`src-tauri/src/lib.rs:196`, `db.rs:986`) that `localDb.ts:129-137` uses. It reads the already-open connection the app holds; it never opens, copies, or decrypts the file.

**Note for anyone repeating this:** the WebKitGTK inspector console has **no top-level `await`** and **executes multi-line pastes line-by-line**, so a pasted `.then(...)` chain silently never attaches. Single-line commands only. See §3.4.

### The device's local database is entirely E2E test residue

| Table | Rows | Origin |
|---|---|---|
| `drugs` | 1 — `66666666-6666-6666-6666-666666666666`, "Paracetamol 500mg Tablets", sku `PARA-500`, `sync_status synced` | `ui.laso/tests/e2e/offline-first-spine.spec.ts:58-85` |
| `branch_inventory` | 1 — drug `66666666-…`, `quantity 250`, `reserved 0`, `sellable_quantity 250` | the 8 `branch_inventory_updated` events from §7.3 |
| `drug_batches` | 9 — **all** drug `33333333-3333-3333-3333-333333333331` at branch `22222222-2222-2222-2222-222222222222`, `remaining_quantity 50` each, `expiry 2027-12-31`, batch numbers `BATCH-E2E-1787176883070` … `BATCH-E2E-1787311783003` | `ui.laso/tests/e2e/sync-data-consistency.spec.ts:41` — nine separate runs over ~40 hours, each appending a lot, none ever cleaned up |
| `sales` | 31 | E2E-generated |
| `event_outbox` | **0** | — |
| `sync_event_failures` | **0** | — |

**Zero rows reference the real org.** No `8d4cc1a7-…` (Gebedol), no `72b2433d-…` branch row, no real drug id. The 9 batches belong to a drug that exists only under org `11111111-1111-1111-1111-111111111111`, at that org's sentinel branch.

### `sync_meta` on the live device

```
event_pull_seq                                   | 225
last_sync_at:72b2433d-120b-42a2-918b-e6dfcf176b1a | 2026-10-02T05:07:43.155Z
last_sync_at:22222222-2222-2222-2222-222222222222 | 2026-09-19T03:55:30.388Z
crr_enabled_{audit_logs,drug_categories,drugs,price_contracts,sales} | 0
crr_pull_db_version                              | 0
```

There is **no** `device_id` key, so `getDeviceId()` (`localDb.ts:2081`) has never been called on this device. Note also the **branch-scoped `last_sync_at` keys exist but `event_pull_seq` does not** — the exact asymmetry described in §3.1.

### Two things this establishes

**The device is pointed at the right branch and syncing constantly.** `last_sync_at:72b2433d-…` is hours old, not September. The device is not broken, not offline, and not visibly stalled — it completes sync cycles successfully against a cursor that guarantees it receives nothing. The echo bug (`event_sync_endpoints.py:257` → `syncEngine.ts:499`) is live right now, and `SyncIndicator` shows green throughout.

**The `last_sync_at:22222222-…` key dated 2026-09-19 is the provenance of 225.** This device was pointed at org `11111111-…` / branch `22222222-…` during E2E runs. That org's current log holds 14 events, but the Playwright helper writes straight into `event_log` and never deletes (§7.3), so it grew far past 14 during test runs and was later reseeded or truncated. The device pulled deep into that history and carried the high-water mark forward on the single unscoped `event_pull_seq` row. **Mechanism VERIFIED; the exact value 225 remains INFERRED** — it does not exist in either org's current log.

### What this changes

Nothing on the device is worth preserving, so the destructive-fix risks in §9.1 collapse:

| Risk | Before | After the live read |
|---|---|---|
| Cursor reset destroys real local data | High | **None** — no real drugs, stock or sales present |
| Reset collides with unsent outbox events | High | **None** — `event_outbox = 0` |
| The 4 non-idempotent projectors (§4) double-apply | High | **Unreachable for this reset** — the org's 69 events contain none of `stock_adjusted` / `stock_transfer` / `sale_voided` / `prescription_refill_used`. They remain a live risk for any *future* backfill that emits them. |
| Replay restores catalogue but not stock | High | **Unchanged and still true** — the 69 events contain no `drug_batch_created` |

The remaining work is unchanged and now precisely bounded: reset the cursor to 0 (yields 5 drugs in the local catalogue), then backfill stock events per §7.4 — three events per drug, with `branch_inventory_created` carrying an **explicit** `quantity`. Nothing on the device stands in the way.

One question this raises but does not settle: the 9 stray batches and 1 sentinel drug are harmless to the POS (different drug ids and branch, so they never intersect a real cart) but they survive a cursor reset and keep `searchDrugs({branch_id})` returning 1 rather than 5. See decision 8 in §10.

---

## 2. The 422: mechanism, failing rows, handler, affected endpoints

### 2.1 The failing rows

`SELECT name, reorder_level, reorder_quantity, max_stock_level FROM drugs WHERE organization_id='2d060ef8-a302-447c-91f4-b2fd30268341'`:

| id | name | reorder_level | reorder_quantity | max_stock_level | cost_price | sync_status |
|---|---|---|---|---|---|---|
| 9038e0e0-459f-4a6f-8bd1-72bb2b8447e0 | Amoxicilin | 10 | 500 | 0 | 25.00 | pending |
| 8d4cc1a7-03c7-4a6a-8080-2bda5def026f | Gebedol | 10 | 300 | 0 | 3.00 | pending |
| **c13dae4f-8f37-4558-a723-18c69bfd3ad0** | **Ibuprofen-0561** | **0** | **0** | null | null | synced |
| 378b5603-324b-47cd-87ff-069e7eb5ff77 | Minoxidil Oil | 10 | 50 | 0 | 100.00 | pending |
| 5dadb522-766f-4789-930e-dddefb0964ef | Paracetamol 500mg | 10 | 200 | 0 | 7.00 | pending |
| **be0052c2-c08b-41a2-9707-54bedca1a01c** | **Paracetamol-9014** | **0** | **0** | null | null | synced |

Both failing rows have **zero `event_log` entries** for their ids (VERIFIED by SELECT) — they were inserted outside the API, which is how they got past `ge=1`.

### 2.1a Exact validation results

Executed (`/tmp/pharmacare-investigation/p1_validate.py`, no DB, no HTTP):

```
1a-i   DrugResponse  (the list endpoint's response model, both branches)
  OK    Amoxicilin             reorder_quantity=500
  OK    Gebedol                reorder_quantity=300
  FAIL  Ibuprofen-0561         reorder_quantity=0
          loc='reorder_quantity' type=greater_than_equal msg=Input should be greater than or equal to 1
  OK    Minoxidil Oil          reorder_quantity=50
  OK    Paracetamol 500mg      reorder_quantity=200
  FAIL  Paracetamol-9014       reorder_quantity=0
          loc='reorder_quantity' type=greater_than_equal msg=Input should be greater than or equal to 1

1a-ii  DrugWithInventory  — identical failures
1a-iii DrugCreate (input) — identical failures (the same ge=1 via DrugBase)
1a-iv  DrugUpdate (input, PATCH)
  reorder_quantity=0  -> FAIL Input should be greater than or equal to 1
  reorder_quantity=1  -> OK
  max_stock_level=-1  -> OK      <-- no lower bound on update
  max_stock_level=0   -> OK
  reorder_level=-1    -> FAIL  Input should be greater than or equal to 0
  reorder_level=0     -> OK
```

### 2.1b The exact 422 body, reproduced

Executed (`/tmp/pharmacare-investigation/p1b_handler.py`) — a FastAPI app with the **real** `register_exception_handlers` and a route whose `response_model` is `PaginatedResponse[DrugResponse]`, fed two ORM-shaped rows (one with `reorder_quantity=0`):

```
HTTP status : 422
content-type: application/json
{
  "detail": "Validation error",
  "errors": [
    { "loc": ["reorder_quantity"],
      "msg": "Input should be greater than or equal to 1",
      "type": "greater_than_equal" }
  ],
  "request_id": "unknown"
}

Matches the browser-observed shape? True
Body carries 'input' (which only the RequestValidationError handler adds)? False
```

That last line is the discriminating evidence. VERIFIED.

### 2.2 Why a response-side ValidationError becomes a 422

VERIFIED by reading `backend.laso/app/core/exception_handlers.py`:

1. FastAPI validates the route's `response_model` after the handler returns. `DrugResponse.model_validate(drug)` (`drug_endpoints.py:105`) or `paginate_list`'s `[schema.model_validate(item) …]` (`pagination.py:238`) raises a **Pydantic `ValidationError`** on `reorder_quantity`.
2. That exception propagates out of the endpoint. FastAPI wraps it in a `ResponseValidationError`, whose `__cause__` is the original `ValidationError`.
3. `@app.exception_handler(ValidationError)` at `:77` catches it — Pydantic's `ValidationError` is a subclass match — and returns `HTTP_422_UNPROCESSABLE` with `{"detail":"Validation error","errors":[…],"request_id":…}` (`:97-105`).
4. Without that handler it would have reached `@app.exception_handler(Exception)` at `:174` and become a **500**. The handler that exists to make request-validation errors readable is also swallowing response-validation errors and mislabelling them as 422. A 422 tells the client "fix your request"; here the request was fine and the **server's own data** was invalid.

### 2.3 Every endpoint that serializes drugs through `DrugResponse`

VERIFIED by grep over `backend.laso/app`:

| Endpoint | Definition | Serialization site | Fails on `reorder_quantity=0`? |
|---|---|---|---|
| `GET /api/v1/drugs` | `drug_endpoints.py:161` | `pagination.py:238` when no `branch_id`; `drug_endpoints.py:105` when `branch_id` given (`:216`) | **YES** — both branches |
| `POST /api/v1/drugs/search` | `:424` | same, `:450` | **YES** — both branches |
| `GET /api/v1/drugs/{id}` | `:466` | `:534` | **YES** |
| `GET /api/v1/drugs/{id}/with-inventory` | `:506` | `DrugWithInventory`, which subclasses `DrugResponse` (`:131`) | **YES** |
| `POST /api/v1/drugs` | `:114` | FastAPI serializes the returned ORM `drug` against `response_model=DrugResponse` | **YES** — but create rejects 0 first, so effectively no |
| `PATCH /api/v1/drugs/{id}` | `:553` | same | **YES** |
| `POST /api/v1/drugs/import` | `:393` | `List[DrugCreate]` as input; returns a bulk result | input-side only |
| `GET /api/v1/inventory/branch/{id}` | `inventory_endpoints.py:50` | `BranchInventoryWithDetails` — carries `drug_reorder_level` only, **no `reorder_quantity`** (`inventory_schemas.py:69`) | **NO** |
| `GET /api/v1/inventory/low-stock` | `:498` | `LowStockItem.reorder_quantity: int` — **no constraint** (`inventory_schemas.py:283`) | **NO** |
| POS `GET /contracts/available/{id}` | price_contract_endpoints | no drug fields | **NO** |
| `GET /api/v1/stats/reports/top-selling` | `stats.py:180` | `List[dict]`, no schema | **NO** |
| Excel exports | `excel_export_service.py:181` | raw openpyxl, no Pydantic | **NO** |

The blast radius is exactly the six `/drugs*` routes. `reorder_quantity` is the **only** drug field with a bound that the live data violates.

Dead but noteworthy: `syst_schemas.py:209` has `reorder_quantity: int = Field(..., gt=0)` on `LowStockAlert`, which would also reject 0 — but `LowStockAlert` has **no route and no service consumer** (VERIFIED by grep).

### 2.4 Every place the rules exist

**VERIFIED** — server schemas:

| File:line | Field | Rule |
|---|---|---|
| `drugs_schemas.py:44` | `reorder_level` | `Field(default=10, ge=0)` — on `DrugBase`, so create **and** `DrugResponse` |
| `drugs_schemas.py:45` | `reorder_quantity` | `Field(default=50, ge=1)` — same, **the 422 source** |
| `drugs_schemas.py:46` | `max_stock_level` | `Field(None, ge=0)` — same |
| `drugs_schemas.py:102` | `reorder_level` | `Optional[int] ge=0` — `DrugUpdate` |
| `drugs_schemas.py:103` | `reorder_quantity` | `Optional[int] ge=1` — `DrugUpdate` |
| `drugs_schemas.py:104` | `max_stock_level` | `Optional[int]`, **no `ge`** |
| `inventory_schemas.py:282-283` | `reorder_level`, `reorder_quantity` | bare `int`, no bound |
| `syst_schemas.py:208-209` | | `ge=0` / `gt=0` (dead schema) |

**VERIFIED** — client:

| File:line | Rule |
|---|---|
| `components/drugs/DrugForm.tsx:42` | `reorder_level: z.coerce.number().int().min(0).default(10)` |
| `components/drugs/DrugForm.tsx:43` | `reorder_quantity: z.coerce.number().int().min(1).default(50)` |
| `components/drugs/DrugForm.tsx:45` | `max_stock_level: z.coerce.number().int().min(0).optional()` |
| `components/drugs/DrugForm.tsx:153` | edit-form default `drug?.reorder_quantity ?? 50` |
| `localDb.ts:354, 1252, 1738` | SQLite `reorder_quantity INTEGER NOT NULL DEFAULT 50` — no CHECK |
| `localProjectors.ts:669, 721` | device default `Number(p.reorder_quantity ?? 50)` |

**VERIFIED** — database: `SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='drugs'::regclass AND contype='c'` returns **only** `check_drug_type`, `check_cost_price_positive`, `check_unit_price_positive`. **No CHECK on any of the three stock-rule columns.** The DB accepts anything; the API and the form both refuse 0.

---

## 3. The cursor: how it can exceed the head, which writers exist, how to read it safely

### 3.1 Every read and write of `event_pull_seq`

VERIFIED by grep across `ui.laso/src`:

| Site | Operation | Value |
|---|---|---|
| `localDb.ts:2332` | `const EVENT_PULL_SEQ_KEY = "event_pull_seq"` | the key |
| `localDb.ts:2335-2342` | `getEventPullSeq()` — `SELECT value FROM sync_meta WHERE key=$1` | reads, returns `0` if absent |
| `localDb.ts:2344-2350` | `setEventPullSeq(seq)` — upsert | writes |
| `localDb.ts:569-573` | `CREATE TABLE sync_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)` | DDL |
| `syncEngine.ts:421` | `let afterSeq = await getEventPullSeq()` | start of pull |
| `syncEngine.ts:491` | `await setEventPullSeq(target)` where `target = max(response.next_after_seq, lastSuccessSeq)`, only `if (target > afterSeq)` | **the only runtime writer** |
| `syncEngine.ts:504, 659` | `this._pulledSeq = await getEventPullSeq()` | health |
| `localDb.ts:2535-2542` | migration **v30**: `INSERT … VALUES('event_pull_seq','0') ON CONFLICT DO UPDATE` | **the only reset** |

Sibling cursor-like keys in the same table, correctly scoped: `last_sync_at:<branchId>:<table>` via `syncMetaKey` (`localDb.ts:2044-2049`), and `device_id` (`:2081-2093`).

**No writer on org/branch/login change.** VERIFIED: `syncEngine.stop()` resets only the in-memory `_pulledSeq` / `_serverHeadSeq` / `_syncHealth` (`syncEngine.ts:198-209`); it never touches the persisted row. `authStore.ts:266-267` and `:279` call `stop()` then `start()` on branch change; `:248-255` on logout. `clearTokens` (`storage.ts:216-227`) deletes localStorage keys, not SQLite. **So the row survives logout, branch switch, and org switch.**

`git log -S` and the code both confirm: **the cursor has never been scoped to an org or branch.** `syncMetaKey` proves the author knew how.

### 3.2 How the cursor could exceed the head — with feasibility

| Mechanism | Possible given the code? | Evidence |
|---|---|---|
| **Cursor from a busier org.** `event_pull_seq` has no `org_id`. A device used against org A at seq 300, then pointed at org B at seq 40, carries 300 into B. | **Possible, VERIFIED mechanism.** The pull query filters on `org_id` from the JWT only (`event_sync_endpoints.py:190-192`), so the number is interpreted against whatever org the current token names. | unscoped key + `stop()` not resetting the row |
| **Cursor from another environment.** A device whose local DB was built against a remote/older database with more events. | **Possible.** `VITE_API_URL` is `http://127.0.0.1:8000` (`.env.local`) while `.env` says `:8001` and `.env.production` points at `api.atlas.drive4health.org`. The local DB is independent of which backend it last talked to. | env files + store-plugin persistence |
| **Reseeded `event_log`.** If `event_log` were truncated and reseeded below the device's high-water mark, every device above the new head is stranded. | **Possible, and this database shows the fingerprints.** 48 of 69 events were authored by `44444444-4444-4444-4444-444444444444`, which exists **in no table** (`users` has only `admin@pharmacy.com` and `timothysaatum@gmail.com`). That id is hard-coded in `seed_e2e.py`, `scripts/seed_bulk_e2e.py`, and the Playwright helper `backend-db.ts:172`. The 8 `branch_inventory_updated` events match `offline-first-spine.spec.ts:91-101` **exactly** (same `quantity: 250`, `location: "Aisle 2, Shelf A"`, `selling_price: 10`). **Playwright `insertServerEvent` writes straight into `event_log` with `authored_by` hard-coded to the sentinel and no cleanup** (`backend-db.ts:147-190`, no `DELETE` anywhere in the file; `playwright.config.ts` has no `globalSetup` / `globalTeardown`). | VERIFIED |
| **Legacy `last_sync_at` copied in.** | **No.** `last_sync_at` keys are only written by `setLastSyncAt` and read by `getLastSyncAt`; nothing migrates between them. `migrate_v17` writes `last_sync_at*` keys (`localDb.ts:1374-1420`) but never `event_pull_seq`. |
| **The 225 written directly.** | **Not found.** grep for `225` across `backend.log` and `logs/app.log` → 0 hits. No code path writes a literal. |
| **Reset by v30 not yet applied.** | No — v30 sets 0, which is below any head. |

**Verdict on 225 specifically:** the mechanism is fully understood (an unscoped single-row cursor plus a demonstrably reseeded `event_log`), but **the value 225 is INFERRED** — neither org in this database exceeds 69 (org `2d060ef8…`: 69, org `11111111…`: 14), and 225 appears in no log. The most likely provenance is a device that synced against a busier or earlier `event_log` and was never reset. **Not determinable from what I can read.**

### 3.3 The empty-page echo, and confirmation that 225/69 reports healthy

**Server side — VERIFIED** (`event_sync_endpoints.py:257`):

```python
next_after_seq = page_rows[-1][2] if page_rows else after_seq
```

The query is `WHERE org_id = :org_id AND seq > :after_seq` (`:190-192`), so an empty page returns the client's own `after_seq` unchanged. The response has no field saying "you are past my head".

**Client side — VERIFIED** (`syncEngine.ts:499`, `:672`): the device adopts `next_after_seq` as `_serverHeadSeq`, then computes `stalled = _serverHeadSeq !== null && (failed>0 || quarantined>0 || _pulledSeq < _serverHeadSeq)` — which is `225 < 225`, false.

**Executed confirmation** (`/tmp/pharmacare-investigation/replay/cursor.spec.ts`, real `SyncEngine`, real in-memory SQLite, `syncApi.pullEvents` stubbed to the server's exact `event_sync_endpoints.py:257` semantics):

```
===== SCENARIO A: cursor 225, server head 69 =====
pull calls: [{"afterSeq":225,"returned":0,"nextAfterSeq":225}]
cursor after sync: 225
health: {"pulledSeq":225,"serverHeadSeq":225,"failedCount":0,"quarantinedCount":0,"stalled":false}
drugs on device: []
branch_inventory on device: [{"drug_id":"8d4cc1a7-…","quantity":117,"sellable_quantity":117}]
getSellableQuantity(Gebedol) => {"sellable":117,"totalValidBatch":117,"notStocked":false,"noBatchData":false}
UI math: behindBy=0 isBehind=false isProjectionStalled=false lastSyncAt=2026-10-02T00:14:55.953Z
```

Two things to note. **First**, the engine reports healthy while its `drugs` table is **empty** — the exact silent-failure mode. **Second**, `SyncIndicator` shows a green chip because `isProjectionStalled` uses only the two failure counts (`SyncIndicator.tsx:54-55`), and `behindBy = 225 − 225 = 0` (`:56-58`). `lastSyncAt` was stamped, so the "never synced" red state (`:66`) does not fire either.

For contrast, scenario B (cursor 0, same 69 events): `drugs` gets 5 rows, `branch_inventory` gets the sentinel only, `drug_batches` is empty, and `getSellableQuantity(Gebedol)` is `notStocked: true`. **The cursor reset fixes the catalogue, not the stock.**

### 3.4 Reading the device's cursor without touching `laso.db`

**VERIFIED: no exposed function exists.** Grep for `globalThis`, `window as any`, `withGlobalTauri`, and `import.meta.env.DEV` across `ui.laso/src` and `src-tauri/tauri.conf.json`: **zero hits**. `syncEngine` is a module singleton imported by `App.tsx:6` and never attached to a global. `withGlobalTauri` is absent from `tauri.conf.json`, so `window.__TAURI__` is not even populated.

There are two paths.

#### Option A — DevTools, using the already-registered Tauri IPC (no code change) — **VERIFIED WORKING 2026-10-02**

`db_select` is a registered command (`src-tauri/src/lib.rs:196`, `db.rs:986`) and `window.__TAURI_INTERNALS__.invoke` exists in the webview (`localDb.ts:12` gates on its presence; `@tauri-apps/api/core.js:202` calls it). From the running app's DevTools console:

```js
window.__TAURI_INTERNALS__.invoke('db_select',{sql:"SELECT key, value FROM sync_meta ORDER BY key",values:[]}).then(r=>console.log("RESOLVED",JSON.stringify(r,null,1))).catch(e=>console.log("REJECTED",e))
```

This reads the **open** connection the app already holds — it never opens, copies, or decrypts `laso.db` itself.

**Three console gotchas, all hit and all solved on 2026-10-02:**

1. **No top-level `await`.** `await import('/src/lib/localDb.ts')` throws `SyntaxError: Unexpected keyword 'import'`. Use `.then()` instead.
2. **Multi-line pastes execute line-by-line.** A pasted three-line `.then(...).catch(...)` chain never attaches its handlers, and the promise's value is never rendered — which is why a first attempt printed only `undefined`. Keep every command on **one line**.
3. **`[!!window.__TAURI_INTERNALS__, location.href, navigator.userAgent]`** returned `[true, "http://localhost:1420/pos", "…AppleWebKit… Safari/605.1.15"]`. The AppleWebKit user agent confirms WebKitGTK, i.e. the Tauri webview, **not** a browser tab — even though the dev build serves from `localhost:1420` (`tauri.conf.json:8`). A real Chrome or Firefox on Linux reports `Chrome/…` or `Gecko/…`.

Reading the cursor through the app's own function, also single-line:

```js
import('/src/lib/localDb.ts').then(m=>m.getEventPullSeq()).then(v=>console.log("event_pull_seq =",v)).catch(e=>console.log("REJECTED",e))
```

Confirmed working: `event_pull_seq = 225`.

Distinguishing the three possible outcomes of a bridge call:

```js
window.__TAURI_INTERNALS__.invoke('db_select',{sql:"SELECT 1 AS x",values:[]}).then(r=>console.log("OK",r)).catch(e=>console.log("ERR",e));setTimeout(()=>console.log("still pending after 3s"),3000)
```

`OK [...]` means the bridge is fine, `ERR …` means the command was rejected, and `still pending` means the IPC never resolved. Observed: `OK [{x: 1}]`.

For the local table picture in one call:

```js
window.__TAURI_INTERNALS__.invoke('db_select',{sql:"SELECT (SELECT COUNT(*) FROM drugs) drugs,(SELECT COUNT(*) FROM branch_inventory) inv,(SELECT COUNT(*) FROM drug_batches) batches,(SELECT COUNT(*) FROM sales) sales,(SELECT COUNT(*) FROM event_outbox) outbox,(SELECT COUNT(*) FROM sync_event_failures) failures",values:[]}).then(r=>console.log("RESOLVED",JSON.stringify(r))).catch(e=>console.log("REJECTED",e))
```

Observed: `{"batches":9,"drugs":1,"failures":0,"inv":1,"outbox":0,"sales":31}` — see §1a for the full row-level read.

#### Option B — smallest temporary log line, if Option A is blocked

VERIFIED that `refreshSyncHealth` already computes every number and `SyncIndicator` already renders a chip (`syncEngine.ts:656-673`). The smallest addition is **one line in `refreshSyncHealth`, after `syncEngine.ts:664`**:

```ts
console.info(`[SyncEngine] cursor=${this._pulledSeq} serverHead=${this._serverHeadSeq}`);
```

That is the smallest change that makes the cursor observable in the console with no new plumbing. **Not applied.**

---

## 4. Projector idempotency table

Executed per projector against the real schema (`/tmp/pharmacare-investigation/replay/idempotency.spec.ts`): seed stock, apply once, snapshot every table, apply the identical event again, snapshot, diff.

| # | Projector | Event type | Safe to replay? | Why |
|---|---|---|---|---|
| 1 | `_customerCreated` | `customer_created` | **YES** | `INSERT OR IGNORE` on `id` PK (`localProjectors.ts:140`) |
| 2 | `_customerUpdated` | `customer_updated` | **YES** | `UPDATE … WHERE id` then `INSERT` only when `rowsAffected === 0` (`:194-206`) — idempotent either way |
| 3 | `_customerDeleted` | `customer_deleted` | **YES** | `SET is_deleted=1, is_active=0 WHERE id` (`:216`) |
| 4 | `_saleCreated` | `sale_created` | **YES** | Explicit guard: `SELECT id FROM sales WHERE id=$1` → `return` if present (`:231-234`), before any batch or inventory deduction |
| 5 | `_saleVoided` | `sale_voided` | **NO** | **No guard.** `UPDATE drug_batches SET remaining_quantity = remaining_quantity + $1` (`:357`) and `branch_inventory SET quantity = quantity + $1` (`:362`) are unconditional increments. A replayed void **restores the same units twice** |
| 6 | `_prescriptionCreated` | `prescription_created` | **YES** | `INSERT OR IGNORE` |
| 7 | `_prescriptionUpdated` | `prescription_updated` | **YES** | partial `UPDATE` of present fields only |
| 8 | `_prescriptionCancelled` | `prescription_cancelled` | **YES** | `SET status='cancelled' WHERE id` |
| 9 | `_prescriptionRefillUsed` | `prescription_refill_used` | **NO** | **No guard.** `refills_remaining = MAX(0, refills_remaining - 1)` (`:444`) — a replay **consumes a second refill** |
| 10 | `_stockAdjusted` | `stock_adjusted` | **NO** | **No guard.** `quantity = MAX(0, quantity + $1)` (`:563`) and per-batch `remaining_quantity = MAX(0, remaining_quantity + $1)` (`:575`). Replay **double-counts the adjustment** |
| 11 | `_stockTransfer` | `stock_transfer` | **NO** | **No guard.** Source `-= $1`, dest `+= $1`, batches `-= $1` (`:597, 605, 617`). Replay **moves the quantity twice** |
| 12 | `_drugCreated` | `drug_created` | **YES** | `INSERT OR IGNORE` (`:640`) |
| 13 | `_drugUpdated` | `drug_updated` | **YES** | Full-column `UPDATE … WHERE id` sets absolute values (`:696`), so a second pass is a no-op |
| 14 | `_drugCategoryCreated` | `drug_category_created` | **YES** | `INSERT OR IGNORE` |
| 15 | `_drugCategoryUpdated` | `drug_category_updated` | **YES** | absolute `UPDATE` |
| 16 | `_drugBatchUpserted` | `drug_batch_created` | **YES** | inventory bump is guarded by `SELECT id FROM drug_batches WHERE id=$1` → skipped if the batch exists (`:815-817`); the batch write is `ON CONFLICT(id) DO UPDATE` with absolute values (`:844-856`) |
| 17 | `_drugBatchUpserted` | `drug_batch_updated` | **YES** | delta is computed as `remaining_quantity − existing` (`:803`), which is 0 on a replay |
| 18 | `_branchInventoryUpserted` | `branch_inventory_created` / `_updated` | **YES** | absolute `UPDATE` / `INSERT OR IGNORE` (`:897-913`) |
| 19 | `_purchaseOrderUpserted` | `purchase_order_created` / `_updated` | **YES** | `INSERT … ON CONFLICT(id) DO UPDATE` |
| 20 | `_priceContractCreated` | `price_contract_created` | **YES** | `INSERT OR IGNORE` |
| 21 | `_priceContractUpdated` | `price_contract_updated` | **YES** | partial `UPDATE`, insert fallback |
| 22 | `_priceContractDeleted` | `price_contract_deleted` | **YES** | `SET is_deleted=1, is_active=0` |

**Summary: 4 of 22 are not idempotent — #5, #9, #10, #11.** All four are pure increments with no existence check. The three increment-style stock ones (#10, #11) are exactly the ones a stock backfill would emit, so this is the collision that matters for a replay-based fix.

The two-pass replay over all 69 real events was also byte-identical (`IDEMPOTENT? true`), because that log contains none of the four unsafe event types.

---

## 5. Replay of the 69 events: per-event results and final local state

**Method — VERIFIED.** `psql` exported the 69 events to `/tmp/pharmacare-investigation/events.tsv` (SELECT only). A vitest spec outside the repo drove the **real** `applyEventLocally` against an **in-memory SQLite created by the real `localDb` migration chain**, bridged through the repo's own `installRealDb()` helper, which mocks the Tauri `invoke` seam so `localDb.ts:129-137` calls hit real SQL. Tables present after migration: `drugs, drug_categories, branch_inventory, drug_batches, sales, customers, prescriptions, price_contracts, purchase_orders, event_outbox, sync_event_failures, stock_leases, sync_meta, offline_sales, pending_conflicts, audit_logs`.

The loop mirrors `syncEngine.ts:436-482` exactly: per-event `try/catch`, `recordEventProjectionFailure` on throw, **cursor advances past failures** (`:478-480`).

### 5.1 Per-event results — all 69

```
  1 drug_category_created        OK      24 branch_inventory_updated     OK      47 drug_created             OK
  2 drug_created                 OK      25 customer_created            OK      48 branch_inventory_updated  OK
  3 drug_updated                 OK      26 price_contract_created       OK      49 customer_created         OK
  4 drug_created                 OK      27 prescription_created         OK      50 price_contract_created   OK
  5 drug_category_created        OK      28 drug_category_created        OK      51 prescription_created     OK
  6 drug_created                 OK      29 drug_created                OK      52 drug_category_created    OK
  7 drug_updated                 OK      30 branch_inventory_updated    OK      53 drug_created            OK
  8 drug_updated                 OK      31 customer_created            OK      54 branch_inventory_updated OK
  9 drug_category_created        OK      32 price_contract_created       OK      55 customer_created         OK
 10 drug_created                 OK      33 prescription_created         OK      56 price_contract_created   OK
 11 sale_created                 OK      34 drug_category_created        OK      57 prescription_created     OK
 12 sale_created                 OK      35 drug_created                OK      58 drug_category_created    OK
 13 customer_created             OK      36 branch_inventory_updated    OK      59 drug_created            OK
 14 sale_created                 OK      37 customer_created            OK      60 branch_inventory_updated OK
 15 sale_created                 OK      38 price_contract_created       OK      61 customer_created         OK
 16 sale_created                 OK      39 prescription_created         OK      62 price_contract_created   OK
 17 sale_created                 OK      40 drug_category_created        OK      63 prescription_created     OK
 18 sale_created                 OK      41 drug_created                OK      64 drug_category_created    OK
 19 sale_created                 OK      42 branch_inventory_updated    OK      65 drug_created            OK
 20 sale_created                 OK      43 customer_created            OK      66 branch_inventory_updated OK
 21 sale_created                 OK      44 price_contract_created       OK      67 customer_created         OK
 22 drug_category_created        OK      45 prescription_created         OK      68 price_contract_created   OK
 23 drug_created                 OK      46 drug_category_created        OK      69 prescription_created     OK

total=69 ok=69 failed=0
cursor now: 69
```

**There is no poison event.** The hypothesis in `docs/investigations/stock-visibility-divergence-findings.md:484` that seq 3 (`drug_updated`) was a poison pill is **disproved** — it applies cleanly. That earlier investigation was correct about the *old* break-on-first-error loop, but the code has since been changed (`syncEngine.ts:436-482`), and the failure is now elsewhere.

### 5.2 Final local state

```
drugs            : 5 rows — Amoxicilin, Gebedol, Minoxidil Oil, Paracetamol 500mg,
                            and "Paracetamol 500mg Tablets" (id 66666666-…, reorder_level 20,
                            reorder_quantity 50)
branch_inventory : 1 row — drug_id 66666666-…, quantity 250, reserved 0, sellable 250
drug_batches     : 0 rows          <-- THE GAP
sales            : 10
drug_categories  : 4
customers        : 2
prescriptions    : 1
price_contracts  : 1
sync_event_failures : empty
event_pull_seq   : 69

getSellableQuantity('72b2433d-…','8d4cc1a7-…')
  => {"sellable":0,"totalValidBatch":0,"notStocked":true,"noBatchData":true}
```

`notStocked: true` because `localRead.getSellableQuantity` finds **no `branch_inventory` row for Gebedol** at all — the only row the replay produced is for the sentinel. `noBatchData: true` because it also finds no `drug_batches` rows.

### 5.3 Second pass over the same 69 events

Byte-identical. `before PASS 2` == `after PASS 2` for `drug_batches`, `branch_inventory`, and `sales`. This log contains none of the four non-idempotent event types.

### 5.4 The conclusion

**Replaying the whole log fixes the Drug Catalogue (5 drugs instead of 0) and does nothing for stock.** The device ends with zero `drug_batches` because the org's event log contains zero `drug_batch_created` events for any real drug. This matches the prior investigation's finding 6.1, which I can now confirm: `SELECT event_type, count(*) … GROUP BY 1` returns no `drug_batch_created` row for org `2d060ef8-…` at all.

---

## 6. Emitters: call sites, commit/emit order, atomicity, demonstration

### 6.1 Every call site and the exact commit order

VERIFIED by grep — `ServerEventEmitter` appears at exactly 9 lines: the class definition (`server_emitter.py:45`) plus these 8 calls.

| # | file:line | event_type | Order |
|---|---|---|---|
| 1 | `drug_endpoints.py:148` | `drug_created` | `create_drug` (flush, no commit) → **`await db.commit()` at `:146`** → `db.refresh` → **emit at `:148`** → `await db.commit()` at `:157` |
| 2 | `drug_endpoints.py:584` | `drug_updated` | `update_drug` **commits internally** (`drug_service.py:365`) → **emit at `:584`** → `await db.commit()` at `:593` |
| 3 | `drug_endpoints.py:255` | `drug_category_created` | commit → emit → commit |
| 4 | `drug_endpoints.py:329` | `drug_category_updated` | commit → emit → commit |
| 5 | `customer_endpoints.py:125` | `customer_created` | commit → emit → commit |
| 6 | `customer_endpoints.py:376` | `customer_updated` | commit → emit → commit |
| 7 | `customer_endpoints.py:421` | `customer_deleted` | commit → emit → commit |
| 8 | `sales_service.py:1284` | `sale_created` | audit-log commit at `:1275` (own try/except) → **emit at `:1284`** → `await db.commit()` at `:1294` |

**Every site emits after the primary row is durable.** And `ServerEventEmitter.emit` wraps `_emit_inner` in `try/except Exception` that only logs (`server_emitter.py:83-90`) — the docstring states the intent explicitly: *"Any exception from the emitter is logged and swallowed so a failed notification never rolls back the primary write."*

### 6.2 Can the emit be inside the caller's transaction? Yes. Demonstrated.

`get_db` yields a single `AsyncSession` per request (`db/dependencies.py:7-13`), and `ServerEventEmitter.emit(db=db, …)` is passed **that same session** at every call site. The advisory lock is `pg_advisory_xact_lock` (`append_service.py:148`), which is *transaction*-scoped, so it composes with whatever transaction the caller has open.

Executed against a **disposable** Postgres cluster (`/tmp/pharmacare-investigation/p4_atomicity.py`, `initdb`'d at `/tmp/pharmacare-investigation/pgdata`, port 55999, unix-socket only, database `scratch`, since stopped and deleted). Real `server_emitter.py` and `append_service.py`, minimal `branch_inventory` + `event_log`:

```
[SCENARIO 1] emit FAILED after the row committed   <- today's shape
  branch_inventory rows : 1
  event_log rows        : 0
  => row committed, event LOST, no error surfaced to the caller

[SCENARIO 2 · COMMIT after emit]      (deltas vs before this scenario)
  branch_inventory delta: +1
  event_log delta       : +1
  => row AND event committed together

[SCENARIO 2 · ROLLBACK after emit]
  branch_inventory delta: +0
  event_log delta       : +0
  => row AND event both rolled back together
```

Scenario 1 forces the emit to fail by passing an `aggregate_type` the `EventEnvelope` model rejects; the row survives at 1, events stay at 0. **That is the live failure mode, reproduced.** Scenarios 2a/2b are the same successful emit moved before the caller's `commit()`, and it then tracks the row exactly.

### 6.3 The advisory lock and `seq` assignment

VERIFIED (`append_service.py:146-179`, `:238-241`): `pg_advisory_xact_lock(hashtextextended(org_id, 0))` → read `hash_self, seq` from `ORDER BY seq DESC LIMIT 1` for the org → `seq = tail + 1` → `INSERT` with the server-recomputed chain. An empty log yields `(GENESIS_HASH, 0)` so the first event takes seq 1.

**Implications for a multi-event backfill in one transaction — VERIFIED by execution (Scenario 3, 12 emits in one transaction):**

```
  seq=  1 branch_inventory_updated     hash_prev links to prev row: None (genesis)
  seq=  2 branch_inventory_updated     hash_prev links to prev row: True
  …
  seq= 12 drug_batch_created           hash_prev links to prev row: True
  => consecutive seqs 1..12; genesis has no predecessor: True; every later row chains: True
```

- `pg_advisory_xact_lock` is **re-entrant within the same transaction**, so 12 emits in one transaction take the lock once and do not deadlock. Confirmed by execution.
- Each `_load_log_tail` sees the previous `_append_one` in the **same** transaction (same session; uncommitted rows are visible to it), so **seqs come out consecutive and the hash chain links correctly** — 12 events, seqs 1..12, every `hash_prev` matching the prior `hash_self`.
- The lock is **per-org**, so it does not block a concurrent pull (`event_sync_endpoints.py` reads only).
- It **does** hold for the whole transaction. One consequence: if the transaction later rolls back, those seqs are released and reusable — the log is gap-free by construction, which is why `count = 69 = max(seq)` for this org.

### 6.4 How a backfill must be authored

**Hash chain** — VERIFIED (`event_envelope.py:160-171`, `:186-201`). `hash_self = SHA-256(canonical_json({event_id, aggregate_id, aggregate_type, event_type, schema_version, payload, dependencies, authored_at, authored_by, branch_id, org_id, hash_prev}))`, keys sorted, no whitespace, UUIDs as lowercase hyphenated hex, datetimes as RFC 3339 with `Z` at millisecond precision. The TypeScript mirror is `eventEnvelope.ts:172-201` and golden vectors are enforced by `tests/unit/test_event_envelope_golden_vectors.py`.

Verification on append (`append_service.py:216-236`) accepts the client hash if it matches **either** the claimed `hash_prev` **or** the real server tail, logs a warning on mismatch, and returns `HASH_MISMATCH` — but it then **stores its own** chain (`server_hash_self`, `hash_prev = current_tail_hash`, `:238-241`). So a hand-authored backfill is tolerated even if its `hash_prev` is stale.

Field requirements for a backfill a fresh device will accept:

| Field | Requirement | Source to reuse |
|---|---|---|
| `event_id` | 26 chars (CHECK `char_length = 26`), unique per org | `server_emitter._generate_event_id` (`server_emitter.py:41`) or `eventEnvelope.generateUlid` (`:97-120`) |
| `org_id` | the tenant uuid | — |
| `aggregate_type` | must be a member of the 11-value enum (`event_envelope.py:43-56`) — `BRANCH_INVENTORY` = `"branch_inventory"`, `DRUG_BATCH` = `"drug_batch"` | `AggregateType` |
| `aggregate_id` | **for a backfill, the projector reads `payload.branch_id` + `payload.drug_id`, not `aggregate_id`** — but `aggregate_id` is the idempotency key and must be stable across re-runs | reuse the real `branch_inventory.id` / `drug_batches.id` |
| `event_type` | free text, but the device dispatches only its 25 known values (`localProjectors.ts:35-125`); anything else is `console.warn` and dropped while the cursor advances | — |
| `schema_version` | `1` — every real event uses 1 | — |
| `payload` | see §7 for exact fields | `buildBranchInventoryEnvelope` / `buildDrugBatchEnvelope` |
| `dependencies` | `[]` is fine; a backfill has no ordering needs because `_drugBatchUpserted` and `_branchInventoryUpserted` are order-independent (§7.4) | — |
| `authored_by` | a **real** user uuid. This is how the seeded rows became unidentifiable — `44444444-…` matches no row in `users` | `4c7a3334-…` (admin) or `bae475d9-…` (Tim Saatum) |
| `authored_at` | timezone-aware; affects the batch-expiry comparison in `_fefo.py` and `sale_created`'s batch predicate | — |
| `branch_id` | the real branch for stock; nil uuid for org-level | `server_emitter._ORG_LEVEL_BRANCH` (`:37`) |
| `hash_prev` / `hash_self` | computed against the live tail; a stale value is tolerated but logs a warning | `eventEnvelope.computeHashSelf` |

**Builders to reuse on the device side** (they define the payload contract the projectors read):

- `localWrite.ts:528-577` `buildBranchInventoryEnvelope` — emits `id, branch_id, drug_id, org_id, branch_selling_price, shelf_location, is_active, reorder_level`. Note it deliberately carries **no `quantity` and no `reserved_quantity`** (see §7.1).
- `localWrite.ts:471-526` `buildDrugBatchEnvelope` — emits `id, drug_id, branch_id, org_id, batch_number, quantity, remaining_quantity, cost_price, selling_price, expiry_date, received_date, supplier, purchase_order_id, notes`.
- `localWrite.ts:201-210` `appendOutboxEvent` — serializes writes under a hash-chain lock.
- Server side, `ServerEventEmitter.emit` (`server_emitter.py:52`) is the correct entry point: it takes the advisory lock, reads the tail, computes the hash, and appends — all inside the caller's session, which §6.2 shows makes the write atomic.

---

## 7. Event payloads: what devices need, minimal event set for Gebedol

### 7.1 Payload fields each projector reads

#### `branch_inventory_created` / `branch_inventory_updated` → `_branchInventoryUpserted` (`localProjectors.ts:883-922`)

| Field | Type | Required | Default if absent | Used for |
|---|---|---|---|---|
| `branch_id` | string uuid | effectively yes | falls back to `envelope.branch_id` (`:887`) | row key + sellable recompute |
| `drug_id` | string uuid | effectively yes | falls back to `envelope.aggregate_id` (`:888`) | row key + sellable recompute |
| `quantity` | number | **no** | `sellable_quantity`, else **`0`** (`:889`) | absolute `branch_inventory.quantity` |
| `sellable_quantity` | number | no | — | fallback for `quantity` |
| `location` | string | no | `shelf_location`, else `null` (`:891`) | `COALESCE($2, location)` |
| `shelf_location` | string | no | — | alias for `location` |
| `selling_price` | number | no | `branch_selling_price`, else `null` (`:890`) | `COALESCE($3, selling_price)` |
| `branch_selling_price` | number | no | — | alias for `selling_price` |

Writes: match by `id` **or** `(branch_id, drug_id)` (`:894-896`); `UPDATE` absolute, else `INSERT OR IGNORE` (`:898-913`). Then `refreshSellableQuantity` (`:921`) — the comment at `:918-920` notes `sellable_quantity` is derived and that PostgreSQL has no such column, so nothing in the payload can populate it.

**The trap:** `_drug_payload` is for drugs. For `branch_inventory` the device's own builder emits **no `quantity` at all**. A server-side emit built from `_drug_payload`-style code, or from `buildBranchInventoryEnvelope`, produces `quantity` absent → the projector writes **0**. That is exactly what the 8 existing events would do if the sentinel drug existed: they carry `quantity: 250` and would have written 250. But any event authored to match the *device* builder's shape writes 0. **A backfill must include `quantity` explicitly.**

#### `drug_batch_created` / `drug_batch_updated` → `_drugBatchUpserted` (`localProjectors.ts:789-879`)

| Field | Type | Required | Default | Used for |
|---|---|---|---|---|
| `branch_id` | uuid | yes | `envelope.branch_id` (`:793`) | row key |
| `drug_id` | uuid | yes | `""` (`:794`) | row key + sellable recompute |
| `remaining_quantity` | number | **yes for the quantity effect** | `0` (`:792`) | drives the `branch_inventory` delta, and is the **sellable source of truth** |
| `quantity` | number | no | `0` | `drug_batches.quantity` |
| `batch_number` | string | no | `""` | — |
| `expiry_date` | string date | **yes** | `""` | sellable filter `expiry_date >= today` (`sellableQty.ts:101`) |
| `manufacturing_date` | date | no | `null` | — |
| `cost_price`, `selling_price` | number | no | `null` | — |
| `supplier`, `purchase_order_id` | string | no | `null` | — |
| `received_date` | string | no | `now` | `created_at` |

Quantity effect: `created` with no existing batch bumps `branch_inventory.quantity += remaining_quantity`, creating the row if absent (`:819-840`); `updated` computes `delta = new − existing` and applies it (`:798-810`). Both then `refreshSellableQuantity` (`:878`).

#### `stock_adjusted` → `_stockAdjusted` (`:553-580`)

`drug_id` (required, else silent `return` at `:560`), `branch_id`, `quantity_change` (default 0), `batch_changes[].batch_id` + `batch_changes[].quantity_change`. **Relative** — see §4 #10.

#### `stock_transfer` → `_stockTransfer` (`:583-624`)

`drug_id`, `source_branch_id`, `destination_branch_id` (all three required, else silent `return` at `:592`), `quantity`, `batch_changes[].batch_id` + `batch_changes[].quantity`. **Relative**, and it **decrements batches without crediting the destination's** (`:610-618`) — INFERRED from the asymmetry, and there is no emitter so it is untested.

#### `sellableQty.ts` — the local derivation

`computeSellableQuantity` (`sellableQty.ts:77-140`):

```
hasAnyBatch = COUNT(*) FROM drug_batches WHERE branch_id=? AND drug_id=?   (unfiltered)
base = hasAnyBatch
 ? SUM(remaining_quantity) WHERE remaining_quantity > 0
 AND (expiry_date IS NULL OR expiry_date >= today)
     : branch_inventory.quantity                    # fallback ONLY when no batch row exists at all
locked = SUM(leased_quantity - consumed_quantity) FROM stock_leases
         WHERE status='active' AND expires_at > now AND terminal_id != thisTerminal
sellable = MAX(0, base - locked)
```

The fallback keys off **batch-row existence**, not a zero sum (documented `:29-33`): a drug whose only lot has expired reads 0 and is not resurrected by a stale aggregate. `refreshSellableQuantity` (`:150-171`) no-ops when no `branch_inventory` row exists. This mirrors `_sellable_qty.py:23-66` with that one deliberate divergence.

### 7.2 The 8 `branch_inventory_updated` payloads, verbatim

All 8 are byte-identical (`SELECT seq, payload FROM event_log WHERE … event_type='branch_inventory_updated' ORDER BY seq`):

```json
{"branch_id":"72b2433d-120b-42a2-918b-e6dfcf176b1a",
 "drug_id":"66666666-6666-6666-6666-666666666666",
 "quantity":250,
 "reserved_quantity":0,
 "location":"Aisle 2, Shelf A",
 "selling_price":10}
```

at seq 24, 30, 36, 42, 48, 54, 60, 66. `aggregate_id` equals `payload.drug_id` for all 8 (VERIFIED).

**Shape match:** the projector would read `branch_id` ✓, `drug_id` ✓, `quantity` ✓ (= 250), `location` ✓, `selling_price` ✓. It ignores `reserved_quantity`. **The shape is correct** — these events are well-formed. They are simply about a drug that does not exist.

### 7.3 Why they only concern the sentinel

VERIFIED by SELECT:

| check | result |
|---|---|
| `SELECT count(*) FROM drugs WHERE id='66666666-…'` | **0** |
| `SELECT count(*) FROM branch_inventory WHERE drug_id='66666666-…'` | **0** |
| `SELECT count(*) FROM drug_batches WHERE drug_id='66666666-…'` | **0** |
| `aggregate_id::text = payload->>'drug_id'` for all 8 | **true** |

Provenance: the payload matches `ui.laso/tests/e2e/offline-first-spine.spec.ts:91-101` **exactly** — same 250, same `"Aisle 2, Shelf A"`, same `selling_price: 10`, same sentinel id (`:13`). `offline-all-pages.spec.ts:93-107` is the same. Both call `backendDb.insertServerEvent`, which inserts **directly into `event_log`** with `authored_by` hard-coded to `44444444-…` (`backend-db.ts:172`), computes its own `seq`/`hash`, and **has no cleanup path** (no `DELETE` anywhere in the file; `playwright.config.ts` declares no `globalSetup` / `globalTeardown`). The `branch_inventory` helper at `backend-db.ts:118-125` is what normally materializes the drug — but `insertServerEvent` only projects `customer_created` / `customer_updated` to Postgres (`:196`, `:220`), **not** drugs. So the event exists without the row.

48 of 69 events carry that same sentinel `authored_by`, and it matches **no row in `users`** (`users` contains only `admin@pharmacy.com` and `timothysaatum@gmail.com`). **VERIFIED: this is test residue in the production database's event spine.**

**There is no `drug_batch_created` event for this org at all** (VERIFIED by GROUP BY). The single one in the whole database is org `11111111-…` seq 13, authored `2026-09-24`, for drug `33333333-…` at branch `22222222-…` — a different tenant entirely.

### 7.4 The minimal event set for Gebedol — written out, not inserted

Executed (`/tmp/pharmacare-investigation/replay/gebedol.spec.ts`) against the real projectors and real schema, feeding three in-memory envelopes:

```
S1: drug_created only
  branch_inventory: []            drug_batches: []
  cart: {"sellable":0,"notStocked":true,"noBatchData":true}

S2: drug + branch_inventory_created
  branch_inventory: [{"drug_id":"8d4cc1a7-…","quantity":0,"sellable_quantity":0}]
  drug_batches: []
  cart: {"sellable":0,"notStocked":false,"noBatchData":false}

S3: drug + inventory + drug_batch_created
  branch_inventory: [{"drug_id":"8d4cc1a7-…","quantity":117,"sellable_quantity":117}]
  drug_batches: [{"batch_number":"CAE32423","remaining_quantity":117,"expiry_date":"2032-09-19"}]
  cart: {"sellable":117,"totalValidBatch":117,"notStocked":false,"noBatchData":false}
```

**S3 is the minimal set: 3 events.** They must be authored as:

**Event 1 — `drug_created`** (aggregate_type `drug`, aggregate_id `8d4cc1a7-03c7-4a6a-8080-2bda5def026f`, branch_id nil-uuid, `schema_version` 1, `dependencies` `[]`, real `authored_by`). Payload = exactly what `_drug_payload` emits (`drug_endpoints.py:34-66`), 30 fields: `organization_id, name, generic_name, brand_name, sku, barcode, category_id, drug_type, dosage_form, strength, manufacturer, supplier, requires_prescription, controlled_substance_schedule, ndc_code, unit_price, cost_price, markup_percentage, tax_rate, reorder_level, reorder_quantity, max_stock_level, unit_of_measure, description, usage_instructions, side_effects, contraindications, storage_conditions, is_active, updated_at, created_at`. For Gebedol: `name "Gebedol"`, `sku "GEB-300"`, `drug_type "otc"`, `unit_price 5.0`, `cost_price 3.0`, `reorder_level 10`, `reorder_quantity 300`, `is_active true`.

**Event 2 — `branch_inventory_created`** (aggregate_type `branch_inventory`, branch_id `72b2433d-…`). Payload must include `quantity` **explicitly** — 117 — because the projector defaults it to 0 when absent (§7.1). Full shape: `id` (the real `branch_inventory.id`), `branch_id`, `drug_id`, `quantity: 117`, `location: null`, `selling_price: 5.00`, and optionally `shelf_location` / `branch_selling_price` as the aliases the projector also accepts.

**Event 3 — `drug_batch_created`** (aggregate_type `drug_batch`, aggregate_id `1b7ed920-82fc-493c-861b-f384fd868f25` — the real lot id in `atlasdb`). Payload: `id, drug_id, branch_id, org_id, batch_number: "CAE32423", quantity: 117, remaining_quantity: 117, cost_price: 3.0, selling_price: 5.0, expiry_date: "2032-09-19", received_date, supplier: null, purchase_order_id: null, notes: null`.

**Order independence — VERIFIED.** Feeding the batch event **first** still yields `{"sellable":117}`, because `_drugBatchUpserted` creates the `branch_inventory` row itself (`:833-840`) and `refreshSellableQuantity` runs after the batch write (`:878`). The cost: in that order the resulting `branch_inventory.quantity` is **0** while `sellable_quantity` is 117 — divergent, because `_branchInventoryUpserted` later overwrites `quantity` from a payload that has none. **Emitting event 2 before event 3 keeps the aggregate consistent.**

With events 1 and 2 only, the cart reports `notStocked: false, sellable: 0` — the "in the branch, nothing stocked" state, which is exactly the owner's desired out-of-stock behaviour (§8).

**Confirmed necessary against the live device (§1a).** The device holds 9 `drug_batches` rows and **zero** of them reference Gebedol or branch `72b2433d-…`, so the batch event is not optional — without it the cart stays at `notStocked: true` no matter how many times the log is replayed.

---

## 8. Add-to-branch and low stock: current behaviour table

### 8.1 The "Add Drugs" path, end to end

**VERIFIED by reading.** UI: `InventoryPage.tsx:603-660` `AddBranchDrugModal`, opened from two buttons (`:1284`, `:1418`). It lists candidates with `drugApi.list({search, is_active: true, page: 1, page_size: 30})` (`:625`) — **no `branch_id`, so it is org-wide**, which matches the owner's decision. It filters out drugs already at the branch (`:626`).

Submit (`:637-651`): `inventoryApi.addDrugToBranch(branchId, {branch_id, drug_id, quantity: 0, reserved_quantity: 0, location, selling_price})` → `POST /inventory/branch/{branch_id}/drugs` (`api/inventory.ts:99`).

Backend: `inventory_endpoints.py:94-117` — `_ensure_branch_access`, a branch-id match check (400), then `InventoryService.add_drug_to_branch` (`inventory_service.py:556-603`). It looks up the drug in the org with `is_active` and `is_deleted` false (404 otherwise), returns an existing row if present (`:585-586`, idempotent), otherwise inserts `BranchInventory(quantity=0, reserved_quantity=0, location, selling_price)` and commits (`:588-602`).

Offline: on `isOfflineError`, `writeLocal.branchDrug({id: crypto.randomUUID(), …}, "create")` (`:653-663`) → `appendOutboxEvent(buildBranchInventoryEnvelope)` + `upsertLocal` (`localWrite.ts:809-816`).

**Every path that creates a `branch_inventory` row** (VERIFIED):

| Path | file:line | quantity | emits an event? |
|---|---|---|---|
| `add_drug_to_branch` | `inventory_service.py:588-602` | **0** | **no** |
| `create_batch` (goods receipt) | `:1252-1263` | re-summed from batches | **no** |
| `receive_goods` (PO) | `purchase_order_service.py:671-683` | `+= received` | **no** |
| `transfer_stock` dest | `inventory_service.py:819-830` | `0`, then `+=` | **no** |
| `_push_branch_inventory` (offline push) | `sync_service.py:3270-3278` | client value verbatim | client-authored |
| `_drugBatchUpserted` (device) | `localProjectors.ts:833-840` | `remaining_quantity` | client-authored |
| `catalog_seed` | `catalog_seed/service.py:286-297` | seed value | **no** |
| `writeLocal.inventory` (device) | `localWrite.ts:868-873` | `quantityDelta`, positive only | client-authored |

**So: yes, a quantity-0 row with no batches is creatable today** — by design, via `add_drug_to_branch`. **And it emits no event**, so other terminals never learn the drug was added to the branch.

**Is `set_inventory` the intended implementation?** `inventory_service.py:445-553`, 109 lines: an administrative *overwrite* with its own ADJ-batch upsert, ledger row, and alert resolution. VERIFIED: **zero callers** anywhere in `backend.laso/app`, `backend.laso/tests`, or `ui.laso/src` — the only hit is its own `def`. It is **not** what `add_drug_to_branch` calls, and its docstring says "overwrite the inventory count" / "use `create_batch` instead". **INFERRED:** it is a stocktake-reconciliation feature that was never wired to a route, not the implementation of add-to-branch. It is not dead *code* in the sense of being wrong — it is an unreachable feature.

### 8.2 Behaviour table

Two states, online and offline. Both VERIFIED by execution against the real local schema, and by reading the online SQL.

| Surface | **In branch, quantity 0, no batches — ONLINE** | **IN BRANCH, qty 0 — OFFLINE** | **Not in branch (no row) — ONLINE** | **Not in branch — OFFLINE** |
|---|---|---|---|---|
| **Inventory › Low Stock** | **LISTED**, `status: "out_of_stock"`, badge `Out of stock` (`InventoryPage.tsx:1590`). `get_low_stock_report` filters `combined_available <= Drug.reorder_level` (`inventory_service.py:1732`); with no batches `valid_batch_sum=0` → `COALESCE(NULLIF(0,0), quantity) − reserved = 0 − 0 = 0`, and `0 <= 10` ✓. Status from `available == 0` (`:1750`). `recommended_order_quantity = reorder_quantity` = **300** (`:1767`). **This is exactly what the owner asked for.** | **LISTED**, `status: "out_of_stock"`, `quantity: 0`, `recommended_order_quantity: 300`. Verified: `{"drug_name":"Gebedol","quantity":0,"status":"out_of_stock"}`. Source `localRead.getLowStock:1072` (`bi.quantity <= COALESCE(d.reorder_level, 0)`), status `:1079`. `branch_name` is hard-coded `""` (`:1088`) so the Branch column is blank. | **NOT LISTED.** The query is an inner `JOIN` on `BranchInventory` (`:1725`), so a drug with no row cannot appear. | **NOT LISTED.** `getLowStock` also drives off `branch_inventory` (`:1068`). |
| **Inventory › All Stock, "include zero stock" OFF** (the default) | **HIDDEN.** `include_zero_stock=false` → `combined_quantity > 0` (`inventory_service.py:342-344`); `COALESCE(NULLIF(0,0), 0) = 0`, not `> 0`. | **HIDDEN.** Verified: `total=0`. `localRead.getBranchInventory:938-940` pushes `bi.quantity > 0`. | n/a | n/a |
| **Inventory › All Stock, "include zero stock" ON** | **LISTED** with `quantity: 0`. | **LISTED.** Verified: `total=1 ["Gebedol"]`. | n/a | n/a |
| **POS product list** | **HIDDEN.** `DrugSearchPanel.tsx:181-187` sends `include_zero_stock: false`, same backend filter. Offline: `localRead.getBranchInventory` with `include_zero_stock: false` (`:154-158`). | **HIDDEN.** Verified: the same filter applies locally. | HIDDEN | HIDDEN |
| **POS cart message** | `{name} — No valid non-expired batches. Cannot sell.` — `POSPage.tsx:130`, reached because `notStocked === false` and `sellable <= 0`. (Not the "not synced" variant at `:129`: `noBatchData` is only ever set inside the `notStocked` branch, `localRead.ts:1199-1216`, and `notStocked` is tested first at `POSPage.tsx:122`.) | **Same string.** Verified: `{"sellable":0,"notStocked":false,"noBatchData":false}` → the `:130` branch. | **HIDDEN** from the product list, so unreachable in practice; the cart would say `{name} is not stocked at the active branch.` (`POSPage.tsx:123`) | **DIFFERENT STRING.** Verified: `{"sellable":0,"notStocked":true,"noBatchData":true}` → `POSPage.tsx:123` → `{name} is not stocked at the active branch.` |

**Answer to 6c: yes, the two states produce different messages.** VERIFIED by execution:

- not in branch → `notStocked: true` → **"{name} is not stocked at the active branch."**
- in branch with zero stock → `notStocked: false, sellable: 0` → **"{name} — No valid non-expired batches. Cannot sell."**

That distinction is useful and already correct. The confusable pair is the dead `{name} — stock details not synced to this device yet. Sync to sell.` (`POSPage.tsx:129`), which is unreachable — see §9.

### 8.3 Constraints and unique indexes on a zero row

**VERIFIED** from `pg_constraint`:

```
check_quantity_nonnegative      CHECK (quantity >= 0)                     -- 0 passes
check_reserved_nonnegative      CHECK (reserved_quantity >= 0)            -- 0 passes
check_reserved_lte_quantity     CHECK (reserved_quantity <= quantity)     -- 0 <= 0 passes
check_selling_price_nonnegative CHECK (selling_price IS NULL OR selling_price >= 0)
```

A zero row violates nothing. `add_drug_to_branch` writes `quantity=0, reserved_quantity=0` (`inventory_service.py:592-593`), consistent with all four.

**No UNIQUE constraint on `branch_inventory`** — deliberately removed for CRR (`branch_inventory.py:93-94`: *"Deliberately no business-key UNIQUE constraint: CRR conflict resolution must be able to retain concurrent offline rows"*; migration `8a9b0c1d2e3f`). So duplicate `(branch, drug)` rows are possible by design, and `add_drug_to_branch` uses `db.scalar(select(...))` (`:579-584`) which raises `MultipleResultsFound` → 500 if duplicates exist. **INFERRED** from the absence of the constraint plus the scalar call; not exercised in the live data (6 rows, 6 distinct drugs).

---

## 9. Risks for the fix

### 9.1 A cursor reset to 0

**Re-assessed 2026-10-02 after the live device read (§1a).** The device holds no real data and an empty outbox, so the destructive risks are gone. Ratings below reflect the new evidence.

| Risk | Severity | Evidence |
|---|---|---|
| **The reset does not fix stock.** It fixes the catalogue (5 drugs instead of 0) and leaves `getSellableQuantity` at `notStocked: true`. | **High — unchanged** | VERIFIED by execution — Scenario B vs Scenario A |
| **A reset destroys real local data.** | **None** | **RESOLVED** — the live device's 1 drug, 1 inventory row, 9 batches and 31 sales are all E2E residue; nothing references the real org (§1a) |
| **Reset collides with unsent outbox events.** | **None** | **RESOLVED** — `event_outbox = 0` on the live device |
| **Four projectors double-apply on replay.** | **Unreachable for this reset** | The org's 69 events contain none of `stock_adjusted`, `stock_transfer`, `sale_voided`, `prescription_refill_used` (§5.1). Still a live risk for any future backfill that emits them — §4 |
| **`sale_created` is safe** thanks to its `sales` existence check (`:231-234`) — but only if the sale row is present. A sale row deleted locally while its event is replayed would re-deduct stock. | Low here | The device's 31 sales are E2E rows; a reset re-applies all 10 real `sale_created` events, each guarded |
| **The 9 E2E batches and 1 sentinel drug survive the reset** and keep `searchDrugs({branch_id})` returning 1 rather than 5. | Low | VERIFIED — they are keyed to other drug ids / branches, so they never intersect a real cart. Decision 8 in §10 |
| **A reset on a device with a large local history replays everything.** 69 events here; 10,000 per cycle ceiling (`syncEngine.ts:424`), 50 pages × 200. | Low now | VERIFIED |
| **The cursor has no self-repair.** If a reset lands while the device is offline, or the reset itself is lost, there is no second mechanism. The only reset in the codebase is migration v30, a once-per-device event. **This device has no `device_id` and has clearly never run v30's reset since the log shrank.** | Medium | VERIFIED — §1a `sync_meta` listing |
| **Clearing browser/app storage is destructive beyond the cursor** — it drops the whole local DB. | **Now acceptable** | Nothing on the device worth preserving (§1a). Still the bluntest instrument; prefer the targeted `event_pull_seq = 0` write |

### 9.2 A stock backfill

| Risk | Severity | Evidence |
|---|---|---|
| **Emitting `branch_inventory_*` without `quantity` writes 0.** The device's own builder omits it (`localWrite.ts:539-546`); the projector defaults to 0 (`:889`). | **High** | VERIFIED — S2 experiment produced `quantity: 0` |
| **Event ordering matters for the aggregate, not for sellable.** Batch-first gives `sellable: 117` but `quantity: 0`. Inventory-then-batch keeps both consistent. | Medium | VERIFIED by execution |
| **The advisory lock serialises but does not deadlock within one transaction** (re-entrant). 12 emits in one transaction produced seqs 1..12 with an intact chain. | Low | VERIFIED by execution |
| **The hash chain tolerates a stale `hash_prev`** but logs a warning (`append_service.py:216-236`). A backfill with a wrong chain will not be rejected — it will be silently re-chained. | Medium | VERIFIED |
| **`authored_by` must be a real user.** `44444444-…` matches nothing in `users` and is exactly why 48 of 69 events are unattributable. | Medium | VERIFIED |
| **A backfill re-running must be idempotent.** `event_id` is the idempotency key (`append_service.py:196-213` returns `ALREADY_APPENDED`). Reusing stable ids derived from the real row ids is the safe pattern. | — | VERIFIED |
| **The 8 sentinel events would be re-applied** on a full replay, re-creating the sentinel `branch_inventory` row on every device. Harmless but it pollutes the local catalogue, and it is why `searchDrugs({branch_id})` returns 1. | Low | VERIFIED |

### 9.3 Making the emit atomic

| Risk | Severity | Evidence |
|---|---|---|
| **Moving the emit before the caller's commit makes row and event atomic** — demonstrated, both directions. | — | VERIFIED by execution |
| **The advisory lock is held for the whole transaction.** A long transaction that emits holds the per-org lock and blocks every concurrent emit and push for that org. | Medium | VERIFIED — `pg_advisory_xact_lock` semantics |
| **Today the swallow is load-bearing in one place.** `sales_service.py:1276-1279` wraps its audit-log commit in `try/except` and calls `db.rollback()` on failure. Changing the emit's exception behaviour does not touch that, but changing transaction boundaries around `process_sale` could. | Medium | VERIFIED |
| **Sites 2 (`update_drug`) and 5-7 (customer) commit inside the service**, not the endpoint, so the boundary is inconsistent already (`drug_service.py:365`). | Medium | VERIFIED |
| **The 422 must be fixed or the backfill's read path stays broken.** A device that cannot list drugs cannot discover the new ones; it only gets them from the pull. | **High** | VERIFIED |

### 9.4 Enabling `reorder_quantity = 0`

| Risk | Severity | Evidence |
|---|---|---|
| **`ge=1` sits on `DrugBase`, which is shared by `DrugCreate` and `DrugResponse`.** Relaxing it changes input validation and output validation together. The owner's decision ("0 is a guide, valid") matches `localRead.ts:1081`, which already computes `max(0, reorder_quantity − quantity)` and handles 0. | — | VERIFIED |
| **`syst_schemas.py:209` uses `gt=0`** on a dead schema; harmless today, a trap if that schema is ever wired up. | Low | VERIFIED |
| **The DB has no CHECK**, so no migration is strictly required for 0 to be stored — it already is. A migration would only be needed to add the missing lower bounds on `reorder_level` and `max_stock_level`. | Low | VERIFIED |
| **The client form (`.min(1)`, `DrugForm.tsx:43`) would still refuse 0**, so a pharmacist could not set it deliberately without a client change. | Medium | VERIFIED |
| **`recommended_order_quantity` semantics differ**: server returns `reorder_quantity` raw (`inventory_service.py:1767`), client returns `max(0, reorder_quantity − quantity)` (`localRead.ts:1081`). With `reorder_quantity = 0` the server shows 0 and the client shows 0 — they agree here, by coincidence. | Low | VERIFIED |

---

## 10. Decisions the owner still has to make

1. **The 422: relax `ge=1`, or fix the data?** The two bad rows (`reorder_quantity = 0`) were inserted outside the API and have no `event_log` entries. Relaxing `DrugBase.reorder_quantity` to `ge=0` unblocks all six drug endpoints permanently and matches the stated decision that 0 is valid. Alternatively, a one-off data fix to ≥ 1 leaves the landmine in place — the next direct insert recreates it. **These are not exclusive.** My read: relax the schema *and* leave the rows alone.
2. **Response-side validation failures should not be 422.** The `@app.exception_handler(ValidationError)` at `exception_handlers.py:77` catches FastAPI's response validation and reports it as a client error. Whether to scope that handler to request-side only, or to surface a distinct status for response validation, is a design call.
3. **Backfill scope.** Which entities: only `branch_inventory` + `drug_batches` for real drugs (the minimum to fix the POS), or also `customer` / `prescription` / `price_contract` corrections, or a full re-authoring of all 6 drugs' stock history?
4. **Backfill authoring route.** Via `ServerEventEmitter.emit` inside the same transaction as the row (atomic, demonstrated) or as a standalone script using `AppendService` directly (replayable, but not atomic with anything)? If a script, where does it live and is it idempotent on `event_id`?
5. **Cursor key shape.** Scope `event_pull_seq` per org (and per branch?), or keep it global and add a server-side clamp? Scoping requires a migration on the device schema; clamping is server-only.
6. **Should the server report the true head on an empty page?** `event_sync_endpoints.py:257` echoes the client's cursor. `next_pull_seq` is already computed at `:284-297` and returned on the push response (`:130-139`) but never read by the device. Emitting it on the pull response is the smallest change that makes a stranded cursor self-visible.
7. **Which four non-idempotent projectors get guards** before any replay-based fix: `sale_voided`, `prescription_refill_used`, `stock_adjusted`, `stock_transfer`. Or, alternatively, whether a backfill is restricted to event types that are already idempotent.
8. **The sentinel rows.** 48 events authored by a nonexistent user, and 8 `branch_inventory_updated` for a drug that does not exist. Delete them from `event_log` (requires a seq / hash rebuild, since `seq` is gap-free and unique) or leave them and let devices project a phantom row forever?
9. **Add-to-branch event emission.** `add_drug_to_branch` (`inventory_service.py:588-602`) creates a row and emits nothing, so a second terminal never learns the drug is at the branch. Instrument it, or accept that branch membership is per-device?
10. **Online vs offline Low Stock parity.** Offline ignores `reserved_quantity`, ignores batches, uses a different `recommended_order_quantity` formula, and leaves `branch_name` blank. Align, or document the divergence?
11. **`set_inventory`** (`inventory_service.py:445-553`, 109 lines, zero callers): wire it to a route for stocktakes, or delete it?
12. **Playwright writes to the real database.** `backend-db.ts:6` defaults to `atlasdb` when `TEST_DATABASE_URL` is unset, and `insertServerEvent` has no cleanup. **The live device read (§1a) confirms this is not theoretical**: it is the root cause of the 48 unattributable events in §7.3 *and* of the device's 9 orphan batches. Require `TEST_DATABASE_URL` for e2e, or point the default at a disposable database? **This is now the highest-leverage decision in the list** — see open question 11 in §12.

---

## 11. Files and scratch artifacts created or run

All scratch lives under `/tmp/pharmacare-investigation/` — **outside the repo**. Nothing in the repository was created, modified, staged, or committed. `git status` is unchanged from the start of this task (3 pre-existing modifications to `SyncIndicator.tsx`, `useSyncStatus.ts`, `sellableQuantityWriter.test.ts`, plus the `docs/investigations/system-walkthrough-…md` from the previous task).

**Disposable database — created, used, then destroyed.** A PostgreSQL 16.15 cluster via `initdb` at `/tmp/pharmacare-investigation/pgdata`, listening on **port 55999 over a unix socket only** (`-c listen_addresses=''`), database `scratch`. Reason: the `cassie1` role has `rolcreatedb = false`, so a new database could not be created on the existing server. `atlasdb` was **never** written to, and no backend test was run with `TEST_DATABASE_URL` pointing at it. The cluster was stopped with `pg_ctl stop -m immediate`; `pgdata/`, `pgsock/`, `initdb.log`, and `pg.log` were deleted. Verified afterwards: `pg_ctl status` → "no server running".

**atlasdb access — SELECT only.** Every statement was `SELECT` or `\d` / `\di` / `\dc`. Queries run: `information_schema.columns` for `drugs` / `branch_inventory` / `drug_batches` / `stock_leases` / `sales`; `pg_constraint` for CHECKs on `drugs` and `branch_inventory`; `pg_trigger`; the 6 drugs; `branch_inventory` joined to `drugs`; `drug_batches`; `inventory_movements`; `stock_adjustments`; `sales` with `sale_items` counts; `event_log` (max / count, per-`event_type`, per-`org_id`, per-`authored_by`, per-seq payloads for the 8 `branch_inventory_updated` and `sale_created` seq 11, plus the single `drug_batch_created`); `drug_categories`; `price_contracts`; `users`; and a low-stock-filter emulation for Gebedol.

**Python scripts** (`/home/vermithor/lasoenv/bin/python`, pydantic 2.5.3, fastapi 0.109.0):

| File | What it did |
|---|---|
| `p1_validate.py` | Validated the 6 drug rows through `DrugResponse`, `DrugWithInventory`, `DrugCreate`, `DrugUpdate`; printed the handler-shaped 422 body. No DB, no HTTP. |
| `p1b_handler.py` | Built a FastAPI app with the **real** `register_exception_handlers` and a `PaginatedResponse[DrugResponse]` route; used `TestClient` to reproduce the exact 422. No DB. |
| `p4_atomicity.py` | Against the disposable cluster: proved a failing emit leaves a committed row with no event; proved the same emit inside the caller's transaction commits / rolls back with it; proved 12 emits in one transaction chain correctly. |

**Vitest specs** (run with `ui.laso/node_modules/.bin/vitest --config /tmp/pharmacare-investigation/vitest.config.ts`, which aliases `@` to the repo's `src` and points `include` at the scratch dir). All drive the **real** `localDb` migration chain and real projectors via the repo's own `installRealDb()` (`src/lib/__tests__/realDb.ts`), which mocks the Tauri `invoke` seam. All passed. Note: `realDb.ts` emits harmless `no such function: crsql_as_crr` warnings — migration v17 probes for it and falls through.

| Spec | Report file | Result |
|---|---|---|
| `replay/replay.spec.ts` | `replay_report.txt` | 69/69 OK, 0 failures; final state dumped; second pass byte-identical |
| `replay/cursor.spec.ts` | `cursor_report.txt` | Scenario A (cursor 225) → `stalled: false`, empty `drugs`; Scenario B (cursor 0) → 5 drugs, still `notStocked`; Scenario C (double replay) idempotent |
| `replay/idempotency.spec.ts` | `idempotency_report.txt` | All 22 event types applied twice; 4 flagged non-idempotent |
| `replay/catalogue.spec.ts` | `catalogue_report.txt` | `searchDrugs({branch_id})` → 1; `{}` → 5; `{organization_id}` → 5; local table columns dumped |
| `replay/gebedol.spec.ts` | `gebedol_events_report.txt` | S1/S2/S3 progression → 117; order-independence; the zero-stock and no-row cart states |

**Remaining scratch files** (all under `/tmp/pharmacare-investigation/`): `p1_validate.py`, `p1b_handler.py`, `p4_atomicity.py`, `vitest.config.ts`, `events.tsv`, `replay/{replay,cursor,idempotency,catalogue,gebedol}.spec.ts`, and five `*_report.txt` plus five `*_run.log` / `vitest_run.log` outputs.

**Live device read — no artifact produced.** The `db_select` calls in §1a and §3.4 were typed by the owner into the running app's DevTools console and executed against the app's own open connection. They were **read-only** (`db_select` prepares and queries; it cannot write — `db.rs:986-1026`). No script, no file, and no connection to `laso.db` was created by me or by that process. Exact commands are reproduced in §1a and §3.4 so they can be re-run or audited.

**Not touched:** `laso.db` was never opened, copied, or read — the live state in §1a comes from the running process's own IPC connection, which is a different thing entirely. No repo file other than this document was written. No migration, no `git add`, no commit.

---

## 12. Open questions

**Resolved 2026-10-02** by the live device read (§1a). These four are closed; the reasoning is in §12a.

| # | Question | Resolution |
|---|---|---|
| 1 | Why is the cursor 225? | **Mechanism VERIFIED**, exact value still INFERRED — E2E runs against org `11111111-…` carried a high-water mark forward on the unscoped `event_pull_seq` row |
| 2 | Has this device ever pointed at a different backend? | **No** — single environment; the contamination is test data inside the same database |
| 3 | Was `event_log` truncated and reseeded? | **Yes, by test residue** — the Playwright helper writes to `event_log` and never deletes; the log grew well past its current 69 / 14 |
| 4 | What is `laso.db`'s actual state? | **Known** — 1 sentinel drug, 1 sentinel inventory row, 9 batches for another org's drug, 31 sales, 0 outbox, 0 failures. No real-org rows at all. |

**Still open:**

5. **Do other branches exist?** This org has exactly one. The single `drug_batch_created` in the database belongs to org `11111111-…` at branch `22222222-…`, which the live device read now confirms is a real E2E environment rather than a leftover. **Would settle it:** `SELECT * FROM branches` and the alembic history of the org row.
6. **Is `fefo_allocate` (`_fefo.py:28-93`) actually called?** Its docstring calls itself "the authoritative implementation of batch selection for offline sales", but `SaleProjector` appears to apply the client's own `batch_changes`. `grep -n "fefo_allocate" backend.laso/app` settles it in one command; I did not run it.
7. **Does `cancel_sale` restore batch stock server-side?** The offline void path does (`projectors/sale.py:826` restores the aggregate). **Would settle it:** reading `sales_service.py`'s cancel path end to end.
8. **Is `inventory_movements.context_metadata` a working JSONB?** The model says `JSONB` (`ledger.py:128`), the live column is `text`. **Would settle it:** one real inter-branch transfer, which needs a second branch.
9. **What are `Ibuprofen-0561` and `Paracetamol-9014`?** They have `reorder_quantity = 0`, NULL cost, NULL category, `sync_status = synced`, and zero `event_log` entries. Both are `created_at 2026-09-24 06:2x`, i.e. **after** the seed runs on `2026-09-19`. **Would settle it:** `audit_logs` for their ids, and `git log` on the seed scripts.
10. **Was the drug-catalogue 422 always present, or did it start recently?** `ge=1` dates to the initial import (`git log -S` → only `ce5f745`), so the rule is original; what is unclear is when the two offending rows were inserted. **Would settle it:** `SELECT created_at` on both rows plus the seed / alembic history for `2026-09-24`.
11. **Should the E2E suites keep writing to `atlasdb`?** Now doubly confirmed as a problem: it put 48 unattributable events and a phantom drug into the production spine (§7.3), and it polluted the live device with 9 orphan batches (§1a). **Would settle it:** a decision, not a query — see decision 12 in §10.

---

## 12a. What the live device read changed

**Nothing about the diagnosis. Everything about the risk.**

The root causes stand as written: the 422 is a response-serialization failure (§2), the org's event spine carries no stock events (§5, §7.3), and the cursor is a single unscoped row that the empty-page echo turns into a permanent blind spot (§3). Replaying the 69 events still yields 5 drugs and 0 usable batches (§5.2).

What changed is the risk profile in §9.1. The live read established that the device holds **no real data whatsoever** — every row is E2E residue from `offline-first-spine.spec.ts` and `sync-data-consistency.spec.ts` — and that `event_outbox` is empty. That collapses three of the five High-rated risks on a cursor reset to *None* or *Unreachable*, and makes storage-level clearing an acceptable option rather than a destructive one.

The net effect: **the fix is now unbounded by data-loss concerns.** Reset the cursor to 0 to restore the catalogue, then backfill three events per real drug (§7.4). Neither step can lose anything, because there is nothing on the device to lose.

Two things the read did **not** resolve:

- **The exact value 225 is still INFERRED.** The mechanism is proven — an unscoped cursor plus a test-polluted log — but 225 exists in neither org's current `event_log`, so its precise origin cannot be reconstructed from available data.
- **A new question it raised (open question 11):** the E2E suites write to the production database with no cleanup. That is now confirmed as the root of *two* separate problems — the phantom spine events and the device's orphan batches. Fixing sync without fixing the test harness means the residue returns.

---

*Read-only investigation. No code, migration, or data was modified, staged, or committed. No backend test was run against `atlasdb`. The device's `laso.db` was never opened; its state was read through the running app's own open connection. The disposable PostgreSQL cluster used for §6 was destroyed.*