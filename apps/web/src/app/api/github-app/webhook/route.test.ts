import type { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { RealtimeUnavailableError } from "@/server/realtime";

class GitHubAppKeyUnreadableError extends Error {
  constructor(message?: string) {
    super(message);
    this.name = "GitHubAppKeyUnreadableError";
  }
}

const handleGitHubAppWebhook = vi.fn();

vi.mock("@repopulse/db", () => ({
  prisma: {},
  GitHubAppKeyUnreadableError,
  loadGitHubAppWebhookSettings: vi.fn(),
}));
vi.mock("@/server/deps-webhook-queue", () => ({
  enqueueWebhookScan: vi.fn(),
  claimWebhookDelivery: vi.fn(),
  releaseWebhookDelivery: vi.fn(),
}));
vi.mock("@/server/github-app-webhook", () => ({ handleGitHubAppWebhook }));
vi.mock("@/server/realtime", async (importOriginal) => {
  const actual = await importOriginal<{
    RealtimeUnavailableError: typeof RealtimeUnavailableError;
  }>();
  return { RealtimeUnavailableError: actual.RealtimeUnavailableError };
});

const { POST } = await import("./route");

const makeRequest = (): NextRequest =>
  ({
    headers: new Headers(),
    body: null,
  }) as unknown as NextRequest;

describe("POST /api/github-app/webhook", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("returns the status and body from handleGitHubAppWebhook", async () => {
    handleGitHubAppWebhook.mockResolvedValueOnce({ status: 204 });
    const res204 = await POST(makeRequest());
    expect(res204.status).toBe(204);

    handleGitHubAppWebhook.mockResolvedValueOnce({ status: 202, body: { queued: 1 } });
    const res202 = await POST(makeRequest());
    expect(res202.status).toBe(202);
    await expect(res202.json()).resolves.toStrictEqual({ queued: 1 });
  });

  it("maps GitHubAppKeyUnreadableError to a 503 response", async () => {
    handleGitHubAppWebhook.mockRejectedValueOnce(new GitHubAppKeyUnreadableError("bad key"));
    const keyRes = await POST(makeRequest());
    expect(keyRes.status).toBe(503);
    await expect(keyRes.json()).resolves.toStrictEqual({ error: "webhook secret unreadable" });
  });

  it("maps RealtimeUnavailableError to a 503 response", async () => {
    handleGitHubAppWebhook.mockRejectedValueOnce(new RealtimeUnavailableError("redis down"));
    const queueRes = await POST(makeRequest());
    expect(queueRes.status).toBe(503);
    await expect(queueRes.json()).resolves.toStrictEqual({ error: "queue unavailable" });
  });

  it("maps unexpected errors to a 503 response", async () => {
    handleGitHubAppWebhook.mockRejectedValueOnce(new Error("db timeout"));
    const genericRes = await POST(makeRequest());
    expect(genericRes.status).toBe(503);
    await expect(genericRes.json()).resolves.toStrictEqual({ error: "temporarily unavailable" });
  });
});
