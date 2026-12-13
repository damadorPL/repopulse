import type { Prisma, PrismaClient } from "@repopulse/db";
import {
  deduplicatedJobOptions,
  JOB_NAMES,
  QUEUE_NAMES,
  RELEASE_BACKFILL_PRIORITY,
  REPO_POLL_PRIORITY,
  releaseBackfillJobId,
  repoPollJobId,
} from "@repopulse/queue";
import type { ReleaseBackfillQueue, RepoPollQueue } from "@repopulse/queue";

import { createLogger } from "../logger.js";

const log = createLogger("repo-scheduler");

/** A repository is due when its last poll is older than this (the cron default is 30 min). */
export const REPOLL_AFTER_MS = 25 * 60_000;
/** A `POLLING` row this old belongs to a worker that died mid-poll; poll it again. */
export const STALE_POLLING_MS = 15 * 60_000;
/** A `RUNNING` backfill row this old belongs to a worker that died mid-backfill; sweep it again. */
export const STALE_BACKFILL_MS = 15 * 60_000;
/** Repositories in `ERROR` (e.g. 5× 404) are retried, but only every 6 hours. */
export const ERROR_REPOLL_AFTER_MS = 6 * 60 * 60_000;

export const ENQUEUE_BATCH_SIZE = 500;
/** Repositories handed to `release-backfill` per tick, so pre-existing repositories catch up gradually. */
export const BACKFILL_SWEEP_BATCH = 10;

const polledBefore = (cutoff: Date): Prisma.RepositoryWhereInput => ({
  OR: [{ lastPolledAt: null }, { lastPolledAt: { lt: cutoff } }],
});

/**
 * Due repositories: at least one subscriber, not currently being polled, and not polled within
 * `repollAfterMs` (default 25 minutes). Repositories shared by many users appear once, so each is
 * polled once per interval no matter how many people track it.
 */
export const dueRepositoriesWhere = (
  now: Date,
  repollAfterMs = REPOLL_AFTER_MS,
): Prisma.RepositoryWhereInput => {
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const errorRepollAfterMs = Math.max(ERROR_REPOLL_AFTER_MS, repollAfterMs);
  return {
    subscriptions: { some: {} },
    OR: [
      { pollStatus: "IDLE", ...polledBefore(ago(repollAfterMs)) },
      {
        pollStatus: "POLLING",
        updatedAt: { lt: ago(STALE_POLLING_MS) },
        ...polledBefore(ago(repollAfterMs)),
      },
      { pollStatus: "ERROR", ...polledBefore(ago(errorRepollAfterMs)) },
    ],
  };
};

/**
 * Repositories whose history still needs importing: never backfilled (`NONE`, e.g. added while
 * Redis was down), `QUEUED` ones whose job may have been lost, or `RUNNING` ones that have gone
 * stale past {@link STALE_BACKFILL_MS}.
 */
export const backfillSweepWhere = (now: Date = new Date()): Prisma.RepositoryWhereInput => ({
  subscriptions: { some: {} },
  OR: [
    { backfillStatus: { in: ["NONE", "QUEUED"] } },
    {
      backfillStatus: "RUNNING",
      updatedAt: { lt: new Date(now.getTime() - STALE_BACKFILL_MS) },
    },
  ],
});

export interface SchedulerDeps {
  prisma: PrismaClient;
  repoPollQueue: Pick<RepoPollQueue, "addBulk">;
  releaseBackfillQueue: Pick<ReleaseBackfillQueue, "addBulk">;
  repollAfterMs?: number;
  now?: () => Date;
}

/** Hands up to {@link BACKFILL_SWEEP_BATCH} repositories to `release-backfill`, never-backfilled ones first. */
const sweepBackfills = async (deps: SchedulerDeps, now: Date): Promise<number> => {
  const pending = await deps.prisma.repository.findMany({
    where: backfillSweepWhere(now),
    select: { id: true, backfillStatus: true },
    // Enum columns sort in declaration order: NONE < QUEUED < RUNNING.
    orderBy: [{ backfillStatus: "asc" }, { createdAt: "asc" }],
    take: BACKFILL_SWEEP_BATCH,
  });
  if (pending.length === 0) {
    return 0;
  }

  await deps.releaseBackfillQueue.addBulk(
    pending.map((repo) => ({
      name: JOB_NAMES.backfill,
      data: { repositoryId: repo.id, trigger: "sweep" as const },
      opts: deduplicatedJobOptions(
        releaseBackfillJobId(repo.id),
        RELEASE_BACKFILL_PRIORITY.automatic,
        false,
      ),
    })),
  );
  const fresh = pending.filter((repo) => repo.backfillStatus === "NONE").map((repo) => repo.id);
  if (fresh.length > 0) {
    // Only NONE -> QUEUED: a job that already started has moved the row on.
    await deps.prisma.repository.updateMany({
      where: { id: { in: fresh }, backfillStatus: "NONE" },
      data: { backfillStatus: "QUEUED" },
    });
  }
  return fresh.length;
};

/**
 * `repo-scheduler` tick: enqueue one `repo-poll` job per due repository. BullMQ's deduplication
 * (`poll-{repositoryId}`, `keepLastIfActive: false`) avoids stacking periodic runs behind an active poll.
 */
export const processSchedulerTick = async (
  deps: SchedulerDeps,
): Promise<{ due: number; backfills: number }> => {
  const now = deps.now?.() ?? new Date();
  const where = dueRepositoriesWhere(now, deps.repollAfterMs);
  let cursorId: string | undefined;
  let dueCount = 0;

  for (;;) {
    const batch = await deps.prisma.repository.findMany({
      where,
      select: { id: true },
      orderBy: [{ id: "asc" }],
      take: ENQUEUE_BATCH_SIZE,
      ...(cursorId === undefined ? {} : { cursor: { id: cursorId }, skip: 1 }),
    });
    if (batch.length === 0) {
      break;
    }

    await deps.repoPollQueue.addBulk(
      batch.map((repo) => ({
        name: JOB_NAMES.poll,
        data: { repositoryId: repo.id, trigger: "schedule" as const },
        opts: deduplicatedJobOptions(repoPollJobId(repo.id), REPO_POLL_PRIORITY.scheduled, false),
      })),
    );
    dueCount += batch.length;
    const last = batch.at(-1);
    if (batch.length < ENQUEUE_BATCH_SIZE || last === undefined) {
      break;
    }
    cursorId = last.id;
  }

  log.info(
    { queue: QUEUE_NAMES.scheduler, due: dueCount },
    `${dueCount} due ${dueCount === 1 ? "repository" : "repositories"} enqueued`,
  );

  // History is secondary: a failure here must not fail the poll tick.
  let backfills = 0;
  try {
    backfills = await sweepBackfills(deps, now);
    if (backfills > 0) {
      log.info(
        { queue: QUEUE_NAMES.scheduler, backfills },
        `${backfills} ${backfills === 1 ? "repository" : "repositories"} queued for history backfill`,
      );
    }
  } catch (error) {
    log.error({ queue: QUEUE_NAMES.scheduler, err: error }, "could not queue history backfills");
  }
  return { due: dueCount, backfills };
};
