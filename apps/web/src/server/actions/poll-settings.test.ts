import { beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_POLL_INTERVAL_CRON, JOB_NAMES, SCHEDULER_ID } from "@repopulse/queue";

import type * as PollSettingsModule from "@/server/poll-settings";

const makeErrorClass = (name: string) =>
  class extends Error {
    override name = name;
  };

const UnauthorizedError = makeErrorClass("UnauthorizedError");
const ForbiddenError = makeErrorClass("ForbiddenError");

const currentUser = { id: "admin1", isSuperAdmin: true };

const prisma = {
  instanceSettings: { upsert: vi.fn() },
};

const upsertJobScheduler = vi.fn();
const getPollSettingsView = vi.fn();
const isRealtimeConfigured = vi.fn();
const revalidatePath = vi.fn();

vi.mock("@/lib/auth", () => ({
  UnauthorizedError,
  ForbiddenError,
  getCurrentUserOrThrow: vi.fn(async () => currentUser),
}));
vi.mock("next/cache", () => ({ revalidatePath }));
vi.mock("next/server", () => ({
  after: vi.fn((fn: () => void) => {
    fn();
  }),
}));
vi.mock("@repopulse/db", () => ({ prisma, INSTANCE_SETTINGS_ID: 1 }));
vi.mock("@/server/poll-settings", async (importOriginal) => ({
  ...(await importOriginal<typeof PollSettingsModule>()),
  getPollSettingsView,
}));
vi.mock("@/server/realtime", () => ({
  isRealtimeConfigured,
  getSchedulerQueue: () => ({ upsertJobScheduler }),
  withRedisTimeout: async <T>(p: Promise<T>) => await p,
}));

const { getCurrentUserOrThrow } = await import("@/lib/auth");
const { savePollSettingsAction } = await import("./poll-settings");

describe("savePollSettingsAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentUser.isSuperAdmin = true;
    vi.mocked(getCurrentUserOrThrow).mockResolvedValue(currentUser as never);
    isRealtimeConfigured.mockReturnValue(true);
    upsertJobScheduler.mockResolvedValue(undefined);
    getPollSettingsView.mockResolvedValue({
      intervalMinutes: 15,
      overrideMinutes: 15,
      source: "admin",
      fallbackCron: DEFAULT_POLL_INTERVAL_CRON,
      fallbackMinutes: 30,
      fallbackSource: "default",
      fallbackCronInferred: true,
      min: 5,
      max: 1440,
    });
  });

  it("returns FORBIDDEN for non-admins and UNAUTHORIZED when signed out", async () => {
    currentUser.isSuperAdmin = false;
    await expect(savePollSettingsAction({ pollIntervalMinutes: 15 })).resolves.toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN" },
    });

    vi.mocked(getCurrentUserOrThrow).mockRejectedValue(new UnauthorizedError("Not signed in"));
    await expect(savePollSettingsAction({ pollIntervalMinutes: 15 })).resolves.toMatchObject({
      ok: false,
      error: { code: "UNAUTHORIZED" },
    });
  });

  it("validates integer bounds (5..1440) and rejects unknown fields", async () => {
    await expect(savePollSettingsAction({ pollIntervalMinutes: 4 })).resolves.toMatchObject({
      ok: false,
      error: { code: "INVALID_INPUT" },
    });
    await expect(savePollSettingsAction({ pollIntervalMinutes: 1441 })).resolves.toMatchObject({
      ok: false,
      error: { code: "INVALID_INPUT" },
    });
    await expect(savePollSettingsAction({ pollIntervalMinutes: 15.5 })).resolves.toMatchObject({
      ok: false,
      error: { code: "INVALID_INPUT" },
    });
    expect(prisma.instanceSettings.upsert).not.toHaveBeenCalled();
  });

  it("persists override and updates BullMQ scheduler with everyMs", async () => {
    const result = await savePollSettingsAction({ pollIntervalMinutes: 15 });
    expect(result.ok).toBeTruthy();
    expect(prisma.instanceSettings.upsert).toHaveBeenCalledWith({
      where: { id: 1 },
      create: { id: 1, pollIntervalMinutes: 15 },
      update: { pollIntervalMinutes: 15 },
    });
    expect(upsertJobScheduler).toHaveBeenCalledWith(
      SCHEDULER_ID,
      { every: 15 * 60_000 },
      { name: JOB_NAMES.scan, data: {} },
    );
    expect(revalidatePath).toHaveBeenCalledWith("/admin/history");
    expect(revalidatePath).toHaveBeenCalledWith("/admin");
  });

  it("resets to env/default cron when null is saved", async () => {
    vi.stubEnv("POLL_INTERVAL_CRON", "*/20 * * * *");
    const result = await savePollSettingsAction({ pollIntervalMinutes: null });
    expect(result.ok).toBeTruthy();
    expect(prisma.instanceSettings.upsert).toHaveBeenCalledWith({
      where: { id: 1 },
      create: { id: 1, pollIntervalMinutes: null },
      update: { pollIntervalMinutes: null },
    });
    expect(upsertJobScheduler).toHaveBeenCalledWith(
      SCHEDULER_ID,
      { pattern: "*/20 * * * *" },
      { name: JOB_NAMES.scan, data: {} },
    );
  });

  it("still succeeds when Redis update fails or realtime is unconfigured", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    upsertJobScheduler.mockRejectedValueOnce(new Error("Redis unavailable"));
    await expect(savePollSettingsAction({ pollIntervalMinutes: 60 })).resolves.toMatchObject({
      ok: true,
    });

    isRealtimeConfigured.mockReturnValue(false);
    await expect(savePollSettingsAction({ pollIntervalMinutes: 60 })).resolves.toMatchObject({
      ok: true,
    });
    expect(upsertJobScheduler).toHaveBeenCalledOnce();
  });
});
