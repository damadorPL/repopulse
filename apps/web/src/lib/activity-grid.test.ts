import { describe, expect, it } from "vitest";

import {
  activityThresholds,
  bucketByLocalDay,
  buildWeeks,
  computeActivityStats,
  dayKey,
  describeDay,
  levelFor,
  localDayKey,
  monthLabels,
} from "./activity-grid";
import type { ActivityItem } from "./activity-grid";

let seq = 0;
const item = (at: string, extra: Partial<ActivityItem> = {}): ActivityItem => {
  seq += 1;
  return { id: `r${seq}`, at, source: "RELEASE", semverType: "MINOR", ...extra };
};

describe("dayKey / bucketByLocalDay", () => {
  it("buckets by the day in the given time zone, not UTC", () => {
    // 03:30 UTC on Oct 15 is still Oct 14 in New York (UTC-4).
    expect(dayKey(new Date("2026-10-15T03:30:00Z"), "America/New_York")).toBe("2026-10-14");
    expect(dayKey(new Date("2026-10-15T03:30:00Z"), "UTC")).toBe("2026-10-15");
    expect(dayKey(new Date("2026-10-14T23:30:00Z"), "Europe/Warsaw")).toBe("2026-10-15");
  });

  it("counts per source, flags major releases and remembers the newest item", () => {
    const items = [
      item("2026-10-14T08:00:00Z", { id: "old" }),
      item("2026-10-14T20:00:00Z", { id: "new", source: "COMMIT", semverType: "OTHER" }),
      item("2026-10-14T12:00:00Z", { id: "major", source: "TAG", semverType: "MAJOR" }),
      item("2026-10-16T12:00:00Z", { id: "other-day" }),
      item("not a date"),
    ];
    const buckets = bucketByLocalDay(items, "UTC");
    expect([...buckets.keys()]).toStrictEqual(["2026-10-14", "2026-10-16"]);
    expect(buckets.get("2026-10-14")).toStrictEqual({
      count: 3,
      bySource: { RELEASE: 1, TAG: 1, COMMIT: 1 },
      hasMajor: true,
      newestId: "new",
      newestAt: Date.parse("2026-10-14T20:00:00Z"),
    });
    expect(buckets.get("2026-10-16")?.hasMajor).toBeFalsy();
  });

  it("does not flag a day as major because of a commit", () => {
    const buckets = bucketByLocalDay(
      [item("2026-10-14T08:00:00Z", { source: "COMMIT", semverType: "MAJOR" })],
      "UTC",
    );
    expect(buckets.get("2026-10-14")?.hasMajor).toBeFalsy();
  });
});

describe(buildWeeks, () => {
  // Wed, 14 Oct 2026, local time
  const today = new Date(2026, 9, 14, 15, 30);

  it("builds 53 weeks of 7 days ending with the week of today", () => {
    const weeks = buildWeeks(today);
    expect(weeks).toHaveLength(53);
    expect(weeks.every((week) => week.length === 7)).toBeTruthy();
    expect(weeks[0]?.[0]?.key).toBe("2025-10-12");
  });

  it("marks days after today in the last week as out of range", () => {
    const last = buildWeeks(today).at(-1) ?? [];
    // Sunday
    expect(last[0]?.key).toBe("2026-10-11");
    expect(last[3]?.key).toBe("2026-10-14");
    expect(last[3]?.outOfRange).toBeFalsy();
    expect(last.slice(4).every((day) => day.outOfRange)).toBeTruthy();
  });

  it("has consecutive, unique days (no DST gaps)", () => {
    const keys = buildWeeks(today)
      .flat()
      .map((day) => day.key);
    expect(new Set(keys).size).toBe(53 * 7);
    for (let i = 1; i < keys.length; i += 1) {
      expect((keys[i] ?? "").localeCompare(keys[i - 1] ?? "")).toBeGreaterThan(0);
    }
  });

  it("honors weekStartsOn", () => {
    // Monday
    expect(buildWeeks(today, 1).at(-1)?.[0]?.key).toBe("2026-10-12");
  });
});

describe("activityThresholds / levelFor", () => {
  it("maps empty, mid-range and busiest day counts to levels 0-4", () => {
    const t = activityThresholds([1, 2, 3, 4, 5, 6, 7, 8, 30]);
    expect(levelFor(0, t)).toBe(0);
    expect(levelFor(1, t)).toBe(1);
    expect(levelFor(5, t)).toBe(2);
    expect(levelFor(7, t)).toBe(3);
    expect([levelFor(8, t), levelFor(30, t)]).toStrictEqual([4, 4]);
  });

  it("uses the full scale for sparse repositories too", () => {
    // Three releases a year, one per day: every active day is the busiest.
    const sparse = activityThresholds([1, 1, 1, 0, 0]);
    expect(levelFor(1, sparse)).toBe(4);
    // Thirty commits a week spread unevenly still spread over levels 1–4.
    const busy = activityThresholds([2, 4, 6, 8, 10]);
    expect([2, 4, 6, 8, 10].map((c) => levelFor(c, busy))).toStrictEqual([1, 1, 2, 3, 4]);
  });

  it("handles no activity", () => {
    expect(levelFor(0, activityThresholds([]))).toBe(0);
  });
});

describe(monthLabels, () => {
  it("labels the week holding the 1st of each month", () => {
    const weeks = buildWeeks(new Date(2026, 9, 14));
    const labels = monthLabels(weeks);
    const oct = labels.find((l) => l.label === "Oct" && l.index > 0);
    expect(oct).toBeDefined();
    expect(weeks[oct?.index ?? -1]?.some((day) => day.key === "2026-10-01")).toBeTruthy();
    // Twelve month starts in 53 weeks (plus possibly the first column).
    expect(labels.filter((l) => l.index > 0).length).toBeGreaterThanOrEqual(12);
    expect(labels.map((l) => l.index)).toStrictEqual(
      labels.map((l) => l.index).toSorted((a, b) => a - b),
    );
  });
});

describe(computeActivityStats, () => {
  // Wed, local
  const now = new Date(2026, 9, 14, 12, 0);

  it("summarizes the last year, cadence, busiest month and streak", () => {
    const local = (y: number, m: number, d: number, extra: Partial<ActivityItem> = {}) =>
      item(new Date(y, m, d, 12).toISOString(), extra);
    const items = [
      // This week
      local(2026, 9, 13),
      // Last week
      local(2026, 9, 6),
      // Two weeks ago
      local(2026, 8, 30),
      local(2026, 8, 10, { source: "COMMIT" }),
      local(2026, 8, 3),
      // Older than a year
      local(2025, 5, 1),
    ];
    const stats = computeActivityStats(items, now);
    expect(stats.lastYear).toBe(5);
    expect(stats.lastUpdateAt?.getTime()).toBe(new Date(2026, 9, 13, 12).getTime());
    // Release gaps (commits excluded): Jun 1 2025 → Sep 3, 27, … median in days.
    expect(stats.medianDaysBetweenReleases).not.toBeNull();
    expect(stats.busiestMonth).toMatchObject({ key: "2026-09", count: 3 });
    expect(stats.currentStreakWeeks).toBe(3);
  });

  it("counts the streak from last week when this week has nothing yet", () => {
    const items = [
      item(new Date(2026, 9, 7, 12).toISOString()),
      item(new Date(2026, 8, 30, 12).toISOString()),
    ];
    expect(computeActivityStats(items, now).currentStreakWeeks).toBe(2);
    expect(
      computeActivityStats([item(new Date(2026, 8, 20, 12).toISOString())], now).currentStreakWeeks,
    ).toBe(0);
  });

  it("needs three releases for a median gap", () => {
    const items = [
      item(new Date(2026, 9, 1).toISOString()),
      item(new Date(2026, 9, 11).toISOString()),
    ];
    expect(computeActivityStats(items, now).medianDaysBetweenReleases).toBeNull();
    const three = [...items, item(new Date(2026, 9, 13).toISOString())];
    expect(computeActivityStats(three, now).medianDaysBetweenReleases).toBeCloseTo(6, 0);
  });

  it("is empty without items", () => {
    expect(computeActivityStats([], now)).toStrictEqual({
      lastYear: 0,
      lastUpdateAt: null,
      medianDaysBetweenReleases: null,
      busiestMonth: null,
      currentStreakWeeks: 0,
    });
  });
});

describe("describeDay / localDayKey", () => {
  it("writes the tooltip", () => {
    const date = new Date(2026, 9, 14);
    expect(localDayKey(date)).toBe("2026-10-14");
    expect(describeDay(date, undefined)).toBe("No updates on Wed, 14 Oct 2026");
    const [bucket] = bucketByLocalDay([
      item(new Date(2026, 9, 14, 9).toISOString()),
      item(new Date(2026, 9, 14, 10).toISOString(), { source: "COMMIT" }),
      item(new Date(2026, 9, 14, 11).toISOString(), { source: "COMMIT" }),
    ]).values();
    expect(describeDay(date, bucket)).toBe("3 updates on Wed, 14 Oct 2026 · 1 release, 2 commits");
  });
});
