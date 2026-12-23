from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
import uuid

import pytest
from fastapi import HTTPException

from app.schemas.sales_schemas import SaleCreate, SaleItemCreate
from app.services.sales.sales_service import SalesService


def _db_with_items(*, default_contract_id):
    result = MagicMock()
    result.scalars.return_value.all.return_value = [
        SimpleNamespace(drug_id=DRUG_ID, quantity=1)
    ]
    return SimpleNamespace(
        execute=AsyncMock(return_value=result),
        scalar=AsyncMock(return_value=default_contract_id),
    )


ORG_ID = uuid.uuid4()
BRANCH_ID = uuid.uuid4()
CONTRACT_ID = uuid.uuid4()
DRUG_ID = uuid.uuid4()


def _sale_and_request():
    sale = SimpleNamespace(
        id=uuid.uuid4(),
        organization_id=ORG_ID,
        branch_id=BRANCH_ID,
        price_contract_id=CONTRACT_ID,
        customer_id=None,
        customer_name=None,
        payment_method="cash",
        prescription_id=None,
        amount_paid=0,
    )
    request = SaleCreate(
        branch_id=BRANCH_ID,
        items=[SaleItemCreate(drug_id=DRUG_ID, quantity=1)],
        payment_method="cash",
    )
    return sale, request


@pytest.mark.asyncio
async def test_retry_accepts_omitted_default_contract():
    sale, request = _sale_and_request()
    db = _db_with_items(default_contract_id=CONTRACT_ID)

    await SalesService._validate_idempotent_replay(db, sale, request)

    db.scalar.assert_awaited_once()


@pytest.mark.asyncio
async def test_retry_rejects_omitted_non_default_contract():
    sale, request = _sale_and_request()
    db = _db_with_items(default_contract_id=None)

    with pytest.raises(HTTPException) as exc_info:
        await SalesService._validate_idempotent_replay(db, sale, request)

    assert exc_info.value.status_code == 409
