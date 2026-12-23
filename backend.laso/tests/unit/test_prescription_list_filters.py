from __future__ import annotations

import uuid
from datetime import date, timedelta

import pytest

from app.api.v1.endpoints.prescription_endpoints import list_prescriptions
from app.models.prescriptions.prescription_model import Prescription
from app.utils.pagination import PaginationParams


def _rx(org_id, branch_id, customer_id, *, number: str, status: str, expiry_offset: int = 90):
    rx_id = uuid.uuid4()
    return Prescription(
        id=rx_id,
        organization_id=org_id,
        branch_id=branch_id,
        prescription_number=number,
        customer_id=customer_id,
        prescriber_name="Dr. Test",
        prescriber_license=None,
        issue_date=date.today(),
        expiry_date=date.today() + timedelta(days=expiry_offset),
        medications=[],
        refills_allowed=3,
        refills_remaining=3,
        status=status,
    )


async def _list(db, user, **overrides):
    params = {
        "pagination": PaginationParams(page=1, page_size=100),
        "db": db,
        "current_user": user,
        "customer_id": None,
        "status_filter": None,
        "include_expired": True,
        "search": None,
        "branch_id": None,
    }
    params.update(overrides)
    return await list_prescriptions(**params)


async def _seed_all_statuses(db, setup_test_data):
    org, branch, _user, _drugs, customer = setup_test_data
    db.add_all([
        _rx(org.id, branch.id, customer.id, number="RX-ACTIVE", status="active"),
        _rx(org.id, branch.id, customer.id, number="RX-FILLED", status="filled"),
        _rx(org.id, branch.id, customer.id, number="RX-CANCELLED", status="cancelled"),
        _rx(org.id, branch.id, customer.id, number="RX-EXPIRED", status="expired"),
    ])
    await db.commit()
    return setup_test_data


async def test_missing_status_filter_returns_all_statuses(db, setup_test_data):
    org, branch, user, _drugs, customer = await _seed_all_statuses(db, setup_test_data)

    result = await _list(db, user, status_filter=None)

    assert result.total == 4
    assert {item.prescription_number for item in result.items} == {
        "RX-ACTIVE", "RX-FILLED", "RX-CANCELLED", "RX-EXPIRED",
    }


async def test_empty_status_filter_returns_all_statuses(db, setup_test_data):
    org, branch, user, _drugs, customer = await _seed_all_statuses(db, setup_test_data)

    result = await _list(db, user, status_filter="")

    assert result.total == 4
    assert {item.prescription_number for item in result.items} == {
        "RX-ACTIVE", "RX-FILLED", "RX-CANCELLED", "RX-EXPIRED",
    }


async def test_explicit_status_filter_still_narrows_results(db, setup_test_data):
    org, branch, user, _drugs, customer = await _seed_all_statuses(db, setup_test_data)

    result = await _list(db, user, status_filter="filled")

    assert [item.prescription_number for item in result.items] == ["RX-FILLED"]


async def test_exclude_expired_filters_by_date_not_by_status(db, setup_test_data):
    org, branch, user, _drugs, customer = setup_test_data
    db.add_all([
        _rx(org.id, branch.id, customer.id, number="RX-FILLED-LIVE", status="filled", expiry_offset=30),
        _rx(org.id, branch.id, customer.id, number="RX-FILLED-ARCHIVED", status="filled", expiry_offset=-1),
        _rx(org.id, branch.id, customer.id, number="RX-ACTIVE-LIVE", status="active", expiry_offset=30),
        _rx(org.id, branch.id, customer.id, number="RX-CANCELLED-LIVE", status="cancelled", expiry_offset=30),
    ])
    await db.commit()

    result = await _list(db, user, status_filter=None, include_expired=False)

    assert {item.prescription_number for item in result.items} == {
        "RX-FILLED-LIVE", "RX-ACTIVE-LIVE", "RX-CANCELLED-LIVE",
    }
