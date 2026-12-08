import { DEFAULT_POLL_INTERVAL_CRON } from "./names.js";

/** Built-in default repository recheck interval in minutes (matches `DEFAULT_POLL_INTERVAL_CRON`). */
export const DEFAULT_POLL_INTERVAL_MINUTES = 30;

/** Accepted range for the admin-configurable default recheck interval (5 min to 24 hours). */
export const POLL_INTERVAL_LIMITS = { min: 5, max: 1440 } as const;

export type PollSchedule =
  | { kind: "every"; everyMs: number; intervalMinutes: number; source: "admin" }
  | {
      kind: "cron";
      pattern: string;
      intervalMinutes: number;
      inferredFromCron: boolean;
      source: "env" | "default";
    };

/** Reads `POLL_INTERVAL_CRON` from the environment, falling back to `DEFAULT_POLL_INTERVAL_CRON`. */
export const readPollIntervalCron = (
  env: Record<string, string | undefined> = process.env,
): {
  pattern: string;
  fromEnv: boolean;
} => {
  const configured = env.POLL_INTERVAL_CRON?.trim();
  if (configured !== undefined && configured.length > 0) {
    return { pattern: configured, fromEnv: true };
  }
  return { pattern: DEFAULT_POLL_INTERVAL_CRON, fromEnv: false };
};

const parseIntInRange = (raw: string, min: number, max: number): number | null => {
  if (!/^\d+$/u.test(raw)) {
    return null;
  }
  const value = Math.trunc(Number(raw));
  return value >= min && value <= max ? value : null;
};

/**
 * Infers the repeat interval in minutes from simple 5-field cron expressions (`* /N * * * *`,
 * `M * * * *`, `M * /H * * *`, `M H * * *`). Returns `null` for complex expressions.
 */
export const inferCronIntervalMinutes = (cron: string): number | null => {
  const fields = cron.trim().split(/\s+/u);
  if (fields.length !== 5) {
    return null;
  }
  const [minField, hourField, domField, monthField, dowField] = fields;
  if (
    minField === undefined ||
    minField === "" ||
    hourField === undefined ||
    hourField === "" ||
    domField !== "*" ||
    monthField !== "*" ||
    dowField !== "*"
  ) {
    return null;
  }

  if (minField.startsWith("*/") && hourField === "*") {
    return parseIntInRange(minField.slice(2), 1, 59);
  }

  const minute = parseIntInRange(minField, 0, 59);
  if (minute === null) {
    return null;
  }

  if (hourField === "*") {
    return 60;
  }
  if (hourField.startsWith("*/")) {
    const hours = parseIntInRange(hourField.slice(2), 1, 23);
    return hours === null ? null : hours * 60;
  }
  if (parseIntInRange(hourField, 0, 23) !== null) {
    return 1440;
  }
  return null;
};

/** Clamps a poll interval in minutes to `POLL_INTERVAL_LIMITS`. */
export const clampPollIntervalMinutes = (value: number): number => {
  const { min, max } = POLL_INTERVAL_LIMITS;
  return Math.min(max, Math.max(min, Math.trunc(value)));
};

/**
 * Resolves the effective repository polling schedule from the admin override (`InstanceSettings.pollIntervalMinutes`),
 * `POLL_INTERVAL_CRON`, or the built-in 30-minute default.
 */
export const resolvePollSchedule = (
  env: Record<string, string | undefined>,
  overrideMinutes: number | null | undefined,
): PollSchedule => {
  if (typeof overrideMinutes === "number" && Number.isFinite(overrideMinutes)) {
    const intervalMinutes = clampPollIntervalMinutes(overrideMinutes);
    return {
      kind: "every",
      everyMs: intervalMinutes * 60_000,
      intervalMinutes,
      source: "admin",
    };
  }
  const { pattern, fromEnv } = readPollIntervalCron(env);
  const inferred = inferCronIntervalMinutes(pattern);
  return {
    kind: "cron",
    pattern,
    intervalMinutes: inferred ?? DEFAULT_POLL_INTERVAL_MINUTES,
    inferredFromCron: inferred !== null,
    source: fromEnv ? "env" : "default",
  };
};

/** Converts a `PollSchedule` into BullMQ `upsertJobScheduler` repeat options. */
export const pollScheduleRepeatOpts = (
  schedule: PollSchedule,
): { every: number } | { pattern: string } =>
  schedule.kind === "every" ? { every: schedule.everyMs } : { pattern: schedule.pattern };

/** Stable comparison key used by the worker to detect schedule changes without redundant upserts. */
export const pollScheduleKey = (schedule: PollSchedule): string =>
  schedule.kind === "every" ? `every:${schedule.everyMs}` : `cron:${schedule.pattern}`;

/**
 * Computes the minimum age before a polled repository becomes due again, leaving a small slack
 * (up to 5 minutes or 20% of the interval, with a 1-minute floor) for tick jitter.
 */
export const repollAfterMsForInterval = (intervalMinutes: number): number => {
  const intervalMs = Math.max(1, intervalMinutes) * 60_000;
  const slackMs = Math.min(5 * 60_000, Math.floor(intervalMs * 0.2));
  return Math.max(60_000, intervalMs - slackMs);
};
