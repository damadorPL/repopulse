import { describe, expect, it, vi } from "vitest";

const { prisma } = vi.hoisted(() => ({
  prisma: {
    instanceSettings: { findUnique: vi.fn() },
  },
}));

vi.mock("@repopulse/db", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  prisma,
}));

const { buildPollSettingsView } = await import("./poll-settings");

describe("buildPollSettingsView", () => {
  it("reports built-in default when neither env nor admin override is set", () => {
    expect(buildPollSettingsView({}, null)).toStrictEqual({
      intervalMinutes: 30,
      overrideMinutes: null,
      source: "default",
      fallbackCron: "*/30 * * * *",
      fallbackMinutes: 30,
      fallbackSource: "default",
      fallbackCronInferred: true,
      min: 5,
      max: 1440,
    });
  });

  it("reports env cron and inferred interval", () => {
    expect(buildPollSettingsView({ POLL_INTERVAL_CRON: "*/15 * * * *" }, null)).toStrictEqual({
      intervalMinutes: 15,
      overrideMinutes: null,
      source: "env",
      fallbackCron: "*/15 * * * *",
      fallbackMinutes: 15,
      fallbackSource: "env",
      fallbackCronInferred: true,
      min: 5,
      max: 1440,
    });
  });

  it("handles complex env cron expressions gracefully", () => {
    expect(buildPollSettingsView({ POLL_INTERVAL_CRON: "0 9 * * 1-5" }, null)).toStrictEqual({
      intervalMinutes: 30,
      overrideMinutes: null,
      source: "env",
      fallbackCron: "0 9 * * 1-5",
      fallbackMinutes: 30,
      fallbackSource: "env",
      fallbackCronInferred: false,
      min: 5,
      max: 1440,
    });
  });

  it("applies admin override while preserving env fallback details", () => {
    expect(buildPollSettingsView({ POLL_INTERVAL_CRON: "*/15 * * * *" }, 60)).toStrictEqual({
      intervalMinutes: 60,
      overrideMinutes: 60,
      source: "admin",
      fallbackCron: "*/15 * * * *",
      fallbackMinutes: 15,
      fallbackSource: "env",
      fallbackCronInferred: true,
      min: 5,
      max: 1440,
    });
  });
});
