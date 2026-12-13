import { Queue } from "bullmq";
import type { ConnectionOptions, Job, JobsOptions, Worker } from "bullmq";

import { createLogger } from "./logger.js";

export interface TypedQueueOptions {
  connection: ConnectionOptions;
  defaultJobOptions?: JobsOptions;
  onError?: (err: Error) => void;
}

/**
 * Creates a strongly typed BullMQ {@link Queue} and attaches an `"error"` listener so
 * unhandled ioredis/BullMQ errors never crash the process.
 */
export const createQueue = <Data, Name extends string = string, Result = unknown>(
  queueName: string,
  options: TypedQueueOptions,
): Queue<Data, Result, Name> => {
  const queue = new Queue<Data, Result, Name>(queueName, {
    connection: options.connection,
    ...(options.defaultJobOptions ? { defaultJobOptions: options.defaultJobOptions } : {}),
  });
  const onError =
    options.onError ??
    (() => {
      const log = createLogger(`queue:${queueName}`);
      return (err: Error) => {
        log.error({ queue: queueName, err }, "queue error");
      };
    })();
  queue.on("error", onError);
  return queue;
};

/**
 * Builds BullMQ 6 native deduplication options. With `keepLastIfActive` (default `true`), at most
 * one active job and one pending follow-up exist per `deduplicationId`; set `keepLastIfActive: false`
 * for periodic sweeps so an active job doesn't automatically queue a back-to-back rerun.
 */
export const deduplicatedJobOptions = (
  deduplicationId: string,
  priority?: number,
  keepLastIfActive = true,
): JobsOptions => ({
  deduplication: keepLastIfActive
    ? { id: deduplicationId, keepLastIfActive: true }
    : { id: deduplicationId },
  ...(priority === undefined ? {} : { priority }),
});

interface DeduplicatedQueueLike<Data, Name extends string> {
  add: (name: Name, data: Data, opts?: JobsOptions) => Promise<unknown>;
  getDeduplicationJobId: (id: string) => Promise<string | null>;
  getJob: (jobId: string) => Promise<
    | (Pick<Job<Data, unknown, Name>, "getState" | "updateData" | "changePriority"> & {
        opts?: { priority?: number };
      })
    | undefined
  >;
}

export interface EnqueueDeduplicatedOptions<Data, Name extends string> {
  queue: DeduplicatedQueueLike<Data, Name>;
  name: Name;
  data: Data;
  deduplicationId: string;
  priority: number;
  /** When true, overwrite `data` on an existing waiting, prioritized, or delayed job. */
  updateExistingData?: boolean;
  /** When true, call `queue.add` while active so `keepLastIfActive: true` schedules one follow-up. */
  queueIfActive?: boolean;
}

/**
 * Enqueues a deduplicated job, or takes over an already-queued job via `getDeduplicationJobId`
 * to bump its priority and optionally update its payload.
 */
export const enqueueDeduplicated = async <Data, Name extends string>(
  options: EnqueueDeduplicatedOptions<Data, Name>,
): Promise<void> => {
  const {
    queue,
    name,
    data,
    deduplicationId,
    priority,
    updateExistingData = false,
    queueIfActive = false,
  } = options;
  const existingId = await queue.getDeduplicationJobId(deduplicationId);
  const existing =
    existingId !== null && existingId !== "" ? await queue.getJob(existingId) : undefined;
  if (!existing) {
    await queue.add(name, data, deduplicatedJobOptions(deduplicationId, priority));
    return;
  }

  const state = await existing.getState();
  if (state === "waiting" || state === "prioritized" || state === "delayed") {
    try {
      if (updateExistingData) {
        await existing.updateData(data);
      }
      // Lower number = higher priority; never downgrade an already-higher-priority waiting job.
      const existingPriority = existing.opts?.priority;
      if (state !== "delayed" && (existingPriority === undefined || priority < existingPriority)) {
        await existing.changePriority({ priority });
      }
      const postState = await existing.getState();
      if (postState === "waiting" || postState === "prioritized" || postState === "delayed") {
        return;
      }
      if (postState === "active" && !queueIfActive) {
        return;
      }
    } catch {
      // The job moved or expired mid-takeover; fall through to add a fresh deduplicated job.
    }
    await queue.add(name, data, deduplicatedJobOptions(deduplicationId, priority));
    return;
  }

  if (state === "active") {
    if (queueIfActive) {
      await queue.add(name, data, deduplicatedJobOptions(deduplicationId, priority));
    }
    return;
  }

  await queue.add(name, data, deduplicatedJobOptions(deduplicationId, priority));
};

export interface WorkerEventLog {
  warn: (message: string) => void;
  error: (message: string, detail?: unknown) => void;
}

/** Attaches standard BullMQ observability listeners (`failed`, `stalled`, `lockRenewalFailed`, `error`). */
export const attachWorkerListeners = <Data, Result, Name extends string>(
  worker: Worker<Data, Result, Name>,
  log: WorkerEventLog,
): void => {
  worker.on("failed", (job, err) => {
    if (job) {
      log.error(
        `job ${job.id} failed (attempt ${job.attemptsMade}/${job.opts.attempts ?? 1})`,
        err.message,
      );
    } else {
      log.error("job failed (job record removed)", err.message);
    }
  });
  worker.on("stalled", (jobId, prev) => {
    log.warn(`job ${jobId} stalled (previous state: ${prev})`);
  });
  worker.on("lockRenewalFailed", (jobIds) => {
    log.error(`lock renewal failed for job(s): ${jobIds.join(", ")}`);
  });
  worker.on("error", (err) => {
    log.error("worker error", err);
  });
};
