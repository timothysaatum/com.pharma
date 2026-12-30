# Prescription numbering and uniqueness

Date: 2026-12-30

## Number format

New prescriptions use:

```
RX-<branch code>-<device code><4+ digit sequence>
```

Example: `RX-UWRH-A2B3C4D50001`.

- **Branch code**: explicit code when supplied, otherwise up to 8 uppercase
  alphanumeric characters from the cached branch record. If no branch code is
  available, a deterministic `B<4 chars>` fallback is derived from the branch
  id. The fallback is not persisted, so the real code supersedes it once known.
- **Device code**: deterministic 8-character base32 (`A-Z2-7`) code derived via
  FNV-1a 64-bit from the stored `device_id`. Two devices never share a sequence.
- **Sequence**: stored in local `sync_meta` under `prescription_sequence`.
  Formatting pads to at least 4 digits and keeps counting past `9999`.
- **Persistence**: the sequence, number, local prescription row, and outbox
  event are written in one SQLite transaction (`localDb.executeStatements`).
  A failed insert rolls back the sequence increment, so the number is reused by
  the next attempt. Creation is serialized per device in-process.

## Existing prescriptions

Existing prescription numbers are never migrated or renumbered. Editing a
prescription keeps its original number read-only. Opening the create form does
not consume a sequence; only a successful local insert advances it.

## Uniqueness and collision handling

- **Server database**: unique index `uq_prescription_org_number` on
  `(organization_id, prescription_number)` (restored by migration
  `f3a4b5c6d7e8`).
- **REST create**: returns HTTP 400 with
  `Prescription number '<number>' already exists` before insert, and maps a
  concurrent unique-constraint `IntegrityError` to the same 400 response.
- **Sync projector**: `prescription_created` is rejected permanently with
  `error_code="duplicate_prescription_number"` when a different aggregate owns
  the same number in the organization. Replaying the same aggregate id remains
  idempotent and succeeds.
- **Client identity**: REST create accepts an optional client-generated `id` so
  the pre-inserted offline UUID is preserved on the server, keeping local cache
  and outbox state consistent.

## Related validation

- `expiry_date` must be strictly after `issue_date` in REST create/update and in
  the sync projector (`error_code="invalid_dates"`).
- `refills_allowed` is the number of refills after the initial fill
  (`1 initial fill + N refills = N+1 supplies`). Updates cannot reduce
  `refills_allowed` below the number already dispensed/used:
  - REST: HTTP 400 `Cannot set refills allowed to N; U refill(s) already used`.
  - Sync projector: permanent rejection with `error_code="refills_below_used"`.
