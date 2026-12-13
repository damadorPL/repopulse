# AGENTS.md — `@repopulse/worker` (`apps/worker`)

Guidance for coding agents working in the BullMQ release polling, history backfill, and notification delivery worker (`apps/worker`, health port `3001`).

> **References:** [`docs/apps/worker.md`](../../docs/apps/worker.md) · [`docs/CONTRACTS.md`](../../docs/CONTRACTS.md) · [`docs/packages/queue.md`](../../docs/packages/queue.md) · [`docs/packages/notifications.md`](../../docs/packages/notifications.md)

## 1. Non-Negotiable Invariants

- **Queue Deduplication & Priorities:** Enqueue jobs with `enqueueDeduplicated` / `deduplicatedJobOptions` (`keepLastIfActive: true` for interactive/webhook triggers, `false` for periodic scheduler sweeps) or `*JobId()` helpers (`removeOnComplete`/`removeOnFail`). Never put `:` in jobIds. Always set explicit priorities on prioritized queues.
- **Errors, Shutdown & Rate Limits:** Throw `UnrecoverableError` for permanent failures; rethrow transient errors for backoff retries. On `GitHubRateLimitError`, call `queue.rateLimit(ms)` and throw `Worker.RateLimitError()`; in backfill, move jobs with `job.moveToDelayed`. Graceful shutdown cancels fetch workers immediately and drains `notificationWorker` before closing.
- **Notifications & Read State:** Check `mayNotify` (`snoozedUntil`, `notificationLevel`) and `ruleMatches` (`events` includes `RELEASES`) before persisting `ReleaseNotificationOutbox` intents atomically in release/tag/commit poll transactions (flushed to BullMQ), and re-verify state plus claim a durable `NotificationDelivery` ledger row (`claimNotificationDelivery`) in `processNotification` before dispatching. History backfill must create zero `UserReleaseState` rows.
- **Boundaries & ESM:** Never import `apps/deps-worker`, and keep `"files": ["dist"]` in `package.json` for minimal `pnpm deploy` runtime packaging (`docker/minimal-runtime`). Use `.js` extensions on relative imports (`src/`), inject dependencies into processors for unit tests, and rebuild `packages/*` before testing.

## 2. Commands

```sh
pnpm --filter @repopulse/worker build
pnpm --filter @repopulse/worker typecheck
pnpm --filter @repopulse/worker lint
pnpm --filter @repopulse/worker test
```
