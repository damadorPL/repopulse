import { createRedisConnection } from "@repopulse/queue";
import type { Redis } from "@repopulse/queue";

import { createLogger } from "./logger.js";

const log = createLogger("redis");

/**
 * The worker's shared ioredis connection: BullMQ queues and workers use it (workers duplicate
 * it for their blocking connection) and processors publish Pub/Sub events on it.
 *
 * `maxRetriesPerRequest: null` (set by `createRedisConnection`) is required by BullMQ workers.
 */
export const createWorkerRedis = (): Redis => {
  const redis = createRedisConnection({ connectionName: "repopulse-worker" });
  redis.on("error", (err) => {
    log.error("connection error", err.message);
  });
  redis.on("reconnecting", (delayMs: number) => {
    log.warn(`reconnecting in ${delayMs}ms`);
  });
  redis.on("ready", () => {
    log.info("connection ready");
  });
  return redis;
};
