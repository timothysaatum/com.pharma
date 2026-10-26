# Stock sync Phase 2 — implementation report

**Date:** 2026-10-26
**Branch:** `fix/customers-sync`
**Scope:** local sale projection, stock repair, and the Settings sync panel.

## Outcome

The device that reported `79` local units against `76` on the server can now be repaired from the server, and every cached sale can recover its line items. The fix is split across four feature commits plus this report/eval commit.

| Commit | What it does |
|---|---|
| `124df56` | Adds `sales.stock_effect_state` (v39), makes `cacheSales` projection-safe, preserves non-empty items, and enforces `expectedRows` in the real-DB test adapter. |
| `46507a8` | Adds the `_saleCreated` state machine, strict batch updates, sellable refresh, offline `applied` state, metadata-only `branchDrug`, and removes `writeLocal.sale`. |
| `9524b00` | Adds `saleProjectionRepair.ts`: item backfill from server sale events and server-authoritative stock reconciliation. |
| `8ed23fb` | Adds `Settings > Sync`, the `useSaleProjectionGap` hook, and the `SyncIndicator` warning. |
| this commit | Adds the periodic eval, documents the repair, defers missing-batch sales instead of wedging replay, makes repeated stock repair a no-op, and updates the schema-head test. |

The handoff's original commits 2 and 3 were combined in `46507a8` because the projector and writer changes share the same sale transaction and test fixture.

## Root cause

`cacheSales` used `INSERT OR REPLACE`, inserted the sale header before projection, and cached `items_json` from `item.items ?? []`. When `_saleCreated` later saw the row already existed, it updated contract metadata and returned before deducting stock or writing items.

The incident shape:

| Signal | Value |
|---|---|
| Local sales | 24 |
| Sales with empty items | 24 |
| Offline sales applied | 20 |
| Online sales applied | 1 |
| Online sales never applied | 3 |
| Local batch | `100 -> 79` |
| Server batch | `76` |
| Gap | `+3` |

Replaying the four online sales would double-deduct the one that did apply, so the repair reconciles stock from the server instead of replaying sale events.

## Projection state machine

`stock_effect_state` is `pending`, `applied`, or `unknown`.

- New sale row: `pending` until the sale projector handles it.
- Existing `pending`: apply stock once, then `applied`.
- Existing `applied`: skip stock, still fill items and contract metadata.
- Existing `unknown`: skip stock, still fill items; stays `unknown`.
- No batch changes and no items: `applied`.
- No batch changes but items exist: `unknown`.
- Batch row missing at sale time: write the header and items, skip stock, set `unknown`. This is required by the real atlasdb log, where sales at seq 11..20 reference a batch created at seq 80. The batch event's `remaining_quantity` already includes those sales. Failing the event wedged the whole replay.
- Batch row exists but has insufficient stock: roll back the sale transaction and record the projection failure. That is real divergence, not event ordering.

Strict batch updates use:

```sql
UPDATE drug_batches
   SET remaining_quantity = remaining_quantity - $1
 WHERE id = $2
   AND remaining_quantity >= $1
```

with `expectedRows: 1`. Missing or insufficient batches roll back the whole sale transaction.

## Repair semantics

`ui.laso/src/lib/saleProjectionRepair.ts` exposes:

- `getSaleProjectionGapCounts(branchId)`
- `previewSaleItemBackfill(branchId)`
- `applySaleItemBackfill(branchId)`
- `previewStockReconciliation(branchId)`
- `applyStockReconciliation(branchId)`

### Item backfill

- Pulls `sale_created` events from seq `0` with `aggregate_types: ["sale"]`.
- Fills only sales whose `items_json` is null, empty, or `[]`.
- Uses the last non-empty `sale_created` payload per sale.
- Does not touch stock, `stock_effect_state`, the pull cursor, or the outbox.
- Writes in one transaction with `expectedRows: 1`.

### Stock reconciliation

- Requires the device to be online.
- Requires every outbox row for the branch to be `accepted`. `pending`, `failed`, and `accepted_deferred` block the repair.
- Refuses duplicate `branch_inventory` rows for the same drug.
- Refuses a local positive batch that is absent on the server.
- Refuses a local positive inventory row for a drug absent on the server.
- Fetches all server inventory pages with `include_zero_stock: true`.
- Fetches all batches per drug with `include_expired: true` and `include_empty: true`.
- Inserts missing server batches.
- Updates existing batches to the server values.
- Updates or inserts `branch_inventory` from the server.
- Recomputes `quantity` from batches and `sellable_quantity` with the standard expiry/lease rule.
- Marks every `pending` or `unknown` sale in the branch `applied`.
- Does not advance the pull cursor.
- Does not write outbox events.
- Is a no-op on a second run when local stock already matches.

`quantity` is on-hand: it includes expired batches. `sellable_quantity` excludes expired batches. The preview reports the on-hand batch sum, so an expired batch with 5 units shows `serverQuantity: 81` when the server inventory endpoint reports 76 unexpired.

## Device repair expectation

Starting from the recorded snapshot:

| Before | After |
|---|---|
| batch `895faee1...` = 79 | 76 |
| inventory quantity = 79 | 76 |
| sellable quantity = 79 | 76 |
| items present = 0/24 | 24/24 |
| unresolved sales = 24 (v39 marks every historical row `unknown`) | 0 |

## Eval

`ui.laso/evals/saleProjectionRepair.eval.test.ts` replays an incident-shaped corpus against a fresh local DB:

- 24 sales.
- All 24 sales `unknown`, because v39 marks every pre-existing row that way.
- All item payloads empty.
- Local stock 79, server stock 76.

Pass threshold: 100 percent. The eval asserts:

- 24/24 sales end with items.
- 24/24 sales end `applied`.
- The 3 online sales that were never applied are covered by the same server reconciliation.
- Inventory, batch, and sellable quantities equal 76.
- The gap counts are zero.
- A second reconciliation writes nothing.

Run it with:

```bash
cd ui.laso
pnpm eval:sale-projection
```

The separate live replay test, `src/lib/__tests__/liveBackfillReplay.test.ts`, still replays the real 84-event atlasdb log and passes on both a fresh device and a device preloaded with seq 1..69.

## Verification

| Command | Result |
|---|---|
| `cd ui.laso && pnpm exec tsc --noEmit` | pass |
| `cd ui.laso && pnpm test` | 91 files, 674 tests passed |
| `cd ui.laso && pnpm eval:sale-projection` | 1 file, 1 test passed |
| Targeted repair suite | 14 tests passed |
| Targeted state-machine suite | 8 tests passed |
| Settings/Sync UI suite | 19 tests passed |

## Manual verification

1. Install the new desktop build on the affected device. The v39 migration runs at startup.
2. Open **Settings > Sync** as an admin.
3. Click **Refresh preview**. Confirm:
   - Sales total is 24.
   - Missing items is 24 on the untouched snapshot.
   - Unverified stock is 24 on the untouched snapshot. The v39 migration marks
     every historical sale `unknown`; it cannot tell which 3 online sales were
     never applied.
   - The stock table shows Gebedol `79 -> 76`.
   - The outbox gate is clear (no blocked reasons).
4. Click **Apply item backfill**. Confirm the toast reports 24 sales.
5. Click **Apply stock repair**. Confirm the toast reports the changed drug count and 24 sales marked applied.
6. Reopen **Refresh preview**. Confirm missing items 0, unverified 0, and stock unchanged.
7. Check POS stock for Gebedol: 76 sellable. Check Sales History: line items are present.

## Residual risks

- **cr-sqlite ALTER acceptance is unproven in the test adapter.** The test DB has no `crsql_as_crr` and no real `sales_crr`. Migration v39 uses the same `ALTER TABLE ADD COLUMN` plus index pattern as v38, but verify on a real device before shipping.
- **The one already-applied online sale cannot be identified locally.** The repair uses server reconciliation, not replay.
- **Server values are not re-queried during this review.** The repair queries them at run time and aborts if the outbox, duplicate rows, or local-only positive batches make the result unsafe.
- **Missing-batch sales stay `unknown` after replay.** That is intentional. The repair marks them applied after server reconciliation. The live atlasdb replay still converges on the correct stock because the later batch event carries the already-deducted remaining quantity.
- **Insufficient existing batches still fail closed.** The event is rolled back and recorded as a projection failure.
- **The eval corpus is incident-shaped, not a copy of production payloads.** The real atlasdb replay is covered separately by `liveBackfillReplay.test.ts`.
- **The repair refuses local-only positive stock.** A branch that genuinely has stock the server does not know about needs a manual decision, not a silent overwrite.

## Related documents

- `docs/investigations/sync-log-cfa1d31b-seq8-11-2026-10-25.md`
- `docs/investigations/stock-visibility-divergence-findings.md`
- `docs/investigations/stock-sync-and-catalogue-fix-readiness.md`
- `docs/investigations/outbox-reconcile-CHECKPOINT.md`
- `docs/investigations/offline-sales-sync-incident-*`
