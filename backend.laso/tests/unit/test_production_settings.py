import pytest
from cryptography.fernet import Fernet

from app.core.config import Settings


def _production_settings(**overrides):
    values = {
        "ENVIRONMENT": "production",
        "DATABASE_URL": "postgresql+asyncpg://user:pass@db.example.com/laso",
        "SECRET_KEY": "x" * 64,
        "ENCRYPTION_KEY": Fernet.generate_key().decode(),
        "REDIS_URL": "redis://redis.example.com:6379/0",
    }
    values.update(overrides)
    return Settings(**values)


def test_production_rejects_plain_http_cors_origin():
    with pytest.raises(ValueError, match="https://"):
        _production_settings(CORS_ORIGINS=["http://app.example.com"])


def test_production_accepts_https_cors_origin():
    settings = _production_settings(CORS_ORIGINS=["https://app.example.com"])

    assert settings.CORS_ORIGINS == ["https://app.example.com"]


def test_sql_echo_defaults_off():
    settings = Settings(
        DATABASE_URL="sqlite+aiosqlite:///:memory:",
    )

    assert settings.DATABASE_ECHO is False


def test_pool_settings_have_bounded_defaults():
    settings = Settings(
        DATABASE_URL="sqlite+aiosqlite:///:memory:",
    )

    assert settings.DB_POOL_SIZE == 5
    assert settings.DB_MAX_OVERFLOW == 5
    assert settings.DB_POOL_TIMEOUT == 30
