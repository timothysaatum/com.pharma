from datetime import datetime, timedelta, timezone
import uuid

import pytest
from fastapi import HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.security import hash_password
from app.models.user.user_model import User
from app.schemas.user_schema import LoginRequest
from app.services.auth.auth_service import AuthService


PASSWORD = "CorrectPass123!"


async def _make_user(db: AsyncSession, setup_test_data) -> User:
    org, branch, _user, _drugs, _customer = setup_test_data
    user = User(
        id=uuid.uuid4(),
        organization_id=org.id,
        username=f"lockout_{uuid.uuid4().hex[:8]}",
        email=f"lockout_{uuid.uuid4().hex[:8]}@test.local",
        password_hash=hash_password(PASSWORD),
        full_name="Lockout User",
        is_active=True,
        is_super_admin=False,
        must_change_password=False,
        assigned_branches=[branch.id],
    )
    db.add(user)
    await db.commit()
    await db.refresh(user)
    return user


def _login(username: str, password: str = "WrongPass123!") -> LoginRequest:
    return LoginRequest(username=username, password=password)


async def _fail_login(db: AsyncSession, user: User) -> None:
    with pytest.raises(HTTPException) as exc_info:
        await AuthService.authenticate_user(
            db,
            _login(user.username),
            ip_address="127.0.0.1",
            user_agent="pytest",
        )
    assert exc_info.value.status_code == 401


@pytest.mark.asyncio
async def test_failed_attempts_accumulate_and_lock_at_threshold(
    db: AsyncSession,
    setup_test_data,
):
    user = await _make_user(db, setup_test_data)

    for attempt in range(1, 6):
        await _fail_login(db, user)
        await db.refresh(user)
        assert user.failed_login_attempts == attempt

    assert user.account_locked_until is not None
    locked_until = user.account_locked_until
    if locked_until.tzinfo is None:
        locked_until = locked_until.replace(tzinfo=timezone.utc)
    assert locked_until > datetime.now(timezone.utc)

    with pytest.raises(HTTPException) as exc_info:
        await AuthService.authenticate_user(
            db,
            _login(user.username, PASSWORD),
            ip_address="127.0.0.1",
            user_agent="pytest",
        )
    assert exc_info.value.status_code == 401


@pytest.mark.asyncio
async def test_failed_attempts_reset_after_window_expires(
    db: AsyncSession,
    setup_test_data,
):
    user = await _make_user(db, setup_test_data)
    user.failed_login_attempts = 4
    user.failed_login_window_started_at = (
        datetime.now(timezone.utc) - timedelta(minutes=16)
    )
    await db.commit()

    await _fail_login(db, user)
    await db.refresh(user)

    assert user.failed_login_attempts == 1
    assert user.account_locked_until is None


@pytest.mark.asyncio
async def test_naive_window_timestamp_does_not_break_lockout(
    db: AsyncSession,
    setup_test_data,
):
    user = await _make_user(db, setup_test_data)
    user.failed_login_attempts = 4
    user.failed_login_window_started_at = (
        datetime.now(timezone.utc) - timedelta(minutes=16)
    ).replace(tzinfo=None)
    await db.commit()

    await _fail_login(db, user)
    await db.refresh(user)

    assert user.failed_login_attempts == 1


@pytest.mark.asyncio
async def test_expired_lock_allows_login_and_clears_state(
    db: AsyncSession,
    setup_test_data,
):
    user = await _make_user(db, setup_test_data)
    user.failed_login_attempts = 5
    user.failed_login_window_started_at = datetime.now(timezone.utc)
    user.account_locked_until = datetime.now(timezone.utc) - timedelta(minutes=1)
    await db.commit()

    authenticated, access_token, refresh_token = await AuthService.authenticate_user(
        db,
        _login(user.username, PASSWORD),
        ip_address="127.0.0.1",
        user_agent="pytest",
    )

    assert authenticated.id == user.id
    assert access_token
    assert refresh_token
    assert authenticated.failed_login_attempts == 0
    assert authenticated.failed_login_window_started_at is None
    assert authenticated.account_locked_until is None


@pytest.mark.asyncio
async def test_successful_login_resets_failed_attempt_window(
    db: AsyncSession,
    setup_test_data,
):
    user = await _make_user(db, setup_test_data)
    user.failed_login_attempts = 3
    user.failed_login_window_started_at = datetime.now(timezone.utc)
    await db.commit()

    authenticated, _access_token, _refresh_token = await AuthService.authenticate_user(
        db,
        _login(user.username, PASSWORD),
        ip_address="127.0.0.1",
        user_agent="pytest",
    )

    assert authenticated.failed_login_attempts == 0
    assert authenticated.failed_login_window_started_at is None
    assert authenticated.account_locked_until is None
