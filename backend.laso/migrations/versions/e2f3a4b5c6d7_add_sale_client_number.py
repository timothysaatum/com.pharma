"""preserve the device sale number when the server assigns one

Revision ID: e2f3a4b5c6d7
Revises: d1e2f3a4b5c6
Create Date: 2026-12-20 20:45:00.000000
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "e2f3a4b5c6d7"
down_revision: Union[str, None] = "d1e2f3a4b5c6"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column(
        "sales",
        sa.Column(
            "client_sale_number",
            sa.String(length=50),
            nullable=True,
            comment=(
                "Device-generated provisional sale number (OFFLINE-...), retained "
                "when the server assigns the authoritative sale_number"
            ),
        ),
    )
    # Existing offline-synced rows already carry the device number in
    # sale_number; preserve it before future repairs assign a BR001 number.
    op.execute(
        sa.text(
            """
            UPDATE sales
               SET client_sale_number = sale_number
             WHERE sale_number LIKE 'OFFLINE-%'
               AND client_sale_number IS NULL
            """
        )
    )


def downgrade() -> None:
    op.drop_column("sales", "client_sale_number")
