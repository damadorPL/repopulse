import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

import {
  createRedisConnection,
  createReleaseBackfillQueue,
  createRepoPollQueue,
  createSchedulerQueue,
  publishUserEvent,
  userEventsChannel,
} from "@repopulse/queue";
import type {
  RealtimeEvent,
  Redis,
  ReleaseBackfillQueue,
  RepoPollQueue,
  SchedulerQueue,
} from "@repopulse/queue";

/**
 * Server-side Redis access for apps/web: the `repo-poll` producer used by "Sync now", the
 * `release-backfill` producer ("Add repository", "Load older releases"), Pub/Sub
 * publishing, and a process-wide multiplexed ref-counted subscriber for SSE streams.
 *
 * Never import from client components.
 */

/** Upper bound for a single Redis round trip from a request handler. */
const REDIS_REQUEST_TIMEOUT_MS = 5000;

export type UserEventListener = (raw: string) => void;

interface SubscriberState {
  redis: Redis;
  channels: Map<string, Set<UserEventListener>>;
  pendingSubscribes: Map<string, Promise<unknown>>;
}

export class RealtimeUnavailableError extends Error {
  constructor(message = "Background sync is unavailable right now. Please try again later.") {
    super(message);
    this.name = "RealtimeUnavailableError";
  }
}

export const isRealtimeConfigured = (): boolean => Boolean(process.env.REDIS_URL);

// Cached on globalThis: Next.js dev HMR re-evaluates modules and would leak connections.
declare global {
  var repopulseRedis: Redis | undefined;
  var repopulseRepoPollQueue: RepoPollQueue | undefined;
  var repopulseReleaseBackfillQueue: ReleaseBackfillQueue | undefined;
  var repopulseSchedulerQueue: SchedulerQueue | undefined;
  var repopulseSubscriberState: SubscriberState | undefined;
}

const globalForRealtime = globalThis;

/**
 * Shared command connection. Unlike the worker, requests must fail fast when Redis is down
 * instead of queueing or buffering offline commands, so `maxRetriesPerRequest: 1` and
 * `enableOfflineQueue: false` are set here.
 */
export const getRedis = (): Redis => {
  if (!isRealtimeConfigured()) {
    throw new RealtimeUnavailableError("Background sync is not configured (REDIS_URL is not set).");
  }
  if (!globalForRealtime.repopulseRedis) {
    const redis = createRedisConnection({
      connectionName: "repopulse-web",
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      connectTimeout: 5000,
    });
    redis.on("error", (err) => {
      console.error(`[realtime] redis error: ${err.message}`);
    });
    globalForRealtime.repopulseRedis = redis;
  }
  return globalForRealtime.repopulseRedis;
};

const CONNECTING_STATUSES = new Set(["connecting", "connect"]);

const waitForRedisReady = async (redis: Redis): Promise<Redis> => {
  // Mocks in unit tests may omit `status` or EventEmitter methods.
  if (
    redis.status === "ready" ||
    typeof redis.once !== "function" ||
    typeof redis.removeListener !== "function"
  ) {
    return redis;
  }
  if (redis.status === "wait") {
    try {
      await redis.connect();
      return redis;
    } catch (error) {
      throw new RealtimeUnavailableError(error instanceof Error ? error.message : undefined);
    }
  }
  if (!CONNECTING_STATUSES.has(redis.status)) {
    throw new RealtimeUnavailableError();
  }
  const controller = new AbortController();
  const { signal } = controller;
  try {
    await Promise.race([
      once(redis, "ready", { signal }),
      once(redis, "close", { signal }).then(() => {
        throw new RealtimeUnavailableError();
      }),
      once(redis, "end", { signal }).then(() => {
        throw new RealtimeUnavailableError();
      }),
      delay(REDIS_REQUEST_TIMEOUT_MS, undefined, { signal }).then(() => {
        throw new RealtimeUnavailableError();
      }),
    ]);
    return redis;
  } catch (error) {
    if (error instanceof RealtimeUnavailableError) {
      throw error;
    }
    throw new RealtimeUnavailableError();
  } finally {
    controller.abort();
  }
};

/**
 * Returns the shared fail-fast Redis client once its initial handshake is ready. Avoids failing the
 * first request with `enableOfflineQueue: false` while `ioredis` is still establishing the socket.
 */
export const getReadyRedis = async (): Promise<Redis> => await waitForRedisReady(getRedis());

const logRepoPollQueueError = (queueError: Error): void => {
  console.error(`[realtime] repo-poll queue error: ${queueError.message}`);
};

const logReleaseBackfillQueueError = (queueError: Error): void => {
  console.error(`[realtime] release-backfill queue error: ${queueError.message}`);
};

const logSchedulerQueueError = (queueError: Error): void => {
  console.error(`[realtime] repo-scheduler queue error: ${queueError.message}`);
};

export const getRepoPollQueue = (): RepoPollQueue => {
  globalForRealtime.repopulseRepoPollQueue ??= createRepoPollQueue(
    getRedis(),
    logRepoPollQueueError,
  );
  return globalForRealtime.repopulseRepoPollQueue;
};

export const getReleaseBackfillQueue = (): ReleaseBackfillQueue => {
  globalForRealtime.repopulseReleaseBackfillQueue ??= createReleaseBackfillQueue(
    getRedis(),
    logReleaseBackfillQueueError,
  );
  return globalForRealtime.repopulseReleaseBackfillQueue;
};

export const getSchedulerQueue = (): SchedulerQueue => {
  globalForRealtime.repopulseSchedulerQueue ??= createSchedulerQueue(
    getRedis(),
    logSchedulerQueueError,
  );
  return globalForRealtime.repopulseSchedulerQueue;
};

const REDIS_TIMEOUT_ABORTED = Symbol("redis-timeout-aborted");

const waitForRedisTimeout = async (signal: AbortSignal): Promise<typeof REDIS_TIMEOUT_ABORTED> => {
  try {
    await delay(REDIS_REQUEST_TIMEOUT_MS, undefined, { signal });
  } catch (error) {
    if (signal.aborted) {
      return REDIS_TIMEOUT_ABORTED;
    }
    throw error;
  }
  throw new RealtimeUnavailableError();
};

/** Rejects with {@link RealtimeUnavailableError} if Redis does not answer in time. */
export const withRedisTimeout = async <T>(operation: Promise<T>): Promise<T> => {
  const controller = new AbortController();
  try {
    const result = await Promise.race([operation, waitForRedisTimeout(controller.signal)]);
    if (result === REDIS_TIMEOUT_ABORTED) {
      throw new RealtimeUnavailableError();
    }
    return result;
  } catch (error) {
    if (error instanceof RealtimeUnavailableError) {
      throw error;
    }
    console.error("[realtime] redis operation failed", error);
    throw new RealtimeUnavailableError();
  } finally {
    controller.abort();
  }
};

/** Best-effort publish to `user:{userId}:events`; a missed live update is not an error. */
export const publishToUser = async (userId: string, event: RealtimeEvent): Promise<void> => {
  try {
    await withRedisTimeout(
      (async () => await publishUserEvent(await getReadyRedis(), userId, event))(),
    );
  } catch (error) {
    console.warn(`[realtime] could not publish ${event.type} to user ${userId}`, error);
  }
};

const getSubscriberState = (): SubscriberState => {
  if (!isRealtimeConfigured()) {
    throw new RealtimeUnavailableError("Live updates are not configured (REDIS_URL is not set).");
  }
  if (!globalForRealtime.repopulseSubscriberState) {
    const redis = createRedisConnection({
      connectionName: "repopulse-web-sse",
      connectTimeout: 5000,
    });
    const channels = new Map<string, Set<UserEventListener>>();
    const pendingSubscribes = new Map<string, Promise<unknown>>();

    redis.on("error", (err: Error) => {
      console.error(`[sse] redis subscriber error: ${err.message}`);
    });
    redis.on("message", (channel: string, raw: string) => {
      const listeners = channels.get(channel);
      if (!listeners) {
        return;
      }
      for (const listener of listeners) {
        try {
          listener(raw);
        } catch (error) {
          console.error("[sse] user event listener threw", error);
        }
      }
    });
    const resubscribeActiveChannels = async (): Promise<void> => {
      try {
        await redis.subscribe(...channels.keys());
      } catch (error) {
        console.error("[sse] could not re-subscribe active channels after reconnect", error);
      }
    };
    redis.on("ready", () => {
      if (channels.size === 0) {
        return;
      }
      void resubscribeActiveChannels();
    });

    globalForRealtime.repopulseSubscriberState = { redis, channels, pendingSubscribes };
  }
  return globalForRealtime.repopulseSubscriberState;
};

/**
 * Subscribes a listener to `user:{userId}:events` over a single process-wide multiplexed Redis
 * subscriber connection. Reference-counts channels (`0 -> 1` subscribes, `1 -> 0` unsubscribes)
 * and returns an idempotent async `unsubscribe` callback.
 */
export const subscribeUserEvents = async (
  userId: string,
  listener: UserEventListener,
): Promise<() => Promise<void>> => {
  const state = getSubscriberState();
  const channel = userEventsChannel(userId);
  let listeners = state.channels.get(channel);
  if (!listeners) {
    listeners = new Set();
    state.channels.set(channel, listeners);
  }
  const wasEmpty = listeners.size === 0;
  listeners.add(listener);

  if (wasEmpty) {
    const pending = state.redis.subscribe(channel);
    state.pendingSubscribes.set(channel, pending);
    try {
      await pending;
    } catch (error) {
      listeners.delete(listener);
      if (listeners.size === 0) {
        state.channels.delete(channel);
      }
      throw error;
    } finally {
      if (state.pendingSubscribes.get(channel) === pending) {
        state.pendingSubscribes.delete(channel);
      }
    }
  } else {
    const pending = state.pendingSubscribes.get(channel);
    if (pending) {
      try {
        await pending;
      } catch (error) {
        listeners.delete(listener);
        if (listeners.size === 0) {
          state.channels.delete(channel);
        }
        throw error;
      }
    }
  }

  let removed = false;
  return async () => {
    if (removed) {
      return;
    }
    removed = true;
    const current = state.channels.get(channel);
    if (!current) {
      return;
    }
    current.delete(listener);
    if (current.size > 0) {
      return;
    }
    state.channels.delete(channel);
    try {
      await state.redis.unsubscribe(channel);
    } catch (error) {
      console.warn(`[sse] could not unsubscribe ${channel}`, error);
    }
  };
};
