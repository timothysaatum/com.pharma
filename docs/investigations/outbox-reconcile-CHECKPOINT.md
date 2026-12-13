# CHECKPOINT — seq race + false "accepted", FIXED; round 3 in progress

**Machine is being switched off. Everything below is what to resume from.**

## State

| | |
|---|---|
| Branch | `fix/outbox-reconcile` |
| Base | `fix/customers-sync` @ `2623202` |
| HEAD | `a55a5d6` |
| Branch worktree | `/tmp/pharmacare-investigation/wt2` |
| Baseline worktree | `/tmp/pharmacare-investigation/wt-base` (detached `2623202`) |
| Pre-fix worktree | `/tmp/pharmacare-investigation/wt-prefix` (detached `e46fc95`, used to prove the tests fail without the fix) |
| Disposable PG | `rx_or` port 55436, socket `/tmp/pharmacare-investigation/pgsock`, data dir `/tmp/pharmacare-investigation/pgdata` |
| Pushed? | **No.** Never pushed. |
| Main tree | untouched at `2623202`; only `docs/investigations/` copies |
| `atlasdb` | never read, never written |
| Device DB | never read, never written |

**`/tmp` is ephemeral and has been wiped twice before. The git objects are in
the main repo's `.git`, so commits survive; scratch files under
`/tmp/pharmacare-investigation/outbox-reconcile/` do NOT.** Re-create the
cluster with the command in "Recreating the cluster" below if the machine
reboots.

## Commits this branch, oldest first

```
91a4f8a  feat(sync): server identity fingerprint and /sync/events/known
d20fc53  feat(ui): reconcile acknowledged-but-absent outbox events
a314aa1  test(sync): identity, reconciliation, re-send, xmin fixtures
6d371a8  test(sync): tsc typing fix
9e9b58d  docs: outbox reconciliation and server-identity report
13e5330  test(rootcause): five mechanism fixtures
fcb1264  fix(ui): one API base URL, visible Server: line
76041e2  test(ui): drop unused import (TS6133)
e46fc95  test(sync): commit-failure is never 'accepted'
7606de4  fix(sync): ONE seq counter + savepoint-scoped rollback   <-- root cause
1d4e212  test(sync): accepted-means-durable on every batch shape
57d91b9  docs: correct sections 1, 4, 12; record audits
8c634a5  fix(sync): permanent errors are terminal, not infinite retry
45d0641  feat(ui): read-only resend preflight on a device DB copy
a55a5d6  test(rootcause): fixture C expects the permanent verdict
```

## Root cause (both reproduced, both fixed, both proven by failing-on-pre-fix)

1. **Seq was allocated by the caller.** `EventRouter.process_batch` read the
   tail once (`router.py:104`) and advanced an in-memory counter from each
   device event's seq (`router.py:157-159`). A `sale_created` projector calls
   `StockEventEmitter.emit_in_transaction` (`projectors/sale.py:469`, `:608`),
   which appended to the same `event_log` after reading the tail again
   (`stock_emitter.py:118`). The counter never saw those seqs, so the next
   device event reused one → `uq_event_log_org_seq`. One batch was enough.
2. **`_append_one` rolled back the WHOLE transaction** on IntegrityError
   (`append_service.py:289` pre-fix), not the savepoint the router opened
   (`router.py:112`). It wiped every row appended earlier in the batch whose
   verdicts already said `accepted`, and released the transaction-scoped
   advisory lock. The endpoint then returned **200 with `accepted` for events
   that did not exist**.

Fix: one `_SeqAllocator` per `(session, org, transaction)` in
`append_service.py`, shared via `db.info`; `_append_one` allocates and
advances it; `current_tail_*` parameters removed everywhere. `_append_one`
no longer rolls back — it raises `DuplicateEventError` only for
`pk_event_log` and propagates `uq_event_log_org_seq` as the real fault.

## Test harness gotchas that cost real time — read before running anything

1. **`-q` suppresses the pytest summary line in pytest 9.0.3.** Without it you
   get `=== N passed in Xs ===`. Always run without `-q` when you need a raw
   summary. `rt-raw.sh` exists for this; `rt.sh` (with `-q`) does not.
2. **NEVER run two pytest processes against the same database.** Doing this
   produced 3 phantom failures in the 20-run loop before I noticed. One at a
   time, always.
3. **My first `rt-raw-base.sh` / `rt-raw-pre.sh` were broken.** The `WT`
   variable used `${WT:-...}` and a later `sed` silently failed to override
   it, so "baseline" and "pre-fix" runs actually executed the BRANCH tree.
   This made the pre-fix tests appear to pass and briefly produced a wrong
   conclusion. Verify `export WT=...` in any runner you create or edit.
4. **Long runs need splitting.** All 18 common integration files in one
   process exceed a 45-minute ceiling. They are split into three groups in
   `g1.txt` / `g2.txt` / `g3.txt`.
5. **The cluster dies.** Symptom: `ConnectionRefusedError`. Restart with the
   command below, then `DROP`/`CREATE` `rx_or`, `rx_base`, `rx_pre`.

## Recreating the cluster

```bash
export PATH=/usr/lib/postgresql/16/bin:$PATH
mkdir -p /tmp/pharmacare-investigation/pgsock
rm -f /tmp/pharmacare-investigation/pgsock/.s.PGSQL.55436*
pg_ctl -D /tmp/pharmacare-investigation/pgdata \
  -o "-p 55436 -k /tmp/pharmacare-investigation/pgsock -c listen_addresses=''" \
  -l /tmp/pharmacare-investigation/pg.log start
for db in rx_or rx_base rx_pre; do
  psql -h /tmp/pharmacare-investigation/pgsock -p 55436 -U postgres -d postgres -c "DROP DATABASE IF EXISTS $db;"
  psql -h /tmp/pharmacare-investigation/pgsock -p 55436 -U postgres -d postgres -c "CREATE DATABASE $db;"
done
```

Runners (recreate if `/tmp` was wiped):

- `rt.sh` — branch, `rx_or`, with `-q` (no raw summary)
- `rt-raw.sh` — branch, `rx_or`, NO `-q`, gives `=== N passed ===`
- `rt-raw-base.sh` — baseline worktree, `rx_base`
- `rt-raw-pre.sh` — pre-fix worktree, `rx_pre`
- `run20.sh` — the 20-run concurrency loop

## RAW TEST SUMMARIES (all re-measured this round, both trees)

| suite | baseline `2623202` | branch |
|---|---|---|
| integ g1 (8 files) | `52 passed, 1 warning in 1601.44s (0:26:41)` | `52 passed, 1 warning in 1530.92s (0:25:30)` |
| integ g2 (6 files) | `34 passed in 969.70s (0:16:09)` | `34 passed in 1162.97s (0:19:22)` |
| integ g3 (4 files) | `68 passed in 2218.08s (0:36:58)` | `68 passed in 2305.24s (0:38:25)` |
| `test_backfill_stock_events.py` | `5 failed, 1 passed in 212.18s (0:03:32)` | `5 failed, 1 passed in 205.85s (0:03:25)` |
| backend unit (minus offline_sale_sync) | `206 passed, 1 warning in 2271.79s (0:37:51)` | `206 passed, 1 warning in 1923.81s (0:32:03)` |
| UI vitest | `80 passed (80) / 587 passed (587)` | `87 passed (87) / 636 passed (636)` |
| tsc --noEmit | clean (0 bytes) | clean (0 bytes) |
| sync core (8 files, branch only) | — | `51 passed in 1366.82s (0:22:46)` |
| `test_overlapping_push_seq_race.py` | file absent | `8 passed in 352.99s (0:05:52)` |
| same file on PRE-FIX `e46fc95` | — | `6 failed, 2 passed in 235.48s (0:03:55)` |
| 20× concurrency loop | — | **20 pass / 0 fail** |

### Correction to my previous report

I previously reported g1 as "45/45". The raw line says **52 passed**. My
counting script only matched whole progress lines and undercounted. Raw
summaries above are authoritative.

`test_overlapping_push_seq_race.py` on PRE-FIX code: 6 failed, 2 passed.
The 2 that pass (`..._later_failure_does_not_discard_earlier_accepted_events`
and `..._allocator_does_not_survive_a_commit`) do so because they involve no
nested emit, so no IntegrityError is ever raised. That is correct and expected.

I also strengthened `test_one_batch_alone_can_assign_the_same_seq_twice` after
finding it passed on pre-fix for the WRONG reason: the whole batch was rolled
back, leaving 0–1 rows, so "no duplicate seqs" held trivially. It now asserts
the batch actually landed first. It fails on pre-fix, passes on branch.

## Work completed this round

1. Raw test evidence, both trees — done, table above.
2. Real concurrency test — done. `test_eight_parallel_pushes_from_separate_connections`:
   8 parallel pushes, separate connections, one org, heterogeneous batches
   (plain sale / loyalty / refill / one deliberately failing event). Asserts
   (a) accepted ⇒ durable, (b) seq contiguous from 1 with no duplicates,
   (c) hash_prev chains across every row including emitted ones,
   (d) no `accepted` for a rolled-back row, plus the failing event is refused
   and its neighbours survive. **20/20 runs passed.**
3. Permanent-error handling — done. `_is_permanent()` keys on SQLSTATE class 23.
   Unknown customer now returns `rejected_permanent` / `referential_violation`
   instead of `rejected_transient`. Device needed NO change (it already stores
   `rejected_permanent` as terminal, not in the unsent set, never marks the
   sale synced). Deliberately NOT written to `event_dead_letter` — that table
   holds dependency-deferred events; a rejected event was never deferred.
4. Read-only resend preflight — done. `ui.laso/src/lib/resendPreflight.ts` +
   `resendPreflightTypes.ts`, 13 tests. Refuses live DB paths, sets
   `PRAGMA query_only`, reports event_id/event_type/authored_at and every
   customer/prescription reference with exists / deleted-by-event, injected
   server lookups, one call per distinct id.
5. Report update — **NOT DONE.**

## NEXT STEPS, in order

1. **Re-run integ g3 on the final branch state.** It was interrupted by the
   user and `final_g3.txt` is incomplete. Baseline already has its raw line
   (`68 passed`). Branch needs it on `a55a5d6`.

   ```bash
   cd /tmp/pharmacare-investigation/wt2/backend.laso
   SKIP_ALEMBIC=1 bash /tmp/pharmacare-investigation/outbox-reconcile/rt-raw.sh \
     $(cat /tmp/pharmacare-investigation/outbox-reconcile/g3.txt)
   ```

2. **Backend unit on the final branch state** — the `206 passed` line above
   predates `8c634a5`, `45d0641`, `a55a5d6`. Re-run for an honest number.

3. **Update the investigation report** with:
   - the raw summary table above, with the 52-vs-45 correction
   - the 20/20 concurrency result
   - the permanent-error design (`_is_permanent`, SQLSTATE 23, why the device
     needed no change, why not `event_dead_letter`)
   - preflight usage and the commands to run on a copy of the device DB
   - re-confirm §1/§4/§12 corrections still stand
   - `test_overlapping_push_seq_race.py` is 8 tests now, 3 of them failing on
     pre-fix

4. Copy the report and this checkpoint to the main tree's
   `docs/investigations/`. Main tree must stay at `2623202` with no tracked
   edits.

5. Final report to Julien: what changed (file:line), raw summaries before and
   after, what is unverified, exact commands for his device DB copy.

## Still UNVERIFIED

- **Whether the 13 are recoverable** — needs the `event_id`s still on the
  device. Only the preflight run on his copy will say.
- **Which emit fired in the production batch** — loyalty (`sale.py:469`) or
  refill (`:608`). Both reproduced; the FK failures point at refill. INFERRED.
- **Why only seq 108 survived** — needs the production request log.
- **Whether the device was ever pointed at a wrong server** before §5's fix.
- The preflight module has **no integration test against a real SQLite file** —
  only fixtures with a fake db. Worth adding.
- `tests/unit/test_offline_sale_sync.py` still hangs, on both trees. Separate
  defect, out of scope.

## Out of scope, noted

- `tests/unit/test_offline_sale_sync.py` hang.
- `server_identity.py:107` commits a second time in the push path. Safe today
  (runs after the events commit), live bug if ever called mid-batch.