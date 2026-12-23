"""Repair offline-synced sales that still carry provisional OFFLINE- numbers.

New offline sale_created events are numbered inside SaleProjector. This module
exists for rows projected before that rule: it allocates the next
{branch_code}-{YYYYMMDD}-{seq} number in sale-time order, preserves the old
value in client_sale_number, updates the read model, and appends a deterministic
sale_number_assigned event so devices converge through normal sync.

Planning and applying share one transaction. Re-running after a successful
repair finds no OFFLINE- rows, so it is a no-op.
"""
from __future__ import annotations

import uuid
from dataclasses import dataclass
from datetime import date, datetime, timezone
from decimal import Decimal
from typing import Any, Iterable, Optional

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.schemas.event_envelope import AggregateType
from app.services.sync.eventlog.append_service import AppendService
from app.services.sync.eventlog.stock_emitter import (
    StockEventEmitter,
    deterministic_event_id,
)


@dataclass(frozen=True)
class OfflineSaleNumberRepairItem:
    sale_id: str
    organization_id: str
    branch_id: str
    branch_code: str
    sale_date: date
    authored_by: str
    cashier_id: str
    old_sale_number: str
    new_sale_number: str
    client_sale_number: str
    total_amount: Decimal
    assignment_event_id: str


def _sale_day(created_at: Any) -> date:
    if isinstance(created_at, datetime):
        if created_at.tzinfo is not None:
            return created_at.astimezone(timezone.utc).date()
        return created_at.date()
    return datetime.fromisoformat(str(created_at)).astimezone(timezone.utc).date()


async def _next_sequence(
    db: AsyncSession, *, branch_id: str, branch_code: str, sale_date: date
) -> int:
    prefix = f"{branch_code}-{sale_date.strftime('%Y%m%d')}"
    row = (
        await db.execute(
            text(
                """
                SELECT sale_number
                  FROM sales
                 WHERE branch_id = :branch_id
                   AND sale_number LIKE :prefix
                 ORDER BY sale_number DESC
                 LIMIT 1
                """
            ),
            {"branch_id": branch_id, "prefix": f"{prefix}-%"},
        )
    ).first()
    if row is None:
        return 1
    try:
        return int(str(row[0]).rsplit("-", 1)[1]) + 1
    except (IndexError, ValueError):
        return 1


async def plan_offline_sale_number_repair(
    db: AsyncSession, *, organization_id: Optional[str] = None
) -> list[OfflineSaleNumberRepairItem]:
    """Build the ordered list of numbering changes without writing anything."""
    params: dict[str, Any] = {}
    org_filter = ""
    if organization_id is not None:
        params["org_id"] = str(organization_id)
        org_filter = "AND s.organization_id = :org_id"

    rows = (
        await db.execute(
            text(
                f"""
                SELECT s.id, s.organization_id, s.branch_id, b.code,
                       s.sale_number, s.client_sale_number, s.cashier_id,
                       s.created_at, s.total_amount
                  FROM sales s
                  JOIN branches b ON b.id = s.branch_id
                 WHERE s.sale_number LIKE 'OFFLINE-%'
                   {org_filter}
                 ORDER BY s.organization_id, s.branch_id, s.created_at, s.id
                """
            ),
            params,
        )
    ).fetchall()

    next_by_bucket: dict[tuple[str, str, date], int] = {}
    items: list[OfflineSaleNumberRepairItem] = []
    for row in rows:
        (
            sale_id,
            org_id,
            branch_id,
            branch_code,
            old_number,
            client_number,
            cashier_id,
            created_at,
            total_amount,
        ) = row
        day = _sale_day(created_at)
        bucket = (str(organization_id or org_id), str(branch_id), day)
        if bucket not in next_by_bucket:
            next_by_bucket[bucket] = await _next_sequence(
                db,
                branch_id=str(branch_id),
                branch_code=str(branch_code),
                sale_date=day,
            )
        seq = next_by_bucket[bucket]
        next_by_bucket[bucket] = seq + 1
        new_number = f"{branch_code}-{day.strftime('%Y%m%d')}-{seq:04d}"
        preserved = str(client_number) if client_number else str(old_number)
        items.append(
            OfflineSaleNumberRepairItem(
                sale_id=str(sale_id),
                organization_id=str(org_id),
                branch_id=str(branch_id),
                branch_code=str(branch_code),
                sale_date=day,
                authored_by=str(cashier_id),
                cashier_id=str(cashier_id),
                old_sale_number=str(old_number),
                new_sale_number=new_number,
                client_sale_number=preserved,
                total_amount=Decimal(str(total_amount or 0)),
                assignment_event_id=deterministic_event_id(
                    "sale_number_assigned", str(sale_id), new_number
                ),
            )
        )
    return items


def _payload(item: OfflineSaleNumberRepairItem) -> dict[str, Any]:
    return {
        "sale_id": item.sale_id,
        "organization_id": item.organization_id,
        "branch_id": item.branch_id,
        "sale_number": item.new_sale_number,
        "client_sale_number": item.client_sale_number,
        "sale_date": item.sale_date.isoformat(),
        "source": "offline_sale_sync_backfill",
    }


async def apply_offline_sale_number_repair(
    db: AsyncSession, items: Iterable[OfflineSaleNumberRepairItem]
) -> dict[str, int]:
    """Apply planned changes and append their deterministic sync events."""
    items = list(items)
    if not items:
        return {"updated": 0, "events": 0, "skipped": 0}
    for org_id in sorted({item.organization_id for item in items}):
        await AppendService._acquire_org_lock(db, org_id)

    counts = {"updated": 0, "events": 0, "skipped": 0}
    now = datetime.now(timezone.utc)
    for item in items:
        current = (
            await db.execute(
                text(
                    "SELECT sale_number, client_sale_number FROM sales "
                    "WHERE id = :sale_id FOR UPDATE"
                ),
                {"sale_id": item.sale_id},
            )
        ).first()
        if current is None or not str(current[0]).startswith("OFFLINE-"):
            counts["skipped"] += 1
            continue
        current_old = str(current[0])
        preserved = str(current[1]) if current[1] else current_old
        await db.execute(
            text(
                """
                UPDATE sales
                   SET sale_number = :new_sale_number,
                       client_sale_number = :client_sale_number,
                       updated_at = :updated_at
                 WHERE id = :sale_id
                """
            ),
            {
                "sale_id": item.sale_id,
                "new_sale_number": item.new_sale_number,
                "client_sale_number": preserved,
                "updated_at": now,
            },
        )
        payload = _payload(item)
        payload["client_sale_number"] = preserved
        result = await StockEventEmitter.emit_in_transaction(
            db,
            org_id=uuid.UUID(item.organization_id),
            event_type="sale_number_assigned",
            aggregate_type=AggregateType.SALE,
            aggregate_id=uuid.UUID(item.sale_id),
            event_id=item.assignment_event_id,
            payload=payload,
            authored_by=uuid.UUID(item.authored_by),
            branch_id=uuid.UUID(item.branch_id),
        )
        counts["updated"] += 1
        append_status = str(getattr(result, "status", "")).upper()
        if "ALREADY" not in append_status:
            counts["events"] += 1
    return counts


async def lock_offline_sale_organizations(
    db: AsyncSession, *, organization_id: Optional[str] = None
) -> None:
    """Serialize repair planning with event appends for every affected org."""
    if organization_id is not None:
        await AppendService._acquire_org_lock(db, str(organization_id))
        return
    rows = (
        await db.execute(
            text(
                "SELECT DISTINCT organization_id FROM sales "
                "WHERE sale_number LIKE 'OFFLINE-%'"
            )
        )
    ).fetchall()
    for (org_id,) in sorted(rows, key=lambda row: str(row[0])):
        await AppendService._acquire_org_lock(db, str(org_id))


async def repair_offline_sale_numbers(
    db: AsyncSession,
    *,
    organization_id: Optional[str] = None,
    dry_run: bool = True,
) -> tuple[list[OfflineSaleNumberRepairItem], dict[str, int]]:
    """Plan and optionally apply the repair inside the caller's transaction."""
    await lock_offline_sale_organizations(db, organization_id=organization_id)
    items = await plan_offline_sale_number_repair(
        db, organization_id=organization_id
    )
    if dry_run:
        return items, {"updated": 0, "events": 0, "skipped": 0}
    counts = await apply_offline_sale_number_repair(db, items)
    return items, counts
