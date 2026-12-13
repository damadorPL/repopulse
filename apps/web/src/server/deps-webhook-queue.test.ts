import { createHash } from "node:crypto";

import { beforeEach, describe, expect, it, vi } from "vitest";

const makeErrorClass = (name: string) =>
  class extends Error {
    override name = name;
  };

const RealtimeUnavailableError = makeErrorClass("RealtimeUnavailableError");
const isRealtimeConfigured = vi.fn(() => true);
const redis = { set: vi.fn(), del: vi.fn() };
const getReadyRedis = vi.fn(async () => redis);

vi.mock("@repopulse/queue", () => ({
  createDepsScanQueue: vi.fn(),
  deduplicatedJobOptions: vi.fn(),
  DEPS_JOB_NAMES: { scan: "scan" },
  DEPS_SCAN_PRIORITY: { webhook: 1 },
  depsScanJobId: vi.fn((id: string) => `deps-scan-${id}`),
}));
vi.mock("@/server/realtime", () => ({
  RealtimeUnavailableError,
  getRedis: vi.fn(() => redis),
  getReadyRedis,
  isRealtimeConfigured,
  withRedisTimeout: async <T>(op: Promise<T>) => await op,
}));

const { claimWebhookDelivery, releaseWebhookDelivery } = await import("./deps-webhook-queue");

describe("deps-webhook-queue delivery deduplication", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isRealtimeConfigured.mockReturnValue(true);
  });

  it("claims a delivery key with 24h TTL and NX semantics, returning false when already claimed", async () => {
    const digest = createHash("sha256").update("deliv-42").digest("hex");
    redis.set.mockResolvedValueOnce("OK").mockResolvedValueOnce(null);

    await expect(claimWebhookDelivery("deliv-42", "proj-1")).resolves.toBe(true);
    await expect(claimWebhookDelivery("deliv-42", "proj-1")).resolves.toBe(false);

    expect(redis.set).toHaveBeenCalledWith(
      `webhook:gh:delivery:${digest}:proj-1`,
      "1",
      "EX",
      86_400,
      "NX",
    );
  });

  it("releases a delivery claim when enqueue fails", async () => {
    const digest = createHash("sha256").update("deliv-42").digest("hex");
    redis.del.mockResolvedValueOnce(1);

    await releaseWebhookDelivery("deliv-42", "proj-1");
    expect(redis.del).toHaveBeenCalledWith(`webhook:gh:delivery:${digest}:proj-1`);
  });
});
