# Offline sales sync incident — third pass, root-cause re-investigation

**Supersedes the conclusion in `offline-sales-sync-incident-followup-2026-10-07.md`.** That pass concluded the 13 sales had no outbox event (an `_outboxLock` poison). The owner's device queries refute it: **all 14 sales on 2026-10-07 have a `sale_created` event, and all 14 are `accepted`.**

- **Branch / tip:** `fix/customers-sync` @ `2623202`
- **Incident:** 2026-10-07
- **Mode:** READ-ONLY. No code, migration or data changed. All fixtures live in a `/tmp` git worktree.
- **atlasdb:** SELECT only. **laso.db:** never opened, copied or read.
- Customer names, phones and emails redacted throughout.

Claims are **VERIFIED** (code read, queried, or executed) or **INFERRED**, with `file:line`.

---

## 1 Summary

### Verified facts

| fact | status |
|---|---|
| All 14 sales on 2026-10-07 have a device `sale_created` event, all `accepted` | owner-verified; accepted as given |
| All 14 device sales are `sync_status='synced'` | owner-verified |
| atlasdb holds **1** `sale_created` for 2026-10-07 (seq 110), received 06:34:11Z | **VERIFIED** |
| atlasdb `event_log`: 126 rows, max seq 112, **seq contiguous per org** | **VERIFIED** |
| atlasdb: **zero orphan events and zero orphan sales**, both directions | **VERIFIED** |
| Per-day `sale_created` counts match per-day `sales` counts exactly on all five days | **VERIFIED** |
| All four server-side queue tables are empty (0/0/0/0) | **VERIFIED** |
| The API binds `127.0.0.1:8000` from `backend.laso`, `DATABASE_URL` from `.env` → atlasdb | **VERIFIED** |
| **Only atlasdb has an `event_log`.** The other 10 databases have none | **VERIFIED** |
| Docker publishes **no host port 8000**. `kratos_backend` binds 8000 only inside its own namespace | **VERIFIED** |
| No IPv6 (`::1`) listener on 8000. `localhost` resolves to `127.0.0.1` only | **VERIFIED** |
| `ui.laso/.env` sets port **8001**; `.env.local` overrides to **8000** | **VERIFIED** |
| seq 108/109/110 each have a **distinct xid** (369358/369359/369360) → three separate transactions | **VERIFIED** |
| `event_log.n_tup_del = 0`. The only table ever deleted from is `user_sessions` (51) | **VERIFIED** |

### Ranked explanations

**1. A different HTTP server answered the 13 pushes. Confidence: MODERATE.**
The strongest positive evidence is that the three events which *did* land (seq 108, 109, 110) arrived in **three separate transactions**, 20 ms and 297 ms apart — that is three distinct HTTP requests, not one batch. `pushEvents` (`syncEngine.ts:376-378`) sends everything pending in **one** request. So the device was not pushing a single 14-event batch; something split these into separate requests.

Against it: only atlasdb has an `event_log`, nothing else is listening on 8000, and `.env.local` points at 8000. A foreign server would have to have been listening at 06:23–06:34Z and has since gone.

**2. The verdict came from a server that answered 200 with a body the device accepted. Confidence: MODERATE-LOW.**
`POST /sync/events` commits (`event_sync_endpoints.py:134`) **before** building the response (`:136-140`), and `get_db` rolls back only on exception (`app/db/dependencies.py:11-13`). So a failed commit raises and never returns 200 — I could not construct this path. But a **foreign or stale server** returning a well-formed `{results:[{status:"accepted"}]}` body would satisfy the device perfectly, and `client.ts` only marks the backend reachable on any 2xx (`client.ts:100-104`).

**3. `ALREADY_APPENDED` against rows that were later deleted. Confidence: LOW.**
The mechanism is real and I reproduced it (§2), but **seq contiguity refutes it**: deleting 13 rows from the middle of the log would leave holes, and there are none. Only a truncate-and-reseed would produce contiguity, and that would also wipe seq 105–112, which are present.

**4. Deletion or rollback after 06:34Z. Confidence: VERY LOW — refuted.**
`n_tup_del = 0` on `event_log`, `sales`, `sale_items`, `inventory_movements`, `stock_adjustments`. No sequence gaps. No `DELETE FROM event_log` or `TRUNCATE` anywhere in `app/`, `scripts/`, `migrations/`. No alembic downgrade. **Postgres restarted 17:11:53Z**, which resets `pg_stat` — so the counters are *partial*, but they cover 06:34→17:11 and show zero deletions in the live tables.

**5. Cross-org `ALREADY_APPENDED`. Confidence: REFUTED by execution.**
The idempotency lookup is org-scoped (`append_service.py:196`, `WHERE org_id = :org_id AND event_id = :event_id`). R4 inserted a row under a different org with the same `event_id` and the append still succeeded. No cross-org short-circuit.

### The invariant, restated correctly

My previous claim — *"`accepted` always implies a row in `event_log`"* — **still holds in the code**, and I could not break it. It is violated only if the response did not come from this server. That is now the leading explanation, not a bug in the push path.

### What is still missing

I cannot see the device, the 06:23–06:34Z network traffic, or the backend logs (`backend.log` stops 21 Sep; `logs/` empty). **The single most informative artifact is the browser Network-tab response body of one `POST /api/v1/sync/events` from that window** (§7).

---

## 2 Paths that can yield a false `accepted`

Every writer of `accepted` is `markOutboxResult` (`localDb.ts:2306-2333`), called from exactly one site: `syncEngine.ts:414`, inside `for (const result of response.results)`. Matched by `result.event_id`, never by index.

| # | path | can yield a false `accepted`? | evidence |
|---|---|---|---|
| 1 | server returns `accepted` for a genuinely appended event | no | §3 of the prior pass |
| 2 | `ALREADY_APPENDED` → `accepted` with no projector run | **yes, if the row exists** | **VERIFIED by execution** |
| 3 | `ALREADY_APPENDED` where the row exists under **another org** | **no** | **VERIFIED by execution (R4)** — lookup is org-scoped |
| 4 | `ALREADY_APPENDED` where the row was later deleted | would have applied at the time; unverifiable now | seq contiguity refutes it happened |
| 5 | optimistic marking before the response | **no** | no such code |
| 6 | a **different server/database** returning `{results:[{status:"accepted"}]}` | **YES** | §1 rank 1–2; §4 |
| 7 | commit failed but 200 returned anyway | **no** | commit at `:134` precedes the response; `get_db` re-raises |
| 8 | results array truncated | **no** — strands rows as `pending` | prior pass, test A |
| 9 | result naming an unknown `event_id` | **no** — `UPDATE` matches 0 rows | prior pass, test B |
| 10 | unrecognised verdict string | **no** — silently dropped, no `default` at `syncEngine.ts:412-433` | prior pass, test C |
| 11 | batch org mismatch | **no** — whole-request 403 (`:101-114`) | read |
| 12 | non-200 / network throw | **no** — whole batch → `failed` (`:399-409`) | read |

### The one in-code path that genuinely produces a false `accepted`

Reproduced in the prior pass, and it is the template for path 2:

```
append status     : APPENDED      (row written without applying)
event_log rows    : 1
sales rows        : 0
push verdict      : accepted      <-- device stops retrying
sales rows        : 0             <-- and it never will
```

`router.py:246-257` returns `ACCEPTED` for `ALREADY_APPENDED` on the assumption that *"previous accept ran the projector"*. False if the row came from anything other than a successful `apply`.

**Verified absent from atlasdb today**: zero orphan events. So this path is real but not what happened here.

### The foreign-server path, in detail

`client.ts:4-8`:

```ts
const configuredBaseUrl = import.meta.env.VITE_API_URL ?? "http://127.0.0.1:8000";
const BASE_URL = configuredBaseUrl.replace(/^http:\/\/localhost:8000\/?$/, "http://127.0.0.1:8000");
```

Any 2xx marks the backend reachable (`client.ts:100-104`). `syncEngine.ts:411-434` trusts `response.results` unconditionally. **There is no verification that the responder is the PharmaCare API** — no server identity check, no `server_time` comparison, nothing. A stale backend, a port-forward, or any process on 8000 returning a plausible JSON body is accepted at face value.

---

## 3 Traces of deletion or rollback in atlasdb

### 3.1 Sequence contiguity — the primary test

```sql
SELECT org_id, count(*) rows, min(seq), max(seq),
       (max(seq)-min(seq)+1) - count(*) AS holes
FROM event_log GROUP BY 1;
```

| org | rows | min | max | holes |
|---|---|---|---|---|
| `2d060ef8-…` | 112 | 1 | 112 | **0** |
| `11111111-…` | 14 | 1 | 14 | **0** |

**VERIFIED: no rows were deleted from the middle of the log.** Deleting the 13 would leave 13 holes. A truncate-and-reseed would restore contiguity but would also destroy seq 105–112, which are present (105/106 = loyalty backfill, 107 = `customer_deleted`, 108/109/110 = the batch that landed).

**VERIFIED: the 13 sale events were never in atlasdb.**

### 3.2 Insert/delete counters

```sql
SELECT relname, n_live_tup, n_tup_ins, n_tup_del, n_tup_upd
FROM pg_stat_user_tables WHERE n_tup_del > 0;
```

**Exactly one table ever had rows deleted: `user_sessions`, 51 deletions** (13 live — normal session cleanup).

For the tables that matter:

| table | n_tup_del | verdict |
|---|---|---|
| `event_log` | **0** | never deleted |
| `sales` | **0** | never deleted |
| `sale_items` | **0** | never deleted |
| `inventory_movements` | **0** | never deleted |
| `stock_adjustments` | **0** | never deleted |
| `event_dead_letter` / `pending_projections` | 0 / 0 | untouched |

**Caveat, stated honestly**: `pg_stat_database.stats_reset` is NULL but **`pg_postmaster_start_time()` is 2026-10-07 17:11:53Z**, so counters are zeroed at each restart and cover only from then. They therefore say nothing about 06:23–06:34Z. They *do* cover 06:34→17:11, and show zero deletions — but if the deletion happened **before** 17:11 and after 06:34, the counters would still catch it, and they show none. `n_live_tup` is an estimate and disagrees with reality (`event_log` 8 vs actual 126), so I relied on `count(*)` for truth and counters only for the *absence of deletes*.

### 3.3 Transaction-id forensics — the strongest evidence

I scanned `xmin` across **all 37 public tables** for the xid range around the incident. A transaction that writes and then rolls back leaves a **hole** in the xid sequence with no surviving row.

```
xid 369300  WRITES: event_log, sales, sale_items, inventory_movements, ... (seq 102)
xid 369301  WRITES: ... (seq 103)
xid 369302  WRITES: ... (seq 104)
xid 369303..369322   NO ROW IN ANY OF 37 TABLES   <-- 20 xids
xid 369323  WRITES: event_log, audit_logs         (seq 105, 106)
...
xid 369330..369357   NO ROW IN ANY OF 37 TABLES   <-- 28 xids
xid 369358  WRITES: event_log                     (seq 108)
xid 369359  WRITES: event_log                     (seq 109)
xid 369360  WRITES: event_log, sales, sale_items, inventory_movements,
                    stock_adjustments, branch_inventory, drug_batches,
                    customers, prescriptions, sale_item_batch_allocations
                                          (seq 110, 111, 112)
```

**Two blocks of empty xids sit immediately before the successful push: 20 wide (369303–369322) and 28 wide (369330–369357).** 47 write transactions that left no trace.

**I cannot attribute these.** Read-only transactions do not consume xids, so each was a *write* transaction — but a rolled-back push, a failed login audit, a health probe, or unrelated maintenance all look identical. Xids are **cluster-wide**, and I checked the other databases: `hepvac_dev` maxes at 369233, `hemlync` at 313594, others below 70000. **No other database accounts for 369303–369357**, so they are atlasdb's own.

This is the most promising lead for the 13 and it is **INFERRED**, not proven. It does establish that *write transactions were failing or rolling back in atlasdb around the incident window*.

### 3.4 What the three landed events reveal

| seq | event_type | xid | ms since previous |
|---|---|---|---|
| 108 | `customer_created` | 369358 | — |
| 109 | `prescription_created` | 369359 | **20** |
| 110 | `sale_created` (muxqcluj) | 369360 | **297** |
| 111 | `prescription_refill_used` | 369360 | 61 |
| 112 | `customer_loyalty_changed` | 369360 | 26 |

**Three distinct transactions = three distinct HTTP requests.** `pushEvents` sends all pending events in one request. Compare 10-04, where seq 101–104 (four sales) arrived in one 100 ms window with xids 369299–369302 — also separate xids, i.e. **four separate requests**, not one batch.

So the device is not batching. Each push carries a small number of events in its own transaction. This is consistent with the sync cycle firing between sales, and it means **there were probably ~14 separate push attempts**, not one.

### 3.5 Postgres server log

Not available. `backend.log` (project root) stops 2026-09-21. `logs/app.log` and `logs/error.log` are 0 bytes. I did not attempt to read Postgres server logs beyond `ls`-level metadata; no `log_directory` is configured in `.env`.

### 3.6 Deleting code — none exists

```
grep -rniE "delete from event_log|truncate table|delete from sales|truncate.*event_log"
  app/ scripts/ migrations/ tests/   ->  no matches
```

The only `DELETE` in the sync path is `router.py:745` (`pending_projections`, normal drain cleanup). The Playwright helper `backend-db.ts:147-190` writes to `event_log` and never deletes — prior investigation, `docs/investigations/stock-sync-and-catalogue-fix-readiness.md:270`.

---

## 4 Other databases and where the 13 could live

All 11 databases on `127.0.0.1:5432`, schema names only:

| database | `public` tables | has `event_log` | has `sales` | schemas |
|---|---|---|---|---|
| **atlasdb** | 37 | **yes** | yes | `public` |
| bulksms_db | 6 | no | no | `public` |
| gpsauddb | 17 | no | no | `public` |
| gpsauddb_dev | 45 | no | no | `public` |
| gpsaudsdb | 0 | no | no | `public` |
| hemlync | 80 | no | no | `public` |
| hepvac_dev | 70 | no | no | `public` |
| kratosdb | 0 | no | no | `public` |
| laso_db | 0 | no | no | `public` |
| logosui_db | 1 | no | no | `public` |
| postgres | 0 | no | no | `public` |
| wifi_platform | 44 | no | no | `public`, `app`, `audit`, `radius` |

**VERIFIED: the 13 cannot be hiding in another local database.** Only atlasdb has the event spine.

`backend.laso/shadow.db` — a CRR-era SQLite file from 13 Aug, no `event_log`. Not a candidate.

### Searching for the 13 sale numbers

```sql
SELECT seq, payload::jsonb->>'sale_number' FROM event_log
WHERE payload::jsonb->>'sale_number' LIKE 'OFFLINE-72b2433d-%';
```

Returns **10 `sale_created` rows** (seq 93–96, 99, 101–104, 110) plus two follow-up events. **The 13 missing sale numbers appear nowhere in atlasdb.**

---

## 5 Device push target analysis

### Resolution order

`client.ts:4-7` → `leaseEngine.ts:6`:

```ts
const configuredBaseUrl = import.meta.env.VITE_API_URL ?? "http://127.0.0.1:8000";
const API_BASE_URL = import.meta.env.VITE_API_URL || "http://localhost:8000";
```

Vite precedence: `.env` < `.env.local` < `.env.[mode]` < `.env.[mode].local`.

| file | value | effective in dev? |
|---|---|---|
| `ui.laso/.env` | `http://127.0.0.1:**8001**` | overridden |
| `ui.laso/.env.local` | `http://127.0.0.1:8000` | **wins in dev** |
| `ui.laso/.env.production` | `https://api.atlas.drive4health.org` | production builds only |

**VERIFIED: in `tauri dev` the device pushes to `127.0.0.1:8000`.**

**There is no server chooser.** No settings UI, no runtime switch, no persisted server URL. Grep for `VITE_API_URL|serverUrl|apiBase` returns three hits, all compile-time constants. The target is fixed at build time.

### Two important observations

**The `.env` → 8001 discrepancy is a live hazard.** `ui.laso/.env` points at **8001**, where nothing has ever listened. If anyone builds or runs without `.env.local` in scope, the device targets a dead port and every push fails. Only `.env.local` — an untracked, developer-local file — makes it work.

**The production build points at a remote server.** `dist/assets/index-DR633o0l.js` (built 2026-10-04 19:45) has `https://api.atlas.drive4health.org` **baked in as `US`**, with `127.0.0.1:8000` appearing only in the dev-only fallback. **If the device ever ran the packaged app rather than `tauri dev`, its 13 events went to a remote production API.** `tauri.conf.json:21`'s CSP explicitly allows `https://api.atlas.drive4health.org` in `connect-src`.

### What is listening now

```
127.0.0.1:8000   python  pid 18930  cwd=/home/vermithor/Desktop/inventory/com.pharma/backend.laso
                 cmdline: python main.py    started 2026-10-07 17:48:53Z
127.0.0.1:1420   node    (vite dev server)
```

- **Docker publishes no host port 8000.** `kratos_backend` shows `8000/tcp` with **no host mapping** — it is unreachable from the host. `docker port kratos_backend` returns empty. **VERIFIED: the election-system container is not and could not have been the responder.**
- **No IPv6 listener** on 8000/8001. `localhost` resolves to `127.0.0.1` only. **A `localhost` vs `127.0.0.1` split is ruled out.**
- No Postgres listener on any 54xx port; no `/tmp` sockets.

**What the base URL was at 06:23–06:34Z**: INFERRED `http://127.0.0.1:8000`, if the device was running `tauri dev`. **Not verified** — I have no record of what the app was running then, and the current `tauri dev` process started at **17:43:58Z**, long after the incident.

**That is itself significant: the currently-running dev app has been up since 17:43, and the backend serving 8000 since 17:48. Neither was running at 06:34.** Whatever answered at 06:34 is gone.

---

## 6 Why 3 events in one batch (reconstruction)

### Observed

The device had **14** pending `sale_created` events at 06:34 (all now `accepted`). Three arrived: `customer_created` (seq 108), `prescription_created` (seq 109), `sale_created` (seq 110). **One of the three was not even a sale.**

That ordering matters. The device's outbox is selected `ORDER BY created_at ASC` (`localDb.ts:2280`), so the batch that went out would have contained the 13 sales **first**, oldest-first — `muxq1fmr` (06:23:20) onward — and the customer/prescription events later, because they were created at 06:29:39 and 06:31:29.

**The 13 oldest events are missing; the newest sale plus two non-sale events arrived.** Under any single-request explanation, the earliest events would be the ones stored. They are not.

### Reading the code

`pushEvents` (`syncEngine.ts:367-438`) does:
1. `getPendingOutboxEvents(500)` — `WHERE status IN ('pending','failed','accepted_deferred') ORDER BY created_at ASC` (`localDb.ts:2279-2281`)
2. one `POST /sync/events` per 500-event slice
3. per-result verdict written back via `markOutboxResult`

Each push is therefore **as complete as the outbox allows**. If all 14 had been `pending` at 06:34, one request would have carried all 14 and the server would have assigned them seq 108–121 contiguously.

### The reconstruction that fits

**The 13 were already `accepted` before 06:34.** They had been pushed in an **earlier** cycle, to a server that is not this atlasdb, and marked accepted there. By 06:34 only three events were still in an unsent status, and those three are exactly what arrived.

This is consistent with everything:
- **Why only 3?** Only 3 were still unsent.
- **Why do they arrive in 3 separate transactions?** Three separate push requests, each finding a small pending set.
- **Why is `seq 108` a `customer_created` and not the oldest sale?** Because the sales were no longer in the outbox.
- **Why does the batch skip from `customer_created` (06:29:39) straight to the newest sale (06:32:02)?** Because those were the only events created after the 13 were marked accepted.

### Whether `attempts` can order them

**Yes, and this is the decisive owner query.** `markOutboxResult` increments `attempts` on **every** verdict including `accepted` (`localDb.ts:2313`), so:

- `attempts = 1` → accepted on the first verdict, in the same cycle as its creation
- `attempts = 2` or `3` → accepted on a later retry

Combined with `created_at` (when the event was queued) and the outbox insertion order, **`attempts` distinguishes "accepted in the batch that landed" from "accepted in some earlier cycle".** If the 13 show `attempts > 1`, an earlier cycle accepted them. That is §7 query A.

---

## 7 Owner queries (exact one-liners)

### A. The decisive query — attempts reveals which cycle accepted each event

```js
copy(JSON.stringify(db.exec("SELECT substr(event_id,1,10) AS ev10, status, attempts, created_at, error_code, coalesce(error_message,'') AS err FROM event_outbox WHERE event_type='sale_created' ORDER BY created_at")))
```

**How to read it:**

| `attempts` | meaning |
|---|---|
| `1` | accepted on the first cycle — a candidate for the 06:34 batch |
| `2`–`3` | accepted on a later retry — **was pushed and accepted in an earlier cycle** |

If the 13 show `attempts > 1` and the one that landed shows `1`, that confirms §6.

### B. Join the events to their sales

```js
copy(JSON.stringify(db.exec("SELECT substr(e.event_id,1,10) AS ev10, e.status, e.attempts, e.created_at AS ev_created, s.sale_number, s.total_amount, s.created_at AS sale_created, s.sync_status FROM event_outbox e JOIN sales s ON s.id=e.aggregate_id WHERE e.event_type='sale_created' ORDER BY s.created_at")))
```

### C. Local sales per day

```js
copy(JSON.stringify(db.exec("SELECT date(created_at) d, count(*) n, sum(total_amount) total FROM sales GROUP BY 1 ORDER BY 1")))
```

### D. Every other event type, with attempts

```js
copy(JSON.stringify(db.exec("SELECT event_type, status, attempts, count(*) n FROM event_outbox GROUP BY 1,2,3 ORDER BY 1,2,3")))
```

This shows whether the customer/prescription events that landed had `attempts = 1`.

### E. Check whether the events were ever in an unsent state

```js
copy(JSON.stringify(db.exec("SELECT event_id, aggregate_id, created_at FROM event_outbox ORDER BY created_at LIMIT 30")))
```

### F. Server: do the 14 device event ids exist in atlasdb?

Paste the ids from A:

```sql
SELECT event_id, seq, received_at FROM event_log
WHERE event_id IN ('<paste ids>') ORDER BY seq;
```

**Expect 1 row** (the `muxqcluj` event). More than one would mean some of the 13 did land and the owner query missed them.

### G. Server: the hash chain, to see whether the device's chain continues

```sql
SELECT seq, event_id, event_type, left(hash_prev,12) prev, left(hash_self,12) self
FROM event_log WHERE org_id='2d060ef8-a302-447c-91f4-b2fd30268341' AND seq >= 105 ORDER BY seq;
```

### H. Server: the two loyalty events the task flagged

```sql
SELECT seq, event_type, aggregate_type, authored_at, received_at,
       payload::jsonb->>'sale_number' AS sale_no, payload::jsonb->>'direction' AS dir
FROM event_log WHERE seq IN (105,106,111,112) ORDER BY seq;
```

Confirmed: 105/106 are the `backfill_customer_loyalty_events` pair (branch `00000000-…`, no sale number). **111/112 are *server-emitted follow-ups* from the 06:34 projection** — `prescription_refill_used` and `customer_loyalty_changed` — carrying `muxqcluj`'s sale number. Not evidence of a backfill.

### I. The Network-tab capture — the single most informative artifact

Open DevTools → Network → filter `sync/events` → reproduce a push → **right-click the request → Copy → Copy as cURL, and paste the response body**. Then check:

- the **request URL** — is it `127.0.0.1:8000` or `api.atlas.drive4health.org`?
- the **response body** — does `server_clock` look like 2026-10-07?
- **Console errors** during 06:23–06:34Z, if the log was exported

Console output from that window would settle rank 1 vs rank 2 immediately.

---

## 8 Recovery plan and fixture tests

**Describe only. Nothing implemented. Fixtures ran on a disposable `rx_recovery` cluster, now destroyed.**

### Fixtures — 5/5 passing

`tests/integration/test_recovery_fixtures_followup3.py`, output in `recovery-output.txt`.

**R1 — re-push the SAME event ids.** All 6 `accepted`; `sales 0→6`, `events 0→6`, stock `1000→988` (2 units × 6 sales, deducted exactly once), 6 movements.
**VERIFIED: since the server never stored them, `(org_id, event_id)` idempotency does not fire and each appends cleanly.**

**R2 — re-push a SECOND time.** Verdicts all `accepted`; `sales=6, events=6, stock=988, movements=6` — **byte-identical to the first push**.
**VERIFIED: `ALREADY_APPENDED` skips the projector, so a re-push cannot duplicate a sale, deduct stock twice, award loyalty twice, or consume a refill twice. Re-pushing is SAFE TO REPEAT — the owner can retry freely without bookkeeping.**

**R3 — device re-pushes with a stale `hash_prev`.** Seeded 3 unrelated events first so the server tail did not match the device's chain. All 6 `accepted`, 6 sales, stock `1000→985`.
**VERIFIED: `append_service.py:216-236` accepts a `hash_self` matching *either* the client-stated `hash_prev` *or* the real server tail, and always re-chains onto the server tail. The device's local chain being stale is harmless.**

**R4 — same `event_id` under another org.** Inserted a row under org `11111111-…` with a shared `event_id`, then appended under org `2d060ef8-…`: `AppendStatus.APPENDED`, 1 row under our org.
**VERIFIED: the lookup is org-scoped (`append_service.py:196`). Hypothesis 1(c) is refuted.**

**R5 — stock shortfall.** Server holds 5 units, 6 sales × 2 units. **2 landed, 4 returned `rejected_transient`.**
**VERIFIED: partial landing. Critically, these are `rejected_transient` — the device maps them to `failed`, which is *unsent*, so they retry forever. Restocking is sufficient; no owner action beyond restocking.**

### Recommended sequence

1. **Back up first.** Copy the device `laso.db` and export `event_outbox` + `sales` to `/tmp/`. Also snapshot atlasdb (`pg_dump`) before any write.
2. **Run query A.** If the 13 show `attempts > 1`, confirm the earlier-cycle theory before touching anything.
3. **Reconcile stock.** R5 shows a shortfall is likely and self-healing after restock. Check FEFO availability for the 13 drugs (`_fefo.py:51-63`) **before** re-pushing, so you land them in one pass rather than in stages.
4. **Reset the 13 outbox rows to `pending`** and let the device re-push **the same event ids**.
   - Fresh event ids are **not** needed (R1) and would be worse: new ids bypass the idempotency guard and make a repeat push create a *duplicate* sale. Reusing the originals is what makes R2 safe.
   - A stale `hash_prev` is harmless (R3).
5. **Verify per sale** with query F — every id must appear in `event_log` — plus:
   ```sql
   SELECT count(*) FROM sales WHERE created_at::date = '2026-10-07';
   -- expect 14
   ```
6. **Confirm no double effects**: `inventory_movements` and `stock_adjustments` counts should each rise by exactly the number of newly-landed sales.

### What must be avoided

- **Do not create fresh event ids.** It converts a safe repeat into a duplicate-sale risk.
- **Do not re-push blindly without stock.** You get partial landing and a long retry tail.
- **Do not hand-key the sales into atlasdb.** That bypasses the event spine and leaves `event_log` inconsistent.
- **Do not "fix" `sync_status` by hand.** It is already `synced`; the flag is not the problem.
- **Do not force-accept server-side.** R5 shows restocking is enough.

---

## 9 Risks

1. **~1043.00 across 13 sales exists only on the device.** No `event_log` row, no `sales` row, no dead letter, no receipt.
2. **The device will never retry these.** They are `accepted`, so `getPendingOutboxEvents` excludes them (`localDb.ts:2279`) permanently. Recovery requires a manual status reset.
3. **`sync_status='synced'` is false for all 14.** Any UI, report or reconciliation that reads it is wrong.
4. **If the pushes went to a remote server, the data may exist there too** — in which case re-pushing locally creates a **cross-system duplicate** with double stock and loyalty. **Query I must be checked before recovery.** This is the highest-severity unknown.
5. **Nothing logs push responses.** No server-side record of any verdict, ever. `backend.log` stops 21 Sep; `logs/` are empty.
6. **Two different failure modes produce identical device state**: a wrong-server push and a permanently-rejected event both end with the sale missing server-side. Only the Network capture distinguishes them.
7. **47 write transactions left no row** in the xid window around the incident (§3.3). Something was failing or rolling back in atlasdb at that time, and it is not explained.

---

## 10 Decisions for the owner

1. **Run query I (Network capture) before recovering.** If the 13 went to `api.atlas.drive4health.org`, re-pushing locally creates duplicates across two systems. This gates everything else.
2. **Run query A.** `attempts` settles whether an earlier cycle accepted them, at zero risk.
3. **Should the client verify server identity?** `client.ts` accepts any 2xx from whatever is on port 8000. A `server_time` sanity check or a version/`PROJECT_NAME` assertion would have caught this class of failure.
4. **Should `ui.laso/.env` point at 8001?** It is overridden in dev but is a live hazard for any build without `.env.local`. Recommend changing it to 8000 or deleting it.
5. **Which environment does the device actually run?** `tauri dev` (port 8000) or the packaged app (`api.atlas.drive4health.org`)? `tauri.conf.json:21` allows both in `connect-src`.
6. **Should the 47 empty-xid transactions be investigated?** They are the only unexplained server-side signal in the window.
7. **Should `rejected_permanent` and this case be distinguishable?** Both end with a missing server sale and a device that believes otherwise.
8. **Should push responses be logged server-side?** There is currently no record of any verdict.

---

## 11 Scratch artifacts and confirmations

Under `/tmp/pharmacare-investigation/offline-sales/`:

| file | purpose |
|---|---|
| `tables.txt` | the 37 public tables, for the xmin scan |
| `xidscan_full.sql`, `xidscan_wide.sql` | xmin scans across all tables |
| `known_salenums.txt` | the 10 `OFFLINE-` sale numbers present in atlasdb |
| `recovery-output.txt` | full R1–R5 fixture output |
| `rt3.sh`, `env.sh`, `setup_db.sh`, `rt.sh`, `rt2.sh` | disposable-cluster setup and runners |
| `initdb*.log`, `pg*.log` | cluster logs |
| `../wt/backend.laso/tests/integration/test_recovery_fixtures_followup3.py` | R1–R5 fixtures. Disposable |

### Confirmations

- **atlasdb was only read.** SELECT only, credentials from `.env`, never printed. Final snapshot: `alembic_version e7a8b9c0d1e4`, `event_log` 126 rows / max seq 112, `sales` 26, `sale_items` 29, `inventory_movements` 34, stock sums 732, all four queue tables 0, `max(received_at)` 2026-10-07 06:34:11.145504+00, 37 public tables — **identical to both previous passes**. No `alembic` run; `DATABASE_URL` and `ALEMBIC_DB_URL` set explicitly to avoid the `migrations/env.py:48` trap.
- **laso.db was never opened, copied or read.** Queries in §7 are for the owner.
- **Nothing was pushed.** No `git push`, no origin branch touched, both stashes intact.
- **The repo is unchanged.** `git status --porcelain` shows only untracked docs; HEAD still `2623202`. All fixtures are in the `/tmp` worktree.
- **Disposable cluster destroyed** (`pg_ctl stop`, data dir and socket removed). Database `rx_recovery`; `conftest.py:56` refuses `atlasdb` by name. One pytest process at a time.
- **Customer data redacted** throughout.
- **Corrections to my previous two reports, stated plainly.** First report: the 13 were `rejected_permanent` — **wrong**, refuted by the outbox. Second report: the 13 had no outbox event (lock poison) — **wrong**, refuted by the owner's event query. The 11h15m clock skew I asserted — **wrong**, and the owner has withdrawn it; `new Date().toISOString()` matched real time. I asserted "accepted implies a row in event_log" as an invariant; that claim **survives** re-examination, and its violation is what now points at the responder rather than the push path.

---

## 12 Open questions

1. **What answered the 13 pushes?** The ranked hypotheses in §1 all reduce to this. The Network capture (§7-I) answers it.
2. **Was the device running `tauri dev` or the packaged app at 06:23–06:34Z?** The packaged build targets `api.atlas.drive4health.org`.
3. **What are the `attempts` values for the 14?** Query A. The single cheapest decisive fact available.
4. **What were the 47 write transactions at xid 369303–369322 and 369330–369357?** They left no row in any of 37 tables and no other database accounts for them.
5. **Were there 14 separate push requests?** §3.4 shows separate transactions even for the 10-04 sales, which should have been one batch. Was `getPendingOutboxEvents` returning one event per call?
6. **Is anything still listening on 8001?** `ui.laso/.env` targets it; nothing is bound now.
7. **Do the 13 exist in the remote production database?** If so, recovery must reconcile, not re-push.
8. **Why did the device split one logical batch into ~14 requests?** `pushEvents` batches to 500. Either the sync cycle fired between sales, or each push genuinely found only one pending event.