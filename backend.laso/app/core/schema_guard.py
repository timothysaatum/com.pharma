"""Fail startup when the database is not at the Alembic head."""

from pathlib import Path

from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection

BACKEND_ROOT = Path(__file__).resolve().parents[2]
ALEMBIC_INI = BACKEND_ROOT / "alembic.ini"
MIGRATIONS_DIR = BACKEND_ROOT / "migrations"


class SchemaStateError(RuntimeError):
    """The database schema cannot safely serve this code."""


def expected_head() -> str:
    """Return the single Alembic head this code expects."""
    if not ALEMBIC_INI.is_file():
        raise SchemaStateError(
            f"Alembic configuration not found at {ALEMBIC_INI}; cannot verify "
            "the database schema."
        )

    config = Config(str(ALEMBIC_INI))
    config.set_main_option("script_location", str(MIGRATIONS_DIR))
    script = ScriptDirectory.from_config(config)
    heads = script.get_heads()

    if len(heads) != 1:
        raise SchemaStateError(
            "Alembic must have exactly one head, found "
            f"{len(heads)}: {', '.join(sorted(heads)) or 'none'}."
        )

    return heads[0]


async def assert_schema_at_head(conn: AsyncConnection) -> str:
    """Return the current revision after proving it equals the Alembic head."""
    head = expected_head()

    try:
        result = await conn.execute(text("SELECT version_num FROM alembic_version"))
        revisions = result.scalars().all()
    except Exception as exc:
        raise SchemaStateError(
            "Could not read alembic_version. The database has not been "
            "migrated. Run `alembic upgrade head` from backend.laso."
        ) from exc

    if not revisions:
        raise SchemaStateError(
            "alembic_version is empty. The database has not been migrated. "
            f"Run `alembic upgrade head` from backend.laso (expected {head})."
        )

    if len(revisions) != 1:
        raise SchemaStateError(
            "alembic_version contains multiple revisions "
            f"({', '.join(sorted(revisions))}), but this code requires the "
            f"single head {head}. Resolve the migration heads before starting "
            "the server."
        )

    current = revisions[0]
    if current != head:
        raise SchemaStateError(
            f"Database schema is at {current}, but this code requires Alembic "
            f"head {head}. Run `alembic upgrade head` from backend.laso before "
            "starting the server."
        )

    return current
