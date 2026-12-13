import { once } from "node:events";
import net from "node:net";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import { checkRedis, pingRedis, resolvePollSchedule } from "@repopulse/queue";

import { checkDatabase, getHealthReport, resolveHealthPort, startHealthServer } from "./health.js";
import { createLogger, errorMessage } from "./logger.js";
import {
  closeQueues,
  MAINTENANCE_CRON,
  MAINTENANCE_SCHEDULER_ID,
  pollIntervalCron,
  registerMaintenanceSchedule,
  registerSchedule,
  scheduleMatchesExisting,
  syncPollSchedule,
} from "./queues/index.js";
import type { Queues } from "./queues/index.js";

const { queryRaw } = vi.hoisted(() => ({
  queryRaw: vi.fn(async (..._args: unknown[]) => [{ "?column?": 1 }]),
}));

vi.mock("@repopulse/db", () => ({
  prisma: {
    $queryRaw: async (...args: unknown[]) => await queryRaw(...args),
  },
}));

describe(resolveHealthPort, () => {
  it("defaults to 3001 when HEALTH_PORT is unset or empty", () => {
    vi.stubEnv("HEALTH_PORT", undefined);
    expect(resolveHealthPort()).toBe(3001);
    vi.stubEnv("HEALTH_PORT", "");
    expect(resolveHealthPort()).toBe(3001);
  });

  it("accepts valid ports in [0, 65535]", () => {
    vi.stubEnv("HEALTH_PORT", "0");
    expect(resolveHealthPort()).toBe(0);
    vi.stubEnv("HEALTH_PORT", "65535");
    expect(resolveHealthPort()).toBe(65_535);
    vi.stubEnv("HEALTH_PORT", "8080");
    expect(resolveHealthPort()).toBe(8080);
  });

  it.each(["-1", "65536", "abc", "3001.5"])("throws on invalid HEALTH_PORT %s", (val) => {
    vi.stubEnv("HEALTH_PORT", val);
    expect(() => resolveHealthPort()).toThrow(/Invalid HEALTH_PORT/u);
  });
});

describe("checkDatabase, checkRedis, pingRedis, and getHealthReport", () => {
  afterEach(() => {
    queryRaw.mockReset();
    queryRaw.mockResolvedValue([{ "?column?": 1 }]);
  });

  it("checkDatabase returns ok when query succeeds and error when it rejects", async () => {
    await expect(checkDatabase()).resolves.toBe("ok");
    queryRaw.mockRejectedValueOnce(new Error("connection\nrefused"));
    await expect(checkDatabase()).resolves.toBe("error");
  });

  it("checkRedis returns skipped when REDIS_URL is unset and error on invalid URL", async () => {
    vi.stubEnv("REDIS_URL", undefined);
    await expect(checkRedis()).resolves.toBe("skipped");

    vi.stubEnv("REDIS_URL", "not-a-url");
    await expect(checkRedis()).resolves.toBe("error");
  });

  it("pingRedis validates URL protocol", async () => {
    await expect(pingRedis("not-a-url")).rejects.toThrow("REDIS_URL is not a valid URL");
    await expect(pingRedis("http://localhost:6379")).rejects.toThrow(
      'unsupported REDIS_URL protocol "http:"',
    );
  });

  it("pingRedis speaks RESP over TCP for PING and AUTH", async () => {
    const received: string[] = [];
    let responder: (data: string, socket: net.Socket) => void = (_data, socket) => {
      socket.write("+PONG\r\n");
    };

    const tcpServer = net.createServer((socket) => {
      socket.on("data", (chunk) => {
        const text = chunk.toString("utf-8");
        received.push(text);
        responder(text, socket);
      });
    });

    tcpServer.listen(0, "127.0.0.1");
    await once(tcpServer, "listening");
    const { port } = tcpServer.address() as net.AddressInfo;

    try {
      await expect(pingRedis(`redis://127.0.0.1:${port}`)).resolves.toBeUndefined();
      expect(received.at(-1)).toContain("PING");

      responder = (_data, socket) => {
        socket.write("+OK\r\n+PONG\r\n");
      };
      await expect(pingRedis(`redis://default:secret@127.0.0.1:${port}`)).resolves.toBeUndefined();
      expect(received.at(-1)).toContain("AUTH");
    } finally {
      const closed = once(tcpServer, "close");
      tcpServer.close();
      await closed;
    }
  });

  it("pingRedis rejects on failed AUTH or unexpected PING reply", async () => {
    let responder: (data: string, socket: net.Socket) => void = (_data, socket) => {
      socket.write("-ERR invalid password\r\n+PONG\r\n");
    };

    const tcpServer = net.createServer((socket) => {
      socket.on("data", (chunk) => {
        responder(chunk.toString("utf-8"), socket);
      });
    });

    tcpServer.listen(0, "127.0.0.1");
    await once(tcpServer, "listening");
    const { port } = tcpServer.address() as net.AddressInfo;

    try {
      await expect(pingRedis(`redis://:bad@127.0.0.1:${port}`)).rejects.toThrow(
        "redis AUTH failed",
      );

      responder = (_data, socket) => {
        socket.write("-LOADING\r\n");
      };
      await expect(pingRedis(`redis://127.0.0.1:${port}`)).rejects.toThrow(
        "unexpected redis PING reply",
      );
    } finally {
      const closed = once(tcpServer, "close");
      tcpServer.close();
      await closed;
    }
  });

  it("getHealthReport combines database and redis checks", async () => {
    vi.stubEnv("REDIS_URL", undefined);
    const healthy = await getHealthReport();
    expect(healthy).toMatchObject({ status: "ok", checks: { database: "ok", redis: "skipped" } });

    queryRaw.mockRejectedValueOnce(new Error("db down"));
    const unhealthy = await getHealthReport();
    expect(unhealthy).toMatchObject({
      status: "error",
      checks: { database: "error", redis: "skipped" },
    });
  });
});

describe(startHealthServer, () => {
  afterEach(() => {
    queryRaw.mockReset();
    queryRaw.mockResolvedValue([{ "?column?": 1 }]);
  });

  it("serves 200 on healthy GET /health and 503 when unhealthy", async () => {
    vi.stubEnv("REDIS_URL", undefined);
    const health = await startHealthServer(0);
    const baseUrl = `http://127.0.0.1:${health.port}`;

    try {
      const okRes = await fetch(`${baseUrl}/health?probe=1`);
      expect(okRes.status).toBe(200);
      await expect(okRes.json()).resolves.toMatchObject({
        status: "ok",
        checks: { database: "ok", redis: "skipped" },
      });

      queryRaw.mockRejectedValueOnce(new Error("db down"));
      const errRes = await fetch(`${baseUrl}/health`);
      expect(errRes.status).toBe(503);
      await expect(errRes.json()).resolves.toMatchObject({
        status: "error",
        checks: { database: "error", redis: "skipped" },
      });
    } finally {
      await health.close();
      // Calling close() a second time when already stopped resolves cleanly.
      await health.close();
    }
  });

  it("returns 404 on other routes or methods", async () => {
    vi.stubEnv("REDIS_URL", undefined);
    const health = await startHealthServer(0);
    const baseUrl = `http://127.0.0.1:${health.port}`;

    try {
      const notFoundRes = await fetch(`${baseUrl}/other`);
      expect(notFoundRes.status).toBe(404);
      await expect(notFoundRes.json()).resolves.toStrictEqual({ status: "not_found" });

      const postRes = await fetch(`${baseUrl}/health`, { method: "POST" });
      expect(postRes.status).toBe(404);
    } finally {
      await health.close();
    }
  });
});

describe("createLogger and errorMessage", () => {
  it("emits structured JSON logs with service context", () => {
    const stream = new PassThrough();
    const lines: string[] = [];
    stream.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf-8").split("\n")) {
        if (line.trim()) {
          lines.push(line);
        }
      }
    });

    const log = createLogger("test-scope", { level: "info", destination: stream });
    log.info("started");
    log.info({ queue: "repo-poll", jobId: "j1", repositoryId: "r1" }, "polling");
    log.warn("careful");
    log.error("failed without err");
    log.error("failed with string", "boom");
    log.error("failed with error", new Error("kaboom"));

    const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(parsed).toHaveLength(6);
    expect(parsed).toMatchObject([
      { service: "test-scope", msg: "started", level: 30, time: expect.any(String) },
      {
        service: "test-scope",
        queue: "repo-poll",
        jobId: "j1",
        repositoryId: "r1",
        msg: "polling",
      },
      { service: "test-scope", msg: "careful", level: 40 },
      { service: "test-scope", msg: "failed without err", level: 50 },
      { service: "test-scope", msg: "failed with string", err: "boom", level: 50 },
      { service: "test-scope", msg: "failed with error", err: { message: "kaboom" }, level: 50 },
    ]);
  });

  it("errorMessage formats error stacks or values", () => {
    const errNoStack = new Error("plain message");
    delete errNoStack.stack;
    expect(errorMessage(errNoStack)).toBe("plain message");
    expect(errorMessage(42)).toBe("42");
  });
});

describe("queues helpers", () => {
  it("pollIntervalCron returns trimmed env value or default cron", () => {
    vi.stubEnv("POLL_INTERVAL_CRON", undefined);
    expect(pollIntervalCron()).toBe("*/30 * * * *");

    vi.stubEnv("POLL_INTERVAL_CRON", "   ");
    expect(pollIntervalCron()).toBe("*/30 * * * *");

    vi.stubEnv("POLL_INTERVAL_CRON", " */15 * * * * ");
    expect(pollIntervalCron()).toBe("*/15 * * * *");
  });

  it("registerSchedule upserts the repeatable schedule and enqueues an immediate scan", async () => {
    const schedulerQueue = {
      upsertJobScheduler: vi.fn(async () => {}),
      add: vi.fn(async () => {}),
    };
    await registerSchedule(schedulerQueue as never, "*/10 * * * *");
    expect(schedulerQueue.upsertJobScheduler).toHaveBeenCalledWith(
      "repo-scheduler-cron",
      { pattern: "*/10 * * * *" },
      { name: "scan-due-repositories", data: {} },
    );
    expect(schedulerQueue.add).toHaveBeenCalledWith(
      "scan-due-repositories",
      {},
      { deduplication: { id: "repo-scheduler-cron-startup", keepLastIfActive: true } },
    );
  });

  it("registerSchedule and syncPollSchedule support PollSchedule every and cron variants without startup scan for every", async () => {
    const schedulerQueue = {
      upsertJobScheduler: vi.fn(async () => {}),
      add: vi.fn(async () => {}),
    };
    const everySchedule = resolvePollSchedule({}, 15);
    await registerSchedule(schedulerQueue as never, everySchedule);
    expect(schedulerQueue.upsertJobScheduler).toHaveBeenCalledWith(
      "repo-scheduler-cron",
      { every: 15 * 60_000 },
      { name: "scan-due-repositories", data: {} },
    );
    expect(schedulerQueue.add).not.toHaveBeenCalled();

    const cronSchedule = resolvePollSchedule({ POLL_INTERVAL_CRON: "*/20 * * * *" }, null);
    await registerSchedule(schedulerQueue as never, cronSchedule);
    expect(schedulerQueue.add).toHaveBeenCalledOnce();

    await syncPollSchedule(schedulerQueue as never, cronSchedule);
    expect(schedulerQueue.upsertJobScheduler).toHaveBeenLastCalledWith(
      "repo-scheduler-cron",
      { pattern: "*/20 * * * *" },
      { name: "scan-due-repositories", data: {} },
    );
  });

  it("scheduleMatchesExisting detects matching every and cron schedules", () => {
    const everySchedule = resolvePollSchedule({}, 15);
    const cronSchedule = resolvePollSchedule({ POLL_INTERVAL_CRON: "*/20 * * * *" }, null);

    expect(scheduleMatchesExisting(undefined, everySchedule)).toBe(false);
    expect(scheduleMatchesExisting({ every: 15 * 60_000 }, everySchedule)).toBe(true);
    expect(scheduleMatchesExisting({ every: 10 * 60_000 }, everySchedule)).toBe(false);
    expect(scheduleMatchesExisting({ pattern: "*/15 * * * *" }, everySchedule)).toBe(false);

    expect(scheduleMatchesExisting({ pattern: "*/20 * * * *" }, cronSchedule)).toBe(true);
    expect(scheduleMatchesExisting({ pattern: "*/30 * * * *" }, cronSchedule)).toBe(false);
    expect(scheduleMatchesExisting({ every: 20 * 60_000 }, cronSchedule)).toBe(false);
  });

  it("registerMaintenanceSchedule upserts the daily db-maintenance scheduler", async () => {
    const schedulerQueue = {
      upsertJobScheduler: vi.fn(async () => {}),
    };
    await registerMaintenanceSchedule(schedulerQueue as never);
    expect(schedulerQueue.upsertJobScheduler).toHaveBeenCalledWith(
      MAINTENANCE_SCHEDULER_ID,
      { pattern: MAINTENANCE_CRON },
      { name: MAINTENANCE_SCHEDULER_ID, data: {} },
    );
  });

  it("closeQueues closes all four queues", async () => {
    const q = () => ({ close: vi.fn(async () => {}) });
    const queues = {
      schedulerQueue: q(),
      repoPollQueue: q(),
      notificationQueue: q(),
      releaseBackfillQueue: q(),
    } as unknown as Queues;
    await closeQueues(queues);
    expect(queues.schedulerQueue.close).toHaveBeenCalledOnce();
    expect(queues.repoPollQueue.close).toHaveBeenCalledOnce();
    expect(queues.notificationQueue.close).toHaveBeenCalledOnce();
    expect(queues.releaseBackfillQueue.close).toHaveBeenCalledOnce();
  });
});
