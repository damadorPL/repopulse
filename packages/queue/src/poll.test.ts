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

describe(readPollIntervalCron, () => {
  it("returns trimmed env cron or built-in default", () => {
    expect(readPollIntervalCron({})).toStrictEqual({
      pattern: DEFAULT_POLL_INTERVAL_CRON,
      fromEnv: false,
    });
    expect(readPollIntervalCron({ POLL_INTERVAL_CRON: "   " })).toStrictEqual({
      pattern: DEFAULT_POLL_INTERVAL_CRON,
      fromEnv: false,
    });
    expect(readPollIntervalCron({ POLL_INTERVAL_CRON: " */15 * * * * " })).toStrictEqual({
      pattern: "*/15 * * * *",
      fromEnv: true,
    });
  });
});

describe(inferCronIntervalMinutes, () => {
  it("infers minutes from simple 5-field cron expressions", () => {
    expect(inferCronIntervalMinutes("*/30 * * * *")).toBe(30);
    expect(inferCronIntervalMinutes("*/5 * * * *")).toBe(5);
    expect(inferCronIntervalMinutes("15 * * * *")).toBe(60);
    expect(inferCronIntervalMinutes("0 */2 * * *")).toBe(120);
    expect(inferCronIntervalMinutes("30 4 * * *")).toBe(1440);
  });

  it("returns null for complex or invalid cron expressions", () => {
    expect(inferCronIntervalMinutes("0 9 * * 1-5")).toBeNull();
    expect(inferCronIntervalMinutes("0,30 * * * *")).toBeNull();
    expect(inferCronIntervalMinutes("0 9 1 * *")).toBeNull();
    expect(inferCronIntervalMinutes("*/0 * * * *")).toBeNull();
    expect(inferCronIntervalMinutes("not a cron")).toBeNull();
  });
});

describe(resolvePollSchedule, () => {
  it("uses admin override clamped to limits when provided", () => {
    expect(resolvePollSchedule({ POLL_INTERVAL_CRON: "*/10 * * * *" }, 45)).toStrictEqual({
      kind: "every",
      everyMs: 45 * 60_000,
      intervalMinutes: 45,
      source: "admin",
    });

    expect(clampPollIntervalMinutes(1)).toBe(POLL_INTERVAL_LIMITS.min);
    expect(clampPollIntervalMinutes(9999)).toBe(POLL_INTERVAL_LIMITS.max);
    expect(resolvePollSchedule({}, 2.9)).toStrictEqual({
      kind: "every",
      everyMs: POLL_INTERVAL_LIMITS.min * 60_000,
      intervalMinutes: POLL_INTERVAL_LIMITS.min,
      source: "admin",
    });
  });

  it("falls back to env cron and default cron", () => {
    expect(resolvePollSchedule({ POLL_INTERVAL_CRON: "*/15 * * * *" }, null)).toStrictEqual({
      kind: "cron",
      pattern: "*/15 * * * *",
      intervalMinutes: 15,
      inferredFromCron: true,
      source: "env",
    });

    expect(resolvePollSchedule({ POLL_INTERVAL_CRON: "0 9 * * 1-5" }, null)).toStrictEqual({
      kind: "cron",
      pattern: "0 9 * * 1-5",
      intervalMinutes: DEFAULT_POLL_INTERVAL_MINUTES,
      inferredFromCron: false,
      source: "env",
    });

    expect(resolvePollSchedule({}, null)).toStrictEqual({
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
    expect(pollScheduleRepeatOpts(everySchedule)).toStrictEqual({ every: 20 * 60_000 });
    expect(pollScheduleKey(everySchedule)).toBe(`every:${20 * 60_000}`);

    const cronSchedule = resolvePollSchedule({}, null);
    expect(pollScheduleRepeatOpts(cronSchedule)).toStrictEqual({
      pattern: DEFAULT_POLL_INTERVAL_CRON,
    });
    expect(pollScheduleKey(cronSchedule)).toBe(`cron:${DEFAULT_POLL_INTERVAL_CRON}`);
  });
});

describe(repollAfterMsForInterval, () => {
  it.each([
    [5, 4 * 60_000],
    [10, 8 * 60_000],
    [15, 12 * 60_000],
    [30, 25 * 60_000],
    [60, 55 * 60_000],
    [1440, 1435 * 60_000],
    [1, 60_000],
  ])("computes cutoff for %i-minute interval as %i ms", (intervalMinutes, expectedMs) => {
    expect(repollAfterMsForInterval(intervalMinutes)).toBe(expectedMs);
  });
});
