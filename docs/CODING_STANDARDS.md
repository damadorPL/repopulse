# Coding Standards & Non-Negotiable Rules

> **Summary:** repository-wide invariants, TypeScript 7 / ESM conventions, workspace import boundaries, Next.js 16 / React 19 rules, testing patterns, and documentation hygiene.
>
> **Related Docs:** [ARCHITECTURE.md](./ARCHITECTURE.md) · [CONTRACTS.md](./CONTRACTS.md) · [operations/development.md](./operations/development.md)

## Ten Core Rules

1. **Every user-scoped query filters by the signed-in user.** Obtain the user with `getCurrentUserOrThrow()` (actions/routes) or `requireUser()` (pages). Never trust an id from the client without checking ownership (`userId: user.id`).
2. **Instance settings are super admin only.** Use `getSuperAdminOrThrow()` in actions and `requireSuperAdmin()` in pages ([guides/auth-and-access.md](./guides/auth-and-access.md)).
3. **Server Actions return `ActionResult<T>` and never throw to the client** (except redirect-only `signOutAction`). End them with `catch (error) { return toActionError(error, "<name>"); }` ([CONTRACTS.md](./CONTRACTS.md#server-action-contract)).
4. **Every feed or unread query goes through `visibleReleasesWhere()`**, so the feed, reader, activity grid, and unread counters agree.
5. **A missing `UserReleaseState` row means "read".** Exception: commit rows (`source = COMMIT`, "Files / folders") are visible only _through_ a state row recording that the commit matched the user's watched paths. Only genuinely new releases get unread rows; history backfill creates none.
6. **Secrets stay encrypted and server-side.** GitHub tokens, SMTP passwords, and GitHub App private keys / webhook secrets use `encryptToken`/`decryptToken` and are omitted by default in Prisma (`GLOBAL_OMIT`). Never return raw secrets or webhook URLs to the browser (use `maskDestination`).
7. **Webhook URLs pass the two-layer SSRF guard:** `validateWebhookUrl` at rule creation, and `createGuardedLookup` at delivery ([packages/notifications.md](./packages/notifications.md#ssrf-guard)).
8. **Schema changes need a new migration** in `packages/db/prisma/migrations/<YYYYMMDDHHMMSS>_<snake_name>/migration.sql`. Never edit or delete a shipped migration ([packages/db.md](./packages/db.md#migrations)).
9. **Workspace packages are consumed through `dist/`** at runtime and in app tests. After editing `packages/*`, run `pnpm --filter "./packages/*" build`.
10. **Pin exact dependency versions** (no `^` or `~`; use `pnpm add -E` or `catalog:` in `pnpm-workspace.yaml`).

## TypeScript, ESM & Workspace Boundaries

- **TypeScript 7 & Native ESM:** The root and all workspaces use `"type": "module"` (with shared `@repopulse/tsconfig/base.json`, `@repopulse/tsconfig/node.json`, and `@repopulse/tsconfig/nextjs.json` targeting `ES2026` across packages, apps, and `scripts/`). The 5 code packages (`db`, `deps`, `github`, `notifications`, `queue`) and Node apps (`worker`, `deps-worker`, `deps-sandbox`) require explicit `.js` extensions on relative imports (`exactOptionalPropertyTypes`, `verbatimModuleSyntax`, `erasableSyntaxOnly`, `noUncheckedSideEffectImports`, `noFallthroughCasesInSwitch`, `noImplicitOverride`, `noImplicitReturns`). Always use `import type` for type-only imports; avoid non-Baseline ES2026 APIs (such as `Error.isError`) in browser-executed client modules and avoid `Math.sumPrecise` (unimplemented in Node 26.15).
- **Oxlint (`.oxlintrc.json`):**
  - Standalone config enabling `plugins: ["typescript", "unicorn", "oxc", "react", "nextjs", "promise", "jsx-a11y", "import"]` (plus `vitest` in `**/*.test.{ts,tsx}` and `scripts/tests/**/*.ts` overrides), `options: { typeAware: true, denyWarnings: true }` (`oxlint-tsgolint`), `categories: { correctness: "error" }`, `settings: { next.rootDir: ["apps/web/"], react.version: "19.3" }`, `env: { builtin: true }`, explicitly enabled React/security rules (`react/rules-of-hooks`, `react/hooks`, `react/exhaustive-effect-dependencies`, `react/no-deriving-state-in-effects`, `react/no-danger`, `react/no-unstable-nested-components`, `react/jsx-no-script-url`, `react/iframe-missing-sandbox`, `react/no-clone-element`, `react/no-react-children`), an `apps/web/src/**/*.{ts,tsx}` `no-restricted-imports` override banning `forwardRef`, `useContext`, `useMemo`, `useCallback`, and `memo` from `"react"`, and targeted disables (`jsx-a11y/prefer-tag-over-role`, `jsx-a11y/no-noninteractive-element-to-interactive-role`, `nextjs/no-img-element`, plus test-only `vitest/*` and `typescript/unbound-method` disables).
  - Use `oxlint-disable-next-line` (with `-- <reason>`) for intentional suppressions. Workspace `lint` scripts (`pnpm --dir ../.. exec oxlint <workspace>`) run from the repo root so the root `.oxlintrc.json` applies.
  - `apps/web/src/components/**/*.{ts,tsx}` and shared `apps/web/src/lib/**/*.{ts,tsx}` **MUST NOT** import `@repopulse/db`, `zod`, `*-schema`, or non-action `@/server/*` values (enforced by `arch/client-bundle-boundaries`; `lib/auth.ts` and `lib/*-schema.ts` are server-only exceptions; type-only imports from `@/server/*` and imports from `@/server/actions/*` in `components/` are allowed). Pass plain serialized data from Server Components or call Server Actions.
  - `packages/notifications/src/**/*.ts` **MUST NOT** import `@repopulse/db` (keep inputs structural).
  - `@repopulse/deps` **MUST NOT** depend on `@repopulse/db` or `@octokit/*`.
  - `apps/worker` and `apps/deps-worker` **MUST NOT** import each other.
  - Browser-safe subpaths (`@repopulse/queue/events`, `@repopulse/notifications/channels`, `@repopulse/github/watched-paths`, `@repopulse/deps/limits`, `@repopulse/deps/sandbox-contract`) **MUST NOT** import `node:*`, `ioredis`, `bullmq`, `nodemailer`, `@octokit/*`, or `@repopulse/db` (enforced by `arch/client-bundle-boundaries`).
- **Static Quality Suite (`pnpm verify`):**
  - **Guardrails (`scripts/guardrails.ts`):** `pnpm check:guardrails` (and `.githooks/pre-commit`, installed via `pnpm prepare`) enforces 10 rules: pinned versions (`deps/pinned-versions`, across `package.json` and `pnpm-workspace.yaml`), no unsafe raw SQL (`security/no-raw-sql-unsafe`), no hardcoded PEM private keys or GitHub tokens (`security/no-hardcoded-secrets`), migration folder naming (`migrations/folder-naming`), workspace isolation (`arch/workspace-dep-isolation`, including `packages/* -> apps/*` and `deps-sandbox`), client-bundle and browser-safe subpath boundaries (`arch/client-bundle-boundaries`), minimal Docker runtime packaging (`docker/minimal-runtime`), zero React Compiler bailouts or opt-outs in `apps/web/src` (`react/compiler-clean`), and modern React 19.3+ authoring rules (`react/modern-patterns`). Additionally, `--staged` (`.githooks/pre-commit`) enforces no staged `.env*` files other than `.env.example` (`security/no-env-files`), and `--staged` / `--base` (CI) enforce shipped migration immutability (`migrations/no-shipped-migration-edits`).
  - **Suppressions:** file/line rules support `// guardrail-ignore: <rule-id> — <reason>` (or `-- <reason>`, requiring `>= 5` non-whitespace characters) on the same line, preceding line, or 2 lines above inside a JSX opening tag.
  - **Pre-commit hooks:** `.githooks/pre-commit` runs `--staged` guardrails, `docs:check`, and staged `oxfmt --check` + `oxlint` (`scripts/pre-commit-lint.ts`, which skips `docs/`, `CHANGELOG.md`, and `pnpm-lock.yaml` — whereas `pnpm format:check` and CI check the full repository including `docs/` and `CHANGELOG.md`). `pnpm prepare` also configures `commit.template = .gitmessage` and `.githooks/commit-msg` (`scripts/commit-msg-lint.ts`).
- **Client-bundle Zod isolation (`apps/web`):** Keep shared Zod schemas in server-only `src/lib/*-schema.ts` modules (and action-local schemas inline inside `"use server"` action modules), never imported by client components, so client chunks do not bundle Zod runtime code.
- **Formatting:** Oxfmt (`.oxfmtrc.json`, `oxfmt --init` defaults). Run `pnpm format` and verify with `pnpm format:check`.

## Next.js 16 & React 19 Rules

Authoritative React guidance lives in [`modern-react-guidance`](../.agents/skills/modern-react-guidance/SKILL.md). Key rules enforced across `apps/web`:

- `params`, `searchParams`, and `cookies()` are async Promises — always `await` them.
- `reactCompiler: true` and `typedRoutes: true` are enabled in `apps/web/next.config.ts`. Trust the React Compiler (`react/compiler-clean`): do **not** add `useMemo`, `useCallback`, `React.memo`, or `"use no memo"`.
- **Data, Context & Browser-Only Subtrees:** read contexts and promises in render with `use(...)` + `<Suspense>` (never `useContext` or `useEffect` data fetches). Gate browser-only UI with React 19.3 `use(browser())` + `<Suspense>` (never `typeof window`/`typeof document` checks or mount-`useEffect` state flips). Use `useSyncExternalStore` for external stores and ticking client clocks.
- **Forms & Mutations:** use `<form action={...}>` + `useActionState` + `useFormStatus` + `useOptimistic` rather than manual pending/error state machines.
- **Concurrent UX & Effects:** use `<Activity mode="visible|hidden">` to hide UI while preserving state, `<ViewTransition>` inside Transitions for state animations, `useDeferredValue` for deferred filtering, and `useEffectEvent` for non-reactive callbacks inside Effects. Keep `useEffect` strictly for external system synchronization (`react/no-deriving-state-in-effects`, `react/exhaustive-effect-dependencies`).
- **Banned Legacy Patterns:** never use `forwardRef` (pass `ref` as a regular prop), `useContext` (use `use(Context)`), `<Context.Provider>` (render `<Context value={...}>` directly), or `dangerouslySetInnerHTML` (`react/no-danger` — release notes use server-rendered `ChangelogMarkdown` with `rehype-sanitize`).
- `"use server"` files export **only async functions** (no constants, schemas, or non-async helpers).
- Read bundled Next.js docs in `apps/web/node_modules/next/dist/docs/` before using an unfamiliar Next API. Do not remove the `<!-- BEGIN:nextjs-agent-rules -->` block in `apps/web/AGENTS.md`.
- Per-request CSP nonces are applied by `apps/web/src/proxy.ts`, and static security headers (`X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options`, `Permissions-Policy`) by `apps/web/next.config.ts`.

## Testing Conventions

- Vitest 5 runs via root `vitest.config.ts` (`test.projects`, `unstubEnvs: true`, `restoreMocks: true`, `v8` coverage), `scripts/vitest.config.ts` (`unstubEnvs: true`, `restoreMocks: true`), and per-workspace `vitest.config.ts` (`environment: "node"`). Co-locate workspace tests as `src/**/*.test.ts(x)` (and script tests under `scripts/tests/**/*.test.ts`).
- Keep decision logic pure and test it directly (`fan-out.ts`, `backfill-plan.ts`, `lib/*`, `formatters.test.ts`, `ssrf-guard.test.ts`, `packages/deps`).
- Inject I/O via `deps` objects (processors take `deps`; `dispatchNotification` takes `sendWebhook`, `sendMail`, `resolveAll`, `policy`, `smtp`).
- Mock `@repopulse/db` with `vi.mock("@repopulse/db", () => ({ prisma, INSTANCE_SETTINGS_ID: 1, ... }))`, including **every** export read by the module under test. When a test pulls in `@/lib/auth`, mock both `UnauthorizedError` and `ForbiddenError`.
- Encryption tests generate an ephemeral key with `randomBytes(32).toString("hex")` in `TOKEN_ENCRYPTION_KEY`.
- Never call live GitHub, SMTP, npm/PyPI, or external webhooks in tests.

## Code Style, Copy & Redaction

- Prefer small pure functions plus a thin I/O shell. Comments explain _why_ (constraints, invariants), not _what_. Add concise JSDoc on exported functions and non-obvious fields.
- User-facing copy: short, plain sentences, no exclamation marks, and state what to do next ("Save the SMTP settings first.").
- Error redaction: never leak secrets, private keys, installation tokens, or raw webhook URLs to the browser or logs. Mask URLs, cap SMTP errors to the first line (≤ 200 chars), and keep `deps-sandbox` stderr tails out of PRs, SSE events, and notifications (BullMQ job logs only).
- Cross-platform scripts: write scripts in Node.js (`.ts` checked via `scripts/tsconfig.json` / `pnpm typecheck:scripts` and tested via `pnpm test:scripts`, or `.mjs` in `scripts/`), never bash-only scripts, and use LF line endings.

## Documentation & `AGENTS.md` Hygiene

- **Single source of truth (`docs/`):** Keep all current architecture, contracts, standards, and operational guides in `docs/` (do not create a legacy `PRD/` directory). `pnpm docs:check` validates relative links and anchors across `README.md`, `CHANGELOG.md`, `AGENTS.md`, `apps/*/AGENTS.md`, `packages/*/AGENTS.md`, and `docs/`, and fails if `PRD/` exists.
- **Keep `AGENTS.md` timeless & lean:** enforced by `pnpm docs:check` (`scripts/check-docs.mjs`):
  - Root `AGENTS.md` ≤ 120 lines; every subpackage `AGENTS.md` ≤ 60 lines.
  - Zero changelog/history headings, slice numbers (`Slice 08`), version banners, 3+ segment semver literals, or backticked git commit hashes in `AGENTS.md` (and preserves the `<!-- BEGIN/END:nextjs-agent-rules -->` marker block in `apps/web/AGENTS.md`).
  - Every code workspace (`apps/*`, `packages/*` with `src/`) must have `<workspace>/AGENTS.md` and `docs/<workspace>.md`, linked from root `AGENTS.md` and `docs/README.md`.
- **Update docs & `CHANGELOG.md`:** update affected `docs/` files in the same change when behavior changes, and record every user-visible change, migration, and env var under `## [Unreleased]` in `CHANGELOG.md`.
