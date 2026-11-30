# Configuration

> **Summary:** one root `.env` (git-ignored) for local development, created by `pnpm env:setup` and kept current by `pnpm env:sync`. In production, Coolify passes variables to services in `docker-compose.coolify.yml`. SMTP and the GitHub App are **not** configured here: the super admin sets them in Admin → Email and Admin → GitHub App.
>
> **Related Docs:** [./deployment.md](./deployment.md) · [./development.md](./development.md) · [../guides/recipes.md](../guides/recipes.md#add-an-environment-variable)

## Rules

- **MUST** add every new variable to: `.env.example`, the template in `scripts/setup-env.mjs`, an `ADDITIONS` entry in `scripts/sync-env.mjs` (so existing `.env` files receive it), the `environment:` of each reading service in `docker-compose.coolify.yml`, this file, and `CHANGELOG.md`.
- **MUST** add removed variables to `OBSOLETE` in `scripts/sync-env.mjs` (reports them without deleting).
- **MUST NOT** commit `.env` or stage `.env*` files as an agent (the user commits `.env.example` themselves).
- Prefer a UI setting on `InstanceSettings` over a new env var for anything an operator changes at runtime ([../guides/recipes.md](../guides/recipes.md#add-an-instance-setting-super-admin)).

## Variables

| Variable | Used by | Default | Notes |
| --- | --- | --- | --- |
| `DATABASE_URL` | `web`, `worker`, `deps-worker`, `migrator`, Prisma CLI | — | Compose builds `migrator`'s URL from `POSTGRES_*` and runtime services' URL from `POSTGRES_APP_USER` / `SERVICE_PASSWORD_64_POSTGRESAPP` |
| `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` | compose (`postgres`, `migrator`; `POSTGRES_DB` also runtime DB URLs) | `repopulse` / — / `repopulse` | Database owner / superuser (`POSTGRES_USER` / `POSTGRES_PASSWORD`) used only by Postgres init and `migrator`; `POSTGRES_DB` is shared with the runtime `DATABASE_URL` anchor |
| `POSTGRES_APP_USER` / `POSTGRES_APP_PASSWORD` | compose (`migrator`, `web`, `worker`, `deps-worker`) | `repopulse_app` / — | Least-privilege runtime role (`NOSUPERUSER`, `statement_timeout=30s`, `lock_timeout=10s`, `idle_in_transaction_session_timeout=60s`) provisioned by `migrator`. In `docker-compose.coolify.yml`, `SERVICE_PASSWORD_64_POSTGRESAPP` is Coolify's auto-generated password (`.env.example` reuses `${POSTGRES_APP_PASSWORD}`) |
| `DATABASE_POOL_MAX` | `web`, `worker`, `deps-worker` | `10` (`15` on `worker` in Compose) | `pg.Pool` max connections (`1..100`); `docker-compose.coolify.yml` reads `DATABASE_POOL_MAX_WEB` / `DATABASE_POOL_MAX_WORKER` / `DATABASE_POOL_MAX_DEPS_WORKER` |
| `DATABASE_APP_NAME` | `web`, `worker`, `deps-worker` | `repopulse` (`PGAPPNAME` fallback) | Sets PostgreSQL `application_name` (`repopulse-web`, `repopulse-worker`, `repopulse-deps-worker` in Compose) |
| `REDIS_URL` | `web`, `worker`, `deps-worker` | — | Compose: `redis://:${REDIS_PASSWORD}@redis:6379`. Without it, web sync and SSE return `UNAVAILABLE` / 503 and workers refuse to start |
| `REDIS_PASSWORD` | compose | — | |
| `AUTH_SECRET` / `BETTER_AUTH_SECRET` | `web` | — | `openssl rand -hex 32` (`AUTH_SECRET` wins if both are set) |
| `AUTH_GITHUB_ID` / `AUTH_GITHUB_SECRET` | `web` | — | GitHub OAuth App; callback `<origin>/api/auth/callback/github` |
| `SERVICE_URL_WEB` | compose → `NEXTAUTH_URL`, `APP_BASE_URL` | — | Public URL **with the scheme**, set by Coolify. Set manually for local compose. Replaces `SERVICE_FQDN_WEB` (bare host) |
| `AUTH_URL` / `NEXTAUTH_URL` / `BETTER_AUTH_URL` | `web` | — | Auth base URL (checked in that order; `APP_BASE_URL` also feeds Better Auth `trustedOrigins`). Compose sets `NEXTAUTH_URL` |
| `TOKEN_ENCRYPTION_KEY` | `web`, `worker`, `deps-worker` | — | 64 hex chars. Encrypts GitHub tokens, SMTP password, and GitHub App key / webhook secret. **Changing it makes them unreadable** |
| `POLL_INTERVAL_CRON` | `worker` **and** `web` | `*/30 * * * *` | Release scheduler cron. Overridable in Admin → Polling & history |
| `REPO_POLL_CONCURRENCY` | `worker` | `5` | |
| `NOTIFICATION_CONCURRENCY` | `worker` | `10` | |
| `RELEASE_BACKFILL_DEFAULT_TARGET` | `worker` **and** `web` | `100` | Releases kept per repository after automatic backfill. Overridable in Admin → Release history |
| `RELEASE_BACKFILL_MAX_AGE_DAYS` | `worker` **and** `web` | `365` | `0` = no age limit (automatic backfill only). Overridable in Admin → Release history |
| `RELEASE_BACKFILL_HARD_CAP` | `worker` **and** `web` | `1000` | Must match: web uses it for "Load older releases". Overridable in Admin → Release history |
| `RELEASE_BACKFILL_MIN_QUOTA` | `worker` **and** `web` | `500` | Backfill pauses below this remaining GitHub quota. Overridable in Admin → Release history |
| `ALLOW_INTERNAL_WEBHOOK_HOSTS` | `web`, `worker`, `deps-worker` | unset (= none) | `true`, or comma list of hostnames allowed to resolve to private addresses |
| `APP_BASE_URL` | `web`, `worker`, `deps-worker` | `AUTH_URL` → `NEXTAUTH_URL` → `http://localhost:3000` | Links in notifications and PR bodies; GitHub App manifest URLs (callback, setup, webhook). Webhooks offered only for public `https://` URL. Bare host gets `https://` |
| `HEALTH_PORT` | `worker` | `3001` | Set to `3001` and interpolated in `deploy/alpine/Dockerfile`'s `worker` `HEALTHCHECK`, but not forwarded in `docker-compose.coolify.yml` (whose `worker` healthcheck hardcodes `:3001`) |
| `DEPS_SANDBOX_TOKEN` | `deps-worker`, `deps-sandbox` | — | Bearer token, ≥ 16 chars, **identical in both**. `env:setup` / `env:sync` generate 32 random bytes (64 hex chars) for `.env`. In `docker-compose.coolify.yml`, both get Coolify's `SERVICE_PASSWORD_64_DEPSSANDBOX` (`.env.example` sets `${DEPS_SANDBOX_TOKEN}` for local compose) |
| `DEPS_SANDBOX_URL` | `deps-worker` | `http://deps-sandbox:3003` | `http://127.0.0.1:3003` for `pnpm dev` |
| `DEPS_SCAN_CRON` | `deps-worker` | `17 * * * *` | Hourly scheduler scan; each project's interval decides what is due |
| `DEPS_SCAN_CONCURRENCY` / `DEPS_UPDATE_CONCURRENCY` | `deps-worker` | `3` / `1` | |
| `DEPS_HEALTH_PORT` | `deps-worker` | `3002` | |
| `DEPS_SANDBOX_TIMEOUT_MS` | `deps-sandbox` | `300000` | Per lockfile job (1 s – 1 h) |
| `DEPS_EGRESS_PROXY` | `deps-sandbox` | `http://deps-egress:3128` | Empty = no proxy (local dev only) |
| `PORT`, `HOSTNAME` | `web` | `3000`, `"::"` | Set by `deploy/alpine/Dockerfile` (`web` target) for standalone Next.js server (`::` enables dual-stack healthchecks) |
| `PORT`, `HOST`, `DEPS_SANDBOX_TMP_DIR` | `deps-sandbox` | `3003`, all interfaces, OS temp dir | `PORT` and `DEPS_SANDBOX_TMP_DIR` (`/tmp` tmpfs) are set by `apps/deps-sandbox/Dockerfile`; `HOST` is local dev only (stripped by `docker-entrypoint.sh`) |
| `LOG_LEVEL` | `worker`, `deps-worker`, `deps-sandbox` | `info` (`silent` in `test`) | Pino log level. Not forwarded in `docker-compose.coolify.yml` or allowlisted in containerized `deps-sandbox` (`docker-entrypoint.sh`) |
| `NODE_ENV` | all | | `production` disables loading root `.env` |

## How `.env` is loaded outside production

| Consumer | Mechanism |
| --- | --- |
| Next.js (`apps/web`) | `next.config.ts` calls `process.loadEnvFile(<root>/.env)` |
| Prisma CLI | `packages/db/prisma.config.ts` walks up to `pnpm-workspace.yaml` and loads `.env` |
| Worker / `deps-worker` / `deps-sandbox` dev | `tsx watch --env-file-if-exists=../../.env` |
| Tests | Turborepo / Vitest passes `TOKEN_ENCRYPTION_KEY`; encryption tests set ephemeral random keys |

Variables already set in the shell win over `.env`.

## Scripts

- `pnpm env:setup [--force] [--github-id=…] [--github-secret=…]`: writes `.env` with generated Postgres (`POSTGRES_PASSWORD`, `POSTGRES_APP_PASSWORD`) and Redis passwords, `AUTH_SECRET`, `TOKEN_ENCRYPTION_KEY`, and `DEPS_SANDBOX_TOKEN` (mode `0600`). Refuses to overwrite without `--force`.
- `pnpm env:sync [--check] [files…]`: inserts missing keys after their anchor key (commented-out keys count as present), and prints `! … no longer used` for obsolete keys. `--check` exits 1 if anything is missing. Missing `POSTGRES_APP_PASSWORD` and `DEPS_SANDBOX_TOKEN` get generated values in real env files and stay empty in `*.example` files.
