import { loadPollIntervalOverride, prisma } from "@repopulse/db";
import { POLL_INTERVAL_LIMITS, readPollIntervalCron, resolvePollSchedule } from "@repopulse/queue";

/**
 * Default repository recheck interval settings (Admin → Polling & history): the
 * `POLL_INTERVAL_CRON` environment variable (or built-in 30-minute default), overridden by
 * `InstanceSettings.pollIntervalMinutes`. Not a `"use server"` module.
 */
export interface PollSettingsView {
  /** Effective interval in minutes (`overrideMinutes` when set, otherwise inferred from fallback cron or 30). */
  intervalMinutes: number;
  /** Saved in Admin → Polling & history, or `null`. */
  overrideMinutes: number | null;
  /** Where the active schedule comes from. */
  source: "admin" | "env" | "default";
  /** Cron pattern active when `overrideMinutes` is `null`. */
  fallbackCron: string;
  /** Interval in minutes inferred from `fallbackCron` (or 30 for complex expressions). */
  fallbackMinutes: number;
  /** Where `fallbackCron` comes from. */
  fallbackSource: "env" | "default";
  /** Whether `fallbackMinutes` was inferred directly from `fallbackCron`. */
  fallbackCronInferred: boolean;
  min: number;
  max: number;
}

export function buildPollSettingsView(
  env: Record<string, string | undefined>,
  overrideMinutes: number | null,
): PollSettingsView {
  const effective = resolvePollSchedule(env, overrideMinutes);
  const fallback = resolvePollSchedule(env, null);
  const fallbackCron = readPollIntervalCron(env).pattern;
  return {
    intervalMinutes: effective.intervalMinutes,
    overrideMinutes,
    source: effective.source,
    fallbackCron,
    fallbackMinutes: fallback.intervalMinutes,
    fallbackSource: fallback.source === "env" ? "env" : "default",
    fallbackCronInferred: fallback.kind === "cron" ? fallback.inferredFromCron : true,
    min: POLL_INTERVAL_LIMITS.min,
    max: POLL_INTERVAL_LIMITS.max,
  };
}

export async function getPollSettingsView(): Promise<PollSettingsView> {
  return buildPollSettingsView(process.env, await loadPollIntervalOverride(prisma));
}
