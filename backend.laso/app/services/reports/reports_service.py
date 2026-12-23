"""
Reports Service
===============
Provides analytics and reporting endpoints for sales, inventory, and financial data.

Reports Support:
1. Daily Sales Summary — revenue by date, branch, contract, cashier
2. Contract Performance — discount usage, sales metrics by contract
3. Inventory Alerts — low stock, expiry warnings
4. Customer History — loyalty tier, top customers
5. Drug Turnover — units sold, revenue by drug and period
"""

from __future__ import annotations
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from typing import Dict, List, Optional, Any
import uuid

from fastapi import HTTPException, status
from sqlalchemy import select, func, and_, case, String, Integer, Float
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.models.sales.sales_model import Sale, SaleItem
from app.models.inventory.branch_inventory import BranchInventory, DrugBatch, StockAdjustment
from app.models.inventory.inventory_model import Drug, DrugCategory
from app.models.pharmacy.pharmacy_model import Branch, Organization
from app.models.customer.customer_model import Customer
from app.models.pricing.pricing_model import PriceContract
from app.models.system_md.sys_models import SystemAlert
from app.models.user.user_model import User
from app.services.sales.utils.revenue import (
    finalized_sale_status_clause,
    net_sale_revenue_expr,
    refunded_sale_flag_expr,
)
from app.utils.pagination import PaginatedResponse, Paginator, PaginationParams
from app.schemas.reports_schemas import DailySalesSummaryRow, DrugTurnoverRow


class ReportsService:
    """Stateless reports service."""

    @staticmethod
    async def get_daily_sales_summary(
        db: AsyncSession,
        organization_id: uuid.UUID,
        start_date: date,
        end_date: date,
        branch_id: Optional[uuid.UUID] = None,
        branch_ids: Optional[List[uuid.UUID]] = None,
        contract_id: Optional[uuid.UUID] = None,
        cashier_id: Optional[uuid.UUID] = None,
        pagination: Optional[PaginationParams] = None,
    ) -> PaginatedResponse[DailySalesSummaryRow]:
        """
        Daily sales summary grouped by date, branch, contract, and cashier.
        
        Returns aggregated sales metrics:
        - Transaction count
        - Gross revenue (subtotal)
        - Total discounts
        - Total tax
        - Net revenue
        - Refund count
        """
        filters = [
            Sale.organization_id == organization_id,
            func.date(Sale.created_at) >= start_date,
            func.date(Sale.created_at) <= end_date,
            finalized_sale_status_clause(),
        ]
        if branch_id:
            filters.append(Sale.branch_id == branch_id)
        elif branch_ids is not None:
            filters.append(Sale.branch_id.in_(branch_ids))
        if contract_id:
            filters.append(Sale.price_contract_id == contract_id)
        if cashier_id:
            filters.append(Sale.cashier_id == cashier_id)

        sale_rows = (
            select(
                Sale.id.label("sale_id"),
                func.date(Sale.created_at).label("sale_date"),
                Sale.branch_id.label("branch_id"),
                Sale.price_contract_id.label("price_contract_id"),
                Sale.cashier_id.label("cashier_id"),
                Sale.subtotal.label("subtotal"),
                Sale.discount_amount.label("discount_amount"),
                Sale.tax_amount.label("tax_amount"),
                net_sale_revenue_expr().label("net_revenue"),
                refunded_sale_flag_expr().label("is_refund"),
            )
            .where(*filters)
            .subquery()
        )

        item_rows = (
            select(
                SaleItem.sale_id.label("sale_id"),
                func.coalesce(func.sum(SaleItem.quantity), 0).label("total_items"),
            )
            .join(Sale, Sale.id == SaleItem.sale_id)
            .where(*filters)
            .group_by(SaleItem.sale_id)
            .subquery()
        )

        stmt = (
            select(
                func.cast(sale_rows.c.sale_date, String).label("sale_date"),
                func.cast(sale_rows.c.branch_id, String).label("branch_id"),
                Branch.name.label("branch_name"),
                func.cast(sale_rows.c.price_contract_id, String).label("contract_id"),
                PriceContract.contract_name,
                func.cast(sale_rows.c.cashier_id, String).label("cashier_id"),
                User.full_name.label("cashier_name"),
                func.count(sale_rows.c.sale_id).label("transaction_count"),
                func.cast(func.sum(sale_rows.c.subtotal), Float).label("gross_revenue"),
                func.cast(func.sum(sale_rows.c.discount_amount), Float).label("total_discount"),
                func.cast(func.sum(sale_rows.c.tax_amount), Float).label("total_tax"),
                func.cast(func.sum(sale_rows.c.net_revenue), Float).label("net_revenue"),
                func.cast(
                    func.coalesce(func.sum(item_rows.c.total_items), 0),
                    Integer,
                ).label("total_items"),
                func.cast(func.sum(sale_rows.c.is_refund), Integer).label("refund_count"),
            )
            .select_from(sale_rows)
            .join(Branch, sale_rows.c.branch_id == Branch.id)
            .join(User, sale_rows.c.cashier_id == User.id)
            .outerjoin(
                PriceContract,
                sale_rows.c.price_contract_id == PriceContract.id,
            )
            .outerjoin(item_rows, item_rows.c.sale_id == sale_rows.c.sale_id)
            .group_by(
                sale_rows.c.sale_date,
                sale_rows.c.branch_id,
                Branch.name,
                sale_rows.c.price_contract_id,
                PriceContract.contract_name,
                sale_rows.c.cashier_id,
                User.full_name,
            )
            .order_by(sale_rows.c.sale_date.desc())
        )

        paginator = Paginator(db)
        return await paginator.paginate_rows(
            stmt,
            pagination or PaginationParams(),
            schema=DailySalesSummaryRow
        )

    @staticmethod
    async def get_contract_performance(
        db: AsyncSession,
        organization_id: uuid.UUID,
        start_date: date,
        end_date: date,
        contract_id: Optional[uuid.UUID] = None,
        branch_id: Optional[uuid.UUID] = None,
        branch_ids: Optional[List[uuid.UUID]] = None,
    ) -> List[Dict[str, Any]]:
        """
        Contract performance metrics: revenue, discount usage, customer count.
        """
        stmt = (
            select(
                PriceContract.id,
                PriceContract.contract_code,
                PriceContract.contract_name,
                PriceContract.contract_type,
                func.count(func.distinct(Sale.id)).label("sales_count"),
                func.sum(net_sale_revenue_expr()).label("revenue"),
                func.sum(Sale.discount_amount).label("discount_given"),
                func.avg(Sale.discount_amount).label("avg_discount"),
                func.count(func.distinct(Sale.customer_id)).label("customer_count"),
            )
            .select_from(PriceContract)
            .join(Sale, Sale.price_contract_id == PriceContract.id)
            .where(
                PriceContract.organization_id == organization_id,
                func.date(Sale.created_at) >= start_date,
                func.date(Sale.created_at) <= end_date,
                finalized_sale_status_clause(),
            )
        )

        if contract_id:
            stmt = stmt.where(PriceContract.id == contract_id)
        if branch_id:
            stmt = stmt.where(Sale.branch_id == branch_id)
        elif branch_ids is not None:
            stmt = stmt.where(Sale.branch_id.in_(branch_ids))

        stmt = stmt.group_by(
            PriceContract.id,
            PriceContract.contract_code,
            PriceContract.contract_name,
            PriceContract.contract_type,
        ).order_by(func.sum(net_sale_revenue_expr()).desc().nullsfirst())

        result = await db.execute(stmt)
        rows = result.fetchall()

        return [
            {
                "contract_id": str(row.id),
                "contract_code": row.contract_code,
                "contract_name": row.contract_name,
                "contract_type": row.contract_type,
                "sales_count": row.sales_count,
                "revenue": float(row.revenue or 0),
                "discount_given": float(row.discount_given or 0),
                "avg_discount": float(row.avg_discount or 0) if row.avg_discount else 0,
                "customer_count": row.customer_count,
            }
            for row in rows
        ]

    @staticmethod
    async def get_inventory_alerts(
        db: AsyncSession,
        organization_id: uuid.UUID,
        branch_id: Optional[uuid.UUID] = None,
        branch_ids: Optional[List[uuid.UUID]] = None,
        alert_types: Optional[List[str]] = None,  # ['LOW_STOCK', 'EXPIRING_SOON', 'EXPIRED']
    ) -> List[Dict[str, Any]]:
        """
        Inventory alerts: low stock, expiry warnings.
        """
        if alert_types is None:
            alert_types = ["LOW_STOCK", "EXPIRING_SOON", "EXPIRED"]

        alerts = []

        # Low stock alerts
        if "LOW_STOCK" in alert_types:
            stmt = (
                select(
                    BranchInventory.id,
                    BranchInventory.branch_id,
                    Branch.name.label("branch_name"),
                    Drug.id.label("drug_id"),
                    Drug.name.label("drug_name"),
                    Drug.sku,
                    Drug.reorder_level,
                    BranchInventory.quantity,
                    func.cast(func.coalesce(None, "LOW_STOCK"), String).label("alert_type"),
                )
                .join(Branch, BranchInventory.branch_id == Branch.id)
                .join(Drug, BranchInventory.drug_id == Drug.id)
                .where(
                    Drug.organization_id == organization_id,
                    (BranchInventory.quantity - BranchInventory.reserved_quantity) <= Drug.reorder_level,
                )
            )
            if branch_id:
                stmt = stmt.where(BranchInventory.branch_id == branch_id)
            elif branch_ids is not None:
                stmt = stmt.where(BranchInventory.branch_id.in_(branch_ids))

            result = await db.execute(stmt)
            for row in result.fetchall():
                alerts.append(
                    {
                        "inventory_id": str(row.id),
                        "branch_id": str(row.branch_id),
                        "branch_name": row.branch_name,
                        "drug_id": str(row.drug_id),
                        "drug_name": row.drug_name,
                        "drug_sku": row.sku,
                        "current_quantity": row.quantity,
                        "reorder_level": row.reorder_level,
                        "alert_type": row.alert_type,
                    }
                )

        # Expiry alerts
        today = date.today()
        thirty_days_later = today + timedelta(days=30)

        if "EXPIRING_SOON" in alert_types or "EXPIRED" in alert_types:
            stmt = (
                select(
                    DrugBatch.id,
                    DrugBatch.branch_id,
                    Branch.name.label("branch_name"),
                    Drug.id.label("drug_id"),
                    Drug.name.label("drug_name"),
                    Drug.sku,
                    DrugBatch.batch_number,
                    DrugBatch.expiry_date.label("batch_expiry_date"),
                    DrugBatch.remaining_quantity,
                    func.cast(case(
                        (DrugBatch.expiry_date < today, "EXPIRED"),
                        else_="EXPIRING_SOON"
                    ), String).label("alert_type"),
                )
                .join(Drug, DrugBatch.drug_id == Drug.id)
                .join(Branch, DrugBatch.branch_id == Branch.id)
                .where(
                    Drug.organization_id == organization_id,
                    DrugBatch.expiry_date <= thirty_days_later,
                )
            )
            if branch_id:
                stmt = stmt.where(DrugBatch.branch_id == branch_id)
            elif branch_ids is not None:
                stmt = stmt.where(DrugBatch.branch_id.in_(branch_ids))

            result = await db.execute(stmt)
            for row in result.fetchall():
                if row.alert_type in alert_types:
                    alerts.append(
                        {
                            "batch_id": str(row.id),
                            "branch_id": str(row.branch_id),
                            "branch_name": row.branch_name,
                            "drug_id": str(row.drug_id),
                            "drug_name": row.drug_name,
                            "drug_sku": row.sku,
                            "batch_number": row.batch_number,
                            "expiry_date": str(row.batch_expiry_date),
                            "remaining_quantity": row.remaining_quantity,
                            "alert_type": row.alert_type,
                        }
                    )

        return alerts

    @staticmethod
    async def get_top_customers(
        db: AsyncSession,
        organization_id: uuid.UUID,
        start_date: date,
        end_date: date,
        limit: int = 50,
        branch_id: Optional[uuid.UUID] = None,
        branch_ids: Optional[List[uuid.UUID]] = None,
    ) -> List[Dict[str, Any]]:
        """
        Top customers by revenue, loyalty tier, purchase count.
        """
        stmt = (
            select(
                Customer.id,
                (Customer.first_name + " " + Customer.last_name).label("customer_name"),
                Customer.phone,
                Customer.loyalty_tier,
                Customer.loyalty_points,
                func.count(Sale.id).label("purchase_count"),
                func.sum(net_sale_revenue_expr()).label("total_spent"),
                func.max(Sale.created_at).label("last_purchase"),
                func.count(func.distinct(func.date(Sale.created_at))).label(
                    "visit_days"
                ),
            )
            .select_from(Customer)
            .outerjoin(Sale, Customer.id == Sale.customer_id)
            .where(
                Customer.organization_id == organization_id,
                func.date(Sale.created_at) >= start_date,
                func.date(Sale.created_at) <= end_date,
                finalized_sale_status_clause(),
            )
        )

        if branch_id:
            stmt = stmt.where(Sale.branch_id == branch_id)
        elif branch_ids is not None:
            stmt = stmt.where(Sale.branch_id.in_(branch_ids))

        stmt = (
            stmt
            .group_by(
                Customer.id,
                Customer.first_name,
                Customer.last_name,
                Customer.phone,
                Customer.loyalty_tier,
                Customer.loyalty_points,
            )
            .order_by(func.sum(net_sale_revenue_expr()).desc().nullsfirst())
            .limit(limit)
        )

        result = await db.execute(stmt)
        return [
            {
                "customer_id": str(row.id),
                "customer_name": row.customer_name,
                "phone": row.phone,
                "loyalty_tier": row.loyalty_tier,
                "loyalty_points": row.loyalty_points,
                "purchase_count": row.purchase_count,
                "total_spent": float(row.total_spent or 0),
                "last_purchase": str(row.last_purchase) if row.last_purchase else None,
                "visit_days": row.visit_days,
            }
            for row in result.fetchall()
        ]

    @staticmethod
    async def get_drug_turnover(
        db: AsyncSession,
        organization_id: uuid.UUID,
        start_date: date,
        end_date: date,
        branch_id: Optional[uuid.UUID] = None,
        branch_ids: Optional[List[uuid.UUID]] = None,
        pagination: Optional[PaginationParams] = None,
    ) -> PaginatedResponse[DrugTurnoverRow]:
        """
        Drug turnover: units sold, revenue, transaction count by drug and period.
        """
        stmt = (
            select(
                func.cast(Drug.id, String).label("drug_id"),
                Drug.name.label("drug_name"),
                Drug.sku.label("drug_sku"),
                DrugCategory.name.label("category"),
                func.cast(func.sum(SaleItem.quantity), Integer).label("units_sold"),
                func.cast(func.sum(SaleItem.total_price), Float).label("revenue"),
                func.count(func.distinct(Sale.id)).label("transaction_count"),
                func.cast(func.avg(SaleItem.unit_price), Float).label("avg_selling_price"),
            )
            .join(SaleItem, SaleItem.drug_id == Drug.id)
            .join(Sale, SaleItem.sale_id == Sale.id)
            .outerjoin(DrugCategory, Drug.category_id == DrugCategory.id)
            .where(
                Drug.organization_id == organization_id,
                func.date(Sale.created_at) >= start_date,
                func.date(Sale.created_at) <= end_date,
                Sale.status == "completed",
            )
        )

        if branch_id:
            stmt = stmt.where(Sale.branch_id == branch_id)
        elif branch_ids is not None:
            stmt = stmt.where(Sale.branch_id.in_(branch_ids))

        stmt = (
            stmt.group_by(
                Drug.id,
                Drug.name,
                Drug.sku,
                DrugCategory.name,
            )
            .order_by(func.sum(SaleItem.quantity).desc().nullsfirst())
        )

        paginator = Paginator(db)
        return await paginator.paginate_rows(
            stmt,
            pagination or PaginationParams(),
            schema=DrugTurnoverRow
        )
