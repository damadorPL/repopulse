import type { Prisma, PrismaClient } from "@repopulse/db";
import { JOB_NAMES, notificationJobId } from "@repopulse/queue";
import type { NotificationJobData } from "@repopulse/queue";

import { createLogger } from "./logger.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

const log = createLogger("release-notification-outbox");
type OutboxClient = Pick<PrismaClient, "releaseNotificationOutbox">;

export interface ReleaseNotifyQueue {
  addBulk: (
    jobs: {
      name: typeof JOB_NAMES.notify;
      data: NotificationJobData;
      opts: { jobId: string };
    }[],
  ) => Promise<unknown>;
}

export const OUTBOX_BATCH_SIZE = 100;
export const MAX_FLUSH_BATCHES = 20;

/** Strict runtime validation matching `NotificationJobData` so one corrupt row never blocks the outbox. */
const parseNotificationJobData = (payload: unknown): NotificationJobData | null => {
  if (!isRecord(payload)) {
    return null;
  }
  if (
    !isNonEmptyString(payload.ruleId) ||
    !isNonEmptyString(payload.releaseId) ||
    !isNonEmptyString(payload.userId)
  ) {
    return null;
  }
  return {
    ruleId: payload.ruleId,
    releaseId: payload.releaseId,
    userId: payload.userId,
  };
};

const toOutboxJsonPayload = (data: NotificationJobData): Prisma.InputJsonObject => ({
  ruleId: data.ruleId,
  releaseId: data.releaseId,
  userId: data.userId,
});

let inFlightFlush: Promise<number> | null = null;
let dirty = false;

/** Call inside the same transaction that persists releases and `UserReleaseState` rows so intents are atomic. */
export const storeReleaseNotificationIntents = async (
  tx: OutboxClient,
  repositoryId: string,
  jobs: readonly NotificationJobData[],
): Promise<void> => {
  if (jobs.length === 0) {
    return;
  }
  await tx.releaseNotificationOutbox.createMany({
    data: jobs.map((data) => ({
      id: notificationJobId(data.ruleId, data.releaseId),
      repositoryId,
      payload: toOutboxJsonPayload(data),
    })),
    skipDuplicates: true,
  });
};

const drainReleaseNotificationOutbox = async (
  prisma: OutboxClient,
  queue: ReleaseNotifyQueue,
): Promise<number> => {
  let totalFlushed = 0;
  for (let batch = 0; batch < MAX_FLUSH_BATCHES; batch += 1) {
    const rows = await prisma.releaseNotificationOutbox.findMany({
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: OUTBOX_BATCH_SIZE,
      select: { id: true, payload: true },
    });
    if (rows.length === 0) {
      break;
    }

    const validJobs: {
      name: typeof JOB_NAMES.notify;
      data: NotificationJobData;
      opts: { jobId: string };
    }[] = [];
    const validIds: string[] = [];
    const corruptIds: string[] = [];
    for (const row of rows) {
      const parsed = parseNotificationJobData(row.payload);
      if (!parsed) {
        corruptIds.push(row.id);
        continue;
      }
      validJobs.push({ name: JOB_NAMES.notify, data: parsed, opts: { jobId: row.id } });
      validIds.push(row.id);
    }

    if (corruptIds.length > 0) {
      log.error(
        { corruptIds, count: corruptIds.length },
        `deleting ${corruptIds.length} corrupt release notification outbox row(s)`,
      );
      await prisma.releaseNotificationOutbox.deleteMany({ where: { id: { in: corruptIds } } });
    }

    if (validJobs.length > 0) {
      await queue.addBulk(validJobs);
      await prisma.releaseNotificationOutbox.deleteMany({ where: { id: { in: validIds } } });
      totalFlushed += validJobs.length;
    }

    if (rows.length < OUTBOX_BATCH_SIZE) {
      break;
    }
  }
  return totalFlushed;
};

const runFlushLoop = async (prisma: OutboxClient, queue: ReleaseNotifyQueue): Promise<number> => {
  let totalFlushed = 0;
  try {
    do {
      dirty = false;
      totalFlushed += await drainReleaseNotificationOutbox(prisma, queue);
    } while (dirty);
    return totalFlushed;
  } finally {
    inFlightFlush = null;
    dirty = false;
  }
};

/**
 * Drains durable release notification outbox intents in batches up to {@link MAX_FLUSH_BATCHES}
 * with an in-process single-flight guard and dirty flag so intents inserted mid-flush trigger
 * another pass before clearing `inFlightFlush`.
 */
export const flushReleaseNotificationOutbox = async (
  prisma: OutboxClient,
  queue: ReleaseNotifyQueue,
): Promise<number> => {
  if (inFlightFlush) {
    dirty = true;
    return await inFlightFlush;
  }
  inFlightFlush = runFlushLoop(prisma, queue);
  return await inFlightFlush;
};

/** Periodic recovery is independent of polls, including after a worker restart. */
export const startReleaseNotificationOutbox = (
  prisma: OutboxClient,
  queue: ReleaseNotifyQueue,
): (() => Promise<void>) => {
  let stopped = false;
  let running: Promise<void> | undefined;
  const runTick = async (): Promise<void> => {
    try {
      await flushReleaseNotificationOutbox(prisma, queue);
    } catch (error: unknown) {
      log.error("could not flush release notification intents; retrying on the next tick", error);
    } finally {
      running = undefined;
    }
  };
  const tick = () => {
    if (stopped || running !== undefined) {
      return;
    }
    running = runTick();
  };
  const timer = setInterval(tick, 5000);
  timer.unref();
  tick();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await running;
  };
};
