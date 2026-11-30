const MIN_RATE_LIMIT_DELAY_MS = 5000;
const DEFAULT_RATE_LIMIT_DELAY_MS = 60_000;
const MAX_RATE_LIMIT_DELAY_MS = 60 * 60_000;

/**
 * How long to pause a queue after a GitHub rate-limit response: until `X-RateLimit-Reset` plus
 * 1 s of clock-skew margin, clamped to [5 s, 1 h]. Without a reset header, backs off for a minute.
 */
export const rateLimitDelayMs = (resetAt: Date | null, now: Date): number => {
  const raw = resetAt ? resetAt.getTime() - now.getTime() + 1000 : DEFAULT_RATE_LIMIT_DELAY_MS;
  return Math.min(Math.max(raw, MIN_RATE_LIMIT_DELAY_MS), MAX_RATE_LIMIT_DELAY_MS);
};
