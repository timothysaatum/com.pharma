"""
Integration tests for various price contract types during sale processing.
"""

import pytest
from datetime import date, datetime, timezone, timedelta
from decimal import Decimal
import uuid
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.sales.sales_model import Sale, SaleItem
from app.models.inventory.branch_inventory import BranchInventory, DrugBatch
from app.models.inventory.inventory_model import Drug
from app.models.pharmacy.pharmacy_model import Branch, Organization
from app.models.customer.customer_model import Customer
from app.models.user.user_model import User
from app.models.pricing.pricing_model import PriceContract, PriceContractItem
from app.models.prescriptions.prescription_model import Prescription
from app.schemas.sales_schemas import SaleCreate, SaleItemCreate
from app.services.sales.sales_service import SalesService
from app.services.contracts.contract_verification_tokens import create_contract_verification_token


@pytest.mark.asyncio
class TestPriceContractsIntegration:
    """Test suite for processing sales with different price contracts."""

    async def setup_sale_data(self, db, setup_test_data, contract_type, discount_pct=Decimal("10.00")):
        org, branch, user, drugs, customer = setup_test_data

        # Create contract
        contract = PriceContract(
            id=uuid.uuid4(),
            organization_id=org.id,
            contract_code=f"TEST-{contract_type.upper()}",
            contract_name=f"Test {contract_type.capitalize()} Contract",
            contract_type=contract_type,
            discount_percentage=float(discount_pct),
            effective_from=date.today() - timedelta(days=1),
            status="active",
            is_active=True,
            created_by=user.id,
        )
        db.add(contract)

        # Setup inventory and batch
        batch = DrugBatch(
            id=uuid.uuid4(),
            drug_id=drugs[0].id,
            branch_id=branch.id,
            batch_number="BATCH001",
            expiry_date=date.today() + timedelta(days=365),
            quantity=100,
            remaining_quantity=100,
        )
        db.add(batch)

        inventory = BranchInventory(
            id=uuid.uuid4(),
            branch_id=branch.id,
            drug_id=drugs[0].id,
            quantity=100,
            reserved_quantity=0,
            selling_price=Decimal("100.00"),
        )
        db.add(inventory)
        await db.commit()

        return contract

    async def test_insurance_contract_processing(self, db: AsyncSession, setup_test_data):
        """Test insurance contract with copay and covered amounts."""
        org, branch, user, drugs, customer = setup_test_data
        contract = await self.setup_sale_data(db, setup_test_data, "insurance", Decimal("20.00"))

        # Add copay percentage to contract
        contract.copay_percentage = 20.00
        await db.commit()

        # Generate a contract verification token (required for insurance contracts)
        token, _ = create_contract_verification_token(
            organization_id=org.id,
            contract_id=contract.id,
            branch_id=branch.id,
            customer_id=customer.id,
            drug_ids=[drugs[0].id],
            user_id=user.id,
        )

        sale_data = SaleCreate(
            branch_id=branch.id,
            price_contract_id=contract.id,
            contract_verification_token=token,
            customer_id=customer.id,
            items=[
                SaleItemCreate(
                    drug_id=drugs[0].id,
                    quantity=1,
                )
            ],
            payment_method="insurance",
            insurance_verified=True,
            insurance_claim_number="CLAIM-001",
        )

        response = await SalesService.process_sale(db, sale_data, user)
        sale = response.sale

        # Price=100, Discount=20% -> Total=80
        # Copay=20% of 80 -> 16
        # Insurance Covered = 80 - 16 = 64
        assert sale.total_amount == Decimal("80.00")
        assert sale.patient_copay_amount == Decimal("16.00")
        assert sale.insurance_covered_amount == Decimal("64.00")
        assert sale.insurance_claim_number == "CLAIM-001"

    async def test_corporate_contract_processing(self, db: AsyncSession, setup_test_data):
        """Test corporate contract processing."""
        org, branch, user, drugs, customer = setup_test_data
        contract = await self.setup_sale_data(db, setup_test_data, "corporate", Decimal("15.00"))

        sale_data = SaleCreate(
            branch_id=branch.id,
            price_contract_id=contract.id,
            customer_id=customer.id,
            items=[
                SaleItemCreate(
                    drug_id=drugs[0].id,
                    quantity=2,
                )
            ],
            payment_method="credit",
        )

        response = await SalesService.process_sale(db, sale_data, user)
        sale = response.sale

        # Price=100*2=200, Discount=15% of 200 = 30 -> Total=170
        assert sale.total_amount == Decimal("170.00")
        assert sale.total_discount_amount == Decimal("30.00")
        assert sale.amount_paid == Decimal("170.00")
        assert sale.change_amount == Decimal("0.00")
        assert sale.patient_copay_amount is None
        assert sale.insurance_covered_amount is None

    @pytest.mark.parametrize(
        "contract_type,payment_method",
        [
            ("corporate", "credit"),
            ("staff", "cash"),
            ("senior_citizen", "cash"),
            ("wholesale", "cash"),
            ("promotional", "cash"),
        ],
    )
    async def test_non_standard_contract_with_prescription(
        self,
        db: AsyncSession,
        setup_test_data,
        contract_type,
        payment_method,
    ):
        """Every non-standard contract can process a valid Rx transaction."""
        org, branch, user, drugs, customer = setup_test_data
        drugs[0].requires_prescription = True
        contract = await self.setup_sale_data(
            db,
            setup_test_data,
            contract_type,
            Decimal("10.00"),
        )
        prescription = Prescription(
            id=uuid.uuid4(),
            organization_id=org.id,
            branch_id=branch.id,
            customer_id=customer.id,
            prescription_number=f"RX-{contract_type.upper()}",
            prescriber_name="Dr. Contract Test",
            prescriber_license="TEST-RX-001",
            issue_date=date.today(),
            expiry_date=date.today() + timedelta(days=30),
            medications=[{"drug_id": str(drugs[0].id), "quantity": 5}],
            refills_allowed=2,
            refills_remaining=2,
            status="active",
        )
        db.add(prescription)
        await db.commit()

        response = await SalesService.process_sale(
            db,
            SaleCreate(
                branch_id=branch.id,
                price_contract_id=contract.id,
                customer_id=customer.id,
                prescription_id=prescription.id,
                items=[SaleItemCreate(drug_id=drugs[0].id, quantity=1)],
                payment_method=payment_method,
            ),
            user,
        )

        assert response.success
        assert response.sale.total_amount == Decimal("90.00")
        assert response.sale.amount_paid == Decimal("90.00")
        await db.refresh(prescription)
        # refills_allowed counts refills after the initial dispense.
        assert prescription.refills_remaining == 2

    async def test_staff_contract_processing(self, db: AsyncSession, setup_test_data):
        """Test staff contract processing."""
        org, branch, user, drugs, customer = setup_test_data
        contract = await self.setup_sale_data(db, setup_test_data, "staff", Decimal("50.00"))

        sale_data = SaleCreate(
            branch_id=branch.id,
            price_contract_id=contract.id,
            customer_id=customer.id,
            items=[
                SaleItemCreate(
                    drug_id=drugs[0].id,
                    quantity=1,
                )
            ],
            payment_method="cash",
        )

        response = await SalesService.process_sale(db, sale_data, user)
        assert response.sale.total_amount == Decimal("50.00")

    async def test_wholesale_contract_processing(self, db: AsyncSession, setup_test_data):
        """Test wholesale contract requires registered customer."""
        org, branch, user, drugs, customer = setup_test_data
        contract = await self.setup_sale_data(db, setup_test_data, "wholesale", Decimal("25.00"))

        # Test without customer fails
        sale_data_no_cust = SaleCreate(
            branch_id=branch.id,
            price_contract_id=contract.id,
            customer_name="Walk-in",
            items=[SaleItemCreate(drug_id=drugs[0].id, quantity=10)],
            payment_method="cash",
        )

        with pytest.raises(Exception) as exc:
            await SalesService.process_sale(db, sale_data_no_cust, user)
        assert "Wholesale contracts require a registered customer" in str(exc.value)

    async def test_contract_with_fixed_price_override(self, db: AsyncSession, setup_test_data):
        """Test contract with a fixed price override for a specific drug."""
        org, branch, user, drugs, customer = setup_test_data
        contract = await self.setup_sale_data(db, setup_test_data, "standard", Decimal("0.00"))

        # Create fixed price override
        override = PriceContractItem(
            id=uuid.uuid4(),
            contract_id=contract.id,
            drug_id=drugs[0].id,
            fixed_price=75.00,
        )
        db.add(override)
        await db.commit()

        sale_data = SaleCreate(
            branch_id=branch.id,
            price_contract_id=contract.id,
            customer_id=customer.id,
            items=[SaleItemCreate(drug_id=drugs[0].id, quantity=2)],
            payment_method="cash",
        )

        response = await SalesService.process_sale(db, sale_data, user)
        # Fixed price 75 * 2 = 150 (instead of 100 * 2 = 200)
        assert response.sale.total_amount == Decimal("150.00")
        assert response.sale.total_discount_amount == Decimal("50.00")

    async def test_sale_without_explicit_contract_falls_back_to_org_default(
        self, db: AsyncSession, setup_test_data
    ):
        """
        Regression coverage for docs/reviews/2026-08-05-live-deployment-orchestration-report.md:
        a cashier ringing up a plain walk-in sale never picks a
        price_contract_id explicitly. Before this fix, load_and_validate_contract
        had no None-handling at all, so EVERY sale without an explicit
        contract 404'd — including the most basic cash sale, live-discovered
        while orchestrating a fresh deployment end-to-end. The org's
        is_default_contract must be resolved automatically instead.
        """
        org, branch, user, drugs, customer = setup_test_data

        default_contract = PriceContract(
            id=uuid.uuid4(),
            organization_id=org.id,
            contract_code="STANDARD",
            contract_name="Standard Pricing",
            contract_type="standard",
            is_default_contract=True,
            discount_percentage=0,
            applies_to_all_branches=True,
            effective_from=date.today() - timedelta(days=1),
            status="active",
            is_active=True,
            created_by=user.id,
        )
        db.add(default_contract)

        batch = DrugBatch(
            id=uuid.uuid4(), drug_id=drugs[0].id, branch_id=branch.id,
            batch_number="BATCH-DEFAULT", expiry_date=date.today() + timedelta(days=365),
            quantity=100, remaining_quantity=100,
        )
        db.add(batch)
        inventory = BranchInventory(
            id=uuid.uuid4(), branch_id=branch.id, drug_id=drugs[0].id,
            quantity=100, reserved_quantity=0, selling_price=Decimal("100.00"),
        )
        db.add(inventory)
        await db.commit()

        sale_data = SaleCreate(
            branch_id=branch.id,
            items=[SaleItemCreate(drug_id=drugs[0].id, quantity=1)],
            payment_method="cash",
            amount_paid=Decimal("100.00"),
        )

        response = await SalesService.process_sale(db, sale_data, user)
        assert response.sale.total_amount == Decimal("100.00")
        assert response.sale.price_contract_id == default_contract.id

    async def test_explicit_contract_event_payload_carries_snapshot(
        self, db: AsyncSession, setup_test_data
    ):
        org, branch, user, drugs, customer = setup_test_data
        contract = await self.setup_sale_data(
            db, setup_test_data, "corporate", Decimal("15.00")
        )

        sale_data = SaleCreate(
            branch_id=branch.id,
            price_contract_id=contract.id,
            customer_id=customer.id,
            items=[SaleItemCreate(drug_id=drugs[0].id, quantity=1)],
            payment_method="credit",
        )
        response = await SalesService.process_sale(db, sale_data, user)

        row = (
            await db.execute(
                text(
                    "SELECT payload FROM event_log"
                    " WHERE org_id = :org_id"
                    "   AND aggregate_id = :sale_id"
                    "   AND event_type = 'sale_created'"
                ),
                {
                    "org_id": str(org.id),
                    "sale_id": str(response.sale.id),
                },
            )
        ).fetchone()
        assert row is not None
        payload = row.payload
        assert payload["price_contract_id"] == str(contract.id)
        assert payload["contract_name"] == contract.contract_name
        assert payload["contract_type"] == "corporate"
        assert payload["contract_discount_percentage"] == 15.0
        assert payload["contract_resolution"] == "client"

    async def test_default_contract_event_payload_is_marked_server_default(
        self, db: AsyncSession, setup_test_data
    ):
        org, branch, user, drugs, customer = setup_test_data
        default_contract = PriceContract(
            id=uuid.uuid4(),
            organization_id=org.id,
            contract_code="STANDARD",
            contract_name="Standard Pricing",
            contract_type="standard",
            is_default_contract=True,
            discount_percentage=0,
            applies_to_all_branches=True,
            effective_from=date.today() - timedelta(days=1),
            status="active",
            is_active=True,
            created_by=user.id,
        )
        db.add(default_contract)
        db.add(
            DrugBatch(
                id=uuid.uuid4(),
                drug_id=drugs[0].id,
                branch_id=branch.id,
                batch_number="BATCH-EVENT-DEFAULT",
                expiry_date=date.today() + timedelta(days=365),
                quantity=100,
                remaining_quantity=100,
            )
        )
        db.add(
            BranchInventory(
                id=uuid.uuid4(),
                branch_id=branch.id,
                drug_id=drugs[0].id,
                quantity=100,
                reserved_quantity=0,
                selling_price=Decimal("100.00"),
            )
        )
        await db.commit()

        sale_data = SaleCreate(
            branch_id=branch.id,
            items=[SaleItemCreate(drug_id=drugs[0].id, quantity=1)],
            payment_method="cash",
            amount_paid=Decimal("100.00"),
        )
        response = await SalesService.process_sale(db, sale_data, user)

        row = (
            await db.execute(
                text(
                    "SELECT payload FROM event_log"
                    " WHERE org_id = :org_id"
                    "   AND aggregate_id = :sale_id"
                    "   AND event_type = 'sale_created'"
                ),
                {
                    "org_id": str(org.id),
                    "sale_id": str(response.sale.id),
                },
            )
        ).fetchone()
        assert row is not None
        payload = row.payload
        assert payload["price_contract_id"] == str(default_contract.id)
        assert payload["contract_name"] == "Standard Pricing"
        assert payload["contract_resolution"] == "server_default"

    async def test_sale_without_contract_and_without_org_default_gives_actionable_error(
        self, db: AsyncSession, setup_test_data
    ):
        """No price_contract_id given, and the org has no default contract
        configured — must fail with a clear, actionable message instead of
        the generic 'not found' (which would look like a client bug rather
        than a missing org setup step)."""
        org, branch, user, drugs, customer = setup_test_data

        batch = DrugBatch(
            id=uuid.uuid4(), drug_id=drugs[0].id, branch_id=branch.id,
            batch_number="BATCH-NODEFAULT", expiry_date=date.today() + timedelta(days=365),
            quantity=100, remaining_quantity=100,
        )
        db.add(batch)
        inventory = BranchInventory(
            id=uuid.uuid4(), branch_id=branch.id, drug_id=drugs[0].id,
            quantity=100, reserved_quantity=0, selling_price=Decimal("100.00"),
        )
        db.add(inventory)
        await db.commit()

        sale_data = SaleCreate(
            branch_id=branch.id,
            items=[SaleItemCreate(drug_id=drugs[0].id, quantity=1)],
            payment_method="cash",
            amount_paid=Decimal("100.00"),
        )

        with pytest.raises(Exception) as exc_info:
            await SalesService.process_sale(db, sale_data, user)
        assert "default" in str(exc_info.value).lower()
