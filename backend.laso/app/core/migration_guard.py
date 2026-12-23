"""Fence around Alembic migrations.

`backend.laso/.env` points both DATABASE_URL and ALEMBIC_DB_URL at atlasdb.
Tests override DATABASE_URL, but the .env-only ALEMBIC_DB_URL would still take
precedence in migrations/env.py and silently redirect a test run at atlasdb.
This module resolves the migration target so an explicit process-environment
URL wins over .env, and refuses protected or production-looking targets unless
ALLOW_PRODUCTION_MIGRATION=1 is explicitly set.
"""
from __future__ import annotations

import os
import re
from typing import Mapping, Optional

from sqlalchemy.engine import make_url

PROTECTED_DB_NAMES = frozenset({"atlasdb", "postgres", "template0", "template1"})
_PRODUCTION_NAME_RE = re.compile(r"(^|[^a-z])(prod|production|live)([^a-z]|$)")
ALLOW_PRODUCTION_MIGRATION_ENV = "ALLOW_PRODUCTION_MIGRATION"
_TEST_ENVIRONMENTS = frozenset({"test", "testing"})
_LOCAL_HOSTS = frozenset({"", "localhost", "127.0.0.1", "::1"})


def _clean(value: Optional[str]) -> str:
    return (value or "").strip()


def _is_test_context(environ: Mapping[str, str]) -> bool:
    environment = _clean(environ.get("ENVIRONMENT")).lower()
    return (
        environment in _TEST_ENVIRONMENTS
        or bool(_clean(environ.get("TEST_DATABASE_URL")))
        or bool(_clean(environ.get("PYTEST_CURRENT_TEST")))
    )


def resolve_migration_url(
    *,
    settings_database_url: str,
    settings_alembic_db_url: Optional[str],
    environ: Optional[Mapping[str, str]] = None,
) -> str:
    """Pick the migration URL without letting .env silently redirect tests.

    Precedence:
      1. ALEMBIC_DB_URL explicitly exported in the process environment
      2. DATABASE_URL explicitly exported in the process environment
      3. settings.ALEMBIC_DB_URL (may come from .env)
      4. settings.DATABASE_URL
    In a test context the .env-derived ALEMBIC_DB_URL is never used as a
    fallback; the resolved test DATABASE_URL wins instead.
    """
    environ = os.environ if environ is None else environ
    env_database_url = _clean(environ.get("DATABASE_URL"))
    env_alembic_url = _clean(environ.get("ALEMBIC_DB_URL"))
    test_context = _is_test_context(environ)

    if env_alembic_url:
        return env_alembic_url
    if env_database_url:
        return env_database_url
    if test_context:
        return _clean(settings_database_url)
    return _clean(settings_alembic_db_url) or _clean(settings_database_url)


def check_migration_target(
    url: str, *, environ: Optional[Mapping[str, str]] = None
) -> tuple[bool, str]:
    """Return (allowed, reason) for a migration URL."""
    environ = os.environ if environ is None else environ
    cleaned = _clean(url)
    if not cleaned:
        return False, "no database URL resolved"
    try:
        parsed = make_url(cleaned)
    except Exception as exc:
        return False, f"could not parse migration URL ({exc})"
    display = parsed.render_as_string(hide_password=True)

    if parsed.get_backend_name() == "sqlite":
        return True, f"allowing sqlite target {display}"

    name = _clean(parsed.database).lower()
    query = dict(parsed.query)
    host = str(parsed.host or query.get("host") or "").strip().lower()
    is_local = host.startswith("/") or host in _LOCAL_HOSTS
    environment = _clean(environ.get("ENVIRONMENT")).lower()

    reason = None
    if name in PROTECTED_DB_NAMES:
        reason = f"database {name!r} is a protected name"
    elif _PRODUCTION_NAME_RE.search(name):
        reason = f"database {name!r} looks production-like"
    elif not is_local:
        reason = f"host {host!r} is not local"
    elif environment == "production":
        reason = "ENVIRONMENT=production"

    if reason is None:
        return True, f"allowing non-production target {display}"

    if _clean(environ.get(ALLOW_PRODUCTION_MIGRATION_ENV)) == "1":
        return True, f"allowing {reason} because {ALLOW_PRODUCTION_MIGRATION_ENV}=1"

    return False, (
        f"refusing to run migrations against {display}: {reason}. "
        f"Set {ALLOW_PRODUCTION_MIGRATION_ENV}=1 explicitly if this is intended."
    )


def assert_migration_allowed(
    url: str, *, environ: Optional[Mapping[str, str]] = None
) -> None:
    ok, message = check_migration_target(url, environ=environ)
    if ok:
        return
    raise SystemExit(f"REFUSING TO RUN MIGRATIONS: {message}\nNothing was written.")
