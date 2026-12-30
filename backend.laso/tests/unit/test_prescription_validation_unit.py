from __future__ import annotations

import uuid
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import HTTPException

from app.api.v1.endpoints.prescription_endpoints import (
    PrescriptionCreate,
    create_prescription,
    update_prescription,
)
from app.schemas.event_envelope import (
    AggregateType,
    EventEnvelope,
    GENESIS_HASH,
)
from app.services.sync.eventlog.projector import ProjectorStatus
from app.services.sync.eventlog.projectors.prescription import PrescriptionProjector


def _created_envelope(number: str = "RX-UWRH-ABCDEFGH0001", rx_id=None) -> EventEnvelope:
    org_id = uuid.uuid4()
    return EventEnvelope(
        event_id="01J1234567890ABCDEFGH00001",
        aggregate_id=rx_id or uuid.uuid4(),
        aggregate_type=AggregateType.PRESCRIPTION,
        event_type="prescription_created",
        schema_version=1,
        payload={
            "organization_id": str(org_id),
            "branch_id": str(uuid.uuid4()),
            "prescription_number": number,
            "customer_id": str(uuid.uuid4()),
            "prescriber_name": "Dr. Test",
            "prescriber_license": None,
            "issue_date": "2026-01-01",
            "expiry_date": "2026-02-01",
            "medications": [
                {
                    "drug_id": str(uuid.uuid4()),
                    "drug_name": "Drug",
                    "dosage": "5mg",
                    "frequency": "bd",
                    "duration": "7d",
                    "quantity": 10,
                }
            ],
            "refills_allowed": 2,
            "refills_remaining": 2,
            "status": "active",
        },
        dependencies=[],
        authored_at=datetime.now(timezone.utc),
        authored_by=uuid.uuid4(),
        branch_id=uuid.uuid4(),
        org_id=org_id,
        hash_prev=GENESIS_HASH,
        hash_self="0" * 64,
    )


def _result_with_row(**columns):
    result = MagicMock()
    result.first.return_value = SimpleNamespace(**columns)
    return result


@pytest.mark.asyncio
async def test_projector_rejects_duplicate_number_in_same_org():
    projector = PrescriptionProjector()
    env = _created_envelope("RX-DUP-0001")
    db = AsyncMock()
    db.execute.return_value = _result_with_row(id=str(uuid.uuid4()))

    result = await projector.validate(env, db)

    assert result.status == ProjectorStatus.REJECTED_PERMANENT
    assert result.error_code == "duplicate_prescription_number"
    assert "RX-DUP-0001" in (result.error_message or "")
    assert "already exists" in (result.error_message or "").lower()


@pytest.mark.asyncio
async def test_projector_allows_idempotent_replay_of_same_prescription_id():
    projector = PrescriptionProjector()
    env = _created_envelope("RX-SAME-0001")
    db = AsyncMock()
    db.execute.return_value = _result_with_row(id=str(env.aggregate_id))

    result = await projector.validate(env, db)

    assert result.status == ProjectorStatus.OK


@pytest.mark.asyncio
async def test_projector_rejects_expiry_equal_to_issue_date():
    projector = PrescriptionProjector()
    env = _created_envelope("RX-DATE-0001")
    env.payload["expiry_date"] = env.payload["issue_date"]
    db = AsyncMock()
    db.execute.return_value = _result_with_row(id=None)

    result = await projector.validate(env, db)

    assert result.status == ProjectorStatus.REJECTED_PERMANENT
    assert result.error_code == "invalid_dates"


@pytest.mark.asyncio
async def test_projector_rejects_refills_below_already_used():
    projector = PrescriptionProjector()
    env = _created_envelope("RX-REFILL-0001")
    env.event_type = "prescription_updated"
    env.payload = {"refills_allowed": 1}
    db = AsyncMock()
    db.execute.return_value = _result_with_row(
        id=str(env.aggregate_id), refills_allowed=3, refills_remaining=0
    )

    result = await projector.validate(env, db)

    assert result.status == ProjectorStatus.REJECTED_PERMANENT
    assert result.error_code == "refills_below_used"
    assert "3" in (result.error_message or "")


def _payload(**overrides):
    payload = {
        "prescription_number": "RX-UWRH-ABCDEFGH0001",
        "customer_id": None,
        "prescriber_name": "Dr. Test",
        "issue_date": date.today().isoformat(),
        "expiry_date": (date.today() + timedelta(days=30)).isoformat(),
        "medications": [
            {
                "drug_id": str(uuid.uuid4()),
                "drug_name": "Drug",
                "dosage": "5mg",
                "frequency": "bd",
                "duration": "7d",
                "quantity": 10,
            }
        ],
        "refills_allowed": 2,
    }
    payload.update(overrides)
    return payload


@pytest.mark.asyncio
async def test_rest_create_rejects_equal_issue_and_expiry_dates(db, setup_test_data):
    org, branch, user, _drugs, customer = setup_test_data
    today = date.today()
    data = PrescriptionCreate(
        **_payload(
            customer_id=str(customer.id),
            branch_id=str(branch.id),
            issue_date=today.isoformat(),
            expiry_date=today.isoformat(),
        )
    )
    with pytest.raises(HTTPException) as exc:
        await create_prescription(data, db, user)
    assert exc.value.status_code == 400
    assert "after" in exc.value.detail.lower()


@pytest.mark.asyncio
async def test_rest_create_rejects_duplicate_number_clearly(db, setup_test_data):
    org, branch, user, _drugs, customer = setup_test_data
    first = PrescriptionCreate(
        **_payload(customer_id=str(customer.id), branch_id=str(branch.id))
    )
    await create_prescription(first, db, user)

    second = PrescriptionCreate(
        **_payload(customer_id=str(customer.id), branch_id=str(branch.id))
    )
    with pytest.raises(HTTPException) as exc:
        await create_prescription(second, db, user)
    assert exc.value.status_code == 400
    assert first.prescription_number in exc.value.detail
    assert "already exists" in exc.value.detail.lower()


@pytest.mark.asyncio
async def test_rest_create_accepts_client_generated_id(db, setup_test_data):
    org, branch, user, _drugs, customer = setup_test_data
    rx_id = uuid.uuid4()
    data = PrescriptionCreate(
        id=rx_id,
        **_payload(customer_id=str(customer.id), branch_id=str(branch.id)),
    )
    saved = await create_prescription(data, db, user)
    assert saved.id == rx_id


@pytest.mark.asyncio
async def test_rest_update_rejects_refills_below_used(db, setup_test_data):
    from app.models.prescriptions.prescription_model import Prescription

    org, branch, user, _drugs, customer = setup_test_data
    rx = Prescription(
        id=uuid.uuid4(),
        organization_id=org.id,
        branch_id=branch.id,
        prescription_number="RX-REFILL-FLOOR",
        customer_id=customer.id,
        prescriber_name="Dr. Test",
        prescriber_license=None,
        issue_date=date.today(),
        expiry_date=date.today() + timedelta(days=30),
        medications=[],
        refills_allowed=3,
        refills_remaining=0,
        status="active",
    )
    db.add(rx)
    await db.commit()

    from app.api.v1.endpoints.prescription_endpoints import PrescriptionUpdate
    with pytest.raises(HTTPException) as exc:
        await update_prescription(
            rx.id, PrescriptionUpdate(refills_allowed=2), db, user
        )
    assert exc.value.status_code == 400
    assert "already used" in exc.value.detail.lower()
    assert "3" in exc.value.detail
