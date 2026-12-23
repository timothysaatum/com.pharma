from __future__ import annotations

import uuid
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal

import pytest

from app.models.inventory.branch_inventory import BranchInventory, DrugBatch
from app.models.inventory.inventory_model import Drug
from app.models.inventory.stock_lease import StockLease
from app.schemas.inventory_schemas import BranchInventoryResponse
from app.services.inventory.inventory_service import InventoryService
from app.utils.pagination import PaginationParams


async def _seed_inventory(
    db,
    organization,
    branch,
    *,
    quantity: int,
    reserved: int = 0,
    unexpired: int = 0,
    expired: int = 0,
    leased: int = 0,
):
    drug = Drug(
        organization_id=organization.id,
        sku=f"AVAIL-{uuid.uuid4().hex[:8]}",
        name=f"Availability Drug {uuid.uuid4().hex[:8]}",
        generic_name="Availability",
        drug_type="otc",
        dosage_form="tablet",
        strength="10 mg",
        unit_price=Decimal("10.00"),
        cost_price=Decimal("5.00"),
    )
    db.add(drug)
    await db.flush()

    db.add(
        BranchInventory(
            branch_id=branch.id,
            drug_id=drug.id,
            quantity=quantity,
            reserved_quantity=reserved,
        )
    )

    if unexpired:
        db.add(
            DrugBatch(
                branch_id=branch.id,
                drug_id=drug.id,
                batch_number=f"VALID-{uuid.uuid4().hex[:8]}",
                quantity=unexpired,
                remaining_quantity=unexpired,
                expiry_date=date.today() + timedelta(days=365),
            )
        )
    if expired:
        db.add(
            DrugBatch(
                branch_id=branch.id,
                drug_id=drug.id,
                batch_number=f"EXPIRED-{uuid.uuid4().hex[:8]}",
                quantity=expired,
                remaining_quantity=expired,
                expiry_date=date.today() - timedelta(days=1),
            )
        )
    if leased:
        db.add(
            StockLease(
                branch_id=branch.id,
                drug_id=drug.id,
                terminal_id="other-terminal",
                leased_quantity=leased,
                consumed_quantity=0,
                expires_at=datetime.now(timezone.utc) + timedelta(minutes=30),
                status="active",
            )
        )

    await db.commit()
    return drug


async def _fetch_item(db, branch_id, drug_id):
    result = await InventoryService.get_branch_inventory_paginated(
        db,
        branch_id=branch_id,
        pagination=PaginationParams(page=1, page_size=10),
        drug_id=drug_id,
    )
    assert result.total == 1
    return result.items[0]


@pytest.mark.asyncio
async def test_available_excludes_expired_leased_and_reserved_stock(db, setup_test_data):
    organization, branch = setup_test_data[0], setup_test_data[1]
    drug = await _seed_inventory(
        db,
        organization,
        branch,
        quantity=150,
        reserved=10,
        unexpired=100,
        expired=50,
        leased=20,
    )

    item = await _fetch_item(db, branch.id, drug.id)

    assert item.quantity == 150
    assert item.sellable_quantity == 80
    assert item.reserved_quantity == 10
    assert item.available_quantity == 70


@pytest.mark.asyncio
async def test_available_equals_total_when_nothing_is_reserved_or_leased(db, setup_test_data):
    organization, branch = setup_test_data[0], setup_test_data[1]
    drug = await _seed_inventory(
        db,
        organization,
        branch,
        quantity=120,
        reserved=0,
        unexpired=120,
    )

    item = await _fetch_item(db, branch.id, drug.id)

    assert item.quantity == 120
    assert item.sellable_quantity == 120
    assert item.available_quantity == 120


@pytest.mark.asyncio
async def test_available_is_zero_when_fully_reserved(db, setup_test_data):
    organization, branch = setup_test_data[0], setup_test_data[1]
    drug = await _seed_inventory(
        db,
        organization,
        branch,
        quantity=100,
        reserved=100,
        unexpired=100,
    )

    item = await _fetch_item(db, branch.id, drug.id)

    assert item.quantity == 100
    assert item.sellable_quantity == 100
    assert item.available_quantity == 0


@pytest.mark.asyncio
async def test_available_is_zero_when_only_expired_batches_remain(db, setup_test_data):
    organization, branch = setup_test_data[0], setup_test_data[1]
    drug = await _seed_inventory(
        db,
        organization,
        branch,
        quantity=50,
        reserved=0,
        expired=50,
    )

    item = await _fetch_item(db, branch.id, drug.id)

    assert item.quantity == 50
    assert item.sellable_quantity == 0
    assert item.available_quantity == 0


@pytest.mark.asyncio
async def test_low_stock_filter_uses_available_not_on_hand(db, setup_test_data):
    organization, branch = setup_test_data[0], setup_test_data[1]
    await _seed_inventory(
        db,
        organization,
        branch,
        quantity=50,
        reserved=0,
        expired=50,
    )

    result = await InventoryService.get_branch_inventory_paginated(
        db,
        branch_id=branch.id,
        pagination=PaginationParams(page=1, page_size=10),
        low_stock_only=True,
    )

    assert result.total == 1
    assert result.items[0].available_quantity == 0


@pytest.mark.asyncio
async def test_low_stock_filter_excludes_healthy_available_stock(db, setup_test_data):
    organization, branch = setup_test_data[0], setup_test_data[1]
    await _seed_inventory(
        db,
        organization,
        branch,
        quantity=120,
        reserved=0,
        unexpired=120,
    )

    result = await InventoryService.get_branch_inventory_paginated(
        db,
        branch_id=branch.id,
        pagination=PaginationParams(page=1, page_size=10),
        low_stock_only=True,
    )

    assert result.total == 0


@pytest.mark.asyncio
async def test_low_stock_filter_accounts_for_active_leases(db, setup_test_data):
    organization, branch = setup_test_data[0], setup_test_data[1]
    await _seed_inventory(
        db,
        organization,
        branch,
        quantity=100,
        reserved=0,
        unexpired=100,
        leased=95,
    )

    result = await InventoryService.get_branch_inventory_paginated(
        db,
        branch_id=branch.id,
        pagination=PaginationParams(page=1, page_size=10),
        low_stock_only=True,
    )

    assert result.total == 1
    assert result.items[0].available_quantity == 5


def _response(**overrides):
    now = datetime.now(timezone.utc)
    payload = {
        "id": uuid.uuid4(),
        "branch_id": uuid.uuid4(),
        "drug_id": uuid.uuid4(),
        "quantity": 100,
        "reserved_quantity": 10,
        "location": None,
        "selling_price": None,
        "created_at": now,
        "updated_at": now,
        "sync_status": "synced",
        "sync_version": 1,
    }
    payload.update(overrides)
    return BranchInventoryResponse(**payload)


def test_response_available_uses_explicit_sellable_quantity():
    payload = _response(quantity=150, reserved_quantity=10, sellable_quantity=80)

    assert payload.available_quantity == 70


def test_response_available_falls_back_to_quantity_when_sellable_is_not_populated():
    payload = _response(quantity=100, reserved_quantity=10)

    assert payload.available_quantity == 90


def test_response_available_treats_explicit_zero_sellable_as_zero():
    payload = _response(quantity=100, reserved_quantity=0, sellable_quantity=0)

    assert payload.available_quantity == 0


def test_response_available_uses_sellable_after_model_copy_update():
    payload = _response(quantity=150, reserved_quantity=10).model_copy(
        update={"sellable_quantity": 80}
    )

    assert payload.available_quantity == 70
