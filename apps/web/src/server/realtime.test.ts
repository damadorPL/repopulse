import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as QueueModule from "@repopulse/queue";

class FakeRedis {
  readonly options: Record<string, unknown>;
  status = "ready";
  private readonly handlers = new Map<string, ((...args: never[]) => void)[]>();
  subscribe = vi.fn(async (..._channels: string[]) => 1);
  unsubscribe = vi.fn(async (..._channels: string[]) => 0);
  publish = vi.fn(async () => 1);
  connect = vi.fn(async () => {});
  constructor(options: Record<string, unknown>) {
    this.options = options;
  }
  on(event: string, listener: (...args: never[]) => void): this {
    const existing = this.handlers.get(event) ?? [];
    existing.push(listener);
    this.handlers.set(event, existing);
    return this;
  }
  once(event: string, listener: (...args: never[]) => void): this {
    const wrapped = ((...args: never[]) => {
      this.removeListener(event, wrapped);
      listener(...args);
    }) as (...args: never[]) => void;
    return this.on(event, wrapped);
  }
  removeListener(event: string, listener: (...args: never[]) => void): this {
    const existing = this.handlers.get(event);
    if (!existing) {
      return this;
    }
    this.handlers.set(
      event,
      existing.filter((fn) => fn !== listener),
    );
    return this;
  }
  emit(event: string, ...args: unknown[]): boolean {
    const listeners = this.handlers.get(event) ?? [];
    for (const listener of listeners) {
      (listener as (...params: unknown[]) => void)(...args);
    }
    return listeners.length > 0;
  }
}

const createdConnections: FakeRedis[] = [];
const createRedisConnection = vi.fn((options: Record<string, unknown>) => {
  const conn = new FakeRedis(options);
  createdConnections.push(conn);
  return conn;
});

vi.mock("@repopulse/queue", async (importOriginal) => {
  const actual = await importOriginal<typeof QueueModule>();
  return {
    ...actual,
    createRedisConnection,
  };
});

const realtime = await import("./realtime");

const originalRedisUrl = process.env.REDIS_URL;

const resetGlobalRealtime = () => {
  const g = globalThis as Record<string, unknown>;
  delete g.repopulseRedis;
  delete g.repopulseRepoPollQueue;
  delete g.repopulseReleaseBackfillQueue;
  delete g.repopulseSchedulerQueue;
  delete g.repopulseSubscriberState;
};

describe("realtime", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    createdConnections.length = 0;
    resetGlobalRealtime();
    process.env.REDIS_URL = "redis://127.0.0.1:6379";
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    resetGlobalRealtime();
    if (originalRedisUrl === undefined) {
      delete process.env.REDIS_URL;
    } else {
      process.env.REDIS_URL = originalRedisUrl;
    }
  });

  describe("getRedis", () => {
    it("configures fail-fast options including maxRetriesPerRequest: 1 and enableOfflineQueue: false", () => {
      const conn = realtime.getRedis();
      expect(conn).toBe(createdConnections[0]);
      expect(createRedisConnection).toHaveBeenCalledWith({
        connectionName: "repopulse-web",
        maxRetriesPerRequest: 1,
        enableOfflineQueue: false,
        connectTimeout: 5000,
      });
    });
  });

  describe("getReadyRedis", () => {
    it("waits for an initial connecting client to emit ready", async () => {
      createRedisConnection.mockImplementationOnce((options: Record<string, unknown>) => {
        const conn = new FakeRedis(options);
        conn.status = "connecting";
        createdConnections.push(conn);
        return conn;
      });

      const pending = realtime.getReadyRedis();
      const [conn] = createdConnections;
      expect(conn?.status).toBe("connecting");
      if (conn) {
        conn.status = "ready";
        conn.emit("ready");
      }

      await expect(pending).resolves.toBe(conn);
    });

    it("rejects with RealtimeUnavailableError when the initial connect fails", async () => {
      createRedisConnection.mockImplementationOnce((options: Record<string, unknown>) => {
        const conn = new FakeRedis(options);
        conn.status = "connecting";
        createdConnections.push(conn);
        return conn;
      });

      const pending = realtime.getReadyRedis();
      const [conn] = createdConnections;
      conn?.emit("error", new Error("ECONNREFUSED"));

      await expect(pending).rejects.toBeInstanceOf(realtime.RealtimeUnavailableError);
    });

    it("fails fast when the client is reconnecting or closed", async () => {
      createRedisConnection.mockImplementationOnce((options: Record<string, unknown>) => {
        const conn = new FakeRedis(options);
        conn.status = "reconnecting";
        createdConnections.push(conn);
        return conn;
      });

      await expect(realtime.getReadyRedis()).rejects.toBeInstanceOf(
        realtime.RealtimeUnavailableError,
      );
    });
  });

  describe("subscribeUserEvents", () => {
    it("multiplexes multiple tabs and users on one shared Redis connection", async () => {
      const l1 = vi.fn<(message: string) => void>();
      const l2 = vi.fn<(message: string) => void>();
      const lOther = vi.fn<(message: string) => void>();

      const unsub1 = await realtime.subscribeUserEvents("u1", l1);
      const unsub2 = await realtime.subscribeUserEvents("u1", l2);
      const unsubOther = await realtime.subscribeUserEvents("u2", lOther);

      // Only one subscriber connection created for all tabs & users.
      expect(createdConnections).toHaveLength(1);
      const [sub] = createdConnections;
      expect(sub?.subscribe.mock.calls).toStrictEqual([["user:u1:events"], ["user:u2:events"]]);

      sub?.emit("message", "user:u1:events", '{"type":"SYNC_STARTED"}');
      expect(l1).toHaveBeenCalledWith('{"type":"SYNC_STARTED"}');
      expect(l2).toHaveBeenCalledWith('{"type":"SYNC_STARTED"}');
      expect(lOther).not.toHaveBeenCalled();

      await unsub1();
      await unsub2();
      await unsubOther();
    });

    it("ref-counts channel subscriptions, is idempotent on unsubscribe, and re-subscribes on reconnect", async () => {
      const unsub1 = await realtime.subscribeUserEvents("u1", vi.fn<() => void>());
      const unsub2 = await realtime.subscribeUserEvents("u1", vi.fn<() => void>());
      const unsubOther = await realtime.subscribeUserEvents("u2", vi.fn<() => void>());
      const [sub] = createdConnections;

      // 2 -> 1 and duplicate unsub1() do not unsubscribe Redis channel.
      await unsub1();
      await unsub1();
      expect(sub?.unsubscribe).not.toHaveBeenCalled();

      // Reconnect re-subscribes active channels.
      sub?.subscribe.mockClear();
      sub?.emit("ready");
      expect(sub?.subscribe).toHaveBeenCalledExactlyOnceWith("user:u1:events", "user:u2:events");

      // 1 -> 0 unsubscribes each channel.
      await unsub2();
      expect(sub?.unsubscribe).toHaveBeenLastCalledWith("user:u1:events");

      await unsubOther();
      expect(sub?.unsubscribe).toHaveBeenLastCalledWith("user:u2:events");

      // Ready with 0 active channels does not call subscribe.
      sub?.subscribe.mockClear();
      sub?.emit("ready");
      expect(sub?.subscribe).not.toHaveBeenCalled();
    });

    it("cleans up the channel entry when initial subscribe fails", async () => {
      createRedisConnection.mockImplementationOnce((options: Record<string, unknown>) => {
        const conn = new FakeRedis(options);
        conn.subscribe.mockRejectedValueOnce(new Error("redis down"));
        createdConnections.push(conn);
        return conn;
      });

      await expect(realtime.subscribeUserEvents("u1", vi.fn<() => void>())).rejects.toThrow(
        "redis down",
      );

      // Channel entry was removed on failure, so a subsequent subscriber triggers 0 -> 1 subscribe again.
      const unsub = await realtime.subscribeUserEvents("u1", vi.fn<() => void>());
      expect(createdConnections[0]?.subscribe).toHaveBeenCalledTimes(2);
      await unsub();
      expect(createdConnections[0]?.unsubscribe).toHaveBeenCalledWith("user:u1:events");
    });
  });
});
