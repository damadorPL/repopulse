"use client";

import { format } from "date-fns";
import { Suspense, use } from "react";
import type { ReactNode } from "react";
import { browser } from "react-dom";

import { RelativeTime } from "@/components/feed/relative-time";
import { Skeleton } from "@/components/ui/skeleton";
import { computeActivityStats } from "@/lib/activity-grid";
import type { ActivityItem } from "@/lib/activity-grid";

import { getClientNow, useClientNow } from "./use-client-now";

const CLIENT_ACTIVITY_STATS = browser("Activity stats bucket updates by the viewer's local day");

const Stat = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="min-w-0">
    <dt className="text-xs text-muted-foreground">{label}</dt>
    <dd className="mt-0.5 truncate text-sm font-medium tabular-nums">{children}</dd>
  </div>
);

const formatDays = (days: number): string => {
  if (days < 1) {
    return "under a day";
  }
  const rounded = Math.round(days);
  return `${rounded} day${rounded === 1 ? "" : "s"}`;
};

const ActivityStatsSkeleton = () => (
  <div className="grid grid-cols-2 gap-4 sm:grid-cols-5" aria-busy="true">
    {Array.from({ length: 5 }, (_, i) => (
      <Skeleton key={i} className="h-10" />
    ))}
  </div>
);

const ClientActivityStats = ({ items }: { items: ActivityItem[] }) => {
  use(CLIENT_ACTIVITY_STATS);
  const now = useClientNow() ?? getClientNow();
  const stats = computeActivityStats(items, now);

  return (
    <dl className="grid grid-cols-2 gap-4 sm:grid-cols-5">
      <Stat label="Last 12 months">
        {stats.lastYear.toLocaleString("en")} update{stats.lastYear === 1 ? "" : "s"}
      </Stat>
      <Stat label="Last update">
        {stats.lastUpdateAt ? <RelativeTime date={stats.lastUpdateAt} /> : "—"}
      </Stat>
      <Stat label="Typical gap between releases">
        {stats.medianDaysBetweenReleases === null
          ? "—"
          : formatDays(stats.medianDaysBetweenReleases)}
      </Stat>
      <Stat label="Busiest month">
        {stats.busiestMonth
          ? `${format(stats.busiestMonth.date, "MMM yyyy")} (${stats.busiestMonth.count})`
          : "—"}
      </Stat>
      <Stat label="Weekly streak">
        {stats.currentStreakWeeks > 0
          ? `${stats.currentStreakWeeks} week${stats.currentStreakWeeks === 1 ? "" : "s"}`
          : "—"}
      </Stat>
    </dl>
  );
};

/**
 * Totals next to the activity grid: updates in the last 12 months, last update, median days between
 * releases (releases and tags only), busiest month and the current streak of weeks with an update.
 * Computed in the browser, in the viewer's time zone, like the grid.
 */
export const ActivityStats = ({ items }: { items: ActivityItem[] }) => (
  <Suspense fallback={<ActivityStatsSkeleton />}>
    <ClientActivityStats items={items} />
  </Suspense>
);
