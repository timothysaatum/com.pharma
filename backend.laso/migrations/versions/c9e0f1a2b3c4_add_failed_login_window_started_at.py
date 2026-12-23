"""add users.failed_login_window_started_at

Revision ID: c9e0f1a2b3c4
Revises: b7c8d9e0f1a2
Create Date: 2026-12-13 00:00:00.000000
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "c9e0f1a2b3c4"
down_revision: Union[str, None] = "b7c8d9e0f1a2"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    with op.batch_alter_table("users", schema=None) as batch_op:
        batch_op.add_column(
            sa.Column(
                "failed_login_window_started_at",
                sa.DateTime(timezone=True),
                nullable=True,
                comment="Start of the current failed-login attempt window",
            )
        )


def downgrade() -> None:
    with op.batch_alter_table("users", schema=None) as batch_op:
        batch_op.drop_column("failed_login_window_started_at")
