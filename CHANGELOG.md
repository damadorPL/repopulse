# Changelog

All notable changes to RepoPulse are documented here. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/) (`MAJOR.MINOR.PATCH`).
Current architecture and conventions live in [`docs/`](./docs/README.md).

## [Unreleased]

## [1.0.3] — 2026-12-29 — Fix Admin Dependencies crash & root VERSION file

### Fixed

- **Admin → Dependencies (`/admin/dependencies`, `apps/web`)**:
  - Updated `getDepsAdminView()` to check `GitHubApp` via `isGitHubAppConfigured()` instead of selecting the dropped legacy `InstanceSettings` GitHub App columns (`githubAppId`, `githubAppSlug`, `githubAppPrivateKeyEncrypted`), fixing the server crash on `/admin/dependencies`.

### Changed

- **Release versioning & Docker caching (`VERSION`, `apps/web`, `scripts/release-notes.mjs`, `.github/workflows/release.yml`, `turbo.json`, `deploy/alpine/Dockerfile`, `docs/`)**:
  - Moved the release version from `apps/web/package.json` (now `0.0.0` like other workspace packages) to a root `VERSION` file copied only into `build-web` and tracked in `@repopulse/web#build` Turbo inputs (`$TURBO_ROOT$/VERSION`), so version bumps keep `deps`, `build-packages`, `migrator`, `worker`, and `deps-worker` Docker layers cached.

## [1.0.2] — 2026-12-29 — Parallel Docker Turbo caches & supply-chain compliance

### Changed

- **Dependencies & supply-chain policy (`package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `deploy/alpine/Dockerfile`, `apps/deps-sandbox/Dockerfile`)**:
  - Reverted sub-24h releases `bullmq` (`6.9.7` → `6.9.3`), `tsx` (`4.23.18` → `4.23.16`), and `turbo` (`2.11.18` → `2.11.17`) and cleared `minimumReleaseAgeExclude` in `pnpm-workspace.yaml` so all dependencies obey `minimumReleaseAge: 1440`.
- **Docker build concurrency (`deploy/alpine/Dockerfile`, `docs/operations/deployment.md`)**:
  - Split the shared BuildKit Turborepo cache mount (`repopulse-turbo-alpine`) into per-target locked caches (`repopulse-turbo-alpine-packages`, `repopulse-turbo-alpine-worker`, `repopulse-turbo-alpine-deps-worker`, `repopulse-turbo-alpine-web`) so parallel `docker compose build` stages no longer block each other on the cache lock.

## [1.0.1] — 2026-12-29 — Auto-rebase conflicting dependency PRs & dependency updates

### Added

- **Automatic rebase-on-conflict for dependency PRs (`packages/db`, `packages/deps`, `packages/github`, `apps/deps-worker`, `docs/`)**:
  - Added `baseSha` and `baseFiles` columns on `DependencyPullRequest` (`20261229173000_dependency_pr_rebase_tracking` migration) to record the default-branch commit and modified file blob SHAs each bot PR was built from.
  - Added `formatBaseFile`, `parseBaseFile`, and `hasBaseFileDrift` in `@repopulse/deps` and surfaced `conflicted` (`mergeable === false || mergeable_state === "dirty"`) on `getPullRequestState` in `@repopulse/github`.
  - Updated `deps-scan` (`AUTO_PR`) to automatically queue `deps-update` for open bot-owned PRs whose recorded base files drifted, whose PR is reported conflicted by GitHub, or (for legacy `baseSha = null` rows) after a sibling PR merges — guarded by `baseSha !== snapshot.commitSha` to avoid rebase loops and leaving `EDITED` PRs untouched.
  - Updated `deps-update` to bypass the `treeHasContent` shortcut when the default branch moved underneath an open PR (or a legacy PR is conflicted), persist `baseSha`/`baseFiles`, and keep pure rebases notification-silent.

### Changed

- **Versioning (`apps/web/package.json`, `CHANGELOG.md`, `docs/operations/development.md`)**:
  - Switched to canonical Semantic Versioning (`MAJOR.MINOR.PATCH`), publishing `1.0.1` after `1.0.0.3`.
- **Dependencies & runtime (`package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `deploy/alpine/Dockerfile`, `apps/deps-sandbox`, `docs/apps/deps-sandbox.md`)**:
  - Updated `oxlint` (`1.99.0` → `1.100.0`), `oxfmt` (`0.84.0` → `0.85.0`), `bullmq` (`6.9.3` → `6.9.7`), `tsx` (`4.23.16` → `4.23.18`), `turbo` (`2.11.17` → `2.11.18`), and sandbox `poetry` (`2.5.3` → `2.5.4`).
  - Added temporary `minimumReleaseAgeExclude` entries for sub-24h releases (`bullmq@6.9.7`, `tsx@4.23.18`, `turbo@2.11.18` and platform binaries).
  - Verified all existing security overrides (`postcss-selector-parser@6.1.6`, `effect@3.22.6`, `cross-spawn@7.1.2`, `mysql2@3.27.0`) and `trustPolicyExclude` (`prisma@7.10.1`) remain required.

## [1.0.0.3] — 2026-12-28 — RepoPulse logo favicon

### Changed

- **Favicon (`apps/web/src/app/icon.svg`, `apps/web/src/app/favicon.ico`, `apps/web/src/proxy.ts`)**: Replaced the `204` `/favicon.ico` route handler with the RepoPulse pulse logo as `icon.svg` (adaptive light/dark `prefers-color-scheme`) and a 32×32 `favicon.ico` fallback, and excluded `icon.svg` from the CSP proxy matcher.

## [1.0.0.2] — 2026-12-27 — Toast auto-dismiss timing & dependency updates

### Changed

- **Web UI (`apps/web`, `docs/apps/web.md`)**:
  - Reduced `DEFAULT_TOAST_DURATION_MS` in `apps/web/src/components/ui/sonner.tsx` from `10_000` (10 s) to `5_000` (5 s) so realtime SSE and action toasts auto-fade sooner.
- **Dependencies (`apps/web`, `packages/notifications`, `pnpm-workspace.yaml`)**:
  - Updated `radix-ui` (`1.9.1` → `1.10.0`), `bullmq` (`6.9.1` → `6.9.2`), and `nodemailer` (`11.1.0` → `11.2.1`).

## [1.0.0.1] — 2026-12-26 — Dependency updates, pnpm 12.31.0 & docs alignment

### Changed

- **Dependencies & runtime (`apps/web`, `packages/notifications`, `pnpm-workspace.yaml`, `package.json`, `deploy/alpine/Dockerfile`, `apps/deps-sandbox`)**:
  - Updated `better-auth` (`1.7.31` → `1.7.32`), `lucide-react` (`1.94.0` → `1.96.0`), `bullmq` (`6.9.0` → `6.9.1`), and `nodemailer` (`10.6.10` → `11.1.0`).
  - Updated `pnpm` to `12.31.0` across `package.json` (`packageManager`), `deploy/alpine/Dockerfile`, and `apps/deps-sandbox` (`Dockerfile`, `commands.ts`, `commands.test.ts`).
  - Removed expired temporary `minimumReleaseAgeExclude` entry for `nodemailer@10.6.10` in `pnpm-workspace.yaml`.
- **Documentation (`docs/`)**:
  - Updated `apps/deps-sandbox.md`, `apps/deps-worker.md`, `apps/web.md`, `operations/development.md`, `packages/db.md`, and `packages/deps.md` to reflect `pnpm@12.31.0`, OSV.dev advisory auditing (`DependencyAdvisory`, `AdvisorySeverity`, `queryOsvAdvisories`, `readAllLockfilePackages`), `DOCKER`/`GITHUB_ACTIONS` ecosystems, and `allowBreakingRules`.

## [1.0.0.0] — 2026-12-21 — OSV.dev advisory auditing & dependency updates

### Added

- **OSV.dev advisory auditing (`packages/db`, `packages/deps`, `apps/deps-worker`, `apps/web`)**:
  - Added `AdvisorySeverity` enum and `DependencyAdvisory` table (`20261221230000_dependency_advisory` migration) to persist vulnerability advisories on direct and lockfile-resolved transitive dependencies.
  - Added `queryOsvAdvisories` (`packages/deps/src/advisories/osv.ts`) and `readAllLockfilePackages` (`packages/deps/src/lockfiles/`) to batch-query `https://api.osv.dev/v1/querybatch` + `/v1/vulns/<id>` with Redis caching (`deps:osv:q:*` / `deps:osv:v:*`) without running `npm`/`pnpm audit` in `deps-sandbox`.
  - Integrated advisory scanning into `deps-scan.processor.ts` (`apps/deps-worker`) and added the Security advisories section with dismiss/restore support (`dismissAdvisoryAction`) on `/dependencies/[owner]/[name]`.

### Changed

- **Dependencies & workspace config (`package.json`, `packages/notifications`, `pnpm-workspace.yaml`, `scripts/`)**:
  - Updated `oxfmt` (`0.83.0` → `0.84.0`), `oxlint` (`1.98.0` → `1.99.0`), and `nodemailer` (`10.6.8` → `10.6.10`).
  - Added `mysql2: 3.27.0` override in `pnpm-workspace.yaml` to resolve `GHSA-f763-mv98-7rv9` (transitive via `prisma`).
  - Migrated `pnpm-workspace.yaml` from deprecated `catalogPrune: true` to `catalog.unused: prune` + `catalog.entries:` and updated `scripts/check-updates.mjs` and `scripts/guardrails/rules.ts` to parse both formats.

## [0.9.9.17] — 2026-12-20 — Sandbox runtime updates, Bun 1.5 lockfile v3 & ReDoS fix

### Security

- **Docker tag parser ReDoS fix (`packages/deps`)**:
  - Replaced backtracking regexes in `packages/deps/src/versions/docker.ts` (`DOCKER_TAG_CORE_RE` and `PRERELEASE_PREFIX_RE`) with strictly linear-time patterns, resolving CodeQL alerts #21–#24 (`js/redos` and `js/polynomial-redos`).
  - Added unit and ReDoS regression tests in `packages/deps/src/versions/docker.test.ts`.

### Changed

- **Dependencies (`pnpm-workspace.yaml`, `package.json`, `apps/web`, `packages/notifications`)**:
  - Updated `bullmq` `6.7.16` → `6.9.0` in the workspace catalog (worker lock-renewal token check on job re-runs, extensible Redis backend factory, and optional `bullmq.jobs.added` telemetry counter), alongside `pnpm` `12.30.1`, `radix-ui` `1.9.1`, `better-auth` `1.7.31`, and `nodemailer` `10.6.8`.
- **Sandbox runtime (`apps/deps-sandbox`, `docs/apps/deps-sandbox.md`)**:
  - Updated pinned sandbox tools: `pnpm` `12.29.0` → `12.30.1`, `Bun` `1.4.5` → `1.5.0`, and `uv` `0.13.17` → `0.14.0`.
  - Added `bun.lock` `lockfileVersion: 3` (Bun 1.5 scoped overrides) to `BUN_LOCKFILE_VERSIONS` in `apps/deps-sandbox/src/commands.ts` with corresponding unit tests.

## [0.9.9.16] — 2026-12-18 — TypeScript 7.1 & ES2026 adoption

### Changed

- **TypeScript 7.1 & ES2026 (`pnpm-workspace.yaml`, `package.json`, `@repopulse/tsconfig`, `scripts/`)**:
  - Upgraded `typescript` to `7.1.2` and `oxlint-tsgolint` to `7.1.2000` (with a temporary `minimumReleaseAgeExclude` entry in `pnpm-workspace.yaml` to be removed after `2026-12-19`).
  - Upgraded `@repopulse/tsconfig` (`base.json` and `nextjs.json`) from `ES2025` to `ES2026`.
  - Adopted ES2026 standard library APIs across Node workspaces and `scripts/`: `Map`/`WeakMap.prototype.getOrInsertComputed`, strict `Uint8Array.fromBase64` decoding in `apps/deps-sandbox`, and `Error.isError` instead of `instanceof Error`.

## [0.9.9.15] — 2026-12-17 — Exact-target lockfile pinning

### Fixed

- **Exact-target lockfile pinning (`packages/deps`, `apps/deps-sandbox`, `apps/deps-worker`)**:
  - Added optional `pinnedFiles` to `lockRequestSchema` (`POST /v1/lock`) so `deps-worker` sends exact-pinned manifest overrides for `NPM`, `PNPM`, `BUN`, and `POETRY` when planned upgrades use ranges or `LOCKFILE_ONLY`.
  - Updated `deps-sandbox` to run `install`/`lock` against `pinnedFiles` first, restore the intended `files` manifests, and run `install`/`lock` again so lockfiles no longer resolve past policy-filtered targets (such as `minReleaseAgeDays` or `maxUpdateLevel: PATCH`).

## [0.9.9.14] — 2026-12-17 — Dockerfile npm-global tracking & breaking-update overrides

### Upgrade notes

- **Migrations**:
  - `20261217190000_dependency_update_ecosystem`: Adds nullable `DependencyUpdate.ecosystem` (`DependencyEcosystem`).
  - `20261217191500_allow_breaking_rules`: Adds `DependencyProject.allowBreakingRules` (`JSONB`, default `'[]'`).

### Added

- **Dockerfile `RUN npm install -g` tracking (`packages/db`, `packages/deps`, `apps/deps-worker`, `apps/web`)**:
  - Added optional `DependencyUpdate.ecosystem` column (migration `20261217190000_dependency_update_ecosystem`) so manifests can embed dependencies from another ecosystem.
  - Extended `parseDockerfile` / `rewriteDockerfile` to parse and update `RUN npm install -g` / `npm i --global` pinned packages (including multi-line continuations, `&&` chains, scoped packages, and `ARG` substitutions) under `NPM` with group `npm-global`.
- **Per-package breaking-update overrides (`packages/db`, `packages/deps`, `apps/deps-worker`, `apps/web`)**:
  - Added `DependencyProject.allowBreakingRules` (migration `20261217191500_allow_breaking_rules`) and `selectTarget` support for `allowBreakingRules` (`{ name, version? }`).
  - Added **Allow \<version\> once** and **Always allow breaking updates** actions to `ABOVE_LEVEL` rows in `OutdatedTable` plus a **Breaking-update overrides** editor in project settings.

### Fixed

- **Access control & security hardening (`apps/web`, `packages/github`, `packages/deps`, `apps/deps-worker`)**:
  - Marked `User.githubId` and `User.githubLogin` as `input: false` in Better Auth, disabled unused Better Auth HTTP endpoints via `disabledPaths` (including `/update-user`, `/sign-in/social`, `/link-social`, and `/unlink-account`), and bypassed the 30 s session cookie cache (`disableCookieCache: true`) in super-admin guards (`requireSuperAdmin`, `getSuperAdminOrThrow`, and `/api/github-app/manifest/callback`).
  - Eliminated the private-repository existence and canonical-casing oracle in `addDependencyProjectsAction` when `checkRepoAccess` denies access, and enforced `isDepsEnabled()` in `removeDependencyProjectAction`, `updateDependencyProjectSettingsAction`, `ignoreDependencyAction`, and `removeIgnoreRuleAction`.
  - Rejected private repositories (`repo.private === true`) with `GitHubRepositoryNotFoundError` in `validateAndFetchRepo` and `fetchRepoTree` so Releases tracking never ingests private repositories.
  - Rejected `.` and `..` path segments in GitHub Actions and Docker registry lookups, and scoped `deps-notify` pull-request lookups to `projectId`.

## [0.9.9.13] — 2026-12-16 — Docker, Docker Compose, and GitHub Actions dependency tracking

### Upgrade notes

- **Migration (`20261216231500_docker_and_github_actions_ecosystems`)**: Adds `DOCKER` and `GITHUB_ACTIONS` to the `DependencyEcosystem` enum (`pnpm db:migrate:deploy`, or automatic via the `migrator` service on Coolify).

### Added

- **Docker, Docker Compose, and GitHub Actions dependency tracking (`packages/db`, `packages/deps`, `apps/deps-worker`, `apps/web`, `packages/notifications`)**:
  - Added `DOCKER` and `GITHUB_ACTIONS` to `DependencyEcosystem` (migration `20261216231500_docker_and_github_actions_ecosystems`).
  - Added manifest detection, span-preserving parsers, rewriters, version comparators, and public registry lookups (`hub.docker.com`, `ghcr.io`, `api.github.com`) for `Dockerfile` / `*.Dockerfile` (`FROM` tags including `ARG` substitution), `docker-compose*.yml` / `compose*.yml` (`services.*.image`), and `.github/workflows/*.yml` (`uses: owner/repo@ref`).
  - Wired `DOCKER` and `GITHUB_ACTIONS` into `deps-worker` scans and PR generation, `apps/web` filters and registry links, and push webhook file detection (`isDependencyFilePath`).

### Changed

- **Dependencies & sandbox runtime (`package.json`, `apps/web`, `deploy/alpine/Dockerfile`, `apps/deps-sandbox`)**: Updated `uv` (`0.13.15` → `0.13.17`), `next` (`16.5.1` → `16.5.2`), `turbo` (`2.11.14` → `2.11.15`), `lucide-react` (`1.91.0` → `1.92.0`), `oxfmt` (`0.82.0` → `0.83.0`), and `tw-animate-css` (`1.4.0` → `1.5.0`).

## [0.9.9.12] — 2026-12-15 — Lockfile updates for unchanged ranges in BUMP mode

### Fixed

- **Lockfile updates for unchanged ranges in `BUMP` mode (`apps/deps-sandbox`, `apps/deps-worker`)**:
  - Updated `buildCommands` in `apps/deps-sandbox` so `NPM` and `PNPM` run `update … <names>` whenever target `upgrade` names are provided—even when `lockfileOnly` is `false`—instead of `install` (which kept the existing locked version whenever an imprecise or complex range such as `"^26"` was not rewritten).
  - Updated `regenerateLockfiles` in `apps/deps-worker` to pass `lockfileOnly: true` whenever any planned update keeps `newDeclared === declared`, ensuring all lockfile-regenerating package managers (`NPM`, `PNPM`, `BUN`, `POETRY`) upgrade those packages in the lockfile instead of failing `validateLockfile` with `INVALID_LOCKFILE`.

## [0.9.9.11] — 2026-12-15 — Unlimited dependency projects and multiple GitHub Apps

### Added

- **Multiple super-admin-managed GitHub Apps (`packages/db`, `apps/web`, `apps/deps-worker`)**:
  - Added the `GitHubApp` table and `DependencyProject.githubAppId` (`ON DELETE SET NULL`) in migration `20261215111000_multiple_github_apps`, migrating any existing App configured on `InstanceSettings` into `GitHubApp` and dropping the legacy single-App columns.
  - Updated **Admin → GitHub Apps** to list all configured Apps with per-App webhook configuration/secret rotation and removal, while allowing new Apps to be created via the manifest flow or added/updated manually (e.g. one App per organization or personal account).
  - Added automatic App resolution across configured Apps (prioritizing a project's remembered/pinned `githubAppId`, then owner-matched Apps, then creation order), remembering the matched App on `DependencyProject.githubAppId`, plus an optional **GitHub App** selector (`Auto-detect` or a specific App) in project settings and per-App install links in the project banner when multiple Apps are configured.
  - Updated `/api/github-app/webhook` to verify `X-Hub-Signature-256` against the targeted App via `X-GitHub-Hook-Installation-Target-ID` (with multi-secret fallback).

### Changed

- **Unlimited dependency projects per user (`packages/deps`, `apps/web`)**: Removed the 50-project per-user cap (`MAX_DEPENDENCY_PROJECTS_PER_USER`) on the Dependencies module while keeping the 20-project batch limit (`MAX_PROJECTS_PER_ADD`) per add action.

## [0.9.9.10] — 2026-12-14 — Dependency, PostgreSQL image, and CI tooling updates

### Changed

- **PostgreSQL image (`docker-compose.coolify.yml`, `docker-compose.dev.yml`, `docs/operations/deployment.md`)**: Switched PostgreSQL from `postgres:19-alpine3.25` to `postgres:19-alpine`.
- **Dependencies & CI tooling (`pnpm-workspace.yaml`, `.github/workflows/ci.yml`, `.github/workflows/release.yml`)**: Updated `tsx` (`4.23.15` → `4.23.16`), `effect` override (`3.22.5` → `3.22.6`), and GitHub Actions (`actions/checkout@v7`, `actions/setup-node@v7`, `pnpm/action-setup@v6`).

## [0.9.9.9] — 2026-12-13 — Modern React 19.3 patterns, guardrails, and docs sync

### Changed

- **Modern React 19.3 patterns (`apps/web`)**: Migrated contexts to `use(...)`, adopted `use(browser(...))` + `<Suspense>` in `WatchedPathsPicker` and `ActivityStats`, refactored mutation forms to `useActionState` + `<form action>` + `<SubmitButton>`, added `useEffectEvent` + `startTransition` to `SseListener` and `DepsServicesRefresh`, wrapped `SearchBox` navigations in `useTransition`, added `<ViewTransition>` animations for feed filters, activity source filters, and dependency modal tabs, replaced `ActivityGrid`'s mount `useLayoutEffect` scroll with a callback ref, moved `ChangelogDrawer` (`useAutoMarkRead`) to lazy ref initialization, and keyed `DependencySettingsForm` and `TagEditForm` cleanly.
- **Guardrails, Oxlint & Docs sync (`.oxlintrc.json`, `scripts/guardrails/`, `AGENTS.md`, `docs/`)**: Enabled strict modern React 19.3+ and security Oxlint rules (`react/rules-of-hooks`, `react/hooks`, `react/exhaustive-effect-dependencies`, `react/no-deriving-state-in-effects`, `react/no-danger`, `react/no-unstable-nested-components`, `react/jsx-no-script-url`, `react/iframe-missing-sandbox`, `react/no-clone-element`, `react/no-react-children`, plus `apps/web/src` `no-restricted-imports` banning `forwardRef`, `useContext`, `useMemo`, `useCallback`, `memo`); added `react/modern-patterns` and `arch/client-bundle-boundaries` guardrails; fixed `turbo.json` lint input path and duplicate exports in `packages/deps/src/index.ts`; and synchronized all `AGENTS.md` and `docs/` guides with the current codebase.

### Fixed

- **Reader drawer cache & client clocks (`apps/web`)**: Fixed `getOrFetchDrawerEntry` returning uncached wrapper promises from an `async` function and moved drawer cache helpers into `drawer-cache.ts` for Fast Refresh isolation; replaced render-time `Date.now()` in `RelativeTime` and frozen `useClientNow` snapshots with auto-refreshing `useSyncExternalStore` clocks.

## [0.9.9.8] — 2026-12-13 — Documentation, AGENTS.md, and Dockerignore sync

### Changed

- **Documentation (`docs/`, `README.md`, `deploy/deps-egress/README.md`)**: Synced architecture, coding standards (standalone `.oxlintrc.json`), contracts, web routes/actions/helpers, operations guides, and package `Public Exports` tables (`db`, `deps`, `github`, `notifications`, `queue`) with the current codebase, and removed stale slice/config references.
- **Agent guides & Docker context (`apps/*/AGENTS.md`, `packages/db/AGENTS.md`, `.dockerignore`)**: Documented transactional notification outboxes, `NotificationDelivery` ledger claiming, and `EDITED` PR polling in `worker`/`deps-worker`/`db` agent guides; updated `.dockerignore` to exclude `.oxlintrc.json`, `.oxfmtrc.json`, `packages/db/src/generated/`, `.gitignore`, `.gitleaks.toml`, `knip.json`, and `CLAUDE.md` instead of removed TS lint/format configs.

## [0.9.9.7] — 2026-12-13 — Idempotency & concurrency hardening

### Fixed

- **Idempotency & concurrency hardening (`packages/db`, `packages/queue`, `packages/notifications`, `packages/github`, `apps/worker`, `apps/deps-worker`, `apps/deps-sandbox`, `apps/web`)**:
  - **Database & migration (`20261213153000_idempotency_hardening`)**: Added `ReleaseNotificationOutbox` and `NotificationDelivery` (`SENDING` / `SENT` ledger with 90 s lease), partial unique index `Release_repositoryId_tagName_release_or_tag_key` (`RELEASE`/`TAG` cross-source uniqueness), `Account(userId, providerId)` and `DependencyPullRequest(projectId, number)` unique constraints, and a PostgreSQL advisory lock in `bootstrapAppRole`.
  - **Notifications & workers**: Persisted release, tag, commit, and dependency PR lifecycle (`opened`/`updated`/`edited`/`access_lost`) notifications inside their state-committing transactions via outbox tables, added `NotificationDelivery` claim/mark/release checks, emitted `Idempotency-Key` / `X-RepoPulse-Delivery` and deterministic RFC 5322 `Message-ID`, drained notification workers for up to 15 s on `SIGTERM` before cancelling, saved `pollRepoPaths` ETags only after DB commit with atomic `changedPaths` array merges, guarded tag-to-release promotions with `source = 'TAG'`, prevented `scheduler` `keepLastIfActive` / `{ every }` duplicate runs, and pruned stale `NotificationDelivery` rows in maintenance.
  - **Dependencies pipeline & sandbox**: Committed first-scan silent baseline `notifiedAt` inside `planAndPersistScan`, re-read scan state inside transactions, claimed digest rows atomically, keyed PR `edited` notifications by PR number, closed PRs before commenting and checked GitHub/DB state before closing/updating/reopening, narrowed force-push races, isolated `queueAutoUpdates` Redis errors, mapped `SandboxBusyError` `Retry-After` to BullMQ rate limiting, and swept orphaned `lock-*` directories on `deps-sandbox` startup.
  - **Queue, auth, webhooks & web actions**: Fixed `enqueueDeduplicated` priority downgrade and mid-takeover state transitions, disabled implicit Better Auth account linking and failed closed without a Prisma transaction, added single-use server-side manifest state + pre-flight checks, serialized GitHub App webhook secret rotation, deduplicated `X-GitHub-Delivery` webhook deliveries in Redis, batched multi-repository creation in `addDependencyProjectsAction` with `createManyAndReturn`, and closed TOCTOU / double-submit gaps across `notifications`, `tags`, `dependencies`, `repositories`, `access`, `email-settings`, `backfill-settings`, and `sync` server actions.

## [0.9.9.6] — 2026-12-12 — Dependency and sandbox runtime updates

### Changed

- **Dependencies & sandbox runtime (`package.json`, `apps/web`, `deploy/alpine/Dockerfile`, `apps/deps-sandbox`)**: Updated `pnpm` (`12.28.0` → `12.29.0`), `uv` (`0.13.14` → `0.13.15`), `lucide-react` (`1.89.0` → `1.90.0`), `postcss` (`8.5.34` → `8.5.35`), `nodemailer` (`10.6.5` → `10.6.6`), and `@types/node` (`26.6.11` → `26.6.12`).

## [0.9.9.5] — 2026-12-10 — Dependency PR lifecycle fix & tooling updates

### Changed

- **Tooling & sandbox runtime (`package.json`, `deploy/alpine/Dockerfile`, `apps/deps-sandbox`)**: Updated `pnpm` (`12.26.0` → `12.28.0`), `turbo` (`2.11.13` → `2.11.14` in Dockerfiles), `uv` (`0.13.13` → `0.13.14`), `poetry` (`2.5.2` → `2.5.3`), and `oxfmt` (`0.81.0` → `0.82.0`).

### Fixed

- **Dependency PR `EDITED` lifecycle (`apps/deps-worker`)**: Poll `EDITED` pull requests alongside `OPEN` ones during `deps-scan` so merged or closed `EDITED` PRs transition to `MERGED` / `CLOSED` (preserving `closedAt`) and stop blocking future PRs for that group; refuse a leftover externally edited branch when the stored PR row is already `MERGED` or `CLOSED` instead of overwriting the historical PR row back to `EDITED`.

## [0.9.9.4] — 2026-12-08 — Default Oxlint and Oxfmt configs

### Changed

- **Tooling (`.oxlintrc.json`, `.oxfmtrc.json`)**: Switched Oxlint and Oxfmt to their `--init` default configurations (`oxlint --init` and `oxfmt --init`), removed `oxlint.config.ts` and `oxfmt.config.ts`, reformatted the codebase to match the default Oxfmt settings, and updated `AGENTS.md` and `docs/`.

## [0.9.9.3] — 2026-12-08 — Anonymous public PRs & standalone Oxlint/Oxfmt config

### Changed

- **Tooling (`package.json`, `oxlint.config.ts`, `oxfmt.config.ts`)**: Removed `ultracite` by inlining the `oxlint` and `oxfmt` presets directly into `oxlint.config.ts` and `oxfmt.config.ts`, and updated `pnpm check` / `pnpm fix` to invoke `oxlint` and `oxfmt` directly.
- **Public repo dependency PRs (`packages/deps`, `apps/deps-worker`)**: Omitted the RepoPulse `settings:` project URL from the pull request footer on public repositories (`!repo.isPrivate`) so public PRs do not expose the instance host or IP address; private repositories keep the direct settings link.
- **PostgreSQL image (`docker-compose.coolify.yml`, `docker-compose.dev.yml`)**: Updated PostgreSQL from `postgres:19-alpine3.24` to `postgres:19-alpine3.25`.

### Fixed

- **Database pool error logging (`packages/db`)**: Formatted `onPoolError` and `onConnectionError` as single-line messages with optional SQLSTATE `code` instead of logging the raw `pg` error object (which dumped ~90 lines of attached `pg.Client` internals including `connectionParameters`, `processID`, and `secretKey`).

## [0.9.9.2] — 2026-12-08 — pnpm workspace catalog support & deploy log cleanup

### Added

- **pnpm workspace catalog support (`packages/deps`, `apps/deps-worker`, `apps/web`)**: Detect `catalog` and named `catalogs` entries in `pnpm-workspace.yaml`, resolve their current versions from `pnpm-lock.yaml`, omit resolved `catalog:` references from `package.json` `UNSUPPORTED_SOURCE` rows while keeping unresolved references flagged, rewrite `pnpm-workspace.yaml` catalog entries with span-preserving YAML edits and sandbox lockfile regeneration on update PRs, and suggest `pnpm-workspace.yaml` in manifest path settings.

### Fixed

- **`deps-egress` runtime logs (`deploy/deps-egress`, `docker-compose.coolify.yml`)**: Switched the `deps-egress` healthcheck from a raw TCP socket probe to an HTTP proxy `HEAD` probe (`403`) and silenced loopback healthchecks with `access_log none healthcheck` (eliminating `error:transaction-end-before-headers`), disabled Squid's unprivileged ICMP `pinger` (eliminating startup `FATAL: Unable to open any ICMP sockets`), NetDB state saves, and unused cache digests, and passed `-q` to `tail` in `docker-entrypoint.sh`.
- **`redis` runtime logs (`docker-compose.coolify.yml`, `docker-compose.dev.yml`)**: Disabled redundant periodic RDB `BGSAVE` snapshots (`--save ""`, relying on AOF with RDB preamble) and Redis 8 `off-cpu-tracking` (`--off-cpu-tracking no`) to stop 5-minute fork churn and shared-host off-CPU warning spam.

## [0.9.9.1] — 2026-12-06 — Dependency check 6h default & admin interval control

### Changed

- **Default dependency check interval (`packages/db`, `packages/deps`, `apps/web`)**: Changed the default check interval for newly added dependency projects from 24 hours to 6 hours (`DependencyProject.scanIntervalHours` default `6`), updated allowed scan intervals to `6`, `12`, `24`, and `48` hours, added `InstanceSettings.depsDefaultScanIntervalHours` (migration `20261206151500_deps_default_scan_interval_6h`), and added the **Default check interval** control in **Admin → Dependencies**.
- **Web UI packages (`apps/web`)**: Updated `radix-ui` (`1.8.1` → `1.8.2`) and `lucide-react` (`1.87.0` → `1.88.0`).

## [0.9.9.0] — 2026-12-05 — SSE shutdown cleanup & agent guide alignment

### Fixed

- **SSE stream shutdown cleanup (`apps/web`)**: Replaced the active SSE cleanup callback `Set` in `/api/events/stream` with a shared `AbortController` shutdown signal so open streams detach cleanly on `SIGTERM`/`SIGINT` without retaining per-connection closures.

### Changed

- **Agent guides (`AGENTS.md`, `apps/*/AGENTS.md`, `packages/*/AGENTS.md`)**: Fixed the browser-safe subpath filename in `packages/github/AGENTS.md` (`watched-paths.ts`), documented `docker/minimal-runtime` packaging rules, workspace isolation constraints (`deps` / `deps-sandbox`), raw SQL safety (`security/no-raw-sql-unsafe`), Prisma CLI `devDependencies` placement, and `getReadyRedis()` usage in `apps/web`.

## [0.9.8.20] — 2026-12-05 — Minimal Docker images & Docker guardrails

### Added

- **Docker packaging guardrail (`scripts/guardrails/`, `docs/CODING_STANDARDS.md`)**: Added `docker/minimal-runtime` guardrail enforcing `"files": ["dist"]` on deployed Node apps (`worker`, `deps-worker`, `deps-sandbox`), `scratch`-derived flattened final runtime stages with non-root `USER` and no `RUN` or `src/` copy steps, and pinned global `npm install -g` tool versions in Dockerfiles.

### Changed

- **Minimal runtime Docker images (`deploy/alpine/Dockerfile`, `apps/deps-sandbox/Dockerfile`, `apps/web/next.config.ts`, `apps/*/package.json`)**:
  - Flattened Alpine (`migrator`, `worker`, `deps-worker`, `web`) and Debian (`deps-sandbox`) runtime root filesystems via `FROM scratch` (single OS rootfs layer + `WORKDIR /app` + single app bundle layer, with zero intermediate build layers), stripping `npm`, Corepack/Yarn, Node C/C++ headers, docs/man pages, and package manager caches (`apk` / `apt`).
  - Added `"files": ["dist"]` to `apps/worker`, `apps/deps-worker`, and `apps/deps-sandbox`, compiled `prisma.config.ts` to `prisma.config.js` in `build-migrator`, excluded unused `sharp`/`@img/*` tracing from Next.js standalone (`images.unoptimized: true`, `outputFileTracingExcludes`), and stripped all `.ts`/`.tsx`/`.mts`/`.cts`/`.d.ts`/`.map`/docs plus non-PostgreSQL `@prisma/client/runtime` compilers and unused Prisma CLI assets (`@prisma/studio-core` UI/metafiles/unused database drivers while keeping `@prisma/studio-core/data/{bff,mysql2,node-sqlite,postgresjs}` required at load time by Prisma CLI, PGlite `runtime-assets`, `@prisma/query-plan-executor`, `query_compiler_*`) from final runtime bundles.

## [0.9.8.19] — 2026-12-05 — Tracked repositories mobile layout fix

### Fixed

- **Tracked repositories mobile layout (`apps/web`)**: Prevented repository cards from overflowing horizontally on narrow viewports by adding `grid-cols-1` and `min-w-0` to the card grid/items, wrapping card header actions cleanly, moving the description below the header row so it uses full card width, and enabling wrapping on stats and history status rows.

## [0.9.8.18] — 2026-12-04 — Dependency & sandbox updates

### Changed

- **Dependencies (`pnpm-workspace.yaml`, `apps/web`)**:
  - Updated `bullmq` `6.7.11` → `6.7.12` in the workspace catalog.
  - Updated `lucide-react` `1.86.0` → `1.87.0` in `@repopulse/web`.
- **Sandbox runtime (`apps/deps-sandbox`)**: Updated `uv` `0.13.12` → `0.13.13` (`apps/deps-sandbox/Dockerfile`, `apps/deps-sandbox/src/commands.ts`, `docs/apps/deps-sandbox.md`).

## [0.9.8.17] — 2026-12-03 — Dependency & toolchain updates

### Changed

- **Dependencies & toolchain (`package.json`, `pnpm-workspace.yaml`, `deploy/alpine/Dockerfile`, `apps/deps-sandbox/Dockerfile`)**:
  - Updated `bullmq` `6.7.10` → `6.7.11` in the workspace catalog.
  - Updated `pnpm` `12.25.1` → `12.26.0` across `packageManager`, `deploy/alpine/Dockerfile`, and `apps/deps-sandbox/Dockerfile` (builder + sandbox runtime).
  - Removed expired `minimumReleaseAgeExclude` entries from `pnpm-workspace.yaml`.

## [0.9.8.16] — 2026-12-02 — Dependency updates

### Changed

- **Dependencies (`pnpm-workspace.yaml`, `packages/notifications`, `apps/web`)**:
  - Updated `ioredis` `6.1.0` → `6.1.1` in the workspace catalog.
  - Updated `nodemailer` `10.6.2` → `10.6.3` in `@repopulse/notifications`.
  - Updated `next` `16.4.6` → `16.5.0`, `lucide-react` `1.85.0` → `1.86.0`, and `tailwind-merge` `3.7.2` → `3.7.3` in `@repopulse/web`.

## [0.9.8.15] — 2026-12-02 — Docker build & shutdown optimizations, Redis readiness & uv 0.13.12

### Changed

- **Docker build & deployment optimization (`deploy/alpine/Dockerfile`, `apps/deps-sandbox/Dockerfile`, `deploy/deps-egress/`, `docker-compose.coolify.yml`, `pnpm-workspace.yaml`)**:
  - Scoped BuildKit cache mounts to `repopulse-nextjs`, `repopulse-turbo-alpine`, and `repopulse-turbo-debian` (with `sharing=locked` on Turbo caches) to prevent cross-project `.next/cache` pollution and concurrent Turbo cache rename races; added `--only` to app build stages so `@repopulse/db:build` is not re-executed after `build-packages`; moved `turbo.json` out of the `deps` layer; raised `build-web` V8 heap cap to `2048 MB`; and pruned `@repopulse/db` `devDependencies` down to `prisma` in `build-migrator` (omitting `vitest`/`typescript`).
  - Restructured `apps/deps-sandbox/Dockerfile` to copy `uv` directly from `ghcr.io/astral-sh/uv:${UV_VERSION}` (removing `curl` install/purge), isolate `apt`/`npm`/`pnpm+Bun`/`uv`/`Poetry` layers so `uv` bumps reuse earlier layers, set `DEBIAN_FRONTEND=noninteractive`, and drop `--system` from UID `10001` creation.
  - Added `start_period: 5s` and `start_interval: 1s` to the `redis` healthcheck in `docker-compose.coolify.yml` to eliminate the 30 s startup wait, and added `skills: false` / `ultracite: false` to `allowBuilds` in `pnpm-workspace.yaml`.
- **Sandbox runtime (`apps/deps-sandbox`)**: Updated `uv` `0.13.10` → `0.13.12` (`apps/deps-sandbox/Dockerfile`, `apps/deps-sandbox/src/commands.ts`, `docs/apps/deps-sandbox.md`).

### Fixed

- **Graceful container shutdowns (`apps/web`, `deploy/deps-egress`)**:
  - Closed active `/api/events/stream` SSE connections on `SIGTERM`/`SIGINT` (`apps/web/src/app/api/events/stream/route.ts`) so `web` drains cleanly instead of hitting Docker's 30 s `SIGKILL` timeout when browser tabs are open.
  - Added a signal-forwarding entrypoint (`deploy/deps-egress/docker-entrypoint.sh`) and lowered `shutdown_lifetime` to `1 second` in `deploy/deps-egress/squid.conf` so `deps-egress` stops in ~1–2 s instead of hitting `SIGKILL`.
- **Admin → Dependencies service healthchecks (`apps/web`)**:
  - Added `getReadyRedis()` in `apps/web/src/server/realtime.ts` and used it in `readDepsWorkerStatus()` and `publishToUser()` so the first Redis read waits for `ioredis`'s initial connection handshake instead of failing immediately with `enableOfflineQueue: false` (`Status unknown` until revalidation).
  - Added `DepsServicesRefresh` (`apps/web/src/components/admin/deps-services-refresh.tsx`) on `/admin/dependencies` with a manual **Refresh** button and visibility-aware auto-refresh (every `5 s` while `deps-worker` is not reporting, `30 s` while running) so service healthchecks update without toggling **Dependency checks** off and on.

## [0.9.8.14] — 2026-12-01 — Unified Alpine Docker builds, configurable polling & tooling updates

### Added

- **Configurable default repository recheck interval (`packages/db`, `packages/queue`, `apps/worker`, `apps/web`, `docker-compose.coolify.yml`)**:
  - Added `InstanceSettings.pollIntervalMinutes` (nullable, `5–1440` minutes) with migration `20261130202000_add_poll_interval_minutes` and `loadPollIntervalOverride` in `@repopulse/db`.
  - Added shared polling schedule resolution (`resolvePollSchedule`, `repollAfterMsForInterval`, `pollScheduleRepeatOpts`, `pollScheduleKey`) in `@repopulse/queue`.
  - Updated **Admin → Polling & history** (`/admin/history`) with `PollSettingsForm` (quick presets + custom minutes input + reset to `POLL_INTERVAL_CRON` / 30 min default) and `savePollSettingsAction`, updating the BullMQ `repo-scheduler` in Redis right away and syncing automatically on worker ticks without a restart.

### Changed

- **Dependencies & toolchain (`package.json`, `pnpm-workspace.yaml`, `apps/web`, `deploy/alpine/Dockerfile`, `apps/deps-sandbox/Dockerfile`)**:
  - Updated `pnpm` `12.23.0` → `12.25.1` across `packageManager`, `deploy/alpine/Dockerfile`, and `apps/deps-sandbox/Dockerfile` (builder + sandbox runtime).
  - Updated `@repopulse/web` dependencies `lucide-react` `1.84.0` → `1.85.0` and `tailwind-merge` `3.7.1` → `3.7.2`.
  - Pinned `cross-spawn` to `7.1.2` via `pnpm-workspace.yaml` `overrides` to remediate `GHSA-ghv9-86vm-4v8m` (transitively via `prisma` / `@prisma/dev` / `foreground-child`).

- **Unified Alpine Docker build, image slimming & Compose resource tuning (`deploy/alpine/Dockerfile`, `apps/deps-sandbox/Dockerfile`, `packages/db/package.json`, `docker-compose.coolify.yml`)**:
  - Consolidated `apps/web/Dockerfile`, `apps/worker/Dockerfile`, and `apps/deps-worker/Dockerfile` into a single multi-target `deploy/alpine/Dockerfile` (`migrator`, `worker`, `deps-worker`, `web`) so `pnpm install` and `@repopulse/*` package builds (including `prisma generate`) execute once per build instead of repeating across Alpine images, and capped `next build` V8 heap (`NODE_OPTIONS=--max-old-space-size=1536`).
  - Enabled `--trust-lockfile`, `PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false`, `TURBO_TELEMETRY_DISABLED=1`, and shared BuildKit `pnpm` store and `/root/.cache/pnpm` metadata cache mounts for `pnpm deploy --prefer-offline --trust-lockfile` across `deploy/alpine/Dockerfile` and `apps/deps-sandbox/Dockerfile` to eliminate redundant registry lookups, cold re-downloads, and nested workspace installs.
  - Moved `prisma` CLI from `@repopulse/db` `dependencies` to `devDependencies` (retaining it in the `migrator` target while excluding `@prisma/studio-core`, `pglite`, and `@prisma/engines` from `worker` and `deps-worker` runtime images).
  - Relaxed Compose healthcheck intervals to `30s`, switched `deps-sandbox`'s `env -i` healthcheck from Node `fetch()` to a zero-V8 bash `/dev/tcp` HTTP probe, and added `mem_limit` caps across `postgres`, `redis`, `web`, `worker`, `deps-worker`, and `deps-egress`.

- **Ultracite linting/formatting migration & codebase cleanup (`oxlint.config.ts`, `oxfmt.config.ts`, `apps/*`, `packages/*`, `scripts/*`)**:
  - Migrated Oxlint and Oxfmt configurations to Ultracite presets (`ultracite/oxlint/*`, `ultracite/oxfmt`) with pinned toolchain versions, added `pnpm check` / `pnpm fix` scripts, updated workspace `lint` scripts and docs, and removed Stylelint (`lint:css`, `stylelint.config.mjs`) and Sherif (`lint:manifests`).
  - Resolved all surfaced Ultracite Oxlint and TypeScript strictness diagnostics across `apps/*`, `packages/*`, and `scripts/*` (including `func-style`, `strict-boolean-expressions`, `no-non-null-assertion`, `prefer-named-capture-group`, `require-unicode-regexp`, `max-classes-per-file`, `complexity`, and strict Vitest assertions).

### Fixed

- **GitHub quota card rate-limit badge (`apps/web/src/components/admin/github-quota-card.tsx`)**: Display the live `quota.limit` returned by GitHub instead of hardcoded `5,000/hr` / `60/hr` labels.

- **GitHub OAuth sign-in (`apps/web/src/lib/auth.ts`, `apps/web/src/lib/github-profile.ts`)**: Coerced GitHub `profile.id` to a `string` when mapping profile fields so `overrideUserInfoOnSignIn` no longer passes an integer to Prisma's `User.githubId` string column (`500 Internal Server Error` on sign-in).
- **Favicon 204 caching (`apps/web/src/app/favicon.ico/route.ts`)**: Marked `/favicon.ico` as `force-dynamic` so Next.js does not serve a statically cached 204 entry with a non-null body (`TypeError: Response constructor: Invalid response status code 204`).

## [0.9.8.13] — 2026-11-29 — Docker builds, web UX & static-analysis cleanup

### Changed

- **Docker & migrator builds (`apps/*/Dockerfile`)**: Switched worker and sandbox production images to `pnpm deploy --prod` and copied `prisma.config.ts` into the migrator stage.
- **Web UX & server cleanup (`apps/web`)**: Added `/robots.txt` and `204 /favicon.ico` routes, set default toast auto-dismiss duration to 15 seconds, extracted the shared `createCooldown` helper (`apps/web/src/server/cooldown.ts`) for test-send rate limiting, parallelized `syncCommitStates` queries, and removed unused `bullmq` and `ioredis` direct dependencies from `@repopulse/web`.
- **Static analysis & type hygiene (`apps/*`, `packages/*`, `scripts/*`)**: Updated `lucide-react` to `1.84.0`, removed `doctor.config.json` after resolving the remaining React Doctor override sites, and pruned unused exports and redundant type annotations across workspaces.

## [0.9.8.12] — 2026-11-29 — Dependency scan recovery & registry limits

### Fixed

- **Dependency check failures stuck in `SCANNING` (`apps/deps-worker`, `apps/worker`, `packages/deps`)**:
  - Added explicit `::timestamptz` casts to `recordScanFailure` (`apps/deps-worker/src/processors/deps-scan.processor.ts`) and `recordFailure` (`apps/worker/src/processors/repo-poll.processor.ts`) so PostgreSQL does not reject `CASE` / parameter `Date` assignments with `42804` (`column "nextScanAt" is of type timestamp with time zone but expression is of type text`), which previously prevented `deps-worker` from clearing `SCANNING` status on final attempt failures.
  - Raised `@repopulse/deps` default registry fetch limits (`DEFAULT_REGISTRY_MAX_BYTES` from 25 MiB to 150 MiB, `DEFAULT_REGISTRY_TIMEOUT_MS` from 15 s to 45 s) and included the failing URL in `RegistryUnavailableError` server log messages so large npm packuments (such as `@prisma/client`, `prisma`, `next`, and `vite`) scan reliably.
  - Removed the `nextScanAt` filter from `dueStaleScanningProjectsWhere` in `apps/deps-worker/src/processors/deps-scheduler.processor.ts` so projects stuck in `SCANNING` past `STALE_SCANNING_MS` (15 minutes) are recovered even when `nextScanAt` is in the future (e.g., interrupted manual checks).

## [0.9.8.11] — 2026-11-28 — PostgreSQL 19 baseline, static analysis & Docker builds

### Changed

- **PostgreSQL baseline & Docker build cleanup (`deploy/postgres`, `docker-compose.*.yml`, `packages/db`)**:
  - Removed `deploy/postgres/` (`Dockerfile` and `docker-entrypoint-upgrade.sh` bundling PG 16/18 binaries) and switched both `docker-compose.coolify.yml` and `docker-compose.dev.yml` to the official `postgres:19-alpine3.24` image with tuned `postgres -c ...` command flags.
  - Squashed the 19 historical Prisma migrations into a single current-state baseline migration (`20261128000000_init`) and updated `scripts/guardrails/rules.ts` to allow retiring pre-baseline migrations while enforcing immutability from `20261128000000_init` onward. Existing databases already on the previous schema should mark the baseline applied once with `npx prisma migrate resolve --applied 20261128000000_init` (inside `packages/db`).
- **Static-analysis, TypeScript 7, Knip, Oxlint, React Doctor & supply-chain modernization (`@repopulse/tsconfig`, `.oxlintrc.json`, `.oxfmtrc.json`, `knip.ts`, `doctor.config.json`, `pnpm-workspace.yaml`, `stylelint.config.mjs`, `scripts/`)**:
  - Enabled `exactOptionalPropertyTypes: true` in `packages/tsconfig/base.json`, extracted shared `@repopulse/tsconfig/node.json`, removed redundant declarations/no-op compiler flags, and remediated strict optional property usages across packages, apps, and scripts.
  - Unified Knip v6 into `knip` + `knip --strict` with typed `defineConfig`, `includeSubpathExports: true`, `treatTagHintsAsErrors: true`, `@internal` helper tags, and pruned unused exports and dead helpers across `packages/*`, `apps/worker`, `apps/deps-worker`, and `apps/web`.
  - Consolidated React, React Compiler, jsx-a11y, and App Router Next.js rules into `.oxlintrc.json` with `categories: { correctness, suspicious, perf }`, `respectEslintDisableDirectives: false`, `import/extensions` on native ESM workspaces, `better-tailwindcss/enforce-shorthand-classes`, and `no-unsafe-type-assertion` / `prefer-nullish-coalescing` / `strict-void-return` enforcement (removing unsafe production casts and grouping `@repopulse/*` imports in `.oxfmtrc.json`).
  - Configured single-owner React Doctor (`adoptExistingLintConfig: false`, `customRulesOnly: true`, `supplyChain: { enabled: false }`, `serverAuthFunctionNames`, `commit-states.ts` sequential transaction override retained), enabled 12 opt-in rules plus `no-hover-only-reveal`, `no-invisible-focus-control`, and `no-redundant-title-tooltip`, resolved surfaced accessibility findings, removed `.github/workflows/react-doctor.yml`, and made `doctor:design` advisory (`--blocking none`).
  - Re-enabled `minimumReleaseAge: 4320`, `catalogPrune: true`, `strictDepBuilds: true`, and `blockExoticSubdeps: true` in `pnpm-workspace.yaml`; upgraded `lint:manifests` to `sherif --fail-on-warnings`; extended `scripts/guardrails` (`--base`, `.env*` staged check, GitHub token detection, full range pinning including `pnpm-workspace.yaml`, `packages/* -> apps/*` & `deps-sandbox` isolation) and `scripts/pre-commit-lint.ts` (`.toml`, `stylelint`, `sherif`); migrated `stylelint.config.mjs` to `languageOptions.syntax.atRules`; added `Permissions-Policy` and `analyze` to `apps/web`; and enabled `unstubEnvs`/`restoreMocks` in `scripts/vitest.config.ts`.
- **Faster Coolify / Docker production builds (`.dockerignore`, `turbo.json`, `apps/web/next.config.ts`, `apps/*/Dockerfile`)**: Excluded test files, Vitest configs, and lint/agent configs from the Docker build context; filtered `pnpm install` and `pnpm prune` per app (`--filter @repopulse/<app>...`) so root devDependencies (`oxlint`, `vitest`, `react-doctor`, `stylelint`, `knip`, etc.) are never installed in container builds; mounted a shared BuildKit Turborepo cache (`/app/.turbo/cache`) across Alpine services to reuse `prisma generate` and `@repopulse/*` builds; and added `SKIP_TYPECHECK=1` in `apps/web/Dockerfile` so production `next build` skips redundant TypeScript checking (still enforced in `pnpm verify` and CI).

## [0.9.8.10] — 2026-11-28 — Notification rule editing, My version UX, toast feedback & React Doctor gate

### Added

- **Full notification rule editing & `My version` overview filter (`apps/web`)**: Replaced the events-only rule modal with a full rule editor (`updateNotificationRuleAction` and `EditRuleButton`) covering repository tag scope, destination URL/email, notification events, and the major-releases-only filter; added a `My version` status filter chip, version search matching, and direct `#my-version` settings links on `/repositories`, plus an interactive `Your version` popover in the changelog drawer with explanation text, settings link, and one-click removal.
- **Git commit template & `commit-msg` hook (`.gitmessage`, `.githooks/commit-msg`, `scripts/commit-msg-lint.ts`)**: Enforces Conventional Commits (`type(scope?): summary`, max 100 chars) and requires a non-empty commit body (why/context, grouped changes by workspace/area, and operational impact when applicable) on multi-file commits (`>= 2` staged files) and release commits (with `SKIP_COMMIT_MSG_HOOK=1` escape hatch). Configured automatically via `scripts/install-hooks.ts` (`commit.template = .gitmessage`).
- **Enriched annotated release tags (`.github/workflows/release.yml`)**: Annotated `v<version>` tags created by the Release workflow now include the release title and `CHANGELOG.md` notes.

### Changed

- **Strict React Doctor zero-warning gate & agent rules (`doctor.config.json`, `package.json`, `.github/workflows/react-doctor.yml`, `scripts/pre-commit-lint.ts`, `AGENTS.md`, `apps/web/AGENTS.md`)**: Configured React Doctor with `blocking: "warning"` and `--verbose` output, added staged React Doctor checks to `.githooks/pre-commit` (with full scan when `doctor.config.json` is staged), aligned the GitHub Actions workflow (`blocking: warning`), and required inspecting full React Doctor output and resolving all warnings and errors before finishing web changes.
- **Consistent toast notifications & `My version` UX (`apps/web`)**: Added consistent success and error toast feedback across notification rule toggles/edits/creation, repository pinning/tags/tracking, tag management, invite creation, SMTP/backfill/GitHub App admin settings, and dependency actions; updated `My version` badges, settings (`Remove` button + `#my-version` anchor), and `ReaderProvider` preview sync so tracked versions are clear and easy to manage.
- **Single source of truth in `docs/` (`scripts/check-docs.mjs`)**: `pnpm docs:check` now validates relative links and anchors in `CHANGELOG.md` and fails if a legacy `PRD/` directory exists.

### Removed

- **Legacy `PRD/` folder**: Removed the obsolete `PRD/` specifications and slice summaries along with their ignore rules and dead links so [`docs/`](./docs/README.md) is the sole source of current repository documentation.

## [0.9.8.9] — 2026-11-28 — Web UI refactoring, ConfirmDialog & Next.js after() logging

### Changed

- **Web UI components & pages (`apps/web`)**: Extracted shared `ConfirmDialog` (`apps/web/src/components/ui/confirm-dialog.tsx`) for destructive action confirmations, simplified client-side focus/effect/state patterns across dashboard pages and forms, and deferred non-critical server action warning logs with Next.js `after()` (`backfill-settings.ts`, `dependencies.ts`, `repositories.ts`).

## [0.9.8.8] — 2026-11-27 — Node 26 alignment, native ESM & ES2025 target

### Changed

- **Node 26 alignment (`package.json`, `apps/web/package.json`, `@repopulse/tsconfig`)**: Raised `engines.node` and documentation (`AGENTS.md`, `README.md`, `docs/ARCHITECTURE.md`) to `>=26.0.0`, added `"type": "module"` to root `package.json` and `apps/web/package.json` with an ESM `prepare` script (eliminating Node `MODULE_TYPELESS_PACKAGE_JSON` and Vitest CJS loader warnings), and upgraded `@repopulse/tsconfig` `target` and `lib` from `ES2024` to `ES2025`.

## [0.9.8.7] — 2026-11-27 — Linting, formatting, TypeScript 7, React Doctor & pre-commit hardening

### Added

- **Staged formatting & linting in git pre-commit (`scripts/pre-commit-lint.ts`)**: Added cross-platform staged `oxfmt --check` and `oxlint` checks to `.githooks/pre-commit`, with unit tests in `scripts/tests/pre-commit-lint.test.ts` and entry registration in `knip.ts`.

### Changed

- **Linting, formatting, TypeScript 7, React Doctor & pre-commit hardening**: Fixed workspace-scoped web linting (`apps/web/package.json` now runs `oxlint apps/web` from repo root so `better-tailwindcss` resolves `apps/web/src/app/globals.css`), restored explicit `jsx-a11y/*` and `nextjs/*` override rules, normalized `eslint-disable` comments to `oxlint-disable`, and expanded `.oxlintrc.json` with `node/*`, `typescript/no-deprecated`, `no-unnecessary-condition`, `consistent-type-exports`, `no-import-type-side-effects`, `use-unknown-in-catch-callback-variable`, `prefer-promise-reject-errors`, `no-unnecessary-type-conversion`, `eslint/preserve-caught-error`, `eslint/no-shadow`, `no-console` allowlists, `unicorn/prefer-node-protocol`, `no-array-sort`/`no-array-reverse`, `consistent-function-scoping` (prod), `prefer-at`, React 19/Compiler/security rules, `better-tailwindcss/enforce-canonical-classes`, and stricter `vitest/*` rules. Enabled `sortImports` and `sortTailwindcss` in `.oxfmtrc.json`; added `noFallthroughCasesInSwitch`, `noImplicitOverride`, and `noImplicitReturns` in `packages/tsconfig/base.json`; promoted `server-sequential-independent-await`, `js-index-maps`, and `no-non-null-assertion-on-maybe-undefined-result` to errors in `doctor.config.json` (with an intentional override for sequential transaction queries in `apps/web/src/server/commit-states.ts`); migrated 15 React 19 `FormEvent` usages to `SubmitEvent`, `dns.lookup` `verbatim` to `order: "verbatim"`, and fixed all surfaced lint, typecheck, and React Doctor issues.

## [0.9.8.6] — 2026-11-27 — Static analysis, guardrails & lint/codebase remediation

### Added

- **Static analysis, dependency hygiene & guardrails (`knip`, `sherif`, `react-doctor`, `stylelint`, `scripts/guardrails/`)**: Added `knip.ts` (`pnpm knip`, `pnpm knip:production`, `pnpm knip:strict`), `sherif` (`pnpm lint:manifests`), `react-doctor` (`doctor.config.json`, `pnpm doctor`), `stylelint` (`stylelint.config.mjs`, `pnpm lint:css`), RepoPulse guardrails (`scripts/guardrails.ts`, `pnpm check:guardrails` covering pinned versions, `$queryRawUnsafe`/`$executeRawUnsafe`, PEM private key leaks, migration naming/immutability, and workspace isolation), and a unified verification runner (`scripts/verify.ts`, `pnpm verify`) with script TypeScript config (`scripts/tsconfig.json`) and Vitest unit tests (`scripts/tests/`).
- **Zero-dependency git pre-commit hook & CI hardening**: Added `.githooks/pre-commit` + `scripts/install-hooks.ts` (configured automatically via `prepare`) to run staged guardrails and `docs:check`. Added `gitleaks`, `actionlint`, `pnpm audit --audit-level=high`, all new static gates to `.github/workflows/ci.yml`, and `.github/workflows/react-doctor.yml` for PR reviews.

### Changed

- **Upgraded Oxlint rules & codebase remediation**: Enabled `.oxlintrc.json` `typeAware`, `denyWarnings`, `reportUnusedDisableDirectives`, `import/no-cycle`, `promise`, `jsx-a11y`, `eslint-plugin-better-tailwindcss`, `vitest`, strict `no-explicit-any`/`no-unsafe-*`, React 19 Compiler checks, and complete workspace/client-Zod boundary rules; fixed all lint, Stylelint (`globals.css`), React Doctor (accessibility, Suspense boundaries, Zod v4 APIs, `Set.has`, loop awaits/spreads), manifest (`@repopulse/deps` `workspace:*`), and Knip dead-code/unused-export findings across `apps/*` and `packages/*`.

## [0.9.8.5] — 2026-11-27 — PostgreSQL FTS, least-privilege role & query/lifecycle audit

### Changed

- **PostgreSQL full-text search, schema & indexing (`@repopulse/db`, `apps/web`)**: Added migration `20261127170000_postgresql_best_practices` replacing the bloated `Release.bodyMarkdown` `gin_trgm_ops` index with a stored generated `tsvector` column (`Release.searchVector`) queried via `websearch_to_tsquery('english' | 'simple')` (plus `tagName`/`title` fallback, never `bodyMarkdown ILIKE`); dropped 12 dead/redundant indexes (`LOWER("fullName")` expression indexes, `Tag_name_idx`, overlapping `Release`/`UserReleaseState`/`Repository`/`DependencyUpdate` indexes); fixed inverted scheduler B-tree indexes (`Repository_pollStatus_lastPolledAt_idx`, `Repository_polling_updatedAt_idx`, `DependencyProject_due_nextScanAt_id_idx`, `DependencyProject_scanning_updatedAt_idx`); added `Release_visibility_stats` extended statistics, `fillfactor`/autovacuum tuning, domain `CHECK` constraints, `TIMESTAMPTZ(3)` across all `DateTime` columns, and `BIGINT` `githubRepoId` across `Repository`, `DependencyProject`, and `DependencyPrOwner`. Added `packages/db/src/migrations.test.ts` to prevent schema/migration index drift.
- **Least-privilege runtime role, Postgres tuning & pool management (`@repopulse/db`, `deploy/postgres`, `docker-compose.*.yml`)**: Added `packages/db/dist/bootstrap-app-role.js` (run by `migrator` when `POSTGRES_APP_PASSWORD` / `SERVICE_PASSWORD_64_POSTGRESAPP` is configured) to create the `NOSUPERUSER` `POSTGRES_APP_USER` (`repopulse_app`) role with role-level `statement_timeout=30s`, `lock_timeout=10s`, and `idle_in_transaction_session_timeout=60s`; added `DATABASE_POOL_MAX` and `DATABASE_APP_NAME` (`repopulse-web`, `repopulse-worker`, `repopulse-deps-worker`), `idleTimeoutMillis: 30_000`, `query_timeout: 35_000`, and unconditional `globalThis` Prisma singleton caching; configured `shm_size: 256m`, `stop_grace_period`, `pg_stat_statements`, SSD/OLTP Postgres defaults, and post-upgrade `vacuumdb --analyze-in-stages` for PG 16 → 19.
- **Query, batching & lifecycle optimizations (`apps/web`, `apps/worker`, `apps/deps-worker`)**: Replaced `loadTrackedRepositories` nested `visibleReleasesWhere` subquery + duplicate `_count` with `CROSS JOIN LATERAL` and merged `groupBy`; fixed `_` wildcard matching in case-insensitive repo lookups; added `FOR UPDATE` locking on `ignoreRules` mutations, double-checked registration advisory locking, sequential/chunked `commit-states`, single-query `loadGitHubAppWebhookSettings` / `loadAdminSettingsSnapshot`, `/api/health` 3 s timeout, and Next.js `instrumentation.ts` graceful `prisma.$disconnect()`. Paginated `scheduler.processor.ts`, consolidated end-of-poll `Repository` updates (eliminating concurrent row-lock contention), made `recordFailure`/`recordScanFailure` atomic, batched `changedPaths` and `DependencyUpdate` SQL updates via `jsonb_to_recordset`, added `DependencyManifest` diffing and `DependencyBranchWriteIntent` cleanup, hardened `notification-outbox.ts` with single-flight draining + runtime payload validation, and added a daily `db-maintenance` job pruning expired `Session`/`Verification`/`Invite`, stale `DependencyBranchWriteIntent`, and old non-`COMMIT` read `UserReleaseState` rows.

### Added

- **New environment variables**: `POSTGRES_APP_USER`, `POSTGRES_APP_PASSWORD`, `SERVICE_PASSWORD_64_POSTGRESAPP`, `DATABASE_POOL_MAX`, and `DATABASE_APP_NAME` (added to `.env.example`, `scripts/setup-env.mjs`, `scripts/sync-env.mjs`, and `docker-compose.coolify.yml`).

## [0.9.8.4] — 2026-11-27 — Covering indexes, session cookie cache, and query/pool audit

### Performance

- **Database covering & partial indexes (`@repopulse/db`)**: Added migrations `20261127153000_feed_covering_indexes` (covering `INCLUDE` partial indexes on non-draft `Release` rows and partial `OUTDATED` index on `DependencyUpdate`) and `20261127160000_audit_query_indexes` (Session/Verification `expiresAt` indexes, composite outbox `(createdAt, id)` index, and partial indexes for open PRs, pending backfills, and pending invites).
- **30-second Better Auth session cookie cache (`apps/web`)**: Enabled Better Auth signed `session.cookieCache` (`maxAge: 30` s) in `apps/web/src/lib/auth.ts` so consecutive requests skip live PostgreSQL session lookups within the 30-second window (same-browser logout clears the cache immediately), and aligned `account.update.after` with the transaction context.
- **Feed listing & database query audit fixes (`apps/web`)**: Added request-cached `getUserFeedContext` so `ReleaseFeedPage`, `getDashboardData`, `loadMoreReleasesAction`, and `markAllReadAction` run in parallel without per-row `Repository`/`UserSubscription`/`Tag` joins; aggregated dashboard unread counts in SQL (`$queryRaw` `GROUP BY` starting from `UserReleaseState`), replaced `loadTrackedRepositories` `distinct` commit scans with indexed `LATERAL` probes, added outer `publishedAt` bounds to `afterCursorWhere`, hoisted `repositoryId` in `buildFeedWhereForSubscriptions` and flattened `markNewerThanMine`, combined `getRepositoryActivity` `count` + `aggregate`, cached `isDepsEnabled` with 15 s TTL + generation guard, disabled automatic `<Link>` viewport prefetching (`prefetch={false}`) on dynamic dashboard links, split `ReaderContext` into list/drawer slices with memoized `ReleaseCard` and `TopNavbar` route watching, deferred `RelativeTime` `Intl.DateTimeFormat` formatting until hover/focus, and deferred background-tab SSE refreshes until the tab becomes visible.
- **Worker query & connection-pool fixes (`apps/worker`, `apps/deps-worker`)**: Eliminated unindexed `OR` in `repo-paths`, added `source` filter to `storeAndFanOut` tag lookups and two-seek O(log N) `newestBefore` in `repo-poll`, resolved `preloadedSubscribers` outside `$transaction` in `repo-tags` (preventing pool deadlocks), bounded backfill tag promotions with concurrency `4` + `select: { id: true }`, batched `storeNotificationIntents` via `createMany({ skipDuplicates: true })`, eliminated redundant manifest/update/user fetches in `deps-scan` and `deps-notify`, and wired `loadDepsEnabledCached` into the `deps-worker` outbox flusher.

## [0.9.8.3] — 2026-11-27 — End-to-end performance optimization

### Performance

- **Database & `@repopulse/db`**: Added migration `20261127143000_performance_indexes` enabling `pg_trgm` GIN trigram indexes (`Repository.fullName`, `Release.tagName`, `Release.title`, `Release.bodyMarkdown`, `Tag.name`), case-insensitive `LOWER("fullName")` indexes on `Repository` and `DependencyProject`, and a partial unread index on `UserReleaseState`. Added `createCachedLoader` (`DEFAULT_SETTINGS_CACHE_TTL_MS = 15_000`) for single-flight TTL caching of instance settings in workers.
- **`@repopulse/github` & `@repopulse/deps`**: Added conditional `onEtag` reporting in `fetchCommitsForPath`, single-parse `prepareLockfile` shared across workspace manifests with an O(1) fallback index in `yarn-lock`, concurrent `/simple/` + `/pypi/<name>/json` fetching in the PyPI client, and removed duplicate JSON parsing of cached npm `time` documents.
- **Web (`apps/web`)**: Removed the redundant `User` database query in `getCurrentUserOrThrow` (lazy-loading encrypted GitHub tokens only at GitHub call sites), flattened feed/dashboard/unread queries via subscription-derived `repositoryId` buckets (`visibleReleasesWhereForSubscriptions` / `buildFeedWhereForSubscriptions`), combined `/dependencies` page queries (`getDependenciesListData`), replaced full-page RSC drawer navigation/mark-read revalidation with `getReleaseDrawerAction` + shallow `window.history.pushState` + optimistic `UnreadProvider`, added 400 ms trailing debounce on `SseListener` refreshes, deferred filter updates and cached date formatters, and enabled `content-visibility: auto` on feed cards and outdated dependency rows.
- **Release Worker (`apps/worker`)**: Parallelized tag comparisons and path commit/detail fetches with bounded concurrency (`4`), added 7-day Redis conditional ETag caching (`repo:path-etag:...`) for path polling, ran tag and path polling concurrently with shared subscriber loading and batched DB updates, and wrapped SMTP/backfill settings loaders in 15 s TTL caches.
- **Dependencies Worker (`apps/deps-worker`)**: Added Redis snapshot tree caching (`deps:tree:...`, 24 h TTL) with `knownCommitSha` short-circuiting, batched Redis `MGET`/pipeline reads and writes in `BlobCache`, single-parse lockfile reuse per snapshot, parallelized manifest upserts and chunked `DependencyUpdate` batches, bounded concurrency (`4`) for open PR status refreshes, and 15 s TTL caching for module/GitHub App/SMTP settings loaders.

## [0.9.8.2] — 2026-11-27 — SMTP transport cache & docs slugifier cleanup

### Fixed

- **SMTP transport cache (`packages/notifications`)**: Replaced SHA-256 hashing of SMTP credentials in `createSmtpSender` with direct field comparison (`sameSmtpTransportConfig`) on a single cached transport.
- **Docs heading slugifier (`scripts/check-docs.mjs`)**: Replaced regex HTML tag stripping in `slugifyHeading` with iterative `stripInlineHtmlTags`.

## [0.9.8.1] — 2026-11-27 — Docs hierarchy, AGENTS.md, and dependency updates

### Added

- **Per-workspace `AGENTS.md` files**: Added atomic `AGENTS.md` guides for `apps/{worker,deps-worker,deps-sandbox}` and `packages/{db,deps,github,notifications,queue}`, expanded root [`AGENTS.md`](./AGENTS.md) into a reference router, and refined [`apps/web/AGENTS.md`](./apps/web/AGENTS.md) while preserving the Next.js rules block.
- **Documentation validation (`pnpm docs:check`)**: Added `scripts/check-docs.mjs` and wired it into `.github/workflows/ci.yml` to verify relative Markdown links and heading anchors, `AGENTS.md` line budgets and timeless hygiene, and per-workspace doc/agent coverage.

### Changed

- **Reorganized `docs/` hierarchy**: Restructured documentation into [`docs/README.md`](./docs/README.md), [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md), [`docs/CONTRACTS.md`](./docs/CONTRACTS.md), [`docs/CODING_STANDARDS.md`](./docs/CODING_STANDARDS.md), `docs/apps/`, `docs/packages/`, `docs/guides/`, and `docs/operations/`.
- Updated dependencies in `apps/web`:
  - `lucide-react` 1.81.0 → 1.82.0
  - `postcss` 8.5.33 → 8.5.34

## [0.9.8.0] — 2026-11-27 — Better Auth, Oxlint/Oxfmt, ESM, Vitest 5 & resilience

### Added

- **CI verification workflow**: Added `.github/workflows/ci.yml` running `packages/*` build, `typecheck`, `lint`, `format:check`, `test`, and `@repopulse/web` build on pushes to `main` and pull requests (Node 26).
- **Web resilience & streaming UI**: Added `global-error.tsx`, root `not-found.tsx`, `(dashboard)/error.tsx`, route `loading.tsx` skeletons, and `<Suspense>` boundaries around secondary repository/dependency detail queries.
- **Security headers & proxy**: Added `apps/web/src/proxy.ts` generating per-request nonces and strict `Content-Security-Policy` headers.
- **Structured logging**: Added `pino` (`10.4.0`, with `pino-pretty` in dev TTY) via `createLogger` in `@repopulse/queue` and `apps/deps-sandbox`, emitting JSON logs with `service`, `queue`, `jobId`, `repositoryId`, and `projectId` context.
- **Database migrations & indexes**:
  - `20261127090000_audit_indexes`: Added missing Postgres indexes on `NotificationRule`, `UserSubscription(repositoryId)`, `Release(publishedAt DESC, id DESC)` and `(repositoryId, source, publishedAt DESC)`, `DependencyUpdate(projectId, status, level)`, and foreign-key relations (`UserReleaseState`, `SubscriptionTag`, `DependencyProject`, `DependencyNotificationOutbox`, `Invite`).
  - `20261127100000_better_auth`: Added `User.emailVerified`, `Session`, `Account` (with backfill for existing GitHub users), and `Verification` tables for Better Auth.
- **Test coverage & Vitest projects**: Consolidated Vitest 5 into root `vitest.config.ts` (`test.projects`) with `@vitest/coverage-v8` (`pnpm test:coverage`) and `unstubEnvs`/`restoreMocks` defaults.

### Changed

- **Auth migration (`next-auth` → `better-auth@1.7.28`)**: Replaced Auth.js v5 beta with Better Auth using Prisma database sessions, catch-all route `apps/web/src/app/api/auth/[...all]/route.ts`, `AsyncLocalStorage` transaction-scoped atomic first-user super-admin bootstrap and single-use invite admission (`admitNewGitHubUser`), and encrypted `User.githubAccessTokenEncrypted` without storing plaintext OAuth tokens in `Account`.
- **Client bundle optimization**: Split Zod schemas into server-only `*-schema.ts` modules out of 5 client-imported `lib/*` modules, removing ~106 KB of Zod 4 runtime from dashboard client chunks.
- **Next.js 16 & React 19**: Enabled `reactCompiler: true` (`babel-plugin-react-compiler@1.0.0`) and `typedRoutes: true`, replaced mount `setState`-in-`useEffect` and render `Date.now()` with `useSyncExternalStore`, added `useFormStatus` pending states and `useEffectEvent`, and unified canonical `lucide-react` icon names.
- **BullMQ 6 & SSE scaling**: Migrated `repo-poll`, `release-backfill`, `deps-scan`, and `deps-update` queues from custom `jobId` to native `deduplication: { keepLastIfActive: true }` with bounded log/job retention; wired `worker.cancelAllJobs("shutdown")` and `deps-sandbox` client-disconnect abort; multiplexed SSE Redis Pub/Sub over one shared subscriber per web process; raised `lockDuration` on heavy deps workers; and extracted shared health/rate-limit helpers into `@repopulse/queue`.
- **GitHub, Email & Registry clients**: Enabled `@octokit/plugin-retry`, bounded `createAppOctokit` LRU caching, GraphQL batched `readBlobs`, `knownCommitSha` skip in `fetchGitTree`, `etag`/`since` support in `fetchCommitsForPath`, Nodemailer `pool: true` + `TLSv1.2` + `verifySmtpConfig()`/`closeSmtpTransports()`, and registry fetch timeouts, byte caps, body cancellation, and single-flight deduplication.
- **Monorepo ESM, TypeScript 7 & Tooling**: Upgraded `tsconfig` targets to `ES2024` + `ES2025.Collection`, `jsx: "react-jsx"`, `verbatimModuleSyntax`, `noUncheckedSideEffectImports`, `erasableSyntaxOnly`; unified `@repopulse/db` (`moduleFormat = "esm"`) and all Node apps on native ESM; added `pnpm-workspace.yaml` `catalog:` + `trustPolicy: no-downgrade`; fixed `turbo.json` `db:generate` caching, `test` `^build`, and `apps/worker`/`deps-worker`/`deps-sandbox` test typechecking; modernized `scripts/*.mjs` with `import.meta.dirname`, `util.parseArgs`, `Object.groupBy`, and fetch timeouts; and migrated linting/formatting from ESLint + TS 6 shim to **Oxlint `--type-aware` (`oxlint-tsgolint`) + `oxfmt`**.
- **Docker & Coolify**: Added BuildKit cache mounts, tightened `.dockerignore`, slimmed the `migrator` stage, stripped source/test files from runtime worker/sandbox images, and added healthchecks for `web`, `worker`, `deps-worker`, and `deps-egress`.

### Fixed

- **Dark mode on auth pages**: Replaced hardcoded light-mode inline hex styles on `/login` and `/invite/[token]` with Tailwind v4 semantic tokens, and updated `outline-none` → `outline-hidden` and Tailwind v4 utility syntax across `apps/web`.
- **Security & correctness**: Disabled HTTP keep-alive socket reuse (`agent: false`) and destroyed oversized webhook responses in `postWebhook`; expanded SSRF IPv4/IPv6 blocklists (NAT64, 6to4, Teredo, TEST-NETs); fixed inline-code/Slack/email/ntfy escaping bugs; unified GitHub `403` secondary rate-limit (`retry-after`) handling across `poller.ts`/`tags.ts`; prevented `rethrowAppError` from misclassifying network/timeout errors as invalid keys; enabled Prisma 7 global `omit` on encrypted columns + `PrismaPg` timeouts/error hooks; and zeroized derived AES keys in `crypto.ts`.

## [0.9.7.8] — 2026-11-26 — Dependency updates

### Changed

- Updated dependencies across workspace packages:
  - `@types/node` 26.6.10 → 26.6.11 (`apps/deps-sandbox`, `apps/deps-worker`, `apps/web`, `apps/worker`, `packages/db`, `packages/deps`, `packages/github`, `packages/notifications`, `packages/queue`)
  - `@types/react` 19.3.1 → 19.3.3 (`apps/web`)
  - `lucide-react` 1.80.0 → 1.81.0 (`apps/web`)
  - `vitest` 5.1.1 → 5.1.2 (`apps/deps-sandbox`, `apps/deps-worker`, `apps/web`, `apps/worker`, `packages/db`, `packages/deps`, `packages/github`, `packages/notifications`, `packages/queue`)

## [0.9.7.7] — 2026-11-25 — MIT License

### Added

- Added the MIT License (`LICENSE`, root `package.json`, and `README.md`).

## [0.9.7.6] — 2026-11-25 — Dependency and sandbox updates

### Changed

- Updated dependencies across workspace packages:
  - `@types/node` 26.6.6 → 26.6.10 (`apps/deps-sandbox`, `apps/deps-worker`, `apps/web`, `apps/worker`, `packages/db`, `packages/deps`, `packages/github`, `packages/notifications`, `packages/queue`)
  - `@types/react` 19.3.0 → 19.3.1 (`apps/web`)
  - `lucide-react` 1.79.0 → 1.80.0 (`apps/web`)
- Updated `deps-sandbox` container runtime tool pin (`apps/deps-sandbox/Dockerfile`):
  - `uv` 0.13.9 → 0.13.10

## [0.9.7.5] — 2026-11-24 — Dependency and sandbox updates

### Changed

- Updated dependencies and pinned builder tools across workspace packages and Dockerfiles:
  - `bullmq` 6.7.8 → 6.7.10 (`apps/deps-worker`, `apps/web`, `apps/worker`, `packages/queue`)
  - `ioredis` 6.0.0 → 6.1.0 (`apps/deps-worker`, `apps/web`, `apps/worker`, `packages/queue`)
  - `lucide-react` 1.77.0 → 1.79.0 (`apps/web`)
  - `pnpm` 12.21.0 → 12.23.0 (`package.json` `packageManager`, Dockerfile builder stages)
  - `typescript-eslint` 8.73.0 → 8.74.0 (root `package.json`)
- Updated `deps-sandbox` container runtime tool pin (`apps/deps-sandbox/Dockerfile`):
  - `pnpm` 12.21.0 → 12.23.0

## [0.9.7.4] — 2026-11-22 — Dependency and sandbox updates

### Changed

- Updated `deps-sandbox` container runtime tool pin:
  - `poetry` 2.5.1 → 2.5.2
- Updated transitive dependencies across workspace in `pnpm-lock.yaml`.

## [0.9.7.3] — 2026-11-21 — Override transitive effect to fix GHSA-7589-6fvf-x4pw

### Fixed

- Overrode transitive `effect` to `3.22.5` in `pnpm-workspace.yaml` to resolve high-severity ReDoS advisory GHSA-7589-6fvf-x4pw (`@prisma/config` 7.10.1 pinned `3.20.0`).

## [0.9.7.2] — 2026-11-21 — UI fixes, version release link, and dependency updates

### Changed

- Linked the RepoPulse version label in the sidebar and admin overview to its corresponding GitHub release page (`apps/web`).
- Updated `nodemailer` from `10.6.0` to `10.6.1` (`packages/notifications`).

### Fixed

- Prevented URL-synced search inputs (feed navbar search, `/repositories` toolbar, `/dependencies` toolbar) from dropping characters when typing while an earlier debounced navigation is still in flight.

## [0.9.7.1] — 2026-11-20 — PostgreSQL 19 and dependency updates

### Changed

- Upgraded PostgreSQL from `18-alpine3.23` to `19-alpine3.24` (`deploy/postgres/Dockerfile`):
  - Bundled PG 16 and PG 18 binaries and updated `deploy/postgres/docker-entrypoint-upgrade.sh` so both existing PG 16 and PG 18 volumes upgrade automatically in-place via `pg_upgrade` (copy mode) on first boot while keeping the original cluster at `/var/lib/postgresql/16-pre-upgrade` or `/var/lib/postgresql/18-pre-upgrade` as a backup.
- Updated dependencies across workspace packages to their latest releases:
  - `lucide-react` 1.76.0 → 1.77.0 (`apps/web`)
  - `tailwind-merge` 3.7.0 → 3.7.1 (`apps/web`)

## [0.9.7] — 2026-11-19 — PostgreSQL 18, Redis 8, and dependency updates

### Changed

- Upgraded PostgreSQL from `16-alpine` to `18-alpine3.23` (`deploy/postgres/Dockerfile`) and updated the Docker volume mount from `/var/lib/postgresql/data` to `/var/lib/postgresql` in `docker-compose.coolify.yml` and `docker-compose.dev.yml`:
  - Bundled PG 16 binaries and an automatic upgrade entrypoint (`deploy/postgres/docker-entrypoint-upgrade.sh`) so existing PG 16 volumes upgrade automatically in-place via `pg_upgrade` (copy mode) on first boot while keeping the original cluster at `/var/lib/postgresql/16-pre-upgrade` as a backup.
- Upgraded Redis from `redis:7-alpine` to `redis:8-alpine` in `docker-compose.coolify.yml` and `docker-compose.dev.yml`.
- Updated dependencies across workspace packages to their latest releases:
  - `bullmq` 6.7.7 → 6.7.8 (`apps/deps-worker`, `apps/web`, `apps/worker`, `packages/queue`)
  - `lucide-react` 1.75.0 → 1.76.0 (`apps/web`)
- Updated `deps-sandbox` container runtime tool pin:
  - `bun` 1.4.4 → 1.4.5

## [0.9.6.2] — 2026-11-18 — Dependency updates and update check script improvements

### Changed

- Updated dependencies and pinned builder tools to their latest releases:
  - `pnpm` 12.16.1 → 12.21.0 (`package.json` `packageManager`, Dockerfile builder stages)
  - `turbo` 2.11.12 → 2.11.13 (`package.json`, Dockerfile builder stages)
- Extended `scripts/check-updates.mjs` to also check `optionalDependencies`, root `packageManager`, and `npm install -g` pins in `apps/*/Dockerfile` and `deploy/*/Dockerfile`.

## [0.9.6.1] — 2026-11-18 — Dependency and sandbox runtime updates

### Changed

- Updated dependencies across workspace packages to their latest releases:
  - `turbo` 2.11.11 → 2.11.12 (`package.json`, Dockerfile builder stages)
  - `lucide-react` 1.74.0 → 1.75.0 (`apps/web`)
  - `vitest` 5.1.0 → 5.1.1 across workspace packages
- Updated `deps-sandbox` container runtime tool pins:
  - `npm` 12.2.2 → 12.2.3
  - `uv` 0.13.8 → 0.13.9

## [0.9.6] — 2026-11-17 — CodeQL security fixes and dependency updates

### Changed

- Updated dependencies across workspace packages to their latest releases:
  - `bullmq` 6.7.6 → 6.7.7 (`apps/deps-worker`, `apps/web`, `apps/worker`, `packages/queue`)
  - `lucide-react` 1.73.0 → 1.74.0 (`apps/web`)
- Updated `deps-sandbox` container runtime tool pin:
  - `pnpm` 12.18.0 → 12.21.0

### Fixed

- Hardening across `@repopulse/deps`, `@repopulse/github`, `@repopulse/notifications`, and `@repopulse/web` by replacing polynomial trailing-character and overlapping regexes with linear string trimming, running HTML comment/tag stripping in `cleanMarkdown` to a fixed point without regexes, and extracting repository display names without an unanchored hostname regex.

## [0.9.5.5] — 2026-11-16 — Dependency updates across workspace packages

### Changed

- Updated dependencies across workspace packages to their latest releases:
  - `typescript-eslint` 8.72.2 → 8.73.0 (`package.json`)
  - `nodemailer` 10.5.0 → 10.6.0 (`packages/notifications`)

## [0.9.5.4] — 2026-11-14 — Dependency updates across workspace packages

### Changed

- Updated dependencies across workspace packages to their latest releases:
  - `eslint` 10.14.0 → 10.15.0 (`package.json`)
  - `lucide-react` 1.72.0 → 1.73.0 (`apps/web`)
  - `postcss` 8.5.32 → 8.5.33 (`apps/web`)
  - Updated builder image stages to `turbo@2.11.11` across Dockerfiles (`apps/deps-sandbox/Dockerfile`, `apps/deps-worker/Dockerfile`, `apps/web/Dockerfile`, `apps/worker/Dockerfile`)

## [0.9.5.3] — 2026-11-13 — Sandbox runtime updates and check script

### Added

- Added `scripts/check-sandbox-updates.mjs` and `pnpm deps:sandbox:check` script to check pinned `deps-sandbox` runtime versions (`npm`, `pnpm`, `bun`, `poetry`, `uv`) against upstream registries and releases.

### Changed

- Updated `deps-sandbox` container runtime tool pins to their latest releases:
  - `pnpm` 12.16.1 → 12.18.0
  - `uv` 0.13.7 → 0.13.8 (with updated AMD64 and ARM64 sha256 checksums)

## [0.9.5.2] — 2026-11-13 — Dependency PR actions, pnpm 12 lockfile fixes, and dependency updates

### Added

- Added a "Create PR" / "Update PR" action (with a multi-group PR chooser and batch action when multiple groups are planned) directly on project rows in the `/dependencies` window next to "Check now".

### Fixed

- Support pnpm 11/12 multi-document `pnpm-lock.yaml` files (with `packageManagerDependencies` / `configDependencies` boot documents) when scanning projects and validating regenerated lockfiles.
- Avoid caching failed lockfile parses in Redis and bump the lockfile-read cache key so previously failed scans recover immediately on re-check.
- Set `pnpm_config_pm_on_fail` and `pnpm_config_ignore_scripts` in `deps-sandbox` for pnpm 12 compatibility without downloading external pnpm binaries or stripping existing `packageManagerDependencies` sections.

### Changed

- Updated dependencies across workspace packages to their latest releases:
  - `bullmq` 6.7.3 → 6.7.6 (`apps/web`, `apps/deps-worker`, `apps/worker`, `packages/queue`)
  - `lucide-react` 1.71.0 → 1.72.0 (`apps/web`)

## [0.9.5.1] — 2026-11-10 — Dependency updates across workspace packages

### Added

- Added `scripts/check-updates.mjs` and `pnpm deps:check` script to scan all monorepo dependencies against the npm registry.

### Changed

- Updated dependencies across workspace packages to their latest releases:
  - `bullmq` 6.7.2 → 6.7.3 (`apps/web`, `apps/deps-worker`, `apps/worker`, `packages/queue`)
  - `lucide-react` 1.70.0 → 1.71.0 (`apps/web`)
  - `next` 16.4.5 → 16.4.6 (`apps/web`)
  - `nodemailer` 10.4.0 → 10.5.0 (`packages/notifications`)

## [0.9.5] — 2026-11-05 — Security hardening and vulnerability mitigations

### Security

- Harden custom registry and index detection in `deps-sandbox` (`bunfig.toml` scoped tables, `pnpm-workspace.yaml` scoped/quoted registry keys, `uv.toml`/`pyproject.toml` `default-index`, `[sources]`, underscore keys, and multi-URL lists).
- Separate Python registry policy families (`pyproject.toml`/`uv.toml` vs `pip.conf`/`pip.ini`) and prevent public default index overrides from clearing private default index policies in `@repopulse/deps`.
- Bound YAML alias expansion (`maxAliasCount`) when parsing `pnpm-lock.yaml`, Berry `yarn.lock`, and `pnpm-workspace.yaml`.
- Eliminate superlinear regex backtracking in `workspaceGlobToRegExp` / `matchesWorkspaceGlobs` for untrusted workspace globs.
- Reject backslash-prefixed and non-local `callbackUrl` values on `/login` (`safeCallbackUrl`), and add baseline security headers in `next.config.ts`.
- Re-resolve collaborator login from immutable `githubId` whenever permission checks fail (not only on HTTP 404).

## [0.9.4.3] — 2026-11-05 — Release history candidates and GitHub API quota display

### Added

- **Release history candidate repositories and missing count:** In Admin → Release history ("Apply to existing repositories"), listed tracked repositories that have older releases remaining on GitHub, showing their stored releases count, oldest stored release tag and date, and how many releases are missing to reach the automatic target.
- **GitHub API quota card:** Added a dedicated card in Admin → Release history displaying live remaining quota, hourly limit, requests used, reset time (with countdown), status relative to the minimum quota threshold (`minQuota`), and a refresh button.

## [0.9.4.2] — 2026-11-05 — Comprehensive test suite expansion and hardening

### Added

- Expanded unit and integration test coverage across all workspace packages and services (`apps/web`, `apps/worker`, `apps/deps-worker`, `apps/deps-sandbox`, `packages/deps`, `packages/github`, `packages/notifications`, `packages/queue`, and `packages/db`).
- Added tests for route handlers, server actions, processors, registry caches, rate limiters, sandbox execution guards, and edge cases.

## [0.9.4.1] — 2026-11-05 — Dependency updates and sandbox runtimes bump

### Changed

- Updated dependencies across workspace packages to their latest releases:
  - `bullmq` 6.5.4 → 6.7.0 (`apps/web`, `apps/deps-worker`, `apps/worker`, `packages/queue`)
  - `lucide-react` 1.67.0 → 1.69.0 (`apps/web`)
- Updated `deps-sandbox` container runtime tool pins to their latest releases:
  - `npm` 12.2.1 → 12.2.2
  - `pnpm` 12.14.0 → 12.16.1 (aligned with monorepo base and `packageManager`)
  - `Bun` 1.4.3 → 1.4.4
  - `uv` 0.13.1 → 0.13.7 (with updated AMD64 and ARM64 sha256 checksums)

## [0.9.4] — 2026-11-03 — Security and reliability fixes

**Upgrade notes**

- Two new migrations, applied by the migrator on deploy: `20261103130000_dependency_branch_write_intents`
  and `20261103131000_dependency_notification_outbox`. No environment changes.

### Security

- Serialize first-account registration so concurrent sign-ins cannot create multiple super admins.
- Mark dependencies using custom registries or repository sources unsupported before public registry lookups,
  including manifest-only update pull requests.

### Fixed

- Recover dependency update pull requests after a failure between pushing the bot branch and saving its state,
  while preserving protection for human edits.
- Recheck automatic/manual mode and PR slots when queued dependency update jobs execute.
- Retain dependency digest notification intents in a transactional outbox and retry enqueueing after Redis failures.
- Select the latest visible release before limiting repository summaries, so tags and excluded prereleases cannot
  hide stable releases or distort activity sorting.
- Preserve search text and current filters when a pending debounced search overlaps sort or filter changes.

### Changed

- Run actual ESLint checks in workspace lint tasks instead of completing without linting any source files.

## [0.9.3] — 2026-11-03 — Coolify-generated sandbox token

**Upgrade notes**

- Nothing to set: Coolify now generates the sandbox token on deploy. A `DEPS_SANDBOX_TOKEN` you added in Coolify
  is no longer used by `docker-compose.coolify.yml` and can be removed.

### Fixed

- **"Sandbox unreachable" on Coolify**: the token was read from `${DEPS_SANDBOX_TOKEN}`, which Coolify only writes to
  the runtime `.env` once someone sets it, so `deps-sandbox` restarted in a loop and lockfile pull requests stayed
  disabled. `deps-worker` and `deps-sandbox` now get it from the Coolify magic variable
  `SERVICE_PASSWORD_64_DEPSSANDBOX`, generated and stored by Coolify (the same value for both). `.env.example`,
  `env:setup` and `env:sync` set it to `${DEPS_SANDBOX_TOKEN}` for local compose.

## [0.9.2] — 2026-11-03 — Sandbox environment isolation on Coolify

**Upgrade notes**

- Set `DEPS_SANDBOX_TOKEN` in Coolify (Environment Variables, `openssl rand -hex 32`) and redeploy if Admin →
  Dependencies shows "Sandbox unreachable": without it `deps-sandbox` refuses to start.

### Security

- **`deps-sandbox` no longer sees the app's secrets on Coolify.** Coolify adds the application's whole `.env` to every
  compose service, so the sandbox container started with the database, Redis, auth and encryption secrets in its
  environment, readable by the package managers it runs. Its entrypoint now re-executes with an allowlisted
  environment (`env -i`) before `tini` and the server start, and the healthcheck runs through `env -i` as well.

## [0.9.1] — 2026-11-03 — Coolify deploy fix for deps-egress

### Fixed

- **Coolify deploy of `deps-egress`**: the container failed to start ("Are you trying to mount a directory onto a
  file") because Coolify keeps no repository files on the host, so the `squid.conf` bind mount had an empty directory
  as its source. `squid.conf` is now baked into a small image built from the pinned Squid image
  (`deploy/deps-egress/Dockerfile`).

## [0.9.0] — 2026-11-03 — Dependencies

**Upgrade notes**

- Two migrations (`20261103090000_dependency_projects`, `20261103100000_github_app`), applied by the migrator on
  deploy. Existing notification rules get `events = [RELEASES]` and keep sending releases only.
- Three new services in `docker-compose.coolify.yml`: `deps-worker`, `deps-sandbox` and `deps-egress`, plus the
  internal `deps_sandbox` network. After the first deploy, check that Coolify kept the network internal
  ([docs/operations/deployment.md](./docs/operations/deployment.md#dependencies-services-network-and-hardening); the fallback is a host
  firewall rule).
- Set **`DEPS_SANDBOX_TOKEN`** in Coolify (`openssl rand -hex 32`): `deps-sandbox` does not start without it.
  Optional: `DEPS_SANDBOX_URL`, `DEPS_SCAN_CRON`, `DEPS_SCAN_CONCURRENCY`, `DEPS_UPDATE_CONCURRENCY`,
  `DEPS_HEALTH_PORT`, `DEPS_SANDBOX_TIMEOUT_MS`. `pnpm env:sync` adds them to an existing `.env` (with a generated
  token).
- **The Dependencies module is off until the super admin enables it in Admin → Dependencies.** Private repositories
  and update pull requests also need the RepoPulse GitHub App (Admin → GitHub App).

### Added

- **Dependencies: projects and checks** (Part A). A new **Dependencies** page lists your own repositories ("projects"),
  separate from tracked repositories: add them from your tracked repositories (up to 20 at once), by URL, or from a
  repository's settings page. A new `deps-worker` service detects `package.json`, `pyproject.toml` and
  `requirements*.txt` manifests (npm, pnpm, Bun, Yarn, pip, pip-tools, uv, Poetry, workspaces included), reads the
  current versions from lockfiles, checks the npm registry and PyPI, and lists what is outdated, with level, release
  date and changelog links. Per-project policy: notify only / PR on request / automatic PRs, highest update level,
  pre-releases, minimum release age (3 days by default), grouping, range strategy, PR limit, check interval,
  notification level, manifest paths, commit prefix and ignore rules. Deprecated and yanked versions are never
  suggested. Live updates over SSE, a sidebar badge with the number of projects that have outdated dependencies, and
  "Check now".
- **Dependency notifications**: a digest after each check that found new target versions (each version is announced
  once; up to 25 per message), and pull request notices (opened, updated, edited by someone else, access lost), over
  Discord, Slack, ntfy, Gotify, email and custom webhooks (`dependencies.outdated` / `dependencies.pull_request`).
- **GitHub App** (Part B): Admin → GitHub App creates a RepoPulse GitHub App in one click (manifest flow, for your
  account or an organization) or takes an existing one. Users install it on their repositories to check private
  repositories and to get update pull requests. RepoPulse always checks your own permission on the repository.
- **Update pull requests** (Parts C and D): "Create PR" (or automatic PRs) bumps the manifests, regenerates
  `package-lock.json`, `pnpm-lock.yaml`, `bun.lock`, `uv.lock` or `poetry.lock`, and opens one pull request per group
  from a `repopulse/deps/…` branch, authored by the App's bot. Hashed `requirements.txt` files get the new hashes.
  Lockfiles are regenerated by the new `deps-sandbox` service, which has no secrets and reaches only the npm and PyPI
  registries through the `deps-egress` allowlist proxy, with install scripts disabled. Closed PRs dismiss their
  versions until a newer one appears; a branch someone else pushed to is left alone. Yarn, `bun.lockb` and pip-tools
  are check only.
- **GitHub App webhooks** (Part E, optional): Admin → GitHub App → "Enable webhooks" points the App at
  `/api/github-app/webhook`, so pushes that change dependency files and closed update PRs trigger a check right away.
  Scheduled checks remain the fallback.
- **Admin → Dependencies**: turn the module on or off, see whether `deps-worker` runs, the sandbox's tool versions and
  instance-wide counts.

### Changed

- **Notification rules choose their events**: Releases, Dependency updates and Dependency pull requests. Existing
  rules cover releases only; edit a rule's events from Settings → Notifications. A rule limited to a tag can only
  notify about releases.
- Your GitHub login is now stored at sign-in (used for the GitHub App permission checks).

## [0.8.0] — 2026-11-02 — Repository settings page

**Upgrade notes**

- One migration (`20261102120000_subscription_settings`), applied by the migrator on deploy. Existing subscriptions
  get the defaults (not pinned, no note, notification level "All updates", not snoozed, no version).

### Added

- **Repository settings page** (`/repositories/<owner>/<name>`): every setting of a tracked repository in one place,
  with a header (sync, open in feed, pin), tracking, tags, notifications & feed, release history and a danger zone.
  The URL is case-insensitive and redirects to the canonical casing; a repository you don't track shows a "Not
  tracked" page with an Add button prefilled with it.
- **Activity grid**: a GitHub-style heatmap of the repository's updates in your feed over the last 53 weeks, bucketed by
  your local day, with major-release markers, a source filter (releases / tags / commits), tooltips, click-to-read,
  and stats (updates in the last 12 months, last update, typical gap between releases, busiest month, weekly streak).
- **Search, sort and filters on Tracked repositories**: search by name, description, note, tags or watched paths;
  sort by name, date added, latest update, last synced, unread or stars; filter by tag and by Pinned / Unread /
  Files / folders / Sync failed. Everything is kept in the URL, and the settings page's back link returns to it.
- **Pin to top**: pinned repositories sort first on Tracked repositories, whatever the sort.
- **Personal note** per repository, shown on the settings page and as a one-line hint on the card, and searchable.
- **Notification level** per repository: All updates, Minor and major, Major releases only, or Feed only. Applied
  before your notification rules; the feed and unread count always update. Commits count as "other" updates.
- **Snooze notifications** of a repository for 1 day, 1 week, 1 month or until a date. The card shows "Snoozed
  until …"; nothing is sent afterwards for what happened meanwhile.
- **My version**: set the version you run (on the settings page, or "Set as my version" in the reader). Cards and the
  settings page show "N releases behind · M major", and feed cards of newer releases are marked "Newer than yours".

### Changed

- The tracking controls (release mode select, "Files / folders" popover) moved from the repository cards to the
  settings page, where the path editor is shown inline. Cards show a read-only tracking summary that links to it, and
  their title now opens the settings page (a new feed icon opens the repository in the feed).
- **Include pre-releases** can now be changed after adding a repository. Turning it on marks the stored pre-releases
  among the 10 newest updates as unread; turning it off removes unread pre-releases from the feed and the counters.
- Updated dependencies to their latest stable releases:
  - `next` 16.4.3 → 16.4.4 (`apps/web`)
  - `semver` 7.8.5 → 7.8.6 (`packages/github`)
  - `vitest` 5.0.5 → 5.1.0 (`apps/web`, `apps/worker`, `packages/{db,github,notifications,queue}`)
  - Switched `apps/web/vitest.config.ts` JSX configuration to `oxc: { jsx: { runtime: "automatic" } }` for compatibility with Vitest 5.1.0 and Vite 8 Oxc transformation.

## [0.7.1] — 2026-11-01 — Admin panel

**Upgrade notes**

- One migration (`20261101230000_backfill_settings`), applied by the migrator on deploy.
- The `web` service now also receives `RELEASE_BACKFILL_DEFAULT_TARGET`, `RELEASE_BACKFILL_MAX_AGE_DAYS` and
  `RELEASE_BACKFILL_MIN_QUOTA` (`docker-compose.coolify.yml`), so the admin panel shows the values the worker uses.
- `/settings/access` and `/settings/email` moved to `/admin/access` and `/admin/email`; the old URLs redirect.

### Added

- **Admin panel** (`/admin`, super admin only): one place for every instance setting, with tabs for Overview, Access,
  Email (SMTP) and Release history. The overview shows members, tracked repositories and pending invites, plus the
  state of each section. The sidebar and the account menu now have a single **Admin** entry instead of the
  "Instance" links.
- **Release history settings** (Admin → Release history): the automatic import target and age limit, the
  "Load older releases" step and cooldown, the hard cap per repository and the minimum GitHub quota. Each field
  falls back to its `RELEASE_BACKFILL_*` environment variable (or the built-in default) when left empty, and
  changes apply to the worker's next import without a restart.
- **Re-run automatic import**: applies a raised target or age limit to repositories imported before the change.
  Imported history stays read and sends no notifications.

## [0.7.0] — 2026-11-01 — Releases and files / folders together

**Upgrade notes**

- One migration (`20261101210000_combined_tracking`), applied by the migrator on deploy. Existing "Files / folders"
  subscriptions keep tracking only their paths.

### Added

- **Track releases and files / folders at once.** "Files / folders" is no longer a separate mode: it can be combined
  with "Releases only" or "Releases + tags" on the same repository.
  - Add dialog: the three tracking cards are now checkboxes. "Releases only" and "Releases + tags" exclude each other,
    "Files / folders" combines with either, and at least one must be picked.
  - Repository cards: the select sets the release mode ("Releases", "Releases + tags" or "No releases"), and a
    separate **Files / folders** button turns path tracking on (opening the path editor). The editor has a
    **Stop watching paths** button. Choosing "No releases" without watched paths asks for paths first.

### Changed

- The sidebar section and the manage dialog are now called **Tags** (was "Categories / Tags" and "Categories & tags").

### Fixed

- Repository cards line up again: the description always takes two lines ("No description" when empty) and the
  details sit on fixed rows (stars, latest and unread / sync status / history / tracking mode) instead of wrapping to
  two to four lines depending on content. Long release tags are truncated, with the full tag on hover.

## [0.6.1] — 2026-11-01 — Theme switcher

**Upgrade notes**

- No migrations or environment changes. Redeploy to pick up the new images.

### Added

- **Theme switcher** in the account menu (avatar, top right): System / Light / Dark. "System" follows the OS setting
  as before. The choice is stored per browser in a `theme` cookie and applied while the page is server-rendered, so
  there is no flash of the wrong theme. Toasts follow the selected theme too.
- **File and folder picker** for "Files / folders" tracking, in the add dialog and in the watched paths popover of
  repository cards (click the paths next to the tracking mode to edit them on a tracked repository):
  - Autocomplete from the repository's default branch: type part of a path or file name, pick with ↑/↓ and Enter,
    Tab opens a folder to keep typing inside it. Matches are highlighted.
  - **Browse** opens a folder browser with breadcrumbs and checkboxes to tick files and folders.
  - Selected paths show as removable chips with a counter (up to 10). Adding a folder drops selected paths inside it,
    since the folder already covers them. Paths not on the default branch yet are flagged but still accepted.
  - Any valid path can still be typed or pasted (comma-separated), so very large repositories (only the 10,000
    shallowest entries are listed), private repositories without access or GitHub errors never block the form.
  - The tree costs two GitHub API requests per repository and is cached in the browser for 5 minutes.
- The app version (e.g. "RepoPulse v0.6.1") is shown at the bottom left of the sidebar. It comes from `version` in
  `apps/web/package.json`, inlined at build time.

## [0.6.0] — 2026-11-01 — Slice 06: file & folder change tracking

**Upgrade notes**

- Run the new migration `20261101180000_path_tracking` (the compose `migrator` service does this). It adds
  `TrackMode.PATHS`, `ReleaseSource.COMMIT`, `Repository.lastPathsPolledAt` / `polledPaths`, `Release.changedPaths`
  and `UserSubscription.watchedPaths`. No environment changes.

### Added

- **"Files / folders" tracking mode** (Slice 06) for repositories without releases or tags, and for monorepos where only
  some paths matter. Watch up to 10 repo-relative files or folders (e.g. `CHANGELOG.md, packages/cli`): every commit
  on the default branch that changes one of them becomes a feed entry with a **Commit** badge, titled with the commit
  subject and labeled with its short SHA. Its notes hold the full commit message, the author, the changed files with
  `+/-` line counts (watched files first, up to 50) and a link to the commit.
  - The add dialog has a 3-way "Tracking mode" selector (Releases only / Releases + tags / Files / folders) that
    replaces the "Also track Git tags" checkbox. Repository cards get the same selector plus a popover to edit the
    watched paths.
  - Users watching different paths of the same repository each see only commits touching their own paths.
    "Releases only" and "Releases + tags" subscribers never see commits, and "Files / folders" subscribers no longer
    receive GitHub Releases.
  - A newly watched path imports its 10 most recent commits as unread, quietly: no webhook or email notifications for
    existing history. Later commits notify like new releases.
  - Watched paths are polled once per repository and deduplicated across users (10 newest commits per path per poll,
    one detail request per new commit). Like tags, the path step is best effort: GitHub errors and rate limits are
    logged and retried at the next poll, and never fail release polling.
- Notifications for commits say "new commit" and link to the commit (Discord, Slack, email, ntfy, Gotify), and the
  custom webhook payload has `release.source = "COMMIT"`.

### Fixed

- Tag tracking compared new tags against the newest stored row of any source. It now ignores commit rows, which would
  otherwise push genuinely new tags into read history.

## [0.5.2] — 2026-11-01 — Security: postcss-selector-parser override

**Upgrade notes**

- No migrations or environment changes. Redeploy to pick up the new images.

### Security

- `postcss-selector-parser` is forced to 6.1.5 through `overrides` in `pnpm-workspace.yaml`, fixing
  [GHSA-rj75-hqrm-r3gf](https://github.com/advisories/GHSA-rj75-hqrm-r3gf) (quadratic selector parsing, CPU
  exhaustion). `@tailwindcss/typography` 0.5.20, its latest release, pins the affected 6.0.10. The parser only runs
  when the web CSS is built. Remove the override once a typography release depends on a fixed version.

## [0.5.1] — 2026-11-01 — Dependency updates

**Upgrade notes**

- No migrations or environment changes. Redeploy to pick up the new images.

### Changed

- Updated dependencies to their latest stable releases (versions stay pinned exactly):
  - `bullmq` 6.3.16 → 6.5.3 (`@repopulse/queue`, web, worker)
  - `nodemailer` 10.1.2 → 10.3.1 (`@repopulse/notifications`)
  - `lucide-react` 1.58.0 → 1.66.0 (web)
  - `postcss` 8.5.30 → 8.5.32 (web, dev)
- Prisma stays on 7.10.1: npm's `latest` tag for `prisma` points to the `8.0.0-rc.29` release candidate, and
  `@prisma/client` / `@prisma/adapter-pg` are still on 7.10.1.

## [0.5.0] — 2026-11-01 — Slice 05: notifications, tag tracking, history backfill, super admin & invites

**Upgrade notes**

- Run the migrations (the compose `migrator` service does this): `20261031120000_release_backfill`,
  `20261101090000_tag_tracking`, `20261101120000_invites_registration`, `20261101150000_super_admin_smtp_settings`.
- Email: the `SMTP_*` environment variables are gone. If you used email, re-enter the values in **Settings → Email**
  after deploying (see Removed).
- `SERVICE_FQDN_WEB` is replaced by `SERVICE_URL_WEB`, which includes the scheme. Coolify sets it automatically. For
  local compose, run `pnpm env:sync`, which adds it and lists the old keys you can delete.

### Added

- **Super admin and instance settings.**
  - Migration `20261101150000_super_admin_smtp_settings`: `User.isAdmin` is renamed to `User.isSuperAdmin`, and
    `InstanceSettings` gets `smtpHost`, `smtpPort`, `smtpSecure`, `smtpUser`, `smtpPasswordEncrypted` and `smtpFrom`.
  - The first account to sign up is the super admin; on existing installs it is the oldest account. The super admin
    manages every instance setting, under a new **Instance** group in the sidebar and the account menu.
  - Server actions check the role through one guard (`getSuperAdminOrThrow`) and return `FORBIDDEN` to anyone else.
    The pages use `requireSuperAdmin`, which shows a 404 to other members.
- **Settings → Email (SMTP)** (`/settings/email`, super admin only): the SMTP server is set up in the UI instead of
  environment variables.
  - Fields: host, port, encryption (automatic / implicit TLS / STARTTLS), optional username and password, and an
    optional sender (`Name <address>`).
  - The password is AES-256-GCM encrypted with `TOKEN_ENCRYPTION_KEY` and never sent back to the browser. Leave the
    field empty to keep the saved password.
  - **Send test email** delivers the sample `v1.0.0` release through the saved settings, to the super admin or another
    address. **Turn off email** removes the settings.
  - The worker reads the settings on every email job, so a change applies without a restart.
  - If the saved password can't be decrypted (for example after `TOKEN_ENCRYPTION_KEY` changed), the job fails without
    retries and says to re-enter the password.
  - In Settings → Notifications, the Email channel stays disabled until SMTP is set up. The super admin sees a link to
    Settings → Email; other members are told to ask the super admin.
- **Invite-only registration.**
  - Migration `20261101120000_invites_registration`: adds the admin flag on `User`, the single-row `InstanceSettings`
    (`publicRegistration`) and `Invite`.
  - **Settings → Access** (`/settings/access`, super admin only):
    - a **public registration** toggle. When it is off, new accounts need an invite; existing members can always sign in.
    - **invite links**: single-use, they expire after 1, 7 or 30 days and can be revoked. Only the token's SHA-256 is
      stored, so a link is shown once.
  - `/invite/<token>` checks the link, sets a short-lived httpOnly cookie and starts GitHub sign-in. The `signIn`
    callback (`admitGitHubUser`) claims the invite and creates the account in one transaction, so a link can't be used
    twice.
  - New sign-in errors on `/login`: `InviteRequired` and `InviteInvalid`.
- **Slice 05: notifications (Discord, Slack, ntfy, Gotify, email, custom webhooks).**
  - New `@repopulse/notifications` package:
    - `dispatchNotification()` plus formatters for Discord embeds, Slack Block Kit, ntfy, Gotify, SMTP email (nodemailer
      10.1.2, HTML + text) and generic JSON webhooks.
    - SSRF guard: private and loopback addresses are blocked unless `ALLOW_INTERNAL_WEBHOOK_HOSTS` allows them. Cloud
      metadata addresses are always blocked. The address is checked again at connect time.
  - The `notification-dispatch` worker now delivers. It re-checks the rule (enabled, major-only, subscription, tag scope)
    and retries transient failures (3 attempts, exponential from 5 s). Permanent failures fail the job at once.
  - New page **Settings → Notifications** (`/settings/notifications`):
    - add rules with a channel, a tag scope and "only major releases";
    - enable/disable, delete, and **Send Test** (a synthetic `v1.0.0 - RepoPulse Test Release`);
    - destinations are shown masked.
  - Email uses the SMTP server from **Settings → Email** (see above).
  - New optional settings `ALLOW_INTERNAL_WEBHOOK_HOSTS` and `APP_BASE_URL`, on both `web` (for Send Test) and `worker`.
    Add them to existing env files with `pnpm env:sync`.
- **Slice 04c: tag tracking ("Releases + tags").**
  - Migration `20261101090000_tag_tracking`: enum `ReleaseSource`, plus `Release.source` / `tagSha`. `githubReleaseId` is now optional,
    with a new unique key `(repositoryId, source, tagName)`. Also adds `Repository.lastTagsPolledAt`.
  - Each subscription chooses `RELEASES` or `TAGS_AND_COMMITS`: in the Add dialog, or with the "Tags" toggle on each repository card.
  - The `repo-poll` job also reads the newest 20 tags (GraphQL) while any subscriber tracks tags. Each tag without a GitHub Release is
    stored with "commits since the previous tag" (compare API) as its notes. New tags fan out only to tag-mode subscribers.
    The tag step is best effort and never breaks release polling.
  - When a tag later gets a GitHub Release, its row is promoted in place: one entry, no second notification for tag-mode users.
  - The feed and reader show a "Tag" badge on tag entries.
- **Slice 04b: release history backfill.**
  - Migration `20261031120000_release_backfill`: enum `BackfillStatus`, plus `Repository.backfillStatus`, `backfillNextPage`, `backfillTarget`,
    `backfilledAt` and `backfillRequestedAt`.
  - `fetchReleasesPage()` in `@repopulse/github`: 100 per page, never conditional, with `Link`-header paging.
  - `release-backfill` queue and worker (concurrency 2, jobId `backfill-{repositoryId}`). It imports older releases as read history,
    without `UserReleaseState` rows and without notifications, and it never imports a release newer than the newest one stored.
    It resumes from `backfillNextPage` and pauses itself until the rate-limit reset when the quota falls below `RELEASE_BACKFILL_MIN_QUOTA`.
  - Triggers:
    - after `addRepositoryAction`
    - a `repo-scheduler` sweep, for repositories added before this slice
    - "Load older releases" (`requestDeepBackfillAction`): +200 up to `RELEASE_BACKFILL_HARD_CAP`, with an atomic 5-minute cooldown claim
  - `/repositories` shows the history status on every card. A new `HISTORY_BACKFILLED` event refreshes the page quietly.
  - New settings `RELEASE_BACKFILL_DEFAULT_TARGET`, `RELEASE_BACKFILL_MAX_AGE_DAYS`, `RELEASE_BACKFILL_HARD_CAP` and `RELEASE_BACKFILL_MIN_QUOTA`.
    Add them to existing env files with `pnpm env:sync`.
- Local development environment:
  - `pnpm env:setup` (`scripts/setup-env.mjs`) writes a git-ignored root `.env` with freshly generated
    Postgres and Redis passwords, `AUTH_SECRET` and `TOKEN_ENCRYPTION_KEY`. It refuses to overwrite an existing `.env` unless run with `--force`.
  - `docker-compose.dev.yml` (`pnpm services:up` / `services:down`): Postgres 16 and Redis 7 bound to `127.0.0.1`.
- The root `.env` is loaded automatically outside production by `next.config.ts`, `prisma.config.ts` (Prisma 7 no longer
  loads `.env` files) and the worker `dev` script (`--env-file-if-exists`).

### Changed

- `@repopulse/notifications` no longer reads `SMTP_*` from the environment. `dispatchNotification()` takes the SMTP
  settings as an option (`smtp`), built with `toSmtpConfig()`. `readSmtpConfig()` and `isSmtpConfigured()` are replaced
  by `toSmtpConfig()`, `defaultSmtpFrom()` and the `StoredSmtpSettings` type.
- `@repopulse/db` exports `loadSmtpSettings()` (it decrypts the password), `SmtpPasswordUnreadableError`,
  `SMTP_SETTINGS_SELECT` and `INSTANCE_SETTINGS_ID`.
- When the SMTP settings change, the cached nodemailer transport is closed and a new one is created.
- `pnpm env:sync` now also lists settings that are no longer used (the old `SMTP_*` keys and `SERVICE_FQDN_WEB`). It
  only reports them and never deletes anything.

### Removed

- The `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_SECURE` and `SMTP_FROM` environment variables. They are
  gone from `.env.example`, `pnpm env:setup` and both services in `docker-compose.coolify.yml`. **Upgrading:** if you
  used email, re-enter the values in Settings → Email after deploying. Until then, email rules fail and are not retried.

### Fixed

- Deploy: `docker-compose.coolify.yml` sets `NEXTAUTH_URL` and `APP_BASE_URL` from `SERVICE_URL_WEB` instead of
  `SERVICE_FQDN_WEB`. Coolify 4.5 gives `SERVICE_FQDN_WEB` as a bare host without the scheme, which broke the
  sign-in callback URL and the links in notifications. `.env.example` and `pnpm env:setup` use `SERVICE_URL_WEB` too, and
  `pnpm env:sync` adds it to existing env files.
- The icons in select items stay on the same line as their labels.
- In the add-rule form, the Channel and Repositories fields are aligned to the top.

### Security

- Webhook destinations pass the SSRF guard twice: when a rule is created, and again inside the socket's DNS lookup on
  every delivery, so DNS rebinding can't slip past it. Private and loopback addresses need `ALLOW_INTERNAL_WEBHOOK_HOSTS`.
  Link-local and cloud metadata addresses are always blocked.
- Webhook URLs carry secrets, so they are masked everywhere they are shown or logged.
- The SMTP password is AES-256-GCM encrypted at rest and never sent to the browser. Invite tokens are stored only as
  SHA-256 hashes.
- Instance settings (registration, invites, SMTP) are super admin only, checked on the server in every action and page.
- "Send Test" and "Send test email" have a 10-second cooldown, so they can't be used to flood a channel or an inbox.

## [0.4.0] — 2026-10-31 — Slice 04: BullMQ worker, ETag polling & live SSE updates

### Added

- **`@repopulse/queue`** workspace package: queue and job names, job payload types, jobId helpers, default job options, the Redis connection
  factory and the `RealtimeEvent` contract (`NEW_RELEASE`, `SYNC_STARTED`, `SYNC_COMPLETED`, `SYNC_FAILED`) on `user:{userId}:events`.
- **Background worker** (`apps/worker`, `bullmq@6.3.16`, `ioredis@6.0.0`):
  - `repo-scheduler` runs a repeatable scan on `POLL_INTERVAL_CRON` (default `*/30 * * * *`) plus one at startup. Each repository with
    subscribers is polled at most once per 25 minutes, however many users track it.
  - `repo-poll` (concurrency 5, exponential backoff) makes conditional `If-None-Match` requests using a subscriber's decrypted token, falling back past
    revoked tokens. New releases are stored and fanned out to subscribers as unread, honoring `includePrereleases`.
  - Rate-limit responses pause the queue until `X-RateLimit-Reset`. Repeated 404s flag the repository `ERROR` after 5.
  - `notification-dispatch` (concurrency 10) receives one job per matching notification rule and release; delivery ships in Slice 05.
  - Graceful SIGTERM/SIGINT shutdown drains active jobs, then closes Redis and the database and exits with code 0.
- **Live updates** (`apps/web`):
  - `GET /api/events/stream` is a Server-Sent Events endpoint backed by Redis Pub/Sub.
  - `SseListener` shows toasts for new releases and sync results and refreshes the dashboard without a reload.

### Changed

- "Sync now" (`triggerManualRepoSyncAction`) enqueues a priority `repo-poll` job instead of polling inline. It returns `QUEUED` or `COOLDOWN`, and the
  result arrives over SSE. A new `UNAVAILABLE` error code covers Redis being unreachable.
- `pollRepoReleases()` accepts an `AbortSignal`.
- `pnpm env:sync` (`scripts/sync-env.mjs`) adds settings introduced by later slices to existing `.env.example` and `.env` files without
  touching existing values. The optional `REPO_POLL_CONCURRENCY` and `NOTIFICATION_CONCURRENCY` settings are added to the `env:setup` template and passed to the worker in
  `docker-compose.coolify.yml`.

## [0.3.0] — 2026-10-31 — Slice 03: Dashboard panel UI, tags & Markdown changelog reader

### Added

- **Dashboard UI** (`apps/web`, Tailwind CSS v4, shadcn/ui on `radix-ui`, light/dark):
  - The sidebar has All Releases (with an unread badge), Unread Only and Tracked Repositories, plus tags with color dots and unread counts.
  - The top bar has a debounced search, an unread bell with a per-repository breakdown, Add Repo and an account menu.
  - On mobile, the sidebar moves into a sheet.
- **Unified release feed** (`/`):
  - Each card shows the repository avatar, a SemVer badge (Major/Minor/Patch/Pre-release), tag pills, a relative time and an unread dot.
  - Filters for All/Unread, SemVer type, tag, repository and search. Sort by newest or oldest.
  - Keyset "Load more" and "Mark all as read".
  - All filter state lives in the URL.
- **Changelog reader:**
  - Slide-over drawer (`?release=`) with sanitized GitHub Flavored Markdown: tables, task lists, `<details>`, highlighted code.
  - Releases are marked read automatically when opened.
  - Buttons for View on GitHub, Mark as unread and Sync repo now.
- **Tags/categories:** create, rename, recolor and delete them in a modal; assign them to repositories on the `/repositories` page.
- **Server Actions:**
  - `createTagAction`, `updateTagAction`, `deleteTagAction`, `assignTagsAction`
  - `toggleReleaseReadAction`, `markAllReadAction`
  - `loadMoreReleasesAction`
  - `triggerManualRepoSyncAction`: polls inline with `If-None-Match` and a 5-minute cooldown per repository. Slice 04 switches it to a BullMQ job.
- **Feed queries** (`server/queries/feed.ts`): a single visibility rule that respects `includePrereleases`, shared by the feed, the reader and every
  unread counter.
- 58 Vitest tests for apps/web, including XSS sanitization of release notes.

### Changed

- The Slice 02 temporary home page is replaced by the `(dashboard)` route group.
- Action result helpers moved to `server/action-result.ts`, and repository actions now revalidate the whole dashboard layout.

### Security

- Release notes pass through `rehype-raw` → `rehype-sanitize` (GitHub allow-list) → `rehype-highlight` on the server. Scripts, event handlers,
  `javascript:`/`data:` URLs, iframes, styles and forms are stripped, and the raw body is never sent to the client.
- Every action is scoped to the signed-in user: tags, subscriptions and read state can only belong to the current user.

## [0.2.0] — 2026-10-31 — Slice 02: GitHub OAuth & shared GitHub ingestion package

### Added

- **`@repopulse/github`** workspace package (ESM, `@octokit/rest@22.0.1`, `semver@7.8.5`):
  - `parseRepoInput()` accepts `owner/repo`, `github.com/owner/repo(.git)`, full `https://github.com/...` URLs
    (deep links such as `/releases/tag/...` included) and `git@github.com:owner/repo.git`; throws
    `InvalidRepositoryInputError`.
  - `classifySemver()` sorts tags into `MAJOR` / `MINOR` / `PATCH` / `PRERELEASE` / `OTHER`.
  - `createOctokit()` (user agent `RepoPulse-Coolify/2.0`) and `getRateLimitInfo()` header inspector.
  - `validateAndFetchRepo()` returns repo metadata, the latest 10 published releases and the exact releases `ETag`.
  - `pollRepoReleases()` makes conditional requests (`If-None-Match`): `304` → `NOT_MODIFIED`, `200` → `UPDATED`.
  - Typed errors: `GitHubRepositoryNotFoundError` (404), `GitHubRateLimitError` (403 with quota 0, or 429).
  - 42 Vitest unit tests (parser, SemVer classifier, poller against a mocked `fetch`).
- **GitHub sign-in** in `apps/web` via Auth.js v5 (`next-auth@5.0.0-beta.32`), JWT sessions, scope `read:user user:email`.
  - On sign-in the OAuth token is AES-256-GCM encrypted (`encryptToken`), and the `User` row is created or updated by `githubId`.
  - `getCurrentUserOrThrow()` helper (cached per request) and `UnauthorizedError`.
  - `/api/auth/[...nextauth]` route handler and `/login` page with error messages.
- **Server Actions** (`apps/web/src/server/actions/repositories.ts`, input validated with `zod@4.6.7`):
  - `addRepositoryAction()`: validates/fetches the repo, then in a single transaction creates or updates the `Repository`
    (keyed by `githubRepoId`), its initial `Release`s, the `UserSubscription`, the `SubscriptionTag` links and unread
    `UserReleaseState`s.
  - `removeSubscriptionAction()`: removes the user's subscription and read states, keeping the shared repo data.
  - Both return serializable `{ ok, data | error }` results (`UNAUTHORIZED`, `INVALID_INPUT`, `NOT_FOUND`,
    `RATE_LIMITED`, `INTERNAL`).
- Temporary signed-in home page (add repo, list and remove subscriptions, sign out) for manual acceptance testing.
- README section on creating the GitHub OAuth App.

### Changed

- `turbo.json`: `dev` now depends on `^build`, so workspace packages' `dist` exists before `next dev` starts.

### Security

- The GitHub access token is never stored in the session cookie; only the internal `userId` is.
- Draft releases are never ingested. Repository data is shared across subscribers, and drafts are only visible to tokens with push access.
- Tags passed to `addRepositoryAction` are attached only if owned by the current user.
- The login `callbackUrl` is restricted to same-origin relative paths.

## [0.1.0] — 2026-10-31 — Slice 01: Monorepo, database & Coolify foundation

### Added

- Turborepo + pnpm workspace (`apps/web`, `apps/worker`, `packages/db`, `packages/tsconfig`), Node ≥ 24, TypeScript 7.
- `@repopulse/db`: Prisma 7 schema (users, repositories, releases, subscriptions, tags, read state, notification
  rules), initial migration, singleton client via `@prisma/adapter-pg`, AES-256-GCM `encryptToken` / `decryptToken`
  with tests.
- `apps/web`: Next.js 16 App Router shell with `GET /api/health`, standalone output.
- `apps/worker`: Node worker shell with `GET :3001/health`.
- Multi-stage Dockerfiles (web, worker, one-off migrator) and `docker-compose.coolify.yml` (Postgres 16, Redis 7 with
  `noeviction`, migrator gating web/worker startup).
