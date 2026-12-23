from types import SimpleNamespace
import uuid

import pytest
from fastapi import HTTPException

from app.core.deps import get_branch_scope, normalize_branch_ids
from app.api.v1.endpoints.price_contract_endpoints import get_available_contracts


def _user(*, assigned=(), super_admin=False):
    return SimpleNamespace(
        assigned_branches=list(assigned),
        is_super_admin=super_admin,
    )


def test_super_admin_gets_requested_branch():
    branch_id = uuid.uuid4()

    explicit, scoped = get_branch_scope(_user(super_admin=True), branch_id)

    assert explicit == branch_id
    assert scoped is None


def test_super_admin_without_branch_stays_org_wide():
    explicit, scoped = get_branch_scope(_user(super_admin=True))

    assert explicit is None
    assert scoped is None


def test_user_without_assignments_is_forbidden():
    with pytest.raises(HTTPException) as exc_info:
        get_branch_scope(_user())

    assert exc_info.value.status_code == 403


def test_user_cannot_request_an_unassigned_branch():
    with pytest.raises(HTTPException) as exc_info:
        get_branch_scope(_user(assigned=[uuid.uuid4()]), uuid.uuid4())

    assert exc_info.value.status_code == 403


def test_user_without_explicit_branch_is_scoped_to_assignments():
    assigned = [uuid.uuid4(), uuid.uuid4()]

    explicit, scoped = get_branch_scope(_user(assigned=assigned))

    assert explicit is None
    assert scoped == assigned


def test_normalize_branch_ids_handles_json_strings():
    branch_id = uuid.uuid4()

    assert normalize_branch_ids(f'["{branch_id}"]') == [branch_id]
    assert normalize_branch_ids(None) == []
    assert normalize_branch_ids("not-json") == []


@pytest.mark.asyncio
async def test_available_contracts_rejects_unassigned_branch_before_querying():
    requested_branch = uuid.uuid4()

    with pytest.raises(HTTPException) as exc_info:
        await get_available_contracts(
            requested_branch,
            db=None,
            current_user=_user(assigned=[uuid.uuid4()]),
        )

    assert exc_info.value.status_code == 403
