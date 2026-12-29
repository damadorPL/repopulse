# Deployment (Coolify / Docker Compose)

> **Summary:** Coolify's **Docker Compose** build pack deploys `docker-compose.coolify.yml`: `postgres`, `redis`, a one-off `migrator`, `web`, and `worker`, plus the Dependencies services `deps-worker`, `deps-sandbox`, and `deps-egress`. `deploy/alpine/Dockerfile` builds `migrator`, `worker`, `deps-worker`, and `web` via a unified multi-target Node 26 Alpine build, while `apps/deps-sandbox/Dockerfile` uses `turbo prune` on Debian slim.
>
> **Related Docs:** [./configuration.md](./configuration.md) · [../apps/deps-sandbox.md](../apps/deps-sandbox.md) · [../packages/db.md](../packages/db.md#migrations)

## Services

| Service        | Image / build                                                                                                                                                    | Purpose                                                                                                                                                           | Health                               |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `postgres`     | `postgres:19-alpine` with tuned `postgres -c …` flags, volume `postgres_data:/var/lib/postgresql`, `shm_size: 256m`, `mem_limit: 768m`, `stop_grace_period: 60s` | State (tuned for SSD/OLTP, `pg_stat_statements`, slow-query/lock logging)                                                                                         | `pg_isready` (`start_period: 30s`)   |
| `redis`        | `redis:8-alpine`, `--appendonly yes --save "" --off-cpu-tracking no --maxmemory-policy noeviction --requirepass`, volume `redis_data`, `mem_limit: 256m`         | BullMQ + Pub/Sub. **`noeviction` is required by BullMQ**                                                                                                          | `redis-cli ping`                     |
| `migrator`     | `deploy/alpine/Dockerfile` target `migrator`                                                                                                                     | `prisma migrate deploy` + `bootstrap-app-role.js`, exits 0 (`restart: "no"`)                                                                                      | —                                    |
| `web`          | `deploy/alpine/Dockerfile` target `web` (standalone Next output, `node apps/web/server.js`, user `nextjs`, `HOSTNAME="::"`, `mem_limit: 512m`)                   | UI and SSE on 3000. `stop_grace_period: 20s`                                                                                                                      | `wget localhost:3000/api/health`     |
| `worker`       | `deploy/alpine/Dockerfile` target `worker` (`node dist/index.js`, `mem_limit: 512m`)                                                                             | Jobs, health on 3001. `stop_grace_period: 30s`                                                                                                                    | `wget localhost:3001/health`         |
| `deps-worker`  | `deploy/alpine/Dockerfile` target `deps-worker` (`node dist/index.js`, user `node`, `mem_limit: 512m`)                                                           | Dependency scans, PRs, notifications; health on 3002. Networks `default` + `deps_sandbox`. `stop_grace_period: 30s`                                               | `wget localhost:3002/health`         |
| `deps-sandbox` | `apps/deps-sandbox/Dockerfile` (`node:26-trixie-slim`, Python 3.13, `tini`, uid `10001`, `mem_limit: 2g`)                                                        | Lockfile regeneration on 3003. Network `deps_sandbox` only. `stop_grace_period: 30s`                                                                              | Bash `/dev/tcp` `GET /health`        |
| `deps-egress`  | `deploy/deps-egress/Dockerfile`: `ubuntu/squid:6.6-24.04_edge` pinned by digest with `squid.conf` baked in, `mem_limit: 128m`                                    | Sandbox's only outbound route (port 3128; healthchecks excluded from access log, ICMP pinger disabled). Networks `default` + `deps_sandbox` (alias `deps-egress`) | Bash `/dev/tcp` `HEAD :3128` (`403`) |

Startup order: `postgres` healthy → `migrator` completed successfully; once `postgres` and `redis` are healthy and `migrator` has exited 0, `web`, `worker`, and `deps-worker` start. `deps-sandbox` and `deps-egress` have no database dependency and start right away.

## Environment in Compose

- `DATABASE_URL` and `REDIS_URL` are built from YAML anchors (`x-database-url` for `migrator` using `POSTGRES_*`, `x-app-database-url` for `web`/`worker`/`deps-worker` using `POSTGRES_APP_USER` + `SERVICE_PASSWORD_64_POSTGRESAPP`, and `x-redis-url`).
- `web`, `worker`, and `deps-worker` set `DATABASE_APP_NAME` and `DATABASE_POOL_MAX` (`10` / `15` / `10` by default).
- `web`: `AUTH_*`, `TOKEN_ENCRYPTION_KEY`, `POLL_INTERVAL_CRON`, `RELEASE_BACKFILL_*`, `ALLOW_INTERNAL_WEBHOOK_HOSTS`, `APP_BASE_URL`, and `NEXTAUTH_URL` (both `${SERVICE_URL_WEB}`).
- `worker`: `TOKEN_ENCRYPTION_KEY`, `POLL_INTERVAL_CRON`, concurrency settings, `RELEASE_BACKFILL_*`, `ALLOW_INTERNAL_WEBHOOK_HOSTS`, `APP_BASE_URL`.
- `deps-worker`: `DATABASE_URL`, `REDIS_URL`, `TOKEN_ENCRYPTION_KEY`, `ALLOW_INTERNAL_WEBHOOK_HOSTS`, `APP_BASE_URL`, `DEPS_SANDBOX_URL`, `DEPS_SANDBOX_TOKEN`, `DEPS_SCAN_CRON`, `DEPS_SCAN_CONCURRENCY`, `DEPS_UPDATE_CONCURRENCY`, `DEPS_HEALTH_PORT`.
- `deps-sandbox`: **only** `DEPS_SANDBOX_TOKEN` and `DEPS_SANDBOX_TIMEOUT_MS`. No `env_file`, no volumes. Because Coolify injects `env_file: .env` into every generated service, `apps/deps-sandbox/docker-entrypoint.sh` (PID 1) `exec`s `env -i` with an explicit allowlist before `tini` and `node` start (and the healthcheck runs via `env -i` too). Any new sandbox variable must be added to that allowlist.
- Full list: [configuration.md](./configuration.md).

## Rules

- **MUST** keep `web`, `worker`, and `deps-worker` on the same `TOKEN_ENCRYPTION_KEY` (used to decrypt user OAuth tokens, SMTP credentials, and GitHub App keys/webhook secrets), and keep `web` and `worker` on the same `RELEASE_BACKFILL_*` values (or override release history in Admin → Polling & history).
- **MUST** pass every new variable explicitly in each service's `environment:`. Compose does not forward variables implicitly.
- **MUST** use `SERVICE_URL_WEB` (with scheme) for URLs; `SERVICE_FQDN_WEB` is a bare host in Coolify 4.5.
- Migrations run automatically on every deploy (`migrator`). A failing migration blocks `web`, `worker`, and `deps-worker`, so test locally first ([../packages/db.md](../packages/db.md#migrations)).
- Coolify generates and stores two magic variables on first deploy:
  - `SERVICE_PASSWORD_64_POSTGRESAPP`: passed to `migrator` (`POSTGRES_APP_PASSWORD`) and runtime `DATABASE_URL`s (`web`, `worker`, `deps-worker`). **MUST NOT** rename it or replace it with `${POSTGRES_APP_PASSWORD}` (Coolify omits unset variables from runtime `.env`, causing `migrator` to skip creating `repopulse_app` and runtime services to fail DB auth). Outside Coolify, set `SERVICE_PASSWORD_64_POSTGRESAPP` (`.env.example` reuses `${POSTGRES_APP_PASSWORD}`).
  - `SERVICE_PASSWORD_64_DEPSSANDBOX`: passed to `deps-worker` and `deps-sandbox` as `DEPS_SANDBOX_TOKEN`. **MUST NOT** rename it or replace it with `${DEPS_SANDBOX_TOKEN}` (Coolify omits unset variables from runtime `.env`, causing `deps-sandbox` to crash-loop). Outside Coolify, set `SERVICE_PASSWORD_64_DEPSSANDBOX` (`.env.example` reuses `${DEPS_SANDBOX_TOKEN}`).
- **MUST NOT** give `deps-sandbox` extra environment, volumes, `env_file`, or networks, or relax its hardening ([../apps/deps-sandbox.md](../apps/deps-sandbox.md)).
- **MUST** keep `deps_sandbox` `internal: true`, and verify after first deploy (below).
- **MUST NOT** bind-mount repository files (`./deploy/...:/path`) in `docker-compose.coolify.yml`: Coolify keeps only the generated compose file and `.env` on the host, so missing source paths turn into empty directories. Bake config files into images via `build:` (as `deploy/deps-egress/Dockerfile` does for `squid.conf`).
- New Alpine Node services add a target to `deploy/alpine/Dockerfile`; standalone non-Alpine apps follow the `turbo prune @repopulse/<app> --docker` pattern from repo root.

## Docker Images (How They Build)

1. **Unified Alpine build (`deploy/alpine/Dockerfile`)** for `migrator`, `worker`, `deps-worker`, and `web`:
   - `deps`: copies root manifests (`package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`) and workspace `package.json` files (`.dockerignore` excludes tests, test helpers, docs, and lint/tool configs) and runs a single `pnpm install --frozen-lockfile --trust-lockfile` scoped to `@repopulse/web...`, `@repopulse/worker...`, and `@repopulse/deps-worker...` (skipping root devDependencies like linters and test runners, while `allowBuilds` in `pnpm-workspace.yaml` allows Prisma install scripts). `PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false` prevents nested `turbo run build` steps from re-running workspace installs.
   - `build-packages`: copies `turbo.json` and `packages/` and compiles all `@repopulse/*` packages once (including `^db:generate`) with a per-target locked BuildKit Turborepo cache (`id=repopulse-turbo-alpine-packages,sharing=locked`).
   - Per-target build stages: `build-migrator` compiles `prisma.config.ts` to `prisma.config.js`, prunes `@repopulse/db` `devDependencies` down to `prisma` before running `pnpm deploy --legacy --prefer-offline --trust-lockfile`, and strips Prisma Studio, PGlite `runtime-assets`, non-PostgreSQL query compilers, and source/map/doc files; `build-worker` and `build-deps-worker` run `turbo run build --only` with dedicated locked Turbo caches (`repopulse-turbo-alpine-worker`, `repopulse-turbo-alpine-deps-worker`) so they build in parallel without lock contention, deploy `--prod --legacy --prefer-offline --trust-lockfile` (using `"files": ["dist"]`), and strip non-PostgreSQL `@prisma/client/runtime` compilers, `src/`, `prisma/`, and `.ts`/`.map`/doc files; `build-web` copies the root `VERSION` file (kept out of `deps`, `build-packages`, and worker/migrator stages so version bumps preserve their Docker layer caches), sets `SKIP_TYPECHECK=1` (already enforced by `pnpm verify` and CI) and `NODE_OPTIONS=--max-old-space-size=2048` for `turbo run build --filter=@repopulse/web --only` with its own locked Turbo cache (`repopulse-turbo-alpine-web`, with `images.unoptimized: true` and `outputFileTracingExcludes` dropping `sharp`/`@img/*`), then merges `.next/standalone` + `.next/static` and strips `.ts`/`.map`/doc files.
   - Runtime targets (`migrator`, `worker`, `deps-worker`, `web`): `runtime-prep` strips `npm`/Corepack/Yarn/headers/`apk` from `node:26-alpine` and flattens into `FROM scratch AS runtime-base`, then each target copies a single `/prod/<target>` bundle layer (flattened OS rootfs + `WORKDIR /app` + single app bundle layer, with zero intermediate build layers or source files).
2. **`deps-sandbox` (`apps/deps-sandbox/Dockerfile`)**: uses `turbo prune @repopulse/deps-sandbox --docker` on `node:26-trixie-slim` with BuildKit `pnpm` store, metadata, and `repopulse-turbo-debian` cache mounts for `pnpm install` and `pnpm --filter @repopulse/deps-sandbox deploy --prod --legacy --prefer-offline --trust-lockfile` (using `"files": ["dist"]` and stripping source/map/doc files), then layers `apt` (`ca-certificates`, `python3`, `tini`), pinned `npm`/`pnpm`/`Bun` (without install scripts, stripping Corepack/Yarn), the official `ghcr.io/astral-sh/uv:${UV_VERSION}` binary, and Poetry's venv in `runner-prep`, strips headers/docs/`apt` lists, and flattens into `FROM scratch AS runner` (flattened OS rootfs + `WORKDIR /app` + single app bundle layer) running as `sandbox` (uid `10001`) under `tini`.

## Dependencies services: network and hardening

- Network `deps_sandbox` (`internal: true`): `deps-sandbox` (only here), `deps-egress`, and `deps-worker` (both also on `default`). The proxy permits `CONNECT :443` only to `registry.npmjs.org`, `registry.yarnpkg.com`, `pypi.org`, and `files.pythonhosted.org`, denying everything else including private ranges. Test commands live in `deploy/deps-egress/README.md`.
- `deps-sandbox` hardening: `read_only: true`, `tmpfs: /tmp:size=2g`, `cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`, `pids_limit: 512`, `mem_limit: 2g`, `cpus: 2`, non-root `sandbox` user.
- **Coolify check:** after deploying, verify `docker network inspect <name>_deps_sandbox` (`"Internal": true`) and `docker inspect <deps-sandbox container> -f '{{json .NetworkSettings.Networks}}'` (only `deps_sandbox`). Confirm the `example.com` test in `deploy/deps-egress/README.md` fails.
- **Fallback if Coolify drops `internal` or attaches another network:** in Docker's `DOCKER-USER` chain, drop forwarded traffic from the sandbox IP outside the `deps_sandbox` subnet (e.g., `iptables -I DOCKER-USER -s <sandbox IP> ! -d <deps_sandbox subnet> -j DROP`) and re-apply after container recreates.
- `deps-worker` polls sandbox `GET /health` every 30 s and publishes it via `deps:worker:heartbeat` to Admin → Dependencies.

## Verifying a Deployment

- `GET https://<host>/api/health` → `200`.
- `worker` logs `repo-scheduler registered with cron "…"` (or `repo-scheduler registered every <N> min (Admin → Polling & history)`) and `db-maintenance registered with cron "…"`, then `ready`; `GET :3001/health` reports `database` and `redis`.
- `deps-worker` logs `deps-scheduler registered with cron "…"` then `ready`; `deps-sandbox` logs `listening on :3003`.
- Sign in (first account = super admin), configure **Admin → Email** and **Send test email**, and optionally enable **Admin → Dependencies** and **Admin → GitHub App** ([../guides/auth-and-access.md](../guides/auth-and-access.md#github-app-dependencies)).

## Local Full-Stack Smoke Test

`docker-compose.coolify.yml` publishes no host `ports:` (Coolify routes to `web:3000` over Docker networking). Use `pnpm env:setup` (or copy `.env.example` and fill every secret, including `POSTGRES_APP_PASSWORD` and `DEPS_SANDBOX_TOKEN`, plus `SERVICE_URL_WEB=http://localhost:3000`), then start the stack:

```sh
pnpm env:setup           # generates POSTGRES_*, POSTGRES_APP_PASSWORD, REDIS_PASSWORD, AUTH_SECRET, TOKEN_ENCRYPTION_KEY, DEPS_SANDBOX_TOKEN
docker compose -f docker-compose.coolify.yml up --build -d
docker compose -f docker-compose.coolify.yml exec web wget -qO- http://localhost:3000/api/health
```

To open the UI from the host at `http://localhost:3000`, pass a local override file mapping `ports: ["127.0.0.1:3000:3000"]` on `web`.

## Baseline & Existing Databases

- **Current baseline:** Fresh installs initialize directly on PostgreSQL 19 (`postgres:19-alpine`) and the squashed Prisma baseline migration `20261128000000_init`.
- **Existing databases:** If an existing PostgreSQL 19 database already has the previous schema applied, mark the squashed baseline as applied once before running `prisma migrate deploy`: `cd packages/db && npx prisma migrate resolve --applied 20261128000000_init`.

## External PostgreSQL, Backups & Diagnostics

- **External / managed PostgreSQL:** `pg_trgm` is required (`20261128000000_init`). If `migrator` connects as a non-superuser role on PG 15+, grant `CREATE` on schema `public` (or pre-install `CREATE EXTENSION IF NOT EXISTS pg_trgm;`) before first deploy. If `POSTGRES_APP_PASSWORD` is set, `bootstrap-app-role.js` provisions `POSTGRES_APP_USER` and attempts `CREATE EXTENSION IF NOT EXISTS pg_stat_statements` (best-effort).
- **Backups:** Take logical backups with `pg_dump --format=custom --no-owner --no-acl -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f repopulse.dump` and test restores regularly with `pg_restore` into a scratch database.
- **Diagnostics:** The `postgres` service command in `docker-compose.coolify.yml` preloads `pg_stat_statements` and logs slow queries (`>= 500 ms`), lock waits, and temp files. Query top total-time statements via `SELECT query, calls, total_exec_time, mean_exec_time FROM pg_stat_statements ORDER BY total_exec_time DESC LIMIT 20;`.
