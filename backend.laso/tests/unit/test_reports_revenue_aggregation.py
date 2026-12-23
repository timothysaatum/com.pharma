import uuid
from datetime import date, datetime, timezone
from decimal import Decimal

import pytest
import pytest_asyncio
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.v1.endpoints import stats
from app.models.sales.sales_model import (
    Sale,
    SaleItem,
    SaleItemBatchAllocation,
)
from app.services.customer.customer_service import CustomerService
from app.services.reports.reports_service import ReportsService


REPORT_DATE = date(2026, 12, 21)
CREATED_AT = datetime(2026, 12, 21, 12, 0, tzinfo=timezone.utc)


def _sale(
    *,
    organization_id,
    branch_id,
    customer_id,
    cashier_id,
    sale_number,
    total_amount,
    status,
    payment_status,
    refund_amount=None,
):
    return Sale(
        id=uuid.uuid4(),
        organization_id=organization_id,
        branch_id=branch_id,
        sale_number=sale_number,
        customer_id=customer_id,
        cashier_id=cashier_id,
        subtotal=total_amount,
        discount_amount=Decimal("0.00"),
        tax_amount=Decimal("0.00"),
        total_amount=total_amount,
        refund_amount=refund_amount,
        payment_method="cash",
        payment_status=payment_status,
        amount_paid=total_amount,
        status=status,
        created_at=CREATED_AT,
    )


def _item(
    *,
    sale,
    drug,
    quantity,
    unit_price,
    refunded_quantity=0,
):
    subtotal = unit_price * quantity
    return SaleItem(
        id=uuid.uuid4(),
        sale_id=sale.id,
        drug_id=drug.id,
        drug_name=drug.name,
        quantity=quantity,
        refunded_quantity=refunded_quantity,
        unit_price=unit_price,
        subtotal=subtotal,
        discount_percentage=Decimal("0.00"),
        discount_amount=Decimal("0.00"),
        tax_rate=Decimal("0.00"),
        tax_amount=Decimal("0.00"),
        total_price=subtotal,
    )


@pytest_asyncio.fixture(scope="function")
async def revenue_scenario(db: AsyncSession, setup_test_data):
    org, branch, user, drugs, customer = setup_test_data

    multi = _sale(
        organization_id=org.id,
        branch_id=branch.id,
        customer_id=customer.id,
        cashier_id=user.id,
        sale_number="REV-MULTI",
        total_amount=Decimal("50.00"),
        status="completed",
        payment_status="completed",
    )
    multi_item_split = _item(
        sale=multi,
        drug=drugs[0],
        quantity=2,
        unit_price=Decimal("10.00"),
    )
    multi_item_single = _item(
        sale=multi,
        drug=drugs[1],
        quantity=1,
        unit_price=Decimal("30.00"),
    )
    split_allocations = [
        SaleItemBatchAllocation(
            id=uuid.uuid4(),
            sale_item_id=multi_item_split.id,
            branch_id=branch.id,
            drug_id=drugs[0].id,
            batch_number=f"FEFO-{index}",
            quantity=1,
            refunded_quantity=0,
        )
        for index in (1, 2)
    ]

    partial = _sale(
        organization_id=org.id,
        branch_id=branch.id,
        customer_id=customer.id,
        cashier_id=user.id,
        sale_number="REV-PARTIAL",
        total_amount=Decimal("40.00"),
        refund_amount=Decimal("15.00"),
        status="partially_refunded",
        payment_status="partial",
    )
    partial_item = _item(
        sale=partial,
        drug=drugs[0],
        quantity=2,
        unit_price=Decimal("20.00"),
        refunded_quantity=1,
    )

    refunded = _sale(
        organization_id=org.id,
        branch_id=branch.id,
        customer_id=customer.id,
        cashier_id=user.id,
        sale_number="REV-REFUNDED",
        total_amount=Decimal("30.00"),
        refund_amount=Decimal("30.00"),
        status="refunded",
        payment_status="refunded",
    )
    refunded_item = _item(
        sale=refunded,
        drug=drugs[2],
        quantity=3,
        unit_price=Decimal("10.00"),
        refunded_quantity=3,
    )

    cancelled = _sale(
        organization_id=org.id,
        branch_id=branch.id,
        customer_id=customer.id,
        cashier_id=user.id,
        sale_number="REV-CANCELLED",
        total_amount=Decimal("80.00"),
        status="cancelled",
        payment_status="cancelled",
    )
    cancelled_item = _item(
        sale=cancelled,
        drug=drugs[0],
        quantity=4,
        unit_price=Decimal("20.00"),
    )

    draft = _sale(
        organization_id=org.id,
        branch_id=branch.id,
        customer_id=customer.id,
        cashier_id=user.id,
        sale_number="REV-DRAFT",
        total_amount=Decimal("20.00"),
        status="draft",
        payment_status="pending",
    )
    draft_item = _item(
        sale=draft,
        drug=drugs[0],
        quantity=1,
        unit_price=Decimal("20.00"),
    )

    db.add_all(
        [
            multi,
            multi_item_split,
            multi_item_single,
            partial,
            partial_item,
            refunded,
            refunded_item,
            cancelled,
            cancelled_item,
            draft,
            draft_item,
            *split_allocations,
        ]
    )
    await db.commit()

    return {
        "org": org,
        "branch": branch,
        "user": user,
        "customer": customer,
    }


@pytest.mark.asyncio
async def test_daily_sales_summary_aggregates_sales_before_items(
    db: AsyncSession,
    revenue_scenario,
):
    result = await ReportsService.get_daily_sales_summary(
        db=db,
        organization_id=revenue_scenario["org"].id,
        start_date=REPORT_DATE,
        end_date=REPORT_DATE,
    )

    assert result.total == 1
    row = result.items[0]
    assert row.sale_date == "2026-12-21"
    assert row.transaction_count == 3
    assert row.gross_revenue == 120.0
    assert row.total_discount == 0.0
    assert row.total_tax == 0.0
    assert row.net_revenue == 75.0
    assert row.total_items == 8
    assert row.refund_count == 2


@pytest.mark.asyncio
async def test_sales_history_summary_uses_the_same_net_revenue_rule(
    db: AsyncSession,
    revenue_scenario,
):
    response = await stats.get_sales_summary(
        start_date=datetime(2026, 12, 21, 0, 0, tzinfo=timezone.utc),
        end_date=datetime(2026, 12, 21, 23, 59, 59, 999999, tzinfo=timezone.utc),
        branch_id=revenue_scenario["branch"].id,
        db=db,
        organization_id=revenue_scenario["org"].id,
        current_user=revenue_scenario["user"],
    )

    assert response["summary"]["total_sales"] == 3
    assert response["summary"]["total_revenue"] == 75.0
    assert response["summary"]["average_sale"] == 25.0
    assert response["payment_methods"]["cash"] == {"count": 3, "amount": 75.0}


@pytest.mark.asyncio
async def test_top_customers_excludes_cancelled_and_draft_sales(
    db: AsyncSession,
    revenue_scenario,
):
    result = await ReportsService.get_top_customers(
        db=db,
        organization_id=revenue_scenario["org"].id,
        start_date=REPORT_DATE,
        end_date=REPORT_DATE,
        limit=10,
    )

    assert len(result) == 1
    assert result[0]["customer_id"] == str(revenue_scenario["customer"].id)
    assert result[0]["purchase_count"] == 3
    assert result[0]["total_spent"] == 75.0


@pytest.mark.asyncio
async def test_customer_details_purchase_stats_use_net_revenue(
    db: AsyncSession,
    revenue_scenario,
):
    response = await CustomerService._build_with_details(
        db,
        revenue_scenario["customer"],
    )

    assert response.total_purchases == 3
    assert response.total_spent == 75.0
