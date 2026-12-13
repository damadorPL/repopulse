# RepoPulse

Self-hostable GitHub release & changelog tracker — Turborepo + pnpm monorepo deployed on Coolify.

| Workspace                | Description                                                                                                                                                      |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/web`               | Next.js (App Router) UI + API, GitHub sign-in (Better Auth), `GET /api/health`                                                                                   |
| `apps/worker`            | BullMQ worker: cron scheduler, ETag-aware repository poller (releases + optional Git tags), release-history backfill, notification delivery, `GET :3001/health`  |
| `apps/deps-worker`       | BullMQ worker for the Dependencies module: cron scheduler, npm/Bun/PyPI dependency scanner, notification delivery, update PRs via GitHub App, `GET :3002/health` |
| `apps/deps-sandbox`      | Isolated HTTP lockfile-regeneration sandbox for `npm`, `pnpm`, `Bun`, `uv` and `Poetry` (`GET :3003/health`, routed through `deploy/deps-egress` in Coolify)     |
| `packages/db`            | Prisma schema, migrations, singleton client, AES-256-GCM token crypto                                                                                            |
| `packages/deps`          | Pure-TypeScript manifest/lockfile parsers, npm/PyPI registry clients, update planner, PR helpers and sandbox contract                                            |
| `packages/github`        | Octokit wrapper, repo-input parser, SemVer classifier, ETag-aware release polling, GraphQL tag reader, commit compare, GitHub App + Git Data API helpers         |
| `packages/queue`         | Shared BullMQ queue names, job payloads, Redis connection factory and the SSE event contract                                                                     |
| `packages/notifications` | Discord, Slack, ntfy, Gotify, SMTP email and custom-webhook formatters, `dispatchNotification()`, SSRF guard for webhook URLs                                    |
| `packages/tsconfig`      | Shared TypeScript configs                                                                                                                                        |

Documentation: [`docs/`](./docs/README.md) is organized into root references (`ARCHITECTURE.md`, `CONTRACTS.md`, `CODING_STANDARDS.md`) plus [`docs/apps/`](./docs/apps/), [`docs/packages/`](./docs/packages/), [`docs/guides/`](./docs/guides/), and [`docs/operations/`](./docs/operations/). [`AGENTS.md`](./AGENTS.md) is the agent entry point, with atomic `AGENTS.md` guides in each app and package. Release history: [`CHANGELOG.md`](./CHANGELOG.md).

## Local development

Requires Node.js 26+ (Docker images use Node 26 LTS) and pnpm (version pinned in `package.json#packageManager`).

```sh
pnpm install
pnpm env:setup            # once: writes a git-ignored .env with generated secrets
                          # then fill in AUTH_GITHUB_ID / AUTH_GITHUB_SECRET (see below)
pnpm services:up          # Postgres + Redis on localhost (docker-compose.dev.yml)
pnpm db:migrate:deploy    # apply migrations
pnpm dev                  # http://localhost:3000
pnpm verify               # full static, build, lint, test, and docs checks
```

After pulling changes that introduce new settings, run `pnpm env:sync`. It adds any missing keys to `.env.example` and `.env` and leaves existing values untouched (`pnpm env:sync --check` only reports what's missing).

The single root `.env` is loaded automatically in non-production runs by `apps/web/next.config.ts`, `packages/db/prisma.config.ts`, and the `dev` scripts of `worker`, `deps-worker`, and `deps-sandbox`. Variables already set in the shell take precedence. `pnpm services:down` stops the dev services (`docker compose -f docker-compose.dev.yml down -v` also wipes their data).

The database layer uses **Prisma 7**: the client is generated into `packages/db/src/generated` (git-ignored; `pnpm db:generate` recreates it) and connects through the `@prisma/adapter-pg` driver adapter. CLI settings live in `packages/db/prisma.config.ts`.

### GitHub sign-in

Create a GitHub **OAuth App** (Settings → Developer settings → OAuth Apps) with the callback URL `<your-origin>/api/auth/callback/github` (locally: `http://localhost:3000/api/auth/callback/github`), then set `AUTH_GITHUB_ID`, `AUTH_GITHUB_SECRET`, `AUTH_SECRET` and `TOKEN_ENCRYPTION_KEY`. The app requests `read:user user:email`; the OAuth token is stored AES-256-GCM encrypted on the `User` row and never placed in the session cookie.

## Production (Coolify)

Use the **Docker Compose** build pack with `docker-compose.coolify.yml`. Set the variables listed in `.env.example` (generate `TOKEN_ENCRYPTION_KEY` and `AUTH_SECRET` with `openssl rand -hex 32`).

### Super admin, access & invites

The first account to sign up is the **super admin**. The super admin manages all instance settings under **Settings → Admin** (`/admin`) in the sidebar:

- **Access** (`/admin/access`): turn **public registration** off and create **invite links**. Links are single-use, expire after 1, 7 or 30 days and can be revoked. Only a SHA-256 of each token is stored, so a link is shown once. Existing members can always sign in.
- **Email (SMTP)** (`/admin/email`): the SMTP server for email notifications (see below).
- **Polling & history** (`/admin/history`): inspect GitHub API quota, set the repository polling interval, or tune/apply release-history backfill.
- **GitHub App** (`/admin/github-app`) & **Dependencies** (`/admin/dependencies`): configure the GitHub App for update PRs and enable the optional Dependencies module.

### Notifications

Users add rules under **Settings → Notifications** (`/settings/notifications`): a channel, an optional tag scope, selected events, and "only major releases". **Send Test** delivers a sample `v1.0.0` release right away.

- **Email** needs an SMTP server, which the super admin sets up in **Admin → Email**: host, port, encryption, optional username/password and sender. **Send test email** checks the settings. The password is stored encrypted with `TOKEN_ENCRYPTION_KEY`, and the worker picks up changes without a restart. There are no `SMTP_*` environment variables: after upgrading from a version that used them, enter the values in the UI again.
- **Webhooks** to private or loopback addresses are blocked. To reach a self-hosted Gotify or ntfy on the same network, set `ALLOW_INTERNAL_WEBHOOK_HOSTS=true`, or a host list such as `gotify,ntfy.lan`. Link-local and cloud-metadata addresses (`169.254.0.0/16`) are always blocked.
- Links in notifications use `APP_BASE_URL` (compose sets it from `SERVICE_URL_WEB`), falling back to `AUTH_URL` / `NEXTAUTH_URL`.

Startup order: `postgres` + `redis` healthy → `migrator` runs `prisma migrate deploy` and exits 0 → `web`, `worker` and `deps-worker` start (`deps-sandbox` runs on an internal network whose only outbound route is `deps-egress`).

Local smoke test of the full stack (no host ports are published by default; use `pnpm env:setup` so `POSTGRES_APP_PASSWORD` and `DEPS_SANDBOX_TOKEN` are generated):

```sh
pnpm env:setup            # generates required secrets (or fill POSTGRES_APP_PASSWORD & DEPS_SANDBOX_TOKEN in .env)
docker compose -f docker-compose.coolify.yml up --build -d
```

## License

[MIT](./LICENSE)
