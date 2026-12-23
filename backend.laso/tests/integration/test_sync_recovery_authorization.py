from datetime import datetime, timedelta, timezone
from decimal import Decimal
from unittest.mock import AsyncMock
import uuid

import pytest
from fastapi import HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.v1.endpoints.sync_recovery_endpoints import fix_issue
from app.models.pharmacy.pharmacy_model import Branch, Organization
from app.models.sales.sales_model import Sale
from app.services.sync.sync_integrity import (
    SyncIntegrityIssue,
    SyncIntegrityService,
)


def _sale(
    *,
    organization_id: uuid.UUID,
    branch_id: uuid.UUID,
    cashier_id: uuid.UUID,
    customer_id: uuid.UUID | None = None,
    sale_number: str,
    sync_status: str = "synced",
    updated_at: datetime | None = None,
) -> Sale:
    return Sale(
        id=uuid.uuid4(),
        organization_id=organization_id,
        branch_id=branch_id,
        sale_number=sale_number,
        customer_id=customer_id,
        cashier_id=cashier_id,
        subtotal=Decimal("10.00"),
        discount_amount=Decimal("0.00"),
        tax_amount=Decimal("0.00"),
        total_amount=Decimal("10.00"),
        payment_method="cash",
        payment_status="completed",
        status="completed",
        sync_status=sync_status,
        updated_at=updated_at or datetime.now(timezone.utc),
    )


async def _org_with_branch(db: AsyncSession, name: str) -> tuple[Organization, Branch]:
    org = Organization(
        id=uuid.uuid4(),
        name=name,
        type="pharmacy",
        settings={},
    )
    branch = Branch(
        id=uuid.uuid4(),
        organization_id=org.id,
        name=f"{name} Branch",
        code=f"B-{uuid.uuid4().hex[:8]}",
        is_active=True,
        is_deleted=False,
    )
    db.add_all([org, branch])
    await db.commit()
    return org, branch


@pytest.mark.asyncio
async def test_fix_sale_integrity_refuses_another_organization(
    db: AsyncSession,
    setup_test_data,
):
    org, branch, user, _drugs, customer = setup_test_data
    other_org, other_branch = await _org_with_branch(db, "Other Org")
    sale = _sale(
        organization_id=other_org.id,
        branch_id=other_branch.id,
        cashier_id=user.id,
        customer_id=customer.id,
        sale_number="OTHER-ORG-1",
    )
    db.add(sale)
    await db.commit()

    issue = SyncIntegrityIssue(
        issue_type="missing_customer",
        record_id=sale.id,
        record_type="sale",
        description="test",
        details={},
    )

    fixed = await SyncIntegrityService.fix_sale_integrity(
        db,
        org.id,
        issue,
        branch_ids=[branch.id],
    )
    await db.refresh(sale)

    assert fixed is False
    assert sale.customer_id == customer.id


@pytest.mark.asyncio
async def test_fix_sale_integrity_refuses_another_branch(
    db: AsyncSession,
    setup_test_data,
):
    org, branch, user, _drugs, customer = setup_test_data
    second_branch = Branch(
        id=uuid.uuid4(),
        organization_id=org.id,
        name="Second Branch",
        code="TB002",
        is_active=True,
        is_deleted=False,
    )
    db.add(second_branch)
    await db.commit()

    sale = _sale(
        organization_id=org.id,
        branch_id=second_branch.id,
        cashier_id=user.id,
        customer_id=customer.id,
        sale_number="SECOND-BRANCH-1",
    )
    db.add(sale)
    await db.commit()

    issue = SyncIntegrityIssue(
        issue_type="missing_customer",
        record_id=sale.id,
        record_type="sale",
        description="test",
        details={},
    )

    fixed = await SyncIntegrityService.fix_sale_integrity(
        db,
        org.id,
        issue,
        branch_ids=[branch.id],
    )
    await db.refresh(sale)

    assert fixed is False
    assert sale.customer_id == customer.id


@pytest.mark.asyncio
async def test_fix_sale_integrity_allows_scoped_sale(
    db: AsyncSession,
    setup_test_data,
):
    org, branch, user, _drugs, customer = setup_test_data
    sale = _sale(
        organization_id=org.id,
        branch_id=branch.id,
        cashier_id=user.id,
        customer_id=customer.id,
        sale_number="SCOPED-1",
    )
    db.add(sale)
    await db.commit()

    issue = SyncIntegrityIssue(
        issue_type="missing_customer",
        record_id=sale.id,
        record_type="sale",
        description="test",
        details={},
    )

    fixed = await SyncIntegrityService.fix_sale_integrity(
        db,
        org.id,
        issue,
        branch_ids=[branch.id],
    )
    await db.commit()
    await db.refresh(sale)

    assert fixed is True
    assert sale.customer_id is None


@pytest.mark.asyncio
async def test_integrity_scan_and_summary_respect_branch_list(
    db: AsyncSession,
    setup_test_data,
):
    org, branch, user, _drugs, _customer = setup_test_data
    second_branch = Branch(
        id=uuid.uuid4(),
        organization_id=org.id,
        name="Second Branch",
        code="TB002",
        is_active=True,
        is_deleted=False,
    )
    db.add(second_branch)
    await db.commit()

    stale_at = datetime.now(timezone.utc) - timedelta(days=2)
    first_sale = _sale(
        organization_id=org.id,
        branch_id=branch.id,
        cashier_id=user.id,
        sale_number="STALE-FIRST",
        sync_status="pending",
        updated_at=stale_at,
    )
    second_sale = _sale(
        organization_id=org.id,
        branch_id=second_branch.id,
        cashier_id=user.id,
        sale_number="STALE-SECOND",
        sync_status="pending",
        updated_at=stale_at,
    )
    db.add_all([first_sale, second_sale])
    await db.commit()

    issues = await SyncIntegrityService.check_sale_integrity(
        db,
        org.id,
        branch_ids=[branch.id],
        max_issues=100,
    )
    summary = await SyncIntegrityService.get_sync_status_summary(
        db,
        org.id,
        branch_ids=[branch.id],
    )

    assert [issue.record_id for issue in issues] == [first_sale.id]
    assert summary["total_sales"] == 1
    assert summary["stale_pending_count"] == 1


@pytest.mark.asyncio
async def test_fix_issue_passes_explicit_branch_to_service(
    setup_test_data,
    monkeypatch,
):
    _org, branch, user, _drugs, _customer = setup_test_data
    user.assigned_branches = [branch.id]
    captured = {}

    async def fake_fix(_db, _org_id, issue, branch_ids=None):
        captured["branch_ids"] = branch_ids
        return True

    monkeypatch.setattr(
        SyncIntegrityService,
        "fix_sale_integrity",
        staticmethod(fake_fix),
    )
    db = AsyncMock()

    response = await fix_issue(
        issue_type="missing_customer",
        record_id=uuid.uuid4(),
        db=db,
        current_user=user,
        branch_id=branch.id,
    )

    assert response["success"] is True
    assert captured["branch_ids"] == [branch.id]
    db.commit.assert_awaited_once()


@pytest.mark.asyncio
async def test_fix_issue_rejects_unknown_and_non_fixable_types(setup_test_data):
    _org, branch, user, _drugs, _customer = setup_test_data
    user.assigned_branches = [branch.id]

    for issue_type in ("not_a_real_type", "missing_branch"):
        with pytest.raises(HTTPException) as exc_info:
            await fix_issue(
                issue_type=issue_type,
                record_id=uuid.uuid4(),
                db=None,
                current_user=user,
                branch_id=None,
            )
        assert exc_info.value.status_code == 400
