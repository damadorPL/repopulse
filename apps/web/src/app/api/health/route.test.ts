import { beforeEach, describe, expect, it, vi } from "vitest";

const prisma = {
  $queryRaw: vi.fn(),
};

vi.mock("@repopulse/db", () => ({ prisma }));
vi.mock("next/server", () => ({ connection: vi.fn().mockResolvedValue(undefined) }));

const { GET } = await import("./route");

describe("GET /api/health", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("returns 200 ok when the database query succeeds", async () => {
    prisma.$queryRaw.mockResolvedValueOnce([{ "?column?": 1 }]);
    const response = await GET();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({
      status: "ok",
      timestamp: expect.any(String),
    });
  });

  it("returns 503 when the database query fails", async () => {
    prisma.$queryRaw.mockRejectedValueOnce(new Error("Connection refused"));
    const response = await GET();
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toStrictEqual({
      status: "error",
      message: "database unavailable",
      timestamp: expect.any(String),
    });
  });

  it("returns 503 when the database query times out after 3000ms", async () => {
    vi.useFakeTimers();
    try {
      const { promise: pendingQuery } = Promise.withResolvers<unknown>();
      prisma.$queryRaw.mockReturnValueOnce(pendingQuery);
      const responsePromise = GET();
      await vi.advanceTimersByTimeAsync(3000);
      const response = await responsePromise;
      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toStrictEqual({
        status: "error",
        message: "database unavailable",
        timestamp: expect.any(String),
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
