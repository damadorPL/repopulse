/**
 * In-memory per-key cooldown tracker for server-side action debouncing (e.g., "Send Test" buttons).
 * Kept outside `"use server"` modules so process-wide rate-limit state is explicit and shared cleanly.
 */
export interface CooldownTracker {
  /** Returns remaining whole seconds if `key` is still in cooldown at `now`, or `null` if allowed. */
  remainingSeconds: (key: string, now?: number) => number | null;
  /** Marks `key` as having triggered at `now` (defaults to `Date.now()`). */
  mark: (key: string, now?: number) => void;
  /** Removes any recorded timestamp for `key`. */
  clear: (key: string) => void;
}

/** Creates an in-memory cooldown tracker with a fixed `windowMs` window. */
export const createCooldown = (windowMs: number): CooldownTracker => {
  const lastTriggeredAt = new Map<string, number>();

  return {
    remainingSeconds(key: string, now = Date.now()): number | null {
      const last = lastTriggeredAt.get(key);
      if (last === undefined) {
        return null;
      }
      const elapsed = now - last;
      if (elapsed >= windowMs) {
        return null;
      }
      return Math.ceil((windowMs - elapsed) / 1000);
    },
    mark(key: string, now = Date.now()): void {
      lastTriggeredAt.set(key, now);
    },
    clear(key: string): void {
      lastTriggeredAt.delete(key);
    },
  };
};
