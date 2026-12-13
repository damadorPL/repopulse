import type { ConnectionOptions } from "bullmq";

import {
  createNotificationQueue,
  createReleaseBackfillQueue,
  createRepoPollQueue,
  createSchedulerQueue,
  deduplicatedJobOptions,
  JOB_NAMES,
  pollScheduleRepeatOpts,
  QUEUE_NAMES,
  readPollIntervalCron,
  SCHEDULER_ID,
} from "@repopulse/queue";
import type {
  NotificationQueue,
  PollSchedule,
  ReleaseBackfillQueue,
  RepoPollQueue,
  SchedulerQueue,
} from "@repopulse/queue";

import { createLogger } from "../logger.js";

export interface Queues {
  /** `repo-scheduler`: repeatable jobs for finding due repositories and running daily DB maintenance. */
  schedulerQueue: SchedulerQueue;
  /** `repo-poll`: one job per repository check (deduplication id `poll-{repositoryId}`). */
  repoPollQueue: RepoPollQueue;
  /** `notification-dispatch`: one job per (rule, release), delivered by `@repopulse/notifications`. */
  notificationQueue: NotificationQueue;
  /** `release-backfill`: one history import per repository (deduplication id `backfill-{repositoryId}`). */
  releaseBackfillQueue: ReleaseBackfillQueue;
}

const queueErrorHandler = (name: string): ((err: Error) => void) => {
  const log = createLogger(`queue:${name}`);
  return (err) => {
    log.error({ queue: name, err }, "queue error");
  };
};

export const createQueues = (connection: ConnectionOptions): Queues => ({
  schedulerQueue: createSchedulerQueue(connection, queueErrorHandler(QUEUE_NAMES.scheduler)),
  repoPollQueue: createRepoPollQueue(connection, queueErrorHandler(QUEUE_NAMES.repoPoll)),
  notificationQueue: createNotificationQueue(
    connection,
    queueErrorHandler(QUEUE_NAMES.notification),
  ),
  releaseBackfillQueue: createReleaseBackfillQueue(
    connection,
    queueErrorHandler(QUEUE_NAMES.releaseBackfill),
  ),
});

export const closeQueues = async (queues: Queues): Promise<void> => {
  await Promise.all([
    queues.schedulerQueue.close(),
    queues.repoPollQueue.close(),
    queues.notificationQueue.close(),
    queues.releaseBackfillQueue.close(),
  ]);
};

export const pollIntervalCron = (): string => readPollIntervalCron().pattern;

export const MAINTENANCE_SCHEDULER_ID = "db-maintenance";
export const MAINTENANCE_CRON = "17 3 * * *";

/**
 * Updates the repeatable scan on `repo-scheduler` to match `schedule`. Upserting by a fixed id
 * replaces the previous repeat configuration across restarts and live admin edits.
 */
export const syncPollSchedule = async (
  schedulerQueue: SchedulerQueue,
  schedule: PollSchedule,
): Promise<void> => {
  await schedulerQueue.upsertJobScheduler(SCHEDULER_ID, pollScheduleRepeatOpts(schedule), {
    name: JOB_NAMES.scan,
    data: {},
  });
};

export const scheduleMatchesExisting = (
  existing: { every?: number | undefined; pattern?: string | undefined } | undefined,
  schedule: PollSchedule,
): boolean => {
  if (!existing) {
    return false;
  }
  return schedule.kind === "every"
    ? existing.every === schedule.everyMs && existing.pattern === undefined
    : existing.pattern === schedule.pattern && existing.every === undefined;
};

/**
 * Registers (or updates) the repeatable scan on `repo-scheduler` and enqueues a deduplicated
 * one-off startup scan for cron schedules so a fresh deploy does not wait a full interval for its first poll.
 */
export const registerSchedule = async (
  schedulerQueue: SchedulerQueue,
  scheduleOrCron: string | PollSchedule,
): Promise<void> => {
  await (typeof scheduleOrCron === "string"
    ? schedulerQueue.upsertJobScheduler(
        SCHEDULER_ID,
        { pattern: scheduleOrCron },
        { name: JOB_NAMES.scan, data: {} },
      )
    : syncPollSchedule(schedulerQueue, scheduleOrCron));
  if (typeof scheduleOrCron === "string" || scheduleOrCron.kind !== "every") {
    await schedulerQueue.add(JOB_NAMES.scan, {}, deduplicatedJobOptions(`${SCHEDULER_ID}-startup`));
  }
};

/**
 * Registers (or updates) the daily data-lifecycle maintenance job on `repo-scheduler`.
 */
export const registerMaintenanceSchedule = async (
  schedulerQueue: SchedulerQueue,
): Promise<void> => {
  await schedulerQueue.upsertJobScheduler(
    MAINTENANCE_SCHEDULER_ID,
    { pattern: MAINTENANCE_CRON },
    { name: MAINTENANCE_SCHEDULER_ID, data: {} },
  );
};
