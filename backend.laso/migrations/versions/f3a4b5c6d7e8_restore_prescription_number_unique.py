"""restore unique prescription numbers per organization

Revision ID: f3a4b5c6d7e8
Revises: e2f3a4b5c6d7
Create Date: 2026-12-30 00:00:00.000000
"""
from typing import Sequence, Union

from alembic import op


revision: str = "f3a4b5c6d7e8"
down_revision: Union[str, None] = "e2f3a4b5c6d7"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    # The CRR cleanup migration dropped this index. Prescription numbers are
    # device-generated and must stay unique within an organization; duplicates
    # from the old timestamp scheme must be resolved explicitly, not silently
    # renumbered, so this fails loudly if legacy duplicates exist.
    op.create_index(
        "uq_prescription_org_number",
        "prescriptions",
        ["organization_id", "prescription_number"],
        unique=True,
    )


def downgrade() -> None:
    op.drop_index("uq_prescription_org_number", table_name="prescriptions")
