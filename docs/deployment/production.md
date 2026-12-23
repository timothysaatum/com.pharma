# Production Deployment

This deployment keeps the Laso Tauri desktop client and the offline-first sync
model. The API is a single FastAPI service backed by PostgreSQL, with Redis for
shared rate limiting. The desktop app continues to use its encrypted local
SQLite database and syncs through `/api/v1/sync`.

## Prerequisites

- Docker Engine with Compose v2
- A PostgreSQL 16 database
- A Redis 7 instance
- A reverse proxy terminating TLS
- A DNS name for the API

Do not deploy the API with SQLite. Production settings reject a SQLite
`DATABASE_URL`.

## Required environment

Set these in the deployment secret store, not in a committed file:

- `DATABASE_URL` - URL-encoded `postgresql+asyncpg://` connection string
- `POSTGRES_PASSWORD` - only needed by the bundled Compose database
- `REDIS_URL` - URL-encoded Redis connection string
- `REDIS_PASSWORD` - only needed by the bundled Compose Redis service
- `SECRET_KEY` - at least 32 random characters
- `ENCRYPTION_KEY` - a valid Fernet key
- `TRUSTED_PROXY_IPS` - reverse proxy IP or CIDR allowed to set forwarded headers
- `CORS_ORIGINS` - JSON array or comma-separated HTTPS origins
- `FRONTEND_URL` - public frontend URL
- `ALLOW_PRODUCTION_MIGRATION` - set to `1` only for deployments that must run
  Alembic against the production database

Migration guard: `migrations/env.py` refuses protected database names
(`atlasdb`, `postgres`, `template0`, `template1`), production-like database
names, non-local hosts, and `ENVIRONMENT=production` unless
`ALLOW_PRODUCTION_MIGRATION=1` is explicitly set in the process environment.
An `ALEMBIC_DB_URL` loaded from `.env` cannot override an explicitly exported
`DATABASE_URL`, so test runs cannot be redirected to the live database.

Optional capacity settings:

- `WEB_CONCURRENCY` - API worker count, default `2`
- `DB_POOL_SIZE` - pooled connections per worker, default `5`
- `DB_MAX_OVERFLOW` - overflow connections per worker, default `5`
- `DB_POOL_TIMEOUT` - seconds to wait for a connection, default `30`
- `DB_POOL_RECYCLE` - connection recycle time, default `3600`

The default PostgreSQL budget is two workers times ten connections, twenty
total. Raise `WEB_CONCURRENCY`, `DB_POOL_SIZE`, or `DB_MAX_OVERFLOW` only after
checking the database `max_connections` budget and the actual concurrent load.

## Startup order

1. Provision PostgreSQL and Redis.
2. Apply database migrations with the API image:
   `ALLOW_PRODUCTION_MIGRATION=1 docker compose run --rm pharma-api alembic upgrade head`
3. Start the API:
   `docker compose up -d pharma-api`
4. Verify:
   `curl -fsS http://127.0.0.1:8000/health/deep`
5. Put the API behind the TLS reverse proxy and restrict direct access to
   loopback.

The container command also runs `alembic upgrade head` before Uvicorn. Running
migrations explicitly first makes a failed migration visible before traffic is
accepted.

## TLS and proxy headers

Terminate TLS at the reverse proxy. Set `TRUST_PROXY_HEADERS=true` only when the
direct client is in `TRUSTED_PROXY_IPS`. Do not set `TRUST_PROXY_HEADERS=true`
with an empty or wildcard trust list.

Production CORS entries supplied through `CORS_ORIGINS` must use `https://`.
The Tauri internal origins remain available because the desktop webview is not
a browser deployment.

## Rate limiting

Redis is required when `RATE_LIMIT_ENABLED=true` in production. It keeps limits
consistent across API workers. The in-memory backend is only appropriate for a
single-process development or test run.

## Interactive API docs

`/docs`, `/redoc`, and `/openapi.json` are disabled when
`ENVIRONMENT=production`. Use the OpenAPI file generated in development or a
separate, access-controlled documentation deployment.

## Health checks

- `/health` is a lightweight liveness endpoint.
- `/health/deep` checks PostgreSQL and Redis and returns `503` when either is
  unavailable.

The Compose health check uses `/health/deep`. Keep the start period long enough
for migrations and the database connection pool to initialize.

## Backup and restore

Before every release:

1. Take a PostgreSQL base backup or verify the managed database snapshot.
2. Export the current migration head:
   `docker compose run --rm pharma-api alembic current`
3. Record the application version and container image digest.
4. Verify a restore into a disposable database before relying on the backup.

Restore procedure:

1. Stop API traffic.
2. Restore the PostgreSQL snapshot.
3. Restore Redis only if rate-limit continuity matters; Redis does not hold
   business data.
4. Start the API image that matches the restored schema.
5. Run `/health/deep` and a read-only smoke test.
6. Re-enable traffic.

## Rollback

1. Stop the API.
2. Deploy the previous image digest.
3. If the release added a migration, run the matching Alembic downgrade only
   after confirming it is safe for the data written by the new version. Prefer
   restoring the pre-release backup over an untested downgrade.
4. Start the previous image and verify `/health/deep`.

## Local release smoke test

Run the backend gate tests against a disposable database:

```bash
cd backend.laso
TEST_DATABASE_URL=postgresql+asyncpg://postgres@/laso_disposable \
  .venv/bin/python -m pytest -q tests/unit tests/integration
```

Alternatively, use in-memory SQLite for the tests that do not require
PostgreSQL. Never point `TEST_DATABASE_URL` at production: the test fixture
drops the PostgreSQL `public` schema.

Build checks:

```bash
cd ui.laso
pnpm exec tsc --noEmit -p tsconfig.json
pnpm build
pnpm tauri build
```
