"""Startup must refuse an unmigrated PostgreSQL database.

The development server used `Base.metadata.create_all`, which creates missing
tables but never adds columns to an existing table. That let a backend at
`e7a8b9c0d1e4` serve code expecting `sales.contract_resolution` from
`b7c8d9e0f1a2`, so every sale event failed at INSERT time.
"""

from __future__ import annotations

import pytest

from app.core.schema_guard import (
    SchemaStateError,
    assert_schema_at_head,
    expected_head,
)


class _Result:
    def __init__(self, value):
        if value is None:
            self._value = []
        elif isinstance(value, list):
            self._value = value
        else:
            self._value = [value]

    def scalars(self):
        return self

    def all(self):
        return self._value


class _Connection:
    def __init__(self, value=None, error: Exception | None = None):
        self._value = value
        self._error = error

    async def execute(self, _statement):
        if self._error is not None:
            raise self._error
        return _Result(self._value)


def test_expected_head_is_single():
    head = expected_head()
    assert isinstance(head, str)
    assert head


@pytest.mark.asyncio
async def test_current_head_passes():
    head = expected_head()
    assert await assert_schema_at_head(_Connection(head)) == head


@pytest.mark.asyncio
async def test_stale_revision_fails_with_actionable_message():
    with pytest.raises(SchemaStateError, match="alembic upgrade head"):
        await assert_schema_at_head(_Connection("e7a8b9c0d1e4"))


@pytest.mark.asyncio
async def test_empty_version_table_fails():
    with pytest.raises(SchemaStateError, match="alembic_version is empty"):
        await assert_schema_at_head(_Connection(None))


@pytest.mark.asyncio
async def test_multiple_version_rows_fail():
    conn = _Connection(["b7c8d9e0f1a2", "e7a8b9c0d1e4"])
    with pytest.raises(SchemaStateError, match="multiple revisions"):
        await assert_schema_at_head(conn)


@pytest.mark.asyncio
async def test_missing_version_table_fails():
    with pytest.raises(SchemaStateError, match="Could not read alembic_version"):
        await assert_schema_at_head(_Connection(error=RuntimeError("no such table")))
