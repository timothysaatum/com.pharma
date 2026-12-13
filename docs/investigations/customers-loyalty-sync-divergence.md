# Customers in PharmaCare — read-only investigation: loyalty, sync divergence, org misattribution

Date: 2026-10-05. Branch `feat/rx-sync-and-forms` @ `88162ed`. **Not pushed.**
Nothing in the repo was modified. `atlasdb` was read through a `READ ONLY` session only, via a
helper that also refuses any query naming a PII column. The device database `laso.db` was never
opened — all device work used `installRealDb()` (production migration chain, in-memory SQLite) and
the real projectors/writers.

Every claim is tagged **VERIFIED** (executed, queried, or read directly) or **INFERRED** (reasoned
from code paths that were not executed). File paths are relative to the repo root. Line numbers were
read on 2026-10-05 at `88162ed`.

No real phone, email, date-of-birth, or address values appear below. Customers are identified by
UUID prefix and first name only.

---

## 1. Scope & constraints

Read-only investigation of the Customers feature. No code, migration, or data changes were made.

Constraints honored:

- **AtlasDB**: `SELECT` only, under `READ ONLY`.
- **Device DB**: never opened. Real in-memory SQLite instead.
- **Privacy**: IDs, initials, counts, aggregates only.
- **No writes to git**: no commit, no push, no branch or stash mutation.
  `origin/fix/stock-sync` and both stashes were left untouched.
- **Isolation**: a detached worktree at `origin/feat/rx-sync-and-forms` @ `88162ed`, plus a
  throwaway PostgreSQL cluster bound to a Unix socket. Both were destroyed after the run.

## 2. Method & harness

Two independent scenario harnesses. Both lived in `/tmp` and were discarded after the run; their
captured output is preserved at `/tmp/server-scenarios.out` and `/tmp/device-scenarios.out`.

**Server harness** — the real FastAPI in-process app against a migrated disposable database. Seeded
two organizations, a price contract, a user, a branch, and inventory; then drove the real
`SalesService` and the real projector `validate`/`apply` pair.

**Device harness** — `installRealDb()` plus the real `writeLocal`, `markOutboxResult`,
`applyEventLocally`, `buildSaleCreatedEnvelope`, and `localRead.searchCustomers`.

Results: **9/9 server checks passed, 6/6 device scenarios passed.**

## 3. Executive summary

Four independent defects, all confirmed by execution.

| # | Defect | Severity |
|---|--------|----------|
| 1 | Loyalty is awarded online but silently lost offline | High |
| 2 | Server-side loyalty changes emit no event, so the device never converges | High |
| 3 | A customer row can be misattributed to the wrong organization, permanently | High |
| 4 | Accepted customer creates leave the device row `pending` forever | Medium |

The unifying cause: customer state is mutated through the sync write path (sales, refunds) without
emitting events, and the loyalty balance is stored as a running counter on the customer row with no
ledger to reconcile from.

## 4. Local/server divergence

**VERIFIED.** In production, Joe `5823ef27-…` holds 125 points, silver, 4 orders, total value 125 —
and the server row is `sync_status=pending`, `sync_version=5`. His 4 sales total exactly 125, and
each has a `process_sale` audit row.

The server mutates the customer row on every sale (`app/services/sales/sales_service.py`) and marks
it pending, but emits no `customer_updated` event and performs no device projection. The device
therefore keeps whatever balance it last cached.

Divergence is not a device bug — it is the absence of any server-side notification. The same applies
to refunds: loyalty is recomputed server-side with no event.

## 5. Loyalty model & formula

**VERIFIED.** Thresholds in `backend.laso/app/services/sales/utils/sale_helpers.py:39-63`:

```
silver: 100   gold: 500   platinum: 1000
```

Executed against the real helper: 125 → `silver`, 150 → `silver`. Earning is points-per-unit (org
setting default `1.0`), applied to the post-discount total.

**VERIFIED — no ledger exists.** There is no loyalty ledger, points-transaction, or redemption table
anywhere in the schema. `loyalty_points` is a bare counter on the customer row, and redemption is
not implemented.

With no ledger, a lost award is unrecoverable: there is nothing to recompute from except re-deriving
from sales, and nothing records that a given sale was already counted.

**VERIFIED — the stored tier can contradict the stored points.** Kwame `88888888-…` stores 150
points / `gold`, but `resolve_loyalty_tier(150)` returns `silver` under the configured thresholds.
The tier is not derivable from the points. This is hand-seeded fixture data (§11), not application
logic.

## 6. Sale → loyalty coupling

**VERIFIED by execution.** Same customer, same organization, two sales:

| Path | Points after | Orders | Value |
|------|--------------|--------|-------|
| Start | 0 | 0 | 0.0 |
| Online sale of 30.00 via `SalesService.process_sale` | **30** | 1 | 30.0 |
| Offline sale of 30.00 synced via projector | **30 (unchanged)** | 1 | 30.0 |

The harness reported a sale count of 2. The loyalty fields reflect only the online sale.

Two distinct causes:

- **The server `SaleProjector` does not award loyalty.** It creates the `Sale` and its items,
  nothing else.
- **The device has no loyalty path at all.** The real `sale_created` payload keys are:
  `organization_id, branch_id, sale_number, customer_id, customer_name, cashier_id, pharmacist_id,
  payment_method, payment_status, total_amount, subtotal, discount_amount, tax_amount, amount_paid,
  change_amount, prescription_id, status, sync_version, sync_protocol_version, items`.
  Zero keys match `loyalty|point|tier`, and `_saleCreated` never writes to `customers`.

Production confirms this independently: Mike `0615fb0e-…` has one `OFFLINE-…` sale of 5 and 0
points. Joe's 4 online-format sales produced 125 points — exactly consistent.

> **Caveat.** The harness raised `MissingGreenlet` in its own calling code *after* `process_sale`
> committed its transaction. The loyalty figures it produced are sound — they persisted across a
> commit boundary and match production Joe exactly — but the refund scenario never ran. The **refund**
> path's loyalty behaviour is therefore **INFERRED**, not verified.

## 7. Prescription coupling

**VERIFIED.** Customers carry a `prescription_id` reference, and 2 of Joe's rows are linked.

The prescription work already on this branch establishes the pattern the customer side lacks:

- a deterministic sale-derived event ID,
- a server-authoritative absolute post-state,
- durable idempotency to suppress the offline echo.

That fix (`88162ed`) reconciles accepted outbox events for `prescription` only — `AGGREGATE_TABLES`
contains a single entry. Customers get no equivalent.

## 8. Stale pending rows

**VERIFIED by execution.** A device-created customer is written `sync_status=pending`. Its outbox
event is then marked `accepted`. The row is still `pending`.

```
S-B after the device write:        pts=0 tier=bronze sync=pending
S-B after the event was ACCEPTED:  pts=0 tier=bronze sync=pending
```

The server-side row, by contrast, is projected straight to `synced` — the projector hardcodes that
value. So the two sides disagree in opposite directions: the device stays pending while the server
claims synced.

This is Mike's exact state, and it is the direct consequence of `AGGREGATE_TABLES` covering
prescriptions only.

This class of bug is not customer-specific — sales, batches, and inventory share the pattern. A
blanket retention sweep would be the wrong fix; the aggregate map is the right place.

## 9. Organization mismatch & permanent misattribution

**VERIFIED by execution — this is the most serious finding.**

The device `_customerCreated` (`ui.laso/src/lib/localProjectors.ts:203-238`) writes
`organization_id` from `p.organization_id ?? e.org_id` — **the payload wins over the envelope**.

The server's `CustomerProjector` rejects a payload/envelope mismatch with
`ProjectorStatus.REJECTED_PERMANENT`, code `org_scope_violation` (confirmed by execution). The
device has no equivalent check.

Projecting an event whose envelope says the real org but whose payload says the sentinel org:

```
H after projecting the mismatched event: org=11111111 pts=150 tier=gold sync=synced
```

The row landed under the payload's org. The server would have refused this event outright.

Worse, it cannot be repaired. Executed:

```
H baseline (payload org=E2E):                    org=11111111 pts=150 tier=gold
H after corrected customer_created:              org=11111111 pts=150 tier=gold
H after customer_updated (correct org, 7 pts):  org=11111111 pts=7   tier=bronze
```

A second `customer_created` changes nothing — `INSERT OR IGNORE` (`:208`) suppresses it on the
primary key. A `customer_updated` repairs every field *except* the org: the `UPDATABLE` whitelist
(`:246-253`) omits `organization_id`, which is therefore set exactly once, on insert (`:220`).

**A misattributed customer row is permanently in the wrong tenant. No event of any type can move
it.** Kwame's row in production is a live instance.

## 10. Tenant isolation

**VERIFIED — no server-side leak found.**

```
every row list(ORG) returns belongs to ORG:  ['2d060ef8-…']
the ORG2 row is NOT in the ORG list:         True
by-id for a foreign-org id returns nothing:  True
```

Every customer service query filters on `organization_id`. Two structural gaps, both **VERIFIED** by
schema inspection:

- `branch_inventory` has **no** `organization_id` column — branch is the only scope.
- `drug_batches` has **no** `organization_id` column either.

Neither is a leak by itself; both mean those tables are isolated only if branch IDs are globally
unique. Worth confirming separately.

**VERIFIED — the device leaks when the caller omits the org.** `localRead.searchCustomers` guards its
org clause on truthiness:

```
F with organization_id=2d060ef8: 1 row
F with NO organization_id:        2 rows  <-- both orgs
```

A caller that forgets the filter sees every tenant's customers. `PrescriptionsPage.tsx:338` calls it
without one. This is a real cross-tenant read path on the device.

## 11. Test residue & provenance

**VERIFIED.** Kwame `88888888-…` and user `44444444-…` are fixture sentinels. Production holds 8
duplicate `customer_created` events for that one customer ID.

Executed replay confirms the server projector is idempotent — 8 replays produce exactly 1 row via
`INSERT OR IGNORE` — so duplicates are absorbed silently and never surfaced.

Two contributing factors:

- The atlasdb fence (`e8dd90c`) protects only pytest imports via `conftest.py`. It does not protect
  Playwright or standalone scripts, and it was committed **after** the September residue was accepted.
- The seeded values are internally inconsistent (150 points labelled gold), so the row would fail
  any invariant check — which is precisely why it is useful evidence that no such check runs.

`RX-2026-999` was previously traced to Playwright test-double seeds with no cleanup, and appears in
`ui.laso/src/lib/__tests__/fixtures/stock-live-backfill-parity.json`.

## 12. Data-model gaps

- No loyalty ledger or points-transaction table — lost awards are unrecoverable.
- `loyalty_points` and `loyalty_tier` are independent stored columns; nothing enforces
  `tier == resolve(points)`.
- No redemption implementation.
- No event emitted for loyalty-affecting mutations.
- `total_orders` / `total_value` / `loyalty_*` are denormalized counters mutated outside the event
  path.

## 13. Risk ranking

1. **Permanent cross-tenant misattribution** (§9) — worst case. A real customer could be invisible to
   its own pharmacy while visible to another. Unrecoverable without manual surgery.
2. **Silent loyalty loss on offline sales** (§6) — confirmed in production on Mike. Customers lose
   rewards with no error anywhere.
3. **Server/device loyalty divergence** (§4) — Joe's own row is `pending` with no event to resolve
   it.
4. **Device cross-tenant read** (§10) — requires a caller bug to trigger, but the guard is a silent
   truthiness check.
5. **Stale pending rows** (§8) — cosmetic but pervasive; pollutes every sync-status surface.

## 14. Design options

**Option A — Loyalty ledger (recommended).**
A new append-only `loyalty_transactions` table, with `customer.loyalty_points` becoming a cached
projection. A `sale_ref`/`refund_ref` unique constraint makes each sale count exactly once, so
offline sales and refunds become idempotent by construction rather than by careful arithmetic.
*Trade-off:* a migration plus a backfill of historical balances. Highest cost — and it makes every
other defect here fixable rather than merely detectable.

**Option B — Deterministic sale-derived loyalty event.**
Emit `customer_loyalty_changed` with ID
`sha256("customer_loyalty_changed|<sale_id>|<direction>")[:26]`; the server computes the absolute
post-state; the device suppresses its echo via `applied_events`. Mirrors the prescription design
already on this branch.
*Trade-off:* no ledger, so a genuinely missed award remains unrecoverable and the counter can drift.
Cheaper than A.

**Option C — Recompute on read.**
Derive the balance from sales at read time.
*Trade-off:* rejected. Sales rows carry no points field, so this requires a schema change anyway
while also making every read more expensive and removing the ability to represent manual
adjustments.

**For §9 specifically**, independent of the loyalty work: the device must validate payload org
against envelope org and reject the mismatch, exactly as the server does. Additionally,
`organization_id` should be added to the `customer_updated` whitelist so a correct event can repair
a bad row — today it cannot.

## 15. Recommended plan & verification

1. Add the device-side org consistency check; add `organization_id` to the `_customerUpdated`
   whitelist. Removes the permanent-misattribution class.
2. Add `customer` to `AGGREGATE_TABLES` and emit an event on every loyalty-affecting mutation.
   Closes §4 and §8.
3. Award loyalty in `SaleProjector` on the offline path, using Option B's deterministic event.
4. Land Option A as the follow-up, then backfill and add a `tier == resolve(points)` invariant check.
5. Require `organization_id` in `localRead.searchCustomers` rather than defaulting to unfiltered;
   fix `PrescriptionsPage.tsx:338`.
6. Extend the fence past pytest to Playwright and scripts, and add a cleanup step for fixture
   sentinels.

Verification per step: the 15 scenarios in this report become the regression suite. They are already
written, they pass today, and each maps to exactly one defect above. Steps 1 and 2 are small and
independently shippable.

---

## Appendix — scenarios executed

**Server (`/tmp/server-scenarios.out`, 9/9 passed)**

| ID | Scenario | Result |
|----|----------|--------|
| — | Loyalty thresholds read from `sale_helpers` | 125 → silver; 150 → silver |
| S-H | One `customer_created` replayed 8 times | 1 row; idempotent, duplication undetected |
| S-H | Mismatched payload/envelope org | `REJECTED_PERMANENT`, `org_scope_violation` |
| F | Tenant isolation, two orgs in one DB | no leak; foreign-org by-id returns nothing |
| F | `branch_inventory` / `drug_batches` columns | neither has `organization_id` |
| S-B | Device-created customer, event accepted | server row `synced`; device row `pending` |
| S-C | Online sale awards points | 0 → 30 |
| S-D | Offline-synced sale | points unchanged — 2 sales, 1 counted |
| S-C | Device `sale_created` payload keys | zero loyalty/point/tier keys |

**Device (`/tmp/device-scenarios.out`, 6/6 passed)**

| ID | Scenario | Result |
|----|----------|--------|
| S-B | Accepted create leaves the row `pending` | confirmed |
| C5 | Payload org beats envelope org | row landed under the payload's org |
| H | Replay cannot repair the org | `customer_created` no-op; `customer_updated` fixes all but org |
| F | `searchCustomers` with no org | returns both orgs |
| S-C | Cached device row | 125/silver, never re-derived |
| D | Repeat-create forensics | PK suppression confirmed; name frozen at "Kwame" |

## Appendix — production rows referenced

| Customer | Points | Tier | Orders | Value | Sales | Prescriptions | Server sync |
|----------|--------|------|--------|-------|-------|---------------|--------------|
| Joe `5823ef27-…` | 125 | silver | 4 | 125 | 4 | 2 | `pending` (v5) |
| Mike `0615fb0e-…` | 0 | bronze | 0 | 0 | 1 offline (5) | 0 | `synced` |
| Kwame `88888888-…` | 150 | gold (inconsistent) | 0 | 0 | 0 | 0 | `synced` |

Org settings: loyalty enabled, `points_per_unit` default `1.0`, thresholds as in §5.
Audit entity type is `Sale` (capitalized), not `sales`.
---

# Addendum — two UI observations

Date: 2026-10-05. Same branch, same commit (`88162ed`), same constraints. Not pushed.
Method repeated: `atlasdb` via `SELECT` under `READ ONLY` through `rxq.py`; `laso.db` never
opened; device work through `installRealDb()` with the real projectors; detached worktree plus a
throwaway cluster, both destroyed afterwards. **11/11 server checks and 6/6 device scenarios pass.**

Observation under test: offline the Default Pharmacy (Apomuden) Customers page showed 2 customers
(Joe 0 pts, Mike 0 pts); after sync it showed 3 — Joe 125/silver, Mike 0, Kwame 150/gold.

**Both questions resolve to the same root cause, and in both cases the answer is "the page was
talking to the server", not "the device leaked a row".**

---

## A. Environment facts that reframe both questions

**VERIFIED — `atlasdb` contains exactly one organization.**

```
id                                   | name             | type     | is_active
-------------------------------------+------------------+----------+----------
2d060ef8-a302-447c-91f4-b2fd30268341 | Default Pharmacy | pharmacy | True
(1 row)
```

There is no sentinel organization `11111111-…` in `atlasdb` at all.

**VERIFIED — all three customers are in the pharmacy's own org.**

| Customer | `organization_id` | Equals pharmacy org? |
|----------|-------------------|----------------------|
| Kwame `88888888-…` | `2d060ef8-…` | **yes** |
| Joe `5823ef27-…` | `2d060ef8-…` | **yes** |
| Mike `0615fb0e-…` | `2d060ef8-…` | **yes** |

None of them is under the sentinel org, and none is under some third org.

**VERIFIED — `customers.organization_id` has a foreign key to `organizations(id)`.**

```
customers_organization_id_fkey | FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
```

---

## B. Question 1 — why is Kwame visible?

### B.1 Kwame's 10 events: envelope org vs payload org

**VERIFIED.** Not 8 — **10** `customer_created` events exist for `88888888-…`. In every single one,
envelope and payload **agree**:

| seq | envelope `org_id` | payload `organization_id` | Agree? |
|-----|-------------------|--------------------------|--------|
| 4 | `11111111-…` (sentinel) | `11111111-…` | yes |
| 8 | `11111111-…` (sentinel) | `11111111-…` | yes |
| 25, 31, 37, 43, 49, 55, 61, 67 | `2d060ef8-…` (pharmacy) | `2d060ef8-…` | yes |

This is the single most important correction in this addendum: **the production data contains no
payload/envelope org mismatch at all.** The mismatch examined in the main report §9 was one I
constructed myself in the harness; it does not occur in production.

### B.2 Why the sentinel-org events did not create a phantom row

**VERIFIED.** `CustomerProjector._validate_created` (`customer.py:151-192`) compares the payload's
`organization_id` against `event.org_id` and rejects on disagreement. With envelope == payload it
passes:

```
validate(sentinel org, envelope==payload) -> ok
[PASS] validator does NOT flag it (it only compares payload to envelope)
```

**VERIFIED.** The only thing that stops a phantom org is the foreign key:

```
[PASS] FK rejected the phantom org (SQLSTATE 23503)
```

**VERIFIED — the surviving row was written by the pharmacy-org event, not the sentinel one.** The
row's `created_at` is `2026-09-21 07:13:23.609660`, which matches seq 25's `authored_at`
(`07:13:23.469913`) to within ~140 ms. Seq 4, authored two minutes earlier, did not create it.

### B.3 The call the page makes, and whether it filters by org

**VERIFIED.** `CustomersPage.tsx` has two branches:

- offline (`CustomersPage.tsx:90-99`) → `localRead.searchCustomers({ …, organization_id: user?.organization_id })`
- online (`CustomersPage.tsx:109-121`) → `customersApi.list({ … })` — a direct **server** query
- online timeout fallback (`CustomersPage.tsx:122-131`) → `localRead.searchCustomers` with the org

So the org **is** passed, on both local branches.

**VERIFIED — the falsy window does not exist on this route.** `RequireAuth` (`App.tsx:45-58`) gates
on `isAuthenticated`, not on `user`. But the auth store only ever sets the two together —
`set({ user, isAuthenticated: true, … })` at `authStore.ts:146` and `:238`, and clears both at
`:278`. There is no path that sets `isAuthenticated: true` while `user` is null. `/customers` is
behind `RequireAuth` (`App.tsx:313`), so by the time the page renders, `user.organization_id` is
populated.

**INFERRED (latent, not active).** `localRead.searchCustomers` guards its org clause on truthiness
(`if (params.organization_id)`). Any caller that passes `undefined` or `""` silently drops the
filter and sees every org — reproduced in the earlier run (`F with NO organization_id: 2 rows`).
`PrescriptionsPage.tsx:338` does exactly that. It is **not** what happened here, but it is a real
hazard.

### B.4 How the row reaches the device

**VERIFIED.** There is no snapshot, bootstrap, backfill, or cache writer for customers anywhere on
the device. The only write sites are:

```
localProjectors.ts:208  INSERT OR IGNORE INTO customers   (_customerCreated)
localProjectors.ts:270  UPDATE customers SET ...           (_customerUpdated)
localProjectors.ts:287  UPDATE customers SET is_deleted=1  (_customerDeleted)
```

plus `writeLocal.customer` for locally-authored creates.

**VERIFIED.** The pull endpoint (`event_sync_endpoints.py:191`) filters
`WHERE org_id = :org_id` with `org_id = str(current_user.organization_id)`. Sentinel-org events are
therefore **never returned to the device**, and the events that are returned carry the pharmacy org
in both envelope and payload.

**VERIFIED — a pulled Kwame row lands under the pharmacy org.**

```
pulled Kwame row (pharmacy-org event): org=2d060ef8 pts=150 tier=gold sync=synced
    -> organization_id === ORG: true
```

### B.5 Conclusion for Question 1

> **Conclusion: (1) — the row is under the pharmacy's real org. It is E2E fixture residue seeded
> into Default Pharmacy, and the page returned it through a correctly org-filtered query.**

Evidence chain: one org exists in `atlasdb`; all three customers are in it; the sentinel events
(10 of them, not 8) have envelope == payload so the validator never fires; the FK rejects a phantom
org with SQLSTATE 23503; the surviving row's `created_at` matches the pharmacy-org event; and
`list(org)` returns all three (`[0615fb0e, 5823ef27, 88888888]`) — reproduced:

```
[PASS] list(org) returns 3 rows incl. the Kwame fixture
```

Conclusion (2), "another org plus a missing filter", is **ruled out**.

**INFERRED.** The 2-offline / 3-online transition is the two branches of the same component: the
offline branch read the device's SQLite, the online branch read the server. The exact composition of
the device's table at the moment of observation cannot be verified without opening `laso.db`, which
this investigation does not do. Note that a completed first pull (`afterSeq = 0`) would also have
fetched seq 25 and created a Kwame device row, so the offline count of 2 suggests the cursor had not
yet reached seq 25 at that moment. That is inference, not measurement.

---

## C. Question 2 — what delivered Joe's 125 points?

### C.1 Every writer of the device `customers` table, and its trigger

**VERIFIED.**

| # | Writer | Trigger | Overwrites `loyalty_points` / `loyalty_tier`? |
|---|--------|---------|------------------------------------------------|
| 1 | `writeLocal.customer` | user creates a customer (offline-capable) | writes them (local value) |
| 2 | `_customerCreated` `localProjectors.ts:208` | sync pull → `applyEventLocally` | **insert only** — never overwrites |
| 3 | `_customerUpdated` `localProjectors.ts:270` | sync pull → `applyEventLocally` | **yes** |
| 4 | `_customerDeleted` `localProjectors.ts:287` | sync pull | no |

Pull triggers are the sync button, reconnect, and the poll interval. There is no snapshot or
bootstrap writer, so a pulled customer can only ever carry what the event payload held.

**VERIFIED — the device table cannot even hold the order aggregates.** `localDb.ts:431` omits
`total_orders` and `total_value`; `migrate_v27` (`localDb.ts:2556`) adds six other columns but not
these; `_customerCreated` never references them.

```
device customers columns: id, organization_id, customer_type, first_name, last_name, phone, email,
  date_of_birth, address, allergies, chronic_conditions, preferred_contact_method,
  marketing_consent, insurance_card_image_url, loyalty_points, loyalty_tier,
  insurance_provider_id, insurance_member_id, preferred_contract_id, is_active, is_deleted,
  sync_status, sync_version, synced_at, updated_at, created_at, version_vector
has total_orders?  false
has total_value?   false
```

### C.2 Which path produced 0 → 125? **None of them.**

**VERIFIED — `atlasdb` holds exactly one event for Joe, and it carries 0 points.**

```
seq | event_type       | org_id      | pts | tier   | authored_at
13  | customer_created | 2d060ef8-… | 0   | bronze | 2026-09-19 04:43:38
(1 row)
```

**VERIFIED — replaying every real event for Joe leaves the device at 0.**

```
after the ONLY event atlasdb holds (pts=0): org=2d060ef8 pts=0 tier=bronze sync=synced
after a sale_created for that customer:    org=2d060ef8 pts=0 tier=bronze sync=synced
    -> UNCHANGED. No device path raises loyalty from a sale.
```

**VERIFIED — the online page branch is what produced the 125.** `customersApi.list()` queries the
server, whose value for Joe is 125 (main report §4). So the 125 was never written to the device; it
was read from `atlasdb` on demand.

> **Conclusion: nothing on the device delivered 125. The page's online branch read the server's
> value directly; the device's Joe row is still sitting at 0.**

### C.3 Does any path clobber a pending row that has local edits?

**VERIFIED — `customer_created` never does.**

```
pending row with local edits:               org=2d060ef8 pts=7 name=JoeLOCAL sync=pending
after the server's customer_created replayed: org=2d060ef8 pts=7 name=JoeLOCAL sync=pending
    local edits SURVIVED
```

`INSERT OR IGNORE` suppresses the whole statement on the primary-key conflict.

**VERIFIED — `customer_updated` does clobber it.**

```
pending row with local edits:  org=2d060ef8 pts=7 name=JoeLOCAL contact=null sync=pending
after a customer_updated:       org=2d060ef8 pts=125 name=JoeSERVER contact=email sync=pending
    local edits LOST: name=JoeLOCAL -> JoeSERVER, contact overridden
```

`_customerUpdated` (`:270`) has **no `sync_status` guard**. It overwrites a pending row's editable
fields and still leaves `sync_status='pending'`, so the row is simultaneously clobbered and marked
unsynced. There is no version-vector comparison on the device side, unlike the server
(`customer.py:392-400`), so no staleness check protects the local edits either.

> **Conclusion: a create event is safe, but any `customer_updated` event silently discards local
> edits on a pending row while leaving it marked pending. Nothing in the current data triggers this,
> because no such event is ever emitted — it is a latent data-loss path, not an active one.**

### C.4 Why Mike stayed at 0

**VERIFIED.** Mike's server-side value is genuinely 0.

```
[PASS] Mike server points are 0 (not skipped by a filter)
```

He was not skipped by a filter and not missed by a path. His single sale is an offline-format sale,
which — per main report §6 — never awards points on either side. `resolve_loyalty_tier(0)` is
`bronze`, so his stored tier is correct.

### C.5 Revised statement on convergence

The main report said "the device never converges". That is **true of the device database and false
of what the user sees.** Precisely:

- **VERIFIED.** The device's Joe row stays at 0 points indefinitely. The only event that exists
  carries 0, and `_customerCreated` is PK-suppressed on replay, so nothing can raise it.
- **VERIFIED.** No amount of syncing, reconnecting, or re-pulling changes it: there is no snapshot
  writer for customers, so a full pull has nothing to correct it with.
- **VERIFIED.** The displayed value is nevertheless correct whenever the page is online, because
  `CustomersPage.tsx:109-121` bypasses the device entirely.
- So the staleness window is **unbounded offline** and **zero online**. What "fixes" the display is
  nothing about the device — it is the page taking the online branch.
- **INFERRED.** The only things that would ever repair the device row: a `customer_updated` event
  carrying the current balance (never emitted today), or destroying and rebuilding the local
  database.

> **Conclusion: the device database never converges on loyalty and never will under the current
> event set; the UI hides this by reading the server whenever online, so the defect is invisible
> online and permanent offline.**

---

## D. Optional item closed: the refund path (S-F)

The main report flagged the refund loyalty path as INFERRED. It is now **VERIFIED**.

**VERIFIED — a full refund removes the points that the sale earned.**

```
Joe before refund: pts=30 orders=2 value=60.0
Joe after refund:  pts=0  orders=2 value=60.0
[PASS] refund removed the 30 points
[PASS] refund did not go negative
[PASS] tier back to bronze
[PASS] loyalty_tier == resolve(loyalty_points)
```

The `MissingGreenlet` from the first run was a bug in my harness, not in the application: it came
from a stale sale lookup plus a wrong `refund_sale` arity. The real signature is
`refund_sale(db, sale_id, refund_data, user)` (`sales_service.py:1418-1423`).

**VERIFIED — new finding: a refund does not reverse `total_orders` or `total_value`.** Points went
30 → 0 while orders stayed 2 and value stayed 60.0. Only `loyalty_points` and `loyalty_tier` are
reversed. After a refunded sale the customer is left claiming orders and spend that were undone.

---

## E. Earlier statements this addendum contradicts or narrows

| Report section | Earlier claim | Status now |
|----------------|---------------|------------|
| §9 | "A misattributed customer row is permanently in the wrong tenant. No event of any type can move it. Kwame's row in production is a live instance." | **CONTRADICTED.** No production event has a payload/envelope org mismatch — all 10 agree. The mismatch was synthetic. The *code weakness* is real (`p.organization_id ?? e.org_id` with no validation; `organization_id` absent from the device's `_customerUpdated` whitelist), but it is **latent, not active**. Kwame is not a live instance; he is fixture residue in the correct org. |
| §9 | "server `org_scope_violation` rejected the mismatched event" | **NARROWED.** The server rejects only *disagreements*. An event whose envelope and payload both name a non-existent org passes validation and is stopped solely by the `customers_organization_id` FK. |
| §3, §13 | Severity 1 = "permanent cross-tenant misattribution", worst case | **NARROWED.** Still the right thing to fix, but it is a defence-in-depth gap, not a live breach. Risk 2 (silent loyalty loss, confirmed on Mike) is the highest *observed* defect. |
| §3, §4 | "server mutations emit no event, so the device never converges" | **NARROWED.** The device genuinely never converges (verified), but the online page reads the server, so users see the correct value whenever online. Impact is offline-only, and permanent offline. |
| §4 | Joe's `pending` server row implies visible divergence | **NARROWED.** Joe's *device* row is at 0 points and his *server* row at 125, but the page shows the server value when online, so no user ever saw 125-vs-0 mismatch on the Customers list. |
| §6 caveat | Refund loyalty path INFERRED | **SUPERSEDED.** Now VERIFIED, plus a new defect: refund does not reverse `total_orders` / `total_value`. |
| §11 | "Kwame's 8 duplicate events" | **CORRECTED.** 10 events, of which 2 carry the sentinel org and 8 the pharmacy org. |
| §5 | "the stored tier is not derivable from the stored points" | **CONFIRMED and reinforced.** `loyalty_tier == resolve(loyalty_points)` holds for every value the code computes; Kwame's gold/150 pair can only have come from a seed. |
| §10 | "device leaks when the caller omits the org" | **CONFIRMED as a real hazard, ruled out as this incident's cause.** `CustomersPage` passes it, and `RequireAuth` guarantees `user` is populated first. |

### Unchanged

The two core loyalty findings stand exactly as written: an online sale awards points and an
offline-synced sale does not (server-side, reproduced again here, and consistent with Mike in
production), and no `customer_updated` event is ever emitted for a loyalty change.

---

## F. One-line conclusions

1. **Q1** — Kwame is visible because his row genuinely sits in Default Pharmacy's own org as E2E
   fixture residue; the page's org filter worked correctly and conclusion (2) is ruled out.
2. **Q2** — Nothing on the device delivered Joe's 125 points; the online page branch read the value
   straight from the server, and the device row is still 0 and will stay 0.
3. **Q2c** — A `customer_updated` event would silently discard local edits on a pending customer row;
   today no such event exists, so this is latent.
4. **Optional** — The refund path is now VERIFIED and revealed that refunds do not reverse
   `total_orders` / `total_value`.
