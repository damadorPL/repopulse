"use client";

import { format } from "date-fns";
import { Suspense, use, useSyncExternalStore } from "react";
import { browser } from "react-dom";

import { cn } from "@/lib/utils";

const CLIENT_LOCAL_TIME = browser("Timestamps use the viewer's local clock and time zone");

const INTL_FORMATTERS: Record<string, Intl.DateTimeFormat> = {
  PPpp: new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" }),
  PPp: new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }),
  PP: new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }),
};

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MONTH_MS = 30 * DAY_MS;
const YEAR_MS = 365 * DAY_MS;

let cachedNowMs: number | null = null;
const clockListeners = new Set<() => void>();
let clockInterval: ReturnType<typeof setInterval> | null = null;
let listeningClockVisibility = false;

const getClientMinuteNow = (): number => (cachedNowMs ??= Date.now());

const tickClock = (): void => {
  const next = Date.now();
  if (cachedNowMs !== next) {
    cachedNowMs = next;
    for (const listener of clockListeners) {
      listener();
    }
  }
};

const handleClockVisibilityChange = (): void => {
  if (document.visibilityState === "visible") {
    tickClock();
  }
};

const subscribeClientMinuteNow = (listener: () => void): (() => void) => {
  clockListeners.add(listener);
  if (clockListeners.size === 1) {
    if (cachedNowMs !== null && Date.now() - cachedNowMs >= MINUTE_MS) {
      cachedNowMs = Date.now();
    }
    clockInterval ??= setInterval(tickClock, MINUTE_MS);
    if (!listeningClockVisibility) {
      document.addEventListener("visibilitychange", handleClockVisibilityChange);
      listeningClockVisibility = true;
    }
  }
  return () => {
    clockListeners.delete(listener);
    if (clockListeners.size === 0) {
      if (clockInterval !== null) {
        clearInterval(clockInterval);
        clockInterval = null;
      }
      if (listeningClockVisibility) {
        document.removeEventListener("visibilitychange", handleClockVisibilityChange);
        listeningClockVisibility = false;
      }
    }
  };
};

const useClientMinuteNow = (): number =>
  useSyncExternalStore(subscribeClientMinuteNow, getClientMinuteNow, getClientMinuteNow);

const formatLocal = (value: Date, pattern: string): string => {
  const formatter = INTL_FORMATTERS[pattern];
  return formatter ? formatter.format(value) : format(value, pattern);
};

/**
 * Zero-allocation relative time formatter matching English distance strings without invoking
 * `date-fns` `formatDistanceToNow` across dozens of feed cards per render.
 */
const formatRelativeTime = (value: Date, nowMs: number): string => {
  const diffMs = nowMs - value.getTime();
  const absMs = Math.abs(diffMs);
  const past = diffMs >= 0;

  let distance: string;
  if (absMs < 45_000) {
    distance = "less than a minute";
  } else if (absMs < 90_000) {
    distance = "1 minute";
  } else if (absMs < 45 * MINUTE_MS) {
    distance = `${Math.round(absMs / MINUTE_MS)} minutes`;
  } else if (absMs < 90 * MINUTE_MS) {
    distance = "about 1 hour";
  } else if (absMs < 24 * HOUR_MS) {
    distance = `about ${Math.round(absMs / HOUR_MS)} hours`;
  } else if (absMs < 42 * HOUR_MS) {
    distance = "1 day";
  } else if (absMs < MONTH_MS) {
    distance = `${Math.round(absMs / DAY_MS)} days`;
  } else if (absMs < 45 * DAY_MS) {
    distance = "about 1 month";
  } else if (absMs < YEAR_MS) {
    distance = `${Math.max(2, Math.round(absMs / MONTH_MS))} months`;
  } else if (absMs < 15 * MONTH_MS) {
    distance = "about 1 year";
  } else {
    distance = `over ${Math.max(1, Math.floor(absMs / YEAR_MS))} years`;
  }

  return past ? `${distance} ago` : `in ${distance}`;
};

const ClientRelativeTime = ({
  value,
  iso,
  className,
}: {
  value: Date;
  iso: string;
  className?: string | undefined;
}) => {
  use(CLIENT_LOCAL_TIME);
  const nowMs = useClientMinuteNow();
  return (
    <time
      dateTime={iso}
      title={formatLocal(value, "PPpp")}
      className={cn("whitespace-nowrap", className)}
    >
      {formatRelativeTime(value, nowMs)}
    </time>
  );
};

/**
 * "3 days ago" with the exact timestamp on hover. Uses a UTC fallback on the server and switches
 * to the viewer's localized timestamp on the client via `use(browser(...))` + `<Suspense>`.
 */
export const RelativeTime = ({ date, className }: { date: Date | string; className?: string }) => {
  const value = typeof date === "string" ? new Date(date) : date;
  const iso = value.toISOString();
  const utcFallback = `${iso.slice(0, 16).replace("T", " ")} UTC`;

  return (
    <Suspense
      fallback={
        <time dateTime={iso} title={utcFallback} className={cn("whitespace-nowrap", className)}>
          {utcFallback}
        </time>
      }
    >
      <ClientRelativeTime value={value} iso={iso} className={className} />
    </Suspense>
  );
};

const ClientLocalDateTime = ({
  value,
  iso,
  pattern,
  className,
}: {
  value: Date;
  iso: string;
  pattern: string;
  className?: string | undefined;
}) => {
  use(CLIENT_LOCAL_TIME);
  return (
    <time dateTime={iso} className={cn("whitespace-nowrap", className)}>
      {formatLocal(value, pattern)}
    </time>
  );
};

/**
 * An absolute date and time ("Oct 14, 2026, 11:30 PM") in the viewer's time zone. The server
 * renders it in UTC and the client streams the localized timestamp via `use(browser(...))`.
 */
export const LocalDateTime = ({
  date,
  pattern = "PPp",
  className,
}: {
  date: Date | string;
  pattern?: string;
  className?: string;
}) => {
  const value = typeof date === "string" ? new Date(date) : date;
  const iso = value.toISOString();
  const utcFallback = `${iso.slice(0, 16).replace("T", " ")} UTC`;

  return (
    <Suspense
      fallback={
        <time dateTime={iso} className={cn("whitespace-nowrap", className)}>
          {utcFallback}
        </time>
      }
    >
      <ClientLocalDateTime value={value} iso={iso} pattern={pattern} className={className} />
    </Suspense>
  );
};
