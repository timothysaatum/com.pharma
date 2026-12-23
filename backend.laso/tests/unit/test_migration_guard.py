"""Alembic migration target guard.

Refuses atlasdb and production-looking targets unless
ALLOW_PRODUCTION_MIGRATION=1 is set, and ensures an ALEMBIC_DB_URL from .env
cannot silently redirect a test run to a live database.
"""
from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

import pytest

from app.core.migration_guard import (
    ALLOW_PRODUCTION_MIGRATION_ENV,
    assert_migration_allowed,
    check_migration_target,
    resolve_migration_url,
)

ATLAS = "postgresql+psycopg2://cassie1:secret@localhost:5432/atlasdb"
PRODUCTION = "postgresql+psycopg2://app:pw@db.example.com/pharma_prod"
DISPOSABLE = "postgresql+psycopg2://postgres@/rx_test?host=/tmp/rx"
LOCAL_THROWAWAY = "postgresql+psycopg2://postgres@localhost:5432/my_throwaway"
BACKEND_ROOT = Path(__file__).resolve().parents[2]


@pytest.mark.parametrize(
    "url",
    [
        ATLAS,
        "postgresql://u:p@127.0.0.1:5433/ATLASDB",
        "postgresql://u:p@localhost:5432/postgres",
        "postgresql://u:p@localhost:5432/template0",
        "postgresql://u:p@localhost:5432/template1",
    ],
)
def test_refuses_protected_database_names(url, monkeypatch):
    monkeypatch.delenv(ALLOW_PRODUCTION_MIGRATION_ENV, raising=False)
    ok, reason = check_migration_target(url, environ={})
    assert ok is False
    assert "protected" in reason or "protected name" in reason or "atlasdb" in reason


def test_refuses_production_looking_database_name():
    ok, reason = check_migration_target(
        PRODUCTION, environ={"ENVIRONMENT": "development"}
    )
    assert ok is False
    assert "production-like" in reason


def test_refuses_non_local_host():
    ok, reason = check_migration_target(
        "postgresql://app:pw@10.0.0.5:5432/rx", environ={"ENVIRONMENT": "development"}
    )
    assert ok is False
    assert "not local" in reason


def test_refuses_production_environment_even_on_localhost():
    ok, reason = check_migration_target(
        "postgresql://app:pw@localhost:5432/rx",
        environ={"ENVIRONMENT": "production"},
    )
    assert ok is False
    assert "ENVIRONMENT=production" in reason


def test_allows_disposable_socket_database():
    ok, reason = check_migration_target(DISPOSABLE, environ={"ENVIRONMENT": "development"})
    assert ok is True, reason


def test_allows_local_throwaway_database():
    ok, reason = check_migration_target(
        LOCAL_THROWAWAY, environ={"ENVIRONMENT": "development"}
    )
    assert ok is True, reason


def test_allows_sqlite_without_override():
    ok, reason = check_migration_target(
        "sqlite+aiosqlite:///:memory:", environ={"ENVIRONMENT": "production"}
    )
    assert ok is True, reason


def test_refusal_message_does_not_leak_password():
    ok, reason = check_migration_target(ATLAS, environ={})
    assert ok is False
    assert "secret" not in reason
    assert "atlasdb" in reason


def test_allow_env_permits_protected_target():
    ok, reason = check_migration_target(
        ATLAS, environ={ALLOW_PRODUCTION_MIGRATION_ENV: "1"}
    )
    assert ok is True
    assert "ALLOW_PRODUCTION_MIGRATION=1" in reason


def test_allow_env_requires_exact_value_1():
    for value in ("true", "yes", "0", ""):
        ok, _ = check_migration_target(
            ATLAS, environ={ALLOW_PRODUCTION_MIGRATION_ENV: value}
        )
        assert ok is False


def test_unparseable_url_is_refused():
    ok, _ = check_migration_target("not a url", environ={})
    assert ok is False


def test_empty_url_is_refused():
    ok, _ = check_migration_target("", environ={})
    assert ok is False


def test_assert_raises_system_exit_without_writing_clause():
    with pytest.raises(SystemExit) as exc:
        assert_migration_allowed(ATLAS, environ={})
    assert "Nothing was written" in str(exc.value)


def test_test_context_ignores_env_file_alembic_url():
    url = resolve_migration_url(
        settings_database_url="sqlite+aiosqlite:///:memory:",
        settings_alembic_db_url=ATLAS,
        environ={
            "ENVIRONMENT": "test",
            "DATABASE_URL": "sqlite+aiosqlite:///:memory:",
        },
    )
    assert url == "sqlite+aiosqlite:///:memory:"


def test_test_database_url_context_also_ignores_env_file_alembic_url():
    url = resolve_migration_url(
        settings_database_url="sqlite+aiosqlite:///:memory:",
        settings_alembic_db_url=ATLAS,
        environ={
            "TEST_DATABASE_URL": "postgresql+asyncpg://postgres@localhost/rx_test",
            "DATABASE_URL": "postgresql+asyncpg://postgres@localhost/rx_test",
        },
    )
    assert url.endswith("/rx_test")


def test_explicit_process_alembic_url_wins_and_is_guarded():
    url = resolve_migration_url(
        settings_database_url="sqlite+aiosqlite:///:memory:",
        settings_alembic_db_url=None,
        environ={"ENVIRONMENT": "test", "ALEMBIC_DB_URL": ATLAS},
    )
    assert url == ATLAS
    ok, _ = check_migration_target(url, environ={"ENVIRONMENT": "test"})
    assert ok is False


def test_explicit_process_database_url_beats_env_file_alembic_url():
    url = resolve_migration_url(
        settings_database_url=ATLAS,
        settings_alembic_db_url=ATLAS,
        environ={
            "ENVIRONMENT": "development",
            "DATABASE_URL": LOCAL_THROWAWAY,
        },
    )
    assert url == LOCAL_THROWAWAY


def test_falls_back_to_settings_alembic_url_when_nothing_exported():
    url = resolve_migration_url(
        settings_database_url=ATLAS,
        settings_alembic_db_url=ATLAS,
        environ={"ENVIRONMENT": "development"},
    )
    assert url == ATLAS
    ok, _ = check_migration_target(url, environ={"ENVIRONMENT": "development"})
    assert ok is False


def test_alembic_cli_refuses_atlasdb_without_override():
    env = dict(os.environ)
    env.pop(ALLOW_PRODUCTION_MIGRATION_ENV, None)
    env["ENVIRONMENT"] = "development"
    env["ALEMBIC_DB_URL"] = ATLAS
    env["DATABASE_URL"] = ATLAS.replace("+psycopg2", "+asyncpg")
    result = subprocess.run(
        [sys.executable, "-m", "alembic", "upgrade", "head"],
        cwd=BACKEND_ROOT,
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert result.returncode != 0
    combined = result.stdout + result.stderr
    assert "REFUSING TO RUN MIGRATIONS" in combined
    assert "atlasdb" in combined
