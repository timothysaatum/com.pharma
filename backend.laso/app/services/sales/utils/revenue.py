"""Shared sale-revenue semantics for reports and statistics.

A sale is finalized once it reaches ``completed``. Refunds move the sale to
``partially_refunded`` or ``refunded`` without returning it to ``completed``,
so finalized sales include all three statuses. Recognized revenue subtracts
``refund_amount`` from ``total_amount``. Draft and cancelled sales are never
recognized.
"""
from __future__ import annotations

from sqlalchemy import case, func
from sqlalchemy.sql.elements import ColumnElement

from app.models.sales.sales_model import Sale


FINALIZED_SALE_STATUSES = ("completed", "partially_refunded", "refunded")
REFUNDED_SALE_STATUSES = ("partially_refunded", "refunded")


def finalized_sale_status_clause() -> ColumnElement[bool]:
    return Sale.status.in_(FINALIZED_SALE_STATUSES)


def net_sale_revenue_expr() -> ColumnElement:
    return Sale.total_amount - func.coalesce(Sale.refund_amount, 0)


def refunded_sale_flag_expr() -> ColumnElement:
    return case(
        (Sale.status.in_(REFUNDED_SALE_STATUSES), 1),
        else_=0,
    )
