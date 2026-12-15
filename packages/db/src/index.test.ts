import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => {
  const prismaInstance = { $connect: vi.fn(), $disconnect: vi.fn() };
  const createPrismaPgMock = function createPrismaPgMock(poolConfig: unknown, options: unknown) {
    return { poolConfig, options };
  };
  const createPrismaClientMock = function createPrismaClientMock(clientOptions: unknown) {
    return { ...prismaInstance, clientOptions };
  };
  const PrismaPgMock = vi.fn(createPrismaPgMock);
  const PrismaClientMock = vi.fn(createPrismaClientMock);
  return { PrismaPgMock, PrismaClientMock };
});

vi.mock("@prisma/adapter-pg", () => ({
  PrismaPg: hoisted.PrismaPgMock,
}));

vi.mock("./generated/prisma/client.js", () => ({
  PrismaClient: hoisted.PrismaClientMock,
}));

describe("db client configuration", () => {
  const globalForPrisma = globalThis as unknown as { prisma?: unknown };
  const originalDatabaseUrl = process.env.DATABASE_URL;
  const originalPoolMax = process.env.DATABASE_POOL_MAX;
  const originalAppName = process.env.DATABASE_APP_NAME;
  const originalPgAppName = process.env.PGAPPNAME;
  const originalNodeEnv = process.env.NODE_ENV;
  const originalPrisma = globalForPrisma.prisma;

  beforeEach(() => {
    vi.resetModules();
    hoisted.PrismaPgMock.mockClear();
    hoisted.PrismaClientMock.mockClear();
    delete globalForPrisma.prisma;
    delete process.env.DATABASE_POOL_MAX;
    delete process.env.DATABASE_APP_NAME;
    delete process.env.PGAPPNAME;
    process.env.DATABASE_URL = "postgresql://user:pass@localhost:5432/repopulse";
  });

  afterEach(() => {
    if (originalDatabaseUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = originalDatabaseUrl;
    }
    if (originalPoolMax === undefined) {
      delete process.env.DATABASE_POOL_MAX;
    } else {
      process.env.DATABASE_POOL_MAX = originalPoolMax;
    }
    if (originalAppName === undefined) {
      delete process.env.DATABASE_APP_NAME;
    } else {
      process.env.DATABASE_APP_NAME = originalAppName;
    }
    if (originalPgAppName === undefined) {
      delete process.env.PGAPPNAME;
    } else {
      process.env.PGAPPNAME = originalPgAppName;
    }
    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      (process.env as Record<string, string | undefined>).NODE_ENV = originalNodeEnv;
    }
    if (originalPrisma === undefined) {
      delete globalForPrisma.prisma;
    } else {
      globalForPrisma.prisma = originalPrisma;
    }
    vi.restoreAllMocks();
  });

  it("configures PrismaPg pool defaults and caches prisma on globalThis", async () => {
    const mod = await import("./index.js");

    expect(hoisted.PrismaPgMock).toHaveBeenCalledOnce();
    const [poolConfig, pgOptions] = hoisted.PrismaPgMock.mock.calls[0] as [
      {
        connectionString?: string;
        max?: number;
        idleTimeoutMillis?: number;
        connectionTimeoutMillis?: number;
        query_timeout?: number;
        application_name?: string;
      },
      {
        statementNameGenerator?: unknown;
      },
    ];
    expect(poolConfig).toStrictEqual({
      connectionString: "postgresql://user:pass@localhost:5432/repopulse",
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      query_timeout: 35_000,
      application_name: "repopulse",
    });
    expect(pgOptions.statementNameGenerator).toBeUndefined();
    expect(globalForPrisma.prisma).toBe(mod.prisma);
  });

  it("wires PrismaPg error hooks and Prisma global omit for encrypted columns", async () => {
    await import("./index.js");

    const [, pgOptions] = hoisted.PrismaPgMock.mock.calls[0] as [
      unknown,
      {
        onPoolError?: (err: Error) => void;
        onConnectionError?: (err: Error) => void;
      },
    ];
    expect(pgOptions.onPoolError).toBeTypeOf("function");
    expect(pgOptions.onConnectionError).toBeTypeOf("function");

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const poolErr = Object.assign(new Error("pool boom"), {
      code: "57P01",
      client: { secretKey: 123 },
    });
    const connErr = new Error("conn boom");
    pgOptions.onPoolError?.(poolErr);
    pgOptions.onConnectionError?.(connErr);
    expect(errorSpy.mock.calls).toStrictEqual([
      ["[db] idle pool client error: pool boom (code 57P01)"],
      ["[db] connection error: conn boom"],
    ]);

    expect(hoisted.PrismaClientMock).toHaveBeenCalledOnce();
    const [clientOptions] = hoisted.PrismaClientMock.mock.calls[0] as [
      { omit?: Record<string, Record<string, boolean>> },
    ];
    expect(clientOptions.omit).toStrictEqual({
      user: {
        githubAccessTokenEncrypted: true,
      },
      instanceSettings: {
        smtpPasswordEncrypted: true,
      },
      gitHubApp: {
        privateKeyEncrypted: true,
        webhookSecretEncrypted: true,
      },
    });
  });

  it("respects valid DATABASE_POOL_MAX, DATABASE_APP_NAME, and PGAPPNAME fallback", async () => {
    process.env.DATABASE_POOL_MAX = "25";
    process.env.DATABASE_APP_NAME = "repopulse-worker";
    process.env.PGAPPNAME = "ignored-fallback";

    await import("./index.js");

    const [poolConfig] = hoisted.PrismaPgMock.mock.calls[0] as [
      { max?: number; application_name?: string },
      unknown,
    ];
    expect(poolConfig.max).toBe(25);
    expect(poolConfig.application_name).toBe("repopulse-worker");

    vi.resetModules();
    hoisted.PrismaPgMock.mockClear();
    delete globalForPrisma.prisma;
    delete process.env.DATABASE_APP_NAME;
    process.env.PGAPPNAME = "repopulse-deps";

    await import("./index.js");
    const [fallbackConfig] = hoisted.PrismaPgMock.mock.calls[0] as [
      { application_name?: string },
      unknown,
    ];
    expect(fallbackConfig.application_name).toBe("repopulse-deps");
  });

  it("falls back to max=10 for invalid DATABASE_POOL_MAX values", async () => {
    const { parsePoolMax } = await import("./index.js");
    const cases: [string | undefined, number][] = [
      [undefined, 10],
      ["", 10],
      ["0", 10],
      ["101", 10],
      ["-5", 10],
      ["12.5", 10],
      ["abc", 10],
      ["1", 1],
      ["100", 100],
      [" 16 ", 16],
    ];
    expect(cases.map(([input]) => parsePoolMax(input))).toStrictEqual(
      cases.map(([, expected]) => expected),
    );
  });

  it("caches prisma unconditionally on globalThis even in production", async () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";
    const mod1 = await import("./index.js");
    expect(globalForPrisma.prisma).toBe(mod1.prisma);

    vi.resetModules();
    hoisted.PrismaClientMock.mockClear();
    const mod2 = await import("./index.js");
    expect(mod2.prisma).toBe(mod1.prisma);
    expect(hoisted.PrismaClientMock).not.toHaveBeenCalled();
  });
});
