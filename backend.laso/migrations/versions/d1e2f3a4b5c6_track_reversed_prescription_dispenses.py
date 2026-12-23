"""track fully reversed prescription dispenses

Revision ID: d1e2f3a4b5c6
Revises: c9e0f1a2b3c4
Create Date: 2026-12-14 16:00:00.000000
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "d1e2f3a4b5c6"
down_revision: Union[str, None] = "c9e0f1a2b3c4"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column(
        "sales",
        sa.Column(
            "prescription_dispense_reversed",
            sa.Boolean(),
            server_default=sa.false(),
            nullable=False,
            comment="Whether all prescription items on this sale were refunded and restocked",
        ),
    )

    # Recover the reversal state for old sales only when both the returned
    # quantity and the immutable restock ledger prove every prescription line
    # was returned to inventory. A financial refund alone does not qualify.
    op.execute(
        sa.text(
            """
            UPDATE sales AS s
               SET prescription_dispense_reversed = TRUE
             WHERE s.prescription_id IS NOT NULL
               AND EXISTS (
                    SELECT 1 FROM sale_items si
                     WHERE si.sale_id = s.id
                       AND si.requires_prescription IS TRUE
               )
               AND NOT EXISTS (
                    SELECT 1
                      FROM sale_items si
                     WHERE si.sale_id = s.id
                       AND si.requires_prescription IS TRUE
                       AND (
                            si.refunded_quantity < si.quantity
                            OR COALESCE((
                                SELECT SUM(im.quantity_change)
                                  FROM inventory_movements im
                                 WHERE im.source_type = 'sale'
                                   AND im.source_id = s.id
                                   AND im.source_line_id = si.id
                                   AND im.movement_type = 'refund'
                            ), 0) < si.quantity
                       )
               )
            """
        )
    )


def downgrade() -> None:
    op.drop_column("sales", "prescription_dispense_reversed")
