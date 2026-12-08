import { DEFAULT_DEPS_SCAN_CRON } from "@repopulse/queue";

/** `deps-worker` settings from the environment. Read once at startup; invalid values fail fast. */
export interface DepsWorkerConfig {
  scanCron: string;
  scanConcurrency: number;
  updateConcurrency: number;
  sandboxUrl: string;
  /** `null` = lockfile regeneration is unavailable (update PRs that need a lockfile are refused). */
  sandboxToken: string | null;
}

export const DEFAULT_SANDBOX_URL = "http://deps-sandbox:3003";

const positiveInt = (
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number => {
  const raw = env[name]?.trim();
  if (raw === undefined || raw.length === 0) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid ${name} "${raw}"`);
  }
  return value;
};

const nonEmpty = (value: string | undefined): string | null => {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : null;
};

export const readConfig = (
  env: Record<string, string | undefined> = process.env,
): DepsWorkerConfig => {
  const sandboxUrl = (nonEmpty(env.DEPS_SANDBOX_URL) ?? DEFAULT_SANDBOX_URL).replace(/\/+$/u, "");
  let parsed: URL;
  try {
    parsed = new URL(sandboxUrl);
  } catch {
    throw new Error("Invalid DEPS_SANDBOX_URL (not a URL)");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("DEPS_SANDBOX_URL must be http(s)");
  }
  return {
    scanCron: nonEmpty(env.DEPS_SCAN_CRON) ?? DEFAULT_DEPS_SCAN_CRON,
    scanConcurrency: positiveInt(env, "DEPS_SCAN_CONCURRENCY", 3),
    updateConcurrency: positiveInt(env, "DEPS_UPDATE_CONCURRENCY", 1),
    sandboxUrl,
    sandboxToken: nonEmpty(env.DEPS_SANDBOX_TOKEN),
  };
};
