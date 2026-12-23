from typing import Any
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine, async_sessionmaker
from app.core.config import get_settings

settings = get_settings()


# Determine if we're using SQLite (which doesn't support pool settings)
is_sqlite = "sqlite" in settings.DATABASE_URL.lower()

# Build engine kwargs based on database type
engine_kwargs: dict[str, Any] = {
    "future": True,
    "echo": bool(settings.DATABASE_ECHO) and not settings.is_production,
}

# Only add pool settings for databases that support them (PostgreSQL, MySQL)
if not is_sqlite:
    engine_kwargs.update({
        "pool_size": settings.DB_POOL_SIZE,
        "max_overflow": settings.DB_MAX_OVERFLOW,
        "pool_pre_ping": True,
        "pool_recycle": settings.DB_POOL_RECYCLE,
        "pool_timeout": settings.DB_POOL_TIMEOUT,
    })

engine = create_async_engine(
    settings.DATABASE_URL,
    **engine_kwargs,
)

AsyncSessionLocal = async_sessionmaker(
    bind=engine,
    class_=AsyncSession,
    expire_on_commit=False,
    autoflush=False,
    autocommit=False,
)
