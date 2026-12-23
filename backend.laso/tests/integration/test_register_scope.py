import uuid

import pytest
from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.api.v1.endpoints.auth import register_user
from app.models.pharmacy.pharmacy_model import Branch, Organization
from app.models.user.user_model import Role, User
from app.schemas.user_schema import UserCreate


PASSWORD = "ValidPass123!"


def _payload(*, username: str, organization_id=None, branches=(), role_ids=()):
    return UserCreate(
        username=username,
        email=f"{username}@lasohealth.com",
        full_name="New User",
        password=PASSWORD,
        organization_id=organization_id,
        assigned_branches=list(branches),
        role_ids=list(role_ids),
    )


@pytest.mark.asyncio
async def test_register_derives_organization_and_assigns_scoped_role(
    db: AsyncSession,
    setup_test_data,
    admin_role,
):
    org, branch, current_user, _drugs, _customer = setup_test_data
    username = f"registered_{uuid.uuid4().hex[:8]}"

    created = await register_user(
        user_data=_payload(
            username=username,
            organization_id=uuid.uuid4(),
            branches=[branch.id],
            role_ids=[admin_role.id],
        ),
        db=db,
        current_user=current_user,
    )

    result = await db.execute(
        select(User)
        .options(selectinload(User.roles))
        .where(User.id == created.id)
    )
    user = result.scalar_one()

    assert user.organization_id == org.id
    assert [str(value) for value in user.assigned_branches] == [str(branch.id)]
    assert [role.id for role in user.roles] == [admin_role.id]


@pytest.mark.asyncio
async def test_register_rejects_role_from_another_organization(
    db: AsyncSession,
    setup_test_data,
):
    org, branch, current_user, _drugs, _customer = setup_test_data
    other_org = Organization(
        id=uuid.uuid4(),
        name="Other Org",
        type="pharmacy",
        settings={},
    )
    other_role = Role(
        id=uuid.uuid4(),
        organization_id=other_org.id,
        name="Other Role",
        level=10,
        permissions=["view_reports"],
    )
    db.add_all([other_org, other_role])
    await db.commit()

    with pytest.raises(HTTPException) as exc_info:
        await register_user(
            user_data=_payload(
                username=f"cross_role_{uuid.uuid4().hex[:8]}",
                branches=[branch.id],
                role_ids=[other_role.id],
            ),
            db=db,
            current_user=current_user,
        )

    assert exc_info.value.status_code == 400
    assert "roles" in exc_info.value.detail


@pytest.mark.asyncio
async def test_register_rejects_branch_from_another_organization(
    db: AsyncSession,
    setup_test_data,
):
    _org, _branch, current_user, _drugs, _customer = setup_test_data
    other_org = Organization(
        id=uuid.uuid4(),
        name="Other Org",
        type="pharmacy",
        settings={},
    )
    other_branch = Branch(
        id=uuid.uuid4(),
        organization_id=other_org.id,
        name="Other Branch",
        code="OB001",
        is_active=True,
        is_deleted=False,
    )
    db.add_all([other_org, other_branch])
    await db.commit()

    with pytest.raises(HTTPException) as exc_info:
        await register_user(
            user_data=_payload(
                username=f"cross_branch_{uuid.uuid4().hex[:8]}",
                branches=[other_branch.id],
            ),
            db=db,
            current_user=current_user,
        )

    assert exc_info.value.status_code == 400
    assert "branches" in exc_info.value.detail


@pytest.mark.asyncio
async def test_manager_cannot_assign_role_above_own_level(
    db: AsyncSession,
    setup_test_data,
    admin_user,
):
    org, branch, _creator, _drugs, _customer = setup_test_data
    high_role = Role(
        id=uuid.uuid4(),
        organization_id=org.id,
        name="Elevated Role",
        level=90,
        permissions=["view_reports"],
    )
    db.add(high_role)
    await db.commit()

    manager = (
        await db.execute(
            select(User)
            .options(selectinload(User.roles))
            .where(User.id == admin_user.id)
        )
    ).scalar_one()

    with pytest.raises(HTTPException) as exc_info:
        await register_user(
            user_data=_payload(
                username=f"elevated_{uuid.uuid4().hex[:8]}",
                branches=[branch.id],
                role_ids=[high_role.id],
            ),
            db=db,
            current_user=manager,
        )

    assert exc_info.value.status_code == 403
    assert "level" in exc_info.value.detail


@pytest.mark.asyncio
async def test_manager_cannot_grant_wildcard_role(
    db: AsyncSession,
    setup_test_data,
    admin_user,
    admin_role,
):
    _org, branch, _creator, _drugs, _customer = setup_test_data
    manager = (
        await db.execute(
            select(User)
            .options(selectinload(User.roles))
            .where(User.id == admin_user.id)
        )
    ).scalar_one()

    with pytest.raises(HTTPException) as exc_info:
        await register_user(
            user_data=_payload(
                username=f"wildcard_{uuid.uuid4().hex[:8]}",
                branches=[branch.id],
                role_ids=[admin_role.id],
            ),
            db=db,
            current_user=manager,
        )

    assert exc_info.value.status_code == 403
    assert "permissions" in exc_info.value.detail


@pytest.mark.asyncio
async def test_manager_cannot_register_user_outside_assigned_branches(
    db: AsyncSession,
    setup_test_data,
    admin_user,
):
    org, _branch, _creator, _drugs, _customer = setup_test_data
    second_branch = Branch(
        id=uuid.uuid4(),
        organization_id=org.id,
        name="Second Branch",
        code="TB002",
        is_active=True,
        is_deleted=False,
    )
    db.add(second_branch)
    await db.commit()

    with pytest.raises(HTTPException) as exc_info:
        await register_user(
            user_data=_payload(
                username=f"outside_{uuid.uuid4().hex[:8]}",
                branches=[second_branch.id],
            ),
            db=db,
            current_user=admin_user,
        )

    assert exc_info.value.status_code == 403
