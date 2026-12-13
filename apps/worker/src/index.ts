import { Worker } from "bullmq";

import {
  createCachedLoader,
  loadBackfillOverrides,
  loadPollIntervalOverride,
  loadSmtpSettings,
  prisma,
} from "@repopulse/db";
import { closeSmtpTransports } from "@repopulse/notifications";
import {
  applyBackfillOverrides,
  attachWorkerListeners,
  pollScheduleKey,
  QUEUE_NAMES,
  readBackfillConfig,
  repollAfterMsForInterval,
  resolvePollSchedule,
  SCHEDULER_ID,
} from "@repopulse/queue";
import type {
  BackfillConfig,
  JOB_NAMES,
  NotificationJobData,
  PollSchedule,
  Redis,
  ReleaseBackfillJobData,
  RepoPollJobData,
  SchedulerJobData,
} from "@repopulse/queue";

import { startHealthServer } from "./health.js";
import type { HealthServer } from "./health.js";
import { createLogger, errorMessage, log } from "./logger.js";
import { processMaintenanceTick } from "./processors/maintenance.processor.js";
import { processNotification } from "./processors/notification.processor.js";
import { processReleaseBackfill } from "./processors/release-backfill.processor.js";
import { processRepoPoll } from "./processors/repo-poll.processor.js";
import { processSchedulerTick } from "./processors/scheduler.processor.js";
import {
  closeQueues,
  createQueues,
  MAINTENANCE_CRON,
  MAINTENANCE_SCHEDULER_ID,
  registerMaintenanceSchedule,
  registerSchedule,
  scheduleMatchesExisting,
  syncPollSchedule,
} from "./queues/index.js";
import type { Queues } from "./queues/index.js";
import { createWorkerRedis } from "./redis.js";
import { startReleaseNotificationOutbox } from "./release-notification-outbox.js";

/**
 * RepoPulse worker entrypoint: BullMQ scheduler, repository poller and notification dispatcher,
 * plus the HTTP health server on :3001. SIGTERM (Coolify rollout) / SIGINT drain in-flight jobs
 * before exiting with code 0.
 */

const loadBackfillOverridesCached = createCachedLoader(
  async () => await loadBackfillOverrides(prisma),
);
const loadPollIntervalOverrideCached = createCachedLoader(
  async () => await loadPollIntervalOverride(prisma),
);
const loadSmtpSettingsCached = createCachedLoader(async () => await loadSmtpSettings(prisma));

/**
 * The environment settings with the super admin's overrides (Admin → Polling & history), cached
 * briefly (15s) so changes apply without a restart while avoiding per-job DB reads.
 */
const currentBackfillConfig = async (base: BackfillConfig): Promise<BackfillConfig> => {
  try {
    return applyBackfillOverrides(base, await loadBackfillOverridesCached());
  } catch (error) {
    log.warn(
      `could not read the release history settings, using the environment: ${errorMessage(error)}`,
    );
    return base;
  }
};

const currentPollSchedule = async (): Promise<PollSchedule> => {
  try {
    return resolvePollSchedule(process.env, await loadPollIntervalOverrideCached());
  } catch (error) {
    log.warn(
      `could not read the polling interval setting, using the environment: ${errorMessage(error)}`,
    );
    return resolvePollSchedule(process.env, null);
  }
};

/** Backfill stays a background trickle next to the regular polls. */
const RELEASE_BACKFILL_CONCURRENCY = 2;

const NOTIFICATION_DRAIN_TIMEOUT_MS = 15_000;
// Below docker-compose's `stop_grace_period: 30s`, so we exit before Docker sends SIGKILL.
const SHUTDOWN_TIMEOUT_MS = 25_000;

interface ManagedWorker {
  cancelAllJobs: (reason?: string) => void;
  close: () => Promise<void>;
}

let healthServer: HealthServer | undefined;
let redis: Redis | undefined;
let queues: Queues | undefined;
let otherWorkers: ManagedWorker[] = [];
let notificationWorker: ManagedWorker | undefined;
let stopReleaseNotificationOutbox: (() => Promise<void>) | undefined;
let shuttingDown = false;
let appliedScheduleKey: string | null = null;

const positiveInt = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw === "") {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid ${name} "${raw}"`);
  }
  return value;
};

const gracefulShutdown = async (reason: string, exitCode = 0): Promise<void> => {
  if (shuttingDown) {
    log.info(`received ${reason} while already shutting down; ignoring`);
    return;
  }
  shuttingDown = true;
  log.info(`received ${reason}, starting graceful shutdown (timeout ${SHUTDOWN_TIMEOUT_MS}ms)`);

  const forceExit = setTimeout(() => {
    log.error(`graceful shutdown timed out after ${SHUTDOWN_TIMEOUT_MS}ms; forcing exit`);
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceExit.unref();

  try {
    // Cancel non-notification workers immediately so in-flight fetches abort right away.
    for (const worker of otherWorkers) {
      worker.cancelAllJobs("shutdown");
    }
    const drainOtherWorkers = Promise.all(
      otherWorkers.map(async (worker) => {
        await worker.close();
      }),
    );

    // Give in-flight notifications a bounded drain window before cancelling their AbortSignals.
    const drainNotificationWorker = async (): Promise<void> => {
      if (!notificationWorker) {
        return;
      }
      const worker = notificationWorker;
      const closePromise = worker.close();
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      let drained = false;
      try {
        await Promise.race([
          closePromise.then(() => {
            drained = true;
          }),
          new Promise<void>((resolve) => {
            drainTimer = setTimeout(() => {
              if (!drained) {
                log.warn(
                  `notification worker did not drain within ${NOTIFICATION_DRAIN_TIMEOUT_MS}ms; cancelling in-flight jobs`,
                );
                worker.cancelAllJobs("shutdown");
              }
              resolve();
            }, NOTIFICATION_DRAIN_TIMEOUT_MS);
            drainTimer.unref();
          }),
        ]);
        await closePromise;
      } finally {
        clearTimeout(drainTimer);
      }
    };

    await Promise.all([drainOtherWorkers, drainNotificationWorker()]);
    const totalWorkers = otherWorkers.length + (notificationWorker ? 1 : 0);
    log.info(`${totalWorkers} BullMQ workers drained and closed`);
    await stopReleaseNotificationOutbox?.();
    closeSmtpTransports();
    if (queues) {
      await closeQueues(queues);
    }

    if (healthServer) {
      await healthServer.close();
      log.info("health server closed");
    }

    if (redis) {
      await redis.quit();
      log.info("redis connection closed");
    }

    await prisma.$disconnect();
    log.info("database connection closed");

    clearTimeout(forceExit);
    log.info("graceful shutdown complete");
    process.exit(exitCode);
  } catch (error) {
    log.error("error during shutdown", error);
    clearTimeout(forceExit);
    process.exit(1);
  }
};

process.on("SIGTERM", () => {
  void gracefulShutdown("SIGTERM");
});
process.on("SIGINT", () => {
  void gracefulShutdown("SIGINT");
});

process.on("unhandledRejection", (reason) => {
  log.error("unhandledRejection", reason);
  void gracefulShutdown("unhandledRejection", 1);
});

process.on("uncaughtException", (err) => {
  log.error("uncaughtException", err);
  // State may be corrupt after an uncaught exception: exit immediately
  // rather than attempting a graceful shutdown.
  process.exit(1);
});

const registerWorker = <D, R, N extends string>(worker: Worker<D, R, N>): ManagedWorker => {
  attachWorkerListeners(worker, createLogger(worker.name));
  return worker;
};

const startWorkers = (
  connection: Redis,
  q: Queues,
  backfillConfig: BackfillConfig,
): { otherWorkers: ManagedWorker[]; notificationWorker: ManagedWorker } => {
  const schedulerWorker = new Worker<
    SchedulerJobData,
    unknown,
    typeof JOB_NAMES.scan | typeof MAINTENANCE_SCHEDULER_ID
  >(
    QUEUE_NAMES.scheduler,
    async (job) => {
      if (job.name === MAINTENANCE_SCHEDULER_ID) {
        return await processMaintenanceTick({ prisma });
      }
      const schedule = await currentPollSchedule();
      const key = pollScheduleKey(schedule);
      if (appliedScheduleKey !== null && key !== appliedScheduleKey) {
        try {
          const existingScheduler = await q.schedulerQueue.getJobScheduler(SCHEDULER_ID);
          if (!scheduleMatchesExisting(existingScheduler, schedule)) {
            await syncPollSchedule(q.schedulerQueue, schedule);
          }
          appliedScheduleKey = key;
          log.info(
            schedule.kind === "every"
              ? `repo-scheduler updated to every ${schedule.intervalMinutes} min (Admin → Polling & history)`
              : `repo-scheduler updated to cron "${schedule.pattern}"`,
          );
        } catch (error) {
          log.warn(`could not update repo-scheduler schedule in Redis: ${errorMessage(error)}`);
        }
      }
      return await processSchedulerTick({
        prisma,
        repoPollQueue: q.repoPollQueue,
        releaseBackfillQueue: q.releaseBackfillQueue,
        repollAfterMs: repollAfterMsForInterval(schedule.intervalMinutes),
      });
    },
    { connection, concurrency: 1, name: `repopulse-worker:${QUEUE_NAMES.scheduler}` },
  );

  const repoPollWorker = new Worker<RepoPollJobData, unknown, typeof JOB_NAMES.poll>(
    QUEUE_NAMES.repoPoll,
    async (job, _token, signal) =>
      await processRepoPoll(
        job,
        {
          prisma,
          redis: connection,
          repoPollQueue: q.repoPollQueue,
          notificationQueue: q.notificationQueue,
        },
        signal,
      ),
    {
      connection,
      name: `repopulse-worker:${QUEUE_NAMES.repoPoll}`,
      concurrency: positiveInt("REPO_POLL_CONCURRENCY", 5),
      // Caps outbound GitHub calls at 10/s. A limiter is also what makes
      // `repoPollQueue.rateLimit()` (on HTTP 403/429) pause the queue at all.
      limiter: { max: 10, duration: 1000 },
    },
  );

  const notifyWorker = new Worker<NotificationJobData, unknown, typeof JOB_NAMES.notify>(
    QUEUE_NAMES.notification,
    async (job, _token, signal) =>
      await processNotification(job, {
        prisma,
        loadSmtp: loadSmtpSettingsCached,
        ...(signal ? { signal } : {}),
      }),
    {
      connection,
      name: `repopulse-worker:${QUEUE_NAMES.notification}`,
      concurrency: positiveInt("NOTIFICATION_CONCURRENCY", 10),
    },
  );

  const releaseBackfillWorker = new Worker<
    ReleaseBackfillJobData,
    unknown,
    typeof JOB_NAMES.backfill
  >(
    QUEUE_NAMES.releaseBackfill,
    async (job, token, signal) =>
      await processReleaseBackfill(
        job,
        token,
        { prisma, redis: connection, config: await currentBackfillConfig(backfillConfig) },
        signal,
      ),
    {
      connection,
      name: `repopulse-worker:${QUEUE_NAMES.releaseBackfill}`,
      concurrency: RELEASE_BACKFILL_CONCURRENCY,
    },
  );

  return {
    otherWorkers: [
      registerWorker(schedulerWorker),
      registerWorker(repoPollWorker),
      registerWorker(releaseBackfillWorker),
    ],
    notificationWorker: registerWorker(notifyWorker),
  };
};

const main = async (): Promise<void> => {
  log.info(`starting (node ${process.version}, NODE_ENV=${process.env.NODE_ENV ?? "undefined"})`);

  healthServer = await startHealthServer();
  log.info(`health server listening on :${healthServer.port} (GET /health)`);

  // Warm up the DB connection; a failure here is reported by /health rather
  // than crash-looping the container.
  try {
    await prisma.$connect();
    log.info("database connection established");
  } catch (error) {
    log.error("initial database connection failed", error instanceof Error ? error.message : error);
  }

  if (process.env.REDIS_URL === undefined || process.env.REDIS_URL === "") {
    throw new Error("REDIS_URL is not set; the worker cannot start BullMQ without Redis");
  }

  // Fails fast on invalid RELEASE_BACKFILL_* values instead of on the first backfill job.
  const backfillConfig = readBackfillConfig();
  const effective = await currentBackfillConfig(backfillConfig);
  log.info(
    `history backfill: target ${effective.defaultTarget}, max age ${effective.maxAgeDays || "unlimited"} days, ` +
      `hard cap ${effective.hardCap}, min quota ${effective.minQuota} (environment + Admin → Release history)`,
  );

  redis = createWorkerRedis();
  queues = createQueues(redis);
  ({ otherWorkers, notificationWorker } = startWorkers(redis, queues, backfillConfig));
  stopReleaseNotificationOutbox = startReleaseNotificationOutbox(prisma, queues.notificationQueue);

  const schedule = await currentPollSchedule();
  const existingScheduler = await queues.schedulerQueue.getJobScheduler(SCHEDULER_ID);
  if (!scheduleMatchesExisting(existingScheduler, schedule)) {
    await registerSchedule(queues.schedulerQueue, schedule);
  }
  appliedScheduleKey = pollScheduleKey(schedule);
  log.info(
    schedule.kind === "every"
      ? `repo-scheduler registered every ${schedule.intervalMinutes} min (Admin → Polling & history)`
      : `repo-scheduler registered with cron "${schedule.pattern}"`,
  );
  await registerMaintenanceSchedule(queues.schedulerQueue);
  log.info(`db-maintenance registered with cron "${MAINTENANCE_CRON}"`);
  log.info("ready");
};

const run = async (): Promise<void> => {
  try {
    await main();
  } catch (error: unknown) {
    log.error("fatal startup error", error);
    process.exit(1);
  }
};

void run();
