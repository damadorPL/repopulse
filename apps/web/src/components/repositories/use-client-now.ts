"use client";

import { useSyncExternalStore } from "react";

let cachedClientNow: Date | null = null;
const listeners = new Set<() => void>();
let midnightTimer: ReturnType<typeof setTimeout> | null = null;
let listeningVisibility = false;

const localDayKey = (date: Date): string =>
  `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;

const refreshClientNow = (): void => {
  const now = new Date();
  if (cachedClientNow === null || localDayKey(now) !== localDayKey(cachedClientNow)) {
    cachedClientNow = now;
    for (const listener of listeners) {
      listener();
    }
  }
};

const scheduleMidnight = (): void => {
  if (midnightTimer !== null) {
    clearTimeout(midnightTimer);
    midnightTimer = null;
  }
  if (listeners.size === 0) {
    return;
  }
  const now = new Date();
  const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  // +50ms buffer ensures the clock has crossed local midnight even if the timer fires slightly early.
  const delay = Math.max(50, nextMidnight.getTime() - now.getTime() + 50);
  midnightTimer = setTimeout(() => {
    midnightTimer = null;
    refreshClientNow();
    scheduleMidnight();
  }, delay);
};

const handleVisibilityChange = (): void => {
  if (typeof document !== "undefined" && document.visibilityState === "visible") {
    refreshClientNow();
    scheduleMidnight();
  }
};

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  if (listeners.size === 1) {
    if (cachedClientNow !== null && localDayKey(new Date()) !== localDayKey(cachedClientNow)) {
      cachedClientNow = new Date();
    }
    if (!listeningVisibility && typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
      listeningVisibility = true;
    }
    scheduleMidnight();
  }

  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      if (midnightTimer !== null) {
        clearTimeout(midnightTimer);
        midnightTimer = null;
      }
      if (listeningVisibility && typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
        listeningVisibility = false;
      }
    }
  };
};

const getClientNow = (): Date => (cachedClientNow ??= new Date());
const getServerNow = (): null => null;

/**
 * The current time on the client. `null` during the server render and hydration: bucketing by
 * local day needs the browser's time zone, so nothing date-dependent is rendered on the server.
 */
export const useClientNow = (): Date | null =>
  useSyncExternalStore(subscribe, getClientNow, getServerNow);

/**
 * The current time inside a `use(browser(...))` subtree. Because `browser()` suspends on the
 * server, `useSyncExternalStore` always returns a `Date`.
 */
export const useBrowserNow = (): Date =>
  useSyncExternalStore(subscribe, getClientNow, getClientNow);
