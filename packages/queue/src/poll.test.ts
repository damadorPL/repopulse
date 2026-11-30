import { describe, expect, it } from "vitest";

import { DEFAULT_POLL_INTERVAL_CRON } from "./names.js";
import {
  clampPollIntervalMinutes,
  DEFAULT_POLL_INTERVAL_MINUTES,
  inferCronIntervalMinutes,
  POLL_INTERVAL_LIMITS,
  pollScheduleKey,
  pollScheduleRepeatOpts,
  readPollIntervalCron,
  repollAfterMsForInterval,
  resolvePollSchedule,
} from "./poll.js";

describe("readPollIntervalCron", () => {
  it("returns trimmed env cron or built-in default", () => {
    expect(readPollIntervalCron({})).toEqual({ pattern: DEFAULT_POLL_INTERVAL_CRON, fromEnv: false });
    expect(readPollIntervalCron({ POLL_INTERVAL_CRON: "   " })).toEqual({
      pattern: DEFAULT_POLL_INTERVAL_CRON,
      fromEnv: false,
    });
    expect(readPollIntervalCron({ POLL_INTERVAL_CRON: " */15 * * * * " })).toEqual({
      pattern: "*/15 * * * *",
      fromEnv: true,
    });
  });
});

describe("inferCronIntervalMinutes", () => {
  it("infers minutes from simple 5-field cron expressions", () => {
    expect(inferCronIntervalMinutes("*/30 * * * *")).toBe(30);
    expect(inferCronIntervalMinutes("*/5 * * * *")).toBe(5);
    expect(inferCronIntervalMinutes("15 * * * *")).toBe(60);
    expect(inferCronIntervalMinutes("0 */2 * * *")).toBe(120);
    expect(inferCronIntervalMinutes("30 4 * * *")).toBe(1_440);
  });

  it("returns null for complex or invalid cron expressions", () => {
    expect(inferCronIntervalMinutes("0 9 * * 1-5")).toBeNull();
    expect(inferCronIntervalMinutes("0,30 * * * *")).toBeNull();
    expect(inferCronIntervalMinutes("0 9 1 * *")).toBeNull();
    expect(inferCronIntervalMinutes("*/0 * * * *")).toBeNull();
    expect(inferCronIntervalMinutes("not a cron")).toBeNull();
  });
});

describe("resolvePollSchedule", () => {
  it("uses admin override clamped to limits when provided", () => {
    expect(resolvePollSchedule({ POLL_INTERVAL_CRON: "*/10 * * * *" }, 45)).toEqual({
      kind: "every",
      everyMs: 45 * 60_000,
      intervalMinutes: 45,
      source: "admin",
    });

    expect(clampPollIntervalMinutes(1)).toBe(POLL_INTERVAL_LIMITS.min);
    expect(clampPollIntervalMinutes(9_999)).toBe(POLL_INTERVAL_LIMITS.max);
    expect(resolvePollSchedule({}, 2.9)).toEqual({
      kind: "every",
      everyMs: POLL_INTERVAL_LIMITS.min * 60_000,
      intervalMinutes: POLL_INTERVAL_LIMITS.min,
      source: "admin",
    });
  });

  it("falls back to env cron and default cron", () => {
    expect(resolvePollSchedule({ POLL_INTERVAL_CRON: "*/15 * * * *" }, null)).toEqual({
      kind: "cron",
      pattern: "*/15 * * * *",
      intervalMinutes: 15,
      inferredFromCron: true,
      source: "env",
    });

    expect(resolvePollSchedule({ POLL_INTERVAL_CRON: "0 9 * * 1-5" }, null)).toEqual({
      kind: "cron",
      pattern: "0 9 * * 1-5",
      intervalMinutes: DEFAULT_POLL_INTERVAL_MINUTES,
      inferredFromCron: false,
      source: "env",
    });

    expect(resolvePollSchedule({}, null)).toEqual({
      kind: "cron",
      pattern: DEFAULT_POLL_INTERVAL_CRON,
      intervalMinutes: DEFAULT_POLL_INTERVAL_MINUTES,
      inferredFromCron: true,
      source: "default",
    });
  });
});

describe("pollScheduleRepeatOpts and pollScheduleKey", () => {
  it("formats repeat options and stable keys", () => {
    const everySchedule = resolvePollSchedule({}, 20);
    expect(pollScheduleRepeatOpts(everySchedule)).toEqual({ every: 20 * 60_000 });
    expect(pollScheduleKey(everySchedule)).toBe(`every:${20 * 60_000}`);

    const cronSchedule = resolvePollSchedule({}, null);
    expect(pollScheduleRepeatOpts(cronSchedule)).toEqual({ pattern: DEFAULT_POLL_INTERVAL_CRON });
    expect(pollScheduleKey(cronSchedule)).toBe(`cron:${DEFAULT_POLL_INTERVAL_CRON}`);
  });
});

describe("repollAfterMsForInterval", () => {
  it("computes cutoff with slack and 1-minute floor", () => {
    expect(repollAfterMsForInterval(5)).toBe(4 * 60_000);
    expect(repollAfterMsForInterval(10)).toBe(8 * 60_000);
    expect(repollAfterMsForInterval(15)).toBe(12 * 60_000);
    expect(repollAfterMsForInterval(30)).toBe(25 * 60_000);
    expect(repollAfterMsForInterval(60)).toBe(55 * 60_000);
    expect(repollAfterMsForInterval(1_440)).toBe(1_435 * 60_000);
    expect(repollAfterMsForInterval(1)).toBe(60_000);
  });
});
