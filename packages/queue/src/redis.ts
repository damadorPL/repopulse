import { Redis } from "ioredis";
import type { RedisOptions } from "ioredis";

import { serializeRealtimeEvent, userEventsChannel } from "./events.js";
import type { RealtimeEvent } from "./events.js";

export { Redis, type RedisOptions } from "ioredis";

/**
 * ioredis connection for BullMQ. `maxRetriesPerRequest: null` is required for workers: their
 * blocking commands must wait out a Redis restart instead of failing. Producers that should fail
 * fast (web requests) override it.
 */
export const createRedisConnection = (
  options: Omit<RedisOptions, "replyMapping"> & {
    url?: string | undefined;
    replyMapping?: "legacy";
  } = {},
): Redis => {
  const { url = process.env.REDIS_URL, ...rest } = options;
  if (url === undefined || url === "") {
    throw new Error("REDIS_URL is not set");
  }
  return new Redis(url, { maxRetriesPerRequest: null, enableReadyCheck: false, ...rest });
};

/** Publishes an event to `user:{userId}:events`. Resolves to the number of live subscribers. */
export const publishUserEvent = async (
  redis: Pick<Redis, "publish">,
  userId: string,
  event: RealtimeEvent,
): Promise<number> => await redis.publish(userEventsChannel(userId), serializeRealtimeEvent(event));
