from datetime import datetime, timezone
from types import SimpleNamespace
import uuid

import pytest
from fastapi import HTTPException

from app.api.v1.endpoints import event_sync_endpoints
from app.schemas.event_envelope import EventEnvelope, EventPushRequest
from app.services.sync.eventlog.stock_emitter import ORG_LEVEL_BRANCH


class _Result:
    def fetchall(self):
        return []

    def first(self):
        return (0,)


class _FakeDb:
    def __init__(self):
        self.calls = []

    async def execute(self, statement, params):
        self.calls.append((str(statement), params))
        return _Result()


def _user(*, assigned=(), super_admin=False):
    return SimpleNamespace(
        organization_id=uuid.uuid4(),
        assigned_branches=list(assigned),
        is_super_admin=super_admin,
    )


@pytest.mark.asyncio
async def test_pull_filters_events_to_assigned_branches():
    branch_id = uuid.uuid4()
    user = _user(assigned=[branch_id])
    db = _FakeDb()

    await event_sync_endpoints.pull_events(
        after_seq=0,
        limit=10,
        aggregate_types=None,
        current_user=user,
        db=db,
    )

    pull_sql, pull_params = db.calls[0]
    head_sql, head_params = db.calls[1]

    assert "CAST(:branch_ids AS uuid[])" in pull_sql
    assert set(pull_params["branch_ids"]) == {
        str(branch_id),
        str(ORG_LEVEL_BRANCH),
    }
    assert len(pull_params["branch_ids"]) == 2
    assert "CAST(:branch_ids AS uuid[])" in head_sql
    assert set(head_params["branch_ids"]) == {
        str(branch_id),
        str(ORG_LEVEL_BRANCH),
    }
    assert len(head_params["branch_ids"]) == 2


@pytest.mark.asyncio
async def test_aggregate_type_pull_includes_assigned_and_org_level_branches():
    branch_id = uuid.uuid4()
    user = _user(assigned=[branch_id])
    db = _FakeDb()

    await event_sync_endpoints.pull_events(
        after_seq=0,
        limit=10,
        aggregate_types=["drug"],
        current_user=user,
        db=db,
    )

    pull_sql, pull_params = db.calls[0]
    head_sql, head_params = db.calls[1]

    assert "aggregate_type = ANY(:agg_types)" in pull_sql
    assert set(pull_params["branch_ids"]) == {
        str(branch_id),
        str(ORG_LEVEL_BRANCH),
    }
    assert len(pull_params["branch_ids"]) == 2
    assert set(head_params["branch_ids"]) == {
        str(branch_id),
        str(ORG_LEVEL_BRANCH),
    }


@pytest.mark.asyncio
async def test_super_admin_pull_is_org_wide():
    user = _user(super_admin=True)
    db = _FakeDb()

    await event_sync_endpoints.pull_events(
        after_seq=0,
        limit=10,
        aggregate_types=None,
        current_user=user,
        db=db,
    )

    pull_sql, pull_params = db.calls[0]

    assert "CAST(:branch_ids AS uuid[])" not in pull_sql
    assert "branch_ids" not in pull_params


@pytest.mark.asyncio
async def test_pull_rejects_user_without_branch_assignments():
    db = _FakeDb()

    with pytest.raises(HTTPException) as exc_info:
        await event_sync_endpoints.pull_events(
            after_seq=0,
            limit=10,
            aggregate_types=None,
            current_user=_user(),
            db=db,
        )

    assert exc_info.value.status_code == 403
    assert db.calls == []


@pytest.mark.asyncio
async def test_push_rejects_user_without_branch_assignments():
    request = SimpleNamespace(
        branch_id=uuid.uuid4(),
        events=[],
    )

    with pytest.raises(HTTPException) as exc_info:
        await event_sync_endpoints.push_events(
            request=request,
            current_user=_user(),
            db=_FakeDb(),
        )

    assert exc_info.value.status_code == 403


def _push_request(*, request_branch, event_branch, org_id):
    envelope = EventEnvelope(
        event_id=uuid.uuid4().hex[:26],
        aggregate_id=uuid.uuid4(),
        aggregate_type="sale",
        event_type="sale_created",
        payload={},
        authored_at=datetime.now(timezone.utc),
        authored_by=uuid.uuid4(),
        branch_id=event_branch,
        org_id=org_id,
        hash_self="a" * 64,
    )
    return EventPushRequest(
        branch_id=request_branch,
        client_clock=datetime.now(timezone.utc),
        events=[envelope],
    )


@pytest.mark.asyncio
async def test_push_rejects_event_for_unassigned_branch():
    assigned_branch = uuid.uuid4()
    other_branch = uuid.uuid4()
    user = _user(assigned=[assigned_branch])
    request = _push_request(
        request_branch=assigned_branch,
        event_branch=other_branch,
        org_id=user.organization_id,
    )

    with pytest.raises(HTTPException) as exc_info:
        await event_sync_endpoints.push_events(
            request=request,
            current_user=user,
            db=_FakeDb(),
        )

    assert exc_info.value.status_code == 403
    assert "assigned branches" in exc_info.value.detail
