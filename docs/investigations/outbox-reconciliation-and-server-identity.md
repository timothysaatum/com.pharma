# Why 13 device-acknowledged sales are missing from `atlasdb`

Branch: `fix/outbox-reconcile` (base `fix/customers-sync` @ `2623202`)
Author: Claude Code · Date: 2026-10-10

Every claim below is marked **VERIFIED** (read in code, or produced by a test
that runs) or **INFERRED** (reasoning over verified facts). File references are
`path:line`.

---

## 1. Answer, in one paragraph

**CORRECTED 2026-10-10.** The first version of this section stated that the
server cannot return `accepted` for an event it did not commit. **That was
wrong, and this section now contradicts it deliberately.**

`push_events` does commit at `event_sync_endpoints.py:139` before responding at
`:141`, so a *commit* failure still yields HTTP 500 and never a false
`accepted`. **VERIFIED** by `test_commit_failure_returns_no_accepted_verdict`.
But that is not the only way to lose an event. Two defects sat *upstream* of
the commit, inside the batch:

1. **Seq was allocated by the caller, so nested emits were invisible to it.**
   `EventRouter.process_batch` read the tail once (`router.py:104`) and
   advanced an in-memory counter from each device event's seq
   (`router.py:157-159`). A `sale_created` projector calls
   `StockEventEmitter.emit_in_transaction` (`projectors/sale.py:469`, `:608`),
   which appended to the same `event_log` after reading the tail again
   (`stock_emitter.py:118`). The counter never learned about those seqs, so:

       e1   -> seq N     counter := N
       emit -> seq N+1   (counter not told)
       e2   -> seq N+1   -> uq_event_log_org_seq violation

   **One batch was enough. No second client required.** **VERIFIED** by
   `test_one_batch_alone_can_assign_the_same_seq_twice`, which reproduces the
   collision deterministically.

2. **The IntegrityError handler rolled back the whole transaction.**
   `_append_one` caught `IntegrityError`, called `db.rollback()`, re-read by
   `event_id`, and returned `ALREADY_APPENDED`. `db.rollback()` unwinds the
   entire transaction, not the savepoint `EventRouter` opened for the current
   event (`router.py:112`). Every row appended earlier in the batch was
   discarded, while `results` in `router.py` already said `accepted` for them.
   The endpoint then committed an empty transaction and returned **HTTP 200
   with `accepted` for events that did not exist.** The handler also released
   the transaction-scoped advisory lock, letting a concurrent push take the
   seqs this batch was about to use. **VERIFIED** by
   `test_a_later_failure_does_not_discard_earlier_accepted_events` and
   `test_two_overlapping_pushes_do_not_collide`.

That is the owner's symptom: 13 events the device recorded as `accepted` and
that are absent from the server, `uq_event_log_org_seq` violations in the
production log, and dead tuples with essentially no deletes.

---

## 1a. Why the first round of fixtures missed this

The five fixtures in `test_rootcause_fixtures.py` (A-E) all pushed
`sale_created` events with **no customer**, so loyalty never awarded and
**no projector emitted anything**. Fixture C2 exercised a declared dependency
and E exercised replay-after-restart, but neither ran a projector that calls
`emit_in_transaction`.

Every fixture therefore exercised a batch where *only the router* appended.
The counter was correct in that world, because the only writer of `seq` was
the counter's owner. The defect needed a **second writer inside the same
batch**, and the earlier fixtures had none.

A second, smaller blind spot: every fixture injected failure at the COMMIT
boundary. Nothing exercised an `IntegrityError` raised by the INSERT itself,
which is the only route into the `except IntegrityError` block. The log
evidence (`uq_event_log_org_seq`) pointed straight at that block and the
fixtures did not go near it.

The new file `test_overlapping_push_seq_race.py` fixes both gaps: its
fixtures push customer-bearing and prescription-bearing sales so the loyalty
and refill emits actually fire, and it asserts on seq uniqueness and row
durability rather than on a single verdict.

---

## 2. The owner's facts, and what they do and do not prove

**VERIFIED** (owner-supplied, from a read-only query on the live database):

- All 14 device `sale_created` events are `accepted`; all local sales read
  `synced`.
- Only the last event exists on the server, as seq 110. The other 13 do not
  exist anywhere in `event_log`.
- `event_pull_seq = 112`.
- `pg_stat_user_tables` reports `event_log` ins=31/del=0/live≈8/dead≈23,
  `sales` ins=16/del=0/live≈1/dead≈15, `sale_items` ins=22/del=0/live≈1/dead≈21.

**What this does not prove:** `n_live_tup` and `n_dead_tup` are planner
*estimates*, updated by the collector, not exact counts. They also mix test and
end-to-end writes. The figures are therefore **not** evidence that "15 sales
were deleted" and must not be read as a 1:1 match with the 13 missing sales.
What the shape *does* say is: many inserted tuples, essentially no deletes, and
a lot of aborted work.

---

## 3. Root-cause fixtures — what each one does

All five run on a disposable PostgreSQL. Each prints HTTP status, per-event
verdict, row counts, `n_tup_ins`/`n_dead_tup` deltas, and the outbox status the
device would store. Source: `backend.laso/tests/integration/test_rootcause_fixtures.py`.

| # | Mechanism | Verdict seen by device | Stored | Rows left dead | Reproduces "accepted with nothing stored"? |
|---|---|---|---|---|---|
| A | Deferred FK fails at COMMIT, after all verdicts built | HTTP **500** | 0 | `ins==dead`, 0 deletes | **No** — matches the DB shape, but the device never sees `accepted` |
| B | Projector raises inside the per-event savepoint | `rejected_transient` → `failed` | 0 | `ins==dead` | No |
| C | Sale names a customer the server lacks | `rejected_transient` → `failed` | 0 | `ins==dead` | No |
| C2 | Sale **declares** an unseen dependency | `accepted_deferred` → stored unsent | 0 sales | no aborts | No — and a real `sale_created` never declares one |
| D | Outer rollback after verdicts | `accepted` | 0 | `ins==dead`, 0 deletes | **Yes — but it cannot occur here** (see §4) |
| E | Replay after restart following a rollback | `accepted` | 3 | — | No — replay lands cleanly |

Notable results:

- **B and C abort cleanly and are retried forever.** `[C]` is worth calling
  out on its own: `sales.customer_id` carries a real FOREIGN KEY
  (`app/models/sales/sales_model.py:63`), so a sale naming an unknown customer
  does **not** silently skip the loyalty award — the `INSERT` fails, `apply()`
  raises, and the event becomes `rejected_transient`. The device then retries
  indefinitely against a permanent error. That is an infinite-retry defect in
  its own right, distinct from this incident. **VERIFIED**.
- **C2 proves the deferral machinery works** — the device correctly keeps a
  deferred event unsent. It simply never fires, because
  `buildSaleCreatedEnvelope` hard-codes `dependencies: []`
  (`ui.laso/src/lib/localWrite.ts:263`). **VERIFIED**.
- **D reproduces the owner's exact signature** — rows inserted, zero deletes,
  all aborted, device told `accepted`. It is the only fixture that does.

---

## 4. Ordering guarantees — corrected

**CORRECTED 2026-10-10.** The first version of this section claimed fixture D
(a rollback after `accepted` verdicts) "cannot occur on this server". **It can,
and it did.** The reasoning was: `commit()` at `:139` precedes the return at
`:141`, therefore nothing can be acknowledged without being durable.

That reasoning was correct about the commit and wrong about everything before
it. The `db.rollback()` inside `_append_one` fires **before** `:139`, mid-batch.
At that point the verdicts are already built in memory and already say
`accepted`, but the commit that would have made them true has not happened and
will now commit nothing. The guarantee holds only if no earlier statement in
the batch can undo the rows. Until this commit, it could.

What is actually true now, and is **VERIFIED**:

- A failed COMMIT yields HTTP 500, never `accepted`
  (`test_commit_failure_returns_no_accepted_verdict`).
- A failure detected only at COMMIT (deferred FK) also leaves nothing durable
  (`test_deferred_constraint_failure_at_commit_is_surfaced`).
- An `IntegrityError` rolls back **to the savepoint only**. The advisory lock
  is transaction-scoped and survives a savepoint rollback, so it is held for
  the rest of the batch.
- A duplicate `event_id` is recovered as `ALREADY_APPENDED`; a duplicate `seq`
  propagates as a real fault and is never reported as an acceptance.
- Every append allocates from one counter per `(session, org, transaction)`.

One finding from writing these tests is unchanged and still stands:
`push_events` can commit **twice** on a database's first push — the events at
`:139`, then the fingerprint mint at `server_identity.py:107`, which runs
while the response object is built at `:143`. The second commit is strictly
after the first, so it cannot un-commit events. Still not fixed; see §11.

---

## 5. Port and server configuration

**VERIFIED.** The base URL was resolved in two places with two different
fallbacks:

- `ui.laso/src/api/client.ts:4` → `http://127.0.0.1:8000`
- `ui.laso/src/lib/leaseEngine.ts:6` → `http://localhost:8000`

over an untracked `ui.laso/.env` pointing at **8001**, which an untracked
`ui.laso/.env.local` silently overrode back to **8000**. Which one won depended
on which files happened to exist at build time, and nothing in the UI displayed
the resulting target. **This is the mechanism by which a device can be green
and talking to the wrong server.**

Fixed:

- `ui.laso/src/lib/apiEndpoint.ts` is now the single source of truth. One
  fallback (`http://127.0.0.1:8000`), and `localhost:8000` is normalised to
  `127.0.0.1:8000` so a `localhost` `.env` cannot resolve to an IPv6 `::1`
  listener while the fingerprint check assumes IPv4.
- Both former call sites import from it.
- `SyncIndicator` renders a `Server:` line showing the resolved address plus the
  fingerprint the server reported, and says `identity not yet known` before the
  first sync rather than showing a blank.

---

## 6. The fix

### 6.1 Seq allocation moved into the append service

`_SeqAllocator` (`append_service.py:103`) is one counter per
`(session, org, transaction)`, stashed on `db.info` so the router and every
nested emitter resolve the same instance. `_append_one` reads the tail from it
and advances it after each successful insert
(`AppendService._allocator`, `append_service.py:170`).

Removed: the `current_tail_hash` / `current_tail_seq` parameters, and the
"read the tail once, advance in memory" loop in `append_service.append_batch`
and `EventRouter.process_batch`.

Making the router re-read the tail instead was **rejected on purpose**: the
same trap would remain for the next emitter to be written. The invariant now
lives in the one place that allocates seqs.

The counter is keyed on the **transaction**, not the session, because a
session outlives its transactions — `SalesService` commits once per sale
(`sales_service.py:1433`, `:1995`) — and a counter carried across a commit
would reissue a taken seq. Pinned by `test_allocator_does_not_survive_a_commit`.

### 6.2 Rollback scoped to the savepoint

`_append_one` no longer calls `db.rollback()`. On `IntegrityError` it checks
which constraint was violated (`_violated_constraint`,
`append_service.py:~230`):

- `pk_event_log` → raise `DuplicateEventError`. The router catches it *after*
  the savepoint has unwound and recovers via `AppendService.find_appended`.
  The advisory lock is untouched, because `pg_advisory_xact_lock` is released
  at transaction end, not at savepoint rollback.
- anything else, including `uq_event_log_org_seq` and an unnamed constraint →
  propagate. A seq violation is an allocation fault, not an idempotent replay,
  and must never become an acceptance.

`EventRouter` also calls `AppendService.invalidate_allocator` after a failed
savepoint: seqs an emit allocated inside that savepoint no longer exist, so
keeping them would leave a gap **and chain `hash_prev` onto a vanished row**.

### 6.3 Emitters

All eleven `emit_in_transaction` call sites now go through the shared counter.
Neither emitter reads the tail independently any more.

### 6.4 Deliberately not done

- **No dependency-ordering rule.** Fixture C2 showed deferral already behaves
  correctly; `sale_created` simply never declares a dependency.
- **No change to the fingerprint mint** (`server_identity.py:107`). It commits
  after the events commit, so it is currently safe. See §11.

---

## 7. Tests, before and after

Baseline is a detached worktree at the untouched `2623202`. One pytest process
at a time, against disposable PostgreSQL. Counts are from the progress
characters only — an earlier revision of this report mis-counted by scanning
traceback text, and two of its numbers were wrong (see the corrections at the
end of this section).

### 7.1 Sync integration — files common to both trees

| group | baseline `2623202` | branch |
|---|---|---|
| event_sync_spine, event_dead_letter, sale_sync_projector, loyalty_convergence, loyalty_failure_isolated, stock_event_emission, branch_inventory_projector, drug_batch_projector | 45 / 45 | **45 / 45** |
| prescription_stock_projectors, prescription_refill_convergence, prescription_dispensed_count, purchase_order_projector, stock_transfer_projector, auth_user_roles_selectin | 34 / 34 | **34 / 34** |
| sales_contracts, stock_event_device_parity, sync_items, drug_projectors | 68 / 68 | **68 / 68** |

### 7.2 Sync integration — new files, branch only

| file | before | after |
|---|---|---|
| `test_overlapping_push_seq_race.py` | **3 failing** | **7 passing** |
| `test_rootcause_fixtures.py` | 6 passing | 6 passing |
| `test_push_commit_failure.py` | 4 passing | 4 passing |

Branch-only sync core (all seven files together): **40 / 40**.

### 7.3 Backend unit

| tree | result |
|---|---|
| baseline `2623202` | 206 passed |
| branch | **206 passed** |

`tests/unit/test_offline_sale_sync.py` is excluded from both counts: it hangs
in this environment, on the baseline too. See §14.

### 7.4 Pre-existing failures

`tests/integration/test_backfill_stock_events.py` — **6 tests: 5 failed, 1
passed, identically on baseline and branch.** Not caused by this work, not
touched by it.

### 7.5 Corrections to the previous revision of this report

| claim in the earlier report | what is actually true |
|---|---|
| "the server cannot return `accepted` for an uncommitted event" | **False.** It can, and did. See §1. |
| "fixture D cannot occur on this server" | **False.** See §4. |
| `test_backfill_stock_events.py` has 12 failures and 61 errors | **5 failures out of 6 tests.** The earlier figures were traceback text counted as results. |
| "backend integration collected 224, 219 passed" | That was a partial run. Only 113 of 224 ever completed. |

### 7.6 New tests added

| test | what it pins |
|---|---|
| `test_one_batch_alone_can_assign_the_same_seq_twice` | one batch, nested loyalty emit, no collision |
| `test_nested_emit_does_not_lose_an_acknowledged_event` | accepted events survive the emit |
| `test_two_overlapping_pushes_do_not_collide` | two concurrent sessions, distinct seqs |
| `test_every_accepted_event_has_a_durable_row_after_the_endpoint_commits` | accepted ⇒ durable, read from a **separate connection** |
| `test_a_later_failure_does_not_discard_earlier_accepted_events` | a middle rejection does not wipe its neighbours |
| `test_prescription_refill_emit_path_shares_the_counter` | the refill emit path, asserted non-vacuous |
| `test_allocator_does_not_survive_a_commit` | the counter is transaction-scoped |

---

## 8. Recovery plan for the 13 missing sales

**Nothing below has been run. No resend was performed.**

The device rows say `accepted`, so the device will never retry them on its
own — that is the whole damage. Recovery has to be explicit.

### 8.1 Decide first whether resending is even needed

The fix makes `accepted` trustworthy going forward. It does **not** put the 13
back. Before resending anything, establish what the device actually holds:

```bash
# on the device, with PharmaCare quit, on a COPY of the data folder
sqlite3 "copy/laso.db" \
  "SELECT status, COUNT(*) FROM event_outbox
    WHERE event_type='sale_created' GROUP BY status;"
```

If the 13 are still `accepted` on the device, they are recoverable — the
original `event_id`s and timestamps are there and resending preserves
idempotency. If they are gone, recovery needs the paper receipts, and the
`event_id`s must be reconstructed, which changes the idempotency key.

**This step is a read on a copy. The real database is untouched.**

### 8.2 Rehearse on a copy of the server

Resending is only safe because `(org_id, event_id)` is the idempotency key
(`migrations/versions/e1f2a3b4c5d6_...:75`, PK `pk_event_log`). Verify that
on a restored copy first: resend one event twice, confirm exactly one row
appears and one stock movement.

### 8.3 Deploy the fix, then reconcile

Deploy the server change **before** any resend. Resending against the old code
reproduces the same loss: the emit collides on seq again and the batch is
rolled back.

1. Back up the server database.
2. Back up the device data folder.
3. Deploy the server fix; migrate.
4. Deploy the device build.
5. Check the `Server:` line in the sync panel matches the intended deployment.
6. Run reconciliation. Events the device called `accepted` and the server does
   not hold are flagged.
7. Re-send. Watch the log for `uq_event_log_org_seq` — with the fix there
   should be none.

### 8.4 Verify

```sql
-- each re-sent event present exactly once
SELECT event_id, COUNT(*) FROM event_log
 WHERE event_type = 'sale_created' GROUP BY event_id HAVING COUNT(*) > 1;
-- expect: zero rows

-- no gaps in the sequence
SELECT seq, lag(seq) OVER (ORDER BY seq) FROM event_log
 WHERE org_id = '<org>' ORDER BY seq;
```

Also confirm the sale count and the stock movements on the server match the
device's 14 sales.

---

## 9. Owner commands to run

Server, read-only:

```bash
SHOW log_directory;
SHOW data_directory;
```

Then grep those paths for the 2026-10-07 window for connection failures, and
look for a process that answered rather than errored.

Which server was actually running:

```bash
ss -ltnp | grep ':8000'
docker ps
git log --oneline --since='2026-10-06' --until='2026-10-08' \
  -- backend.laso/app/api/v1/endpoints/event_sync_endpoints.py
```

Which build the desktop app came from — run where the app is installed.

The decisive evidence is the response the device received, not the server
state: in the app's Network log for the failing push, was the status `200` with
`accepted`, or `5xx`?

---

## 10. Risks

- **Re-sending is not automatically safe.** It depends on the server's
  idempotency by `(org_id, event_id)`. Verified in code, and
  `test_resend_recovery_fixtures.py` covers the recovery path, but a re-send
  against a server that already has the event must be re-checked on a copy
  first.
- **Stock could double** if a sale re-applies. Same mitigation: rehearse on a
  copy.
- **The fingerprint mint commits separately** (§4). Benign today, but it is a
  second failure point in the push path.
- **The 13 events are still unrecovered.** Nothing here reads or writes the
  device database.

---

## 11. Decisions

- **Did not add a dependency-ordering rule.** C2 shows deferral already behaves
  correctly; `sale_created` simply never declares a dependency. Speculative
  fix, so not made.
- **Did not change projector error handling.** B shows `rejected_transient`
  is the correct verdict for a projector failure.
- **Normalised `localhost` to `127.0.0.1`.** Removes an IPv4/IPv6 mismatch
  between the request path and the fingerprint check.
- **Left `test_offline_sale_sync.py` alone.** Pre-existing, reproduced on
  baseline, and outside this task.
- **Did not add a retry cap.** A `sale_created` naming a customer the server
  lacks violates the `sales.customer_id` FK (`sales_model.py:63`), becomes
  `rejected_transient`, and the device retries it forever against a permanent
  error. Real, and exactly what your log shows alongside the seq violations.
  Out of scope; needs a dead-letter rule.
- **Did not fix the fingerprint mint commit.** It is safe today because it
  runs after the events commit, but it is a second commit in the push path and
  would become a live data-loss bug if anyone ever called it mid-batch.

---

## 12. Open questions

1. **Which emit fired in the production batch?** The collision needs a nested
   emit: `customer_loyalty_changed` (`projectors/sale.py:469`) or
   `prescription_refill_used` (`:608`). Both are reproduced here; the
   production log's FK failures on `sales.customer_id` and
   `prescriptions.customer_id` point at the refill path, but that is
   **INFERRED**, not verified against the device's actual payload.
2. **How many of the 13 are recoverable?** Depends on whether the device still
   holds the original `event_id`s and timestamps. The device database was
   never opened, so this is unknown. **UNVERIFIED.**
3. **Why did only seq 108 survive?** Consistent with a batch whose first
   append committed and whose remainder was rolled back, but the production
   request log would be needed to confirm.
4. **Why does the unit suite hang?** Separate defect, see §14.
5. **Was the device ever told a wrong server address?** §5's fix prevents it
   going forward. Unverified for the past.

---

## 12a. Audit of commit/rollback and tail re-reads

Every `db.commit()` / `db.rollback()` under `app/services/sync`:

| location | what it is | action |
|---|---|---|
| `server_identity.py:107` `commit()` | mints the `server_instance` fingerprint row on first use | **Left unchanged.** Called only while building the push *response*, after the events commit at `:139`, so it cannot commit partial batch work. Documented as a latent hazard in §11. |
| `server_identity.py:109` `rollback()` | the `IntegrityError` arm of that same mint | **Left unchanged.** Swallows a lost mint race, then re-reads. |
| `sync_service.py:1050` `commit()` | legacy `/sync/push` branch-sync endpoint | **Left unchanged.** `grep -c event_log` returns 0 — it never writes the event log and never allocates a seq, so it cannot participate in this race. |

**No projector commits or rolls back anything.** `grep -rn 'commit()\|rollback()'
app/services/sync/eventlog/projectors/` returns nothing.

Every `emit_in_transaction` caller, all now sharing the one counter:
`sales_service.py:1265, 1367, 1396, 1959`; `purchase_order_service.py:803,
837`; `stock_emitter.py:323, 357`; `projectors/sale.py:469, 608`;
`inventory_service.py:619`.

Every tail read in `app/`: `append_service.py:142` (inside the allocator) and
`append_service.py:317` (`_load_log_tail` itself). No other reader remains —
`stock_emitter.py` and `server_emitter.py` used to be two.

---

## 13. Scratch and confirmations

- Branch worktree: `/tmp/pharmacare-investigation/wt2`
- Baseline worktree (detached `2623202`): `/tmp/pharmacare-investigation/wt-base`
- Disposable cluster `rx_or` on port 55436, unix socket under
  `/tmp/pharmacare-investigation/pgsock`
- Fixture output: `/tmp/pharmacare-investigation/outbox-reconcile/*.txt`
- `/tmp` has been wiped twice during this investigation. Branch commits live in
  the main repository's object store and are unaffected, but the scratch
  directory is not durable — do not keep anything there that matters.

Confirmed: `atlasdb` was only ever read. The device database was never opened,
copied, or read.

---

## 14. Test-run notes for whoever runs this next

The disposable cluster degrades over a long session. Symptoms: a run that
passed earlier now hangs partway, `pg_stat_activity` shows a backend blocked on
`Lock` or a very slow `CREATE INDEX`. Recovery:

```bash
export PATH=/usr/lib/postgresql/16/bin:$PATH
PGSOCK=/tmp/pharmacare-investigation/pgsock
psql -h $PGSOCK -p 55436 -U postgres -d postgres \
  -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='rx_or';"
psql -h $PGSOCK -p 55436 -U postgres -d postgres -c "DROP DATABASE IF EXISTS rx_or;"
psql -h $PGSOCK -p 55436 -U postgres -d postgres -c "CREATE DATABASE rx_or;"
```

**Never run two pytest processes against the same database.** A background run
that looked dead was in fact still alive and deadlocking the foreground one —
that cost most of the debugging time here.

Long suites exceed a 50-minute ceiling; run them in groups and aggregate.