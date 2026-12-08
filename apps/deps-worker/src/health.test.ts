import { once } from "node:events";
import net from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import { prisma } from "@repopulse/db";
import { pingRedis } from "@repopulse/queue";

import { resolveHealthPort, startHealthServer } from "./health.js";
import type { HealthServer } from "./health.js";

describe(resolveHealthPort, () => {
  it("defaults to 3002 and validates DEPS_HEALTH_PORT", () => {
    vi.stubEnv("DEPS_HEALTH_PORT", undefined);
    expect(resolveHealthPort()).toBe(3002);
    vi.stubEnv("DEPS_HEALTH_PORT", "4050");
    expect(resolveHealthPort()).toBe(4050);
    for (const bad of ["-1", "65536", "abc"]) {
      vi.stubEnv("DEPS_HEALTH_PORT", bad);
      expect(() => resolveHealthPort()).toThrow(/Invalid DEPS_HEALTH_PORT/u);
    }
  });
});

const startMockRedisServer = async (options?: { authOk?: boolean; pingReply?: string }) => {
  const received: string[] = [];
  const state = {
    authOk: options?.authOk ?? true,
    pingReply: options?.pingReply ?? "+PONG\r\n",
  };
  const tcp = net.createServer((socket) => {
    socket.on("data", (data) => {
      const str = data.toString("utf-8");
      received.push(str);
      if (str.includes("AUTH")) {
        if (!state.authOk) {
          socket.write("-ERR invalid password\r\n-NOAUTH Authentication required.\r\n");
          return;
        }
        socket.write(`+OK\r\n${state.pingReply}`);
      } else {
        socket.write(state.pingReply);
      }
    });
  });
  tcp.listen(0, "127.0.0.1");
  await once(tcp, "listening");
  const { port } = tcp.address() as net.AddressInfo;
  const close = async () => {
    tcp.close();
    await once(tcp, "close");
  };
  return { port, received, state, close };
};

describe(pingRedis, () => {
  it("rejects invalid URLs and unsupported protocols", async () => {
    await expect(pingRedis("not-a-url")).rejects.toThrow(/not a valid URL/u);
    await expect(pingRedis("http://localhost:6379")).rejects.toThrow(
      /unsupported REDIS_URL protocol/u,
    );
  });

  it("sends AUTH (when password is set) and PING over a raw TCP socket", async () => {
    const server = await startMockRedisServer();
    try {
      await expect(pingRedis(`redis://127.0.0.1:${server.port}`)).resolves.toBeUndefined();
      expect(server.received[0]).toContain("*1\r\n$4\r\nPING\r\n");

      await expect(
        pingRedis(`redis://default:s3cr3t@127.0.0.1:${server.port}`),
      ).resolves.toBeUndefined();
      expect(server.received[1]).toContain("AUTH");
      expect(server.received[1]).toContain("s3cr3t");
    } finally {
      await server.close();
    }
  });

  it("rejects when redis AUTH fails or PING returns an unexpected reply", async () => {
    const server = await startMockRedisServer({ authOk: false });
    try {
      await expect(pingRedis(`redis://:badpass@127.0.0.1:${server.port}`)).rejects.toThrow(
        /redis AUTH failed/u,
      );

      server.state.authOk = true;
      server.state.pingReply = "-LOADING\r\n";
      await expect(pingRedis(`redis://127.0.0.1:${server.port}`)).rejects.toThrow(
        /unexpected redis PING reply/u,
      );
    } finally {
      await server.close();
    }
  });
});

describe(startHealthServer, () => {
  let activeServer: HealthServer | null = null;

  afterEach(async () => {
    await activeServer?.close();
    activeServer = null;
  });

  it("serves 200 on GET /health when healthy, 503 when database fails, and 404 on other routes", async () => {
    const errSpy = vi.spyOn(console, "error").mockReturnValue(undefined);
    vi.stubEnv("REDIS_URL", undefined);
    const querySpy = vi.spyOn(prisma, "$queryRaw").mockResolvedValue([1] as never);

    activeServer = await startHealthServer(0);
    const base = `http://127.0.0.1:${activeServer.port}`;

    const okRes = await fetch(`${base}/health`);
    expect(okRes.status).toBe(200);
    await expect(okRes.json()).resolves.toMatchObject({
      status: "ok",
      checks: { database: "ok", redis: "skipped" },
    });

    const notFound = await fetch(`${base}/other`);
    expect(notFound.status).toBe(404);

    querySpy.mockRejectedValueOnce(new Error("db connection refused"));
    const failRes = await fetch(`${base}/health`);
    expect(failRes.status).toBe(503);
    await expect(failRes.json()).resolves.toMatchObject({
      status: "error",
      checks: { database: "error", redis: "skipped" },
    });
    errSpy.mockRestore();
  });
});
