import { describe, expect, it } from "vitest";

import { rateLimitDelayMs } from "@repopulse/queue";

import {
  isSnoozed,
  mayNotify,
  passesNotificationLevel,
  planFanOut,
  ruleMatches,
  selectFreshReleases,
} from "./fan-out.js";
import type { FanOutRule, FanOutSubscriber, StoredRelease } from "./fan-out.js";
import {
  dueRepositoriesWhere,
  ERROR_REPOLL_AFTER_MS,
  REPOLL_AFTER_MS,
  STALE_POLLING_MS,
} from "./scheduler.processor.js";

const day = (n: number) => new Date(Date.UTC(2026, 9, n));

const release = (
  id: string,
  publishedDay: number,
  extra: Partial<StoredRelease> = {},
): StoredRelease => ({
  id,
  tagName: `v${id}`,
  isPrerelease: false,
  semverType: "MINOR",
  publishedAt: day(publishedDay),
  ...extra,
});

const subscriber = (userId: string, extra: Partial<FanOutSubscriber> = {}): FanOutSubscriber => ({
  userId,
  includePrereleases: false,
  tagIds: [],
  rules: [],
  ...extra,
});

const rule = (id: string, extra: Partial<FanOutRule> = {}): FanOutRule => ({
  id,
  tagId: null,
  channel: "DISCORD_WEBHOOK",
  onlyMajorReleases: false,
  events: ["RELEASES"],
  ...extra,
});

describe(selectFreshReleases, () => {
  it("keeps only releases newer than the newest stored one, newest first", () => {
    const created = [release("old", 1), release("b", 12), release("a", 15)];
    expect(selectFreshReleases(created, day(10)).map((r) => r.id)).toStrictEqual(["a", "b"]);
  });

  it("treats every insert as new when nothing was stored yet", () => {
    expect(
      selectFreshReleases([release("a", 1), release("b", 2)], null).map((r) => r.id),
    ).toStrictEqual(["b", "a"]);
  });

  it("does not count a release published at exactly the newest known instant", () => {
    expect(selectFreshReleases([release("same", 10)], day(10))).toStrictEqual([]);
  });
});

describe(ruleMatches, () => {
  const major = release("m", 1, { semverType: "MAJOR" });
  const minor = release("n", 1);

  it("never queues IN_APP rules (the unread state + SSE is the in-app delivery)", () => {
    expect(ruleMatches(rule("r", { channel: "IN_APP" }), [], major)).toBeFalsy();
  });

  it("applies untagged rules to every subscription", () => {
    expect(ruleMatches(rule("r"), [], minor)).toBeTruthy();
  });

  it("requires RELEASES in the rule's events (Slice 08)", () => {
    expect(ruleMatches(rule("r", { events: ["DEPENDENCY_UPDATES"] }), [], major)).toBeFalsy();
    expect(ruleMatches(rule("r", { events: [] }), [], major)).toBeFalsy();
    expect(
      ruleMatches(rule("r", { events: ["DEPENDENCY_PULL_REQUESTS", "RELEASES"] }), [], major),
    ).toBeTruthy();
  });

  it("requires the rule's tag on the subscription", () => {
    expect(ruleMatches(rule("r", { tagId: "t1" }), ["t2"], minor)).toBeFalsy();
    expect(ruleMatches(rule("r", { tagId: "t1" }), ["t2", "t1"], minor)).toBeTruthy();
  });

  it("honors onlyMajorReleases", () => {
    expect(ruleMatches(rule("r", { onlyMajorReleases: true }), [], minor)).toBeFalsy();
    expect(ruleMatches(rule("r", { onlyMajorReleases: true }), [], major)).toBeTruthy();
  });

  it("never queues EMAIL_DIGEST rules (no digest sender yet)", () => {
    expect(ruleMatches(rule("r", { channel: "EMAIL_DIGEST" }), [], major)).toBeFalsy();
  });

  it("Slice 05 acceptance: a Critical + major-only rule fires for v2.0.0 and skips v2.0.1", () => {
    const critical = subscriber("u1", {
      tagIds: ["critical"],
      rules: [rule("r1", { tagId: "critical", onlyMajorReleases: true })],
    });
    const v200 = release("v2.0.0", 5, { tagName: "v2.0.0", semverType: "MAJOR" });
    const v201 = release("v2.0.1", 6, { tagName: "v2.0.1", semverType: "PATCH" });

    expect(planFanOut([critical], [v200]).notifications).toStrictEqual([
      { ruleId: "r1", releaseId: "v2.0.0", userId: "u1" },
    ]);
    expect(planFanOut([critical], [v201]).notifications).toStrictEqual([]);
    // Untagged subscriptions never match a tag-scoped rule.
    expect(planFanOut([{ ...critical, tagIds: [] }], [v200]).notifications).toStrictEqual([]);
  });
});

describe(planFanOut, () => {
  const stable = release("s", 3);
  const pre = release("p", 4, { isPrerelease: true, semverType: "PRERELEASE" });

  it("skips pre-releases unless the subscription includes them", () => {
    const plan = planFanOut(
      [subscriber("u1"), subscriber("u2", { includePrereleases: true })],
      [pre, stable],
    );
    expect(plan.states).toStrictEqual([
      { userId: "u1", releaseId: "s" },
      { userId: "u2", releaseId: "p" },
      { userId: "u2", releaseId: "s" },
    ]);
    expect(plan.deliveries.map((d) => [d.userId, d.releases.map((r) => r.id)])).toStrictEqual([
      ["u1", ["s"]],
      ["u2", ["p", "s"]],
    ]);
  });

  it("omits subscribers with nothing visible", () => {
    const plan = planFanOut([subscriber("u1")], [pre]);
    expect(plan).toStrictEqual({ states: [], deliveries: [], notifications: [] });
  });

  it("caps per subscriber after the pre-release filter", () => {
    const fresh = [
      release("p1", 9, { isPrerelease: true }),
      release("p2", 8, { isPrerelease: true }),
      release("a", 7),
      release("b", 6),
    ];
    const plan = planFanOut([subscriber("u1")], fresh, 1);
    expect(plan.states).toStrictEqual([{ userId: "u1", releaseId: "a" }]);
  });

  it("queues one notification per matching rule and visible release", () => {
    const major = release("m", 5, { semverType: "MAJOR" });
    const plan = planFanOut(
      [
        subscriber("u1", {
          tagIds: ["t1"],
          rules: [
            rule("all"),
            rule("major", { onlyMajorReleases: true }),
            rule("other-tag", { tagId: "t9" }),
            rule("app", { channel: "IN_APP" }),
          ],
        }),
      ],
      [major, stable],
    );
    expect(plan.notifications).toStrictEqual([
      { ruleId: "all", releaseId: "m", userId: "u1" },
      { ruleId: "major", releaseId: "m", userId: "u1" },
      { ruleId: "all", releaseId: "s", userId: "u1" },
    ]);
  });
});

describe("notification level and snooze (Slice 07)", () => {
  const now = new Date("2026-10-20T12:00:00Z");
  const major = release("m", 5, { semverType: "MAJOR" });
  const minor = release("n", 4, { semverType: "MINOR" });
  const patch = release("p", 3, { semverType: "PATCH" });
  const commit = release("c", 2, { semverType: "OTHER" });
  const pre = release("rc", 1, { semverType: "PRERELEASE", isPrerelease: true });

  it("passesNotificationLevel: ALL keeps everything, NONE nothing", () => {
    for (const r of [major, minor, patch, commit, pre]) {
      expect(passesNotificationLevel("ALL", r)).toBeTruthy();
      expect(passesNotificationLevel(undefined, r)).toBeTruthy();
      expect(passesNotificationLevel("NONE", r)).toBeFalsy();
    }
  });

  it("passesNotificationLevel: MINOR_AND_UP skips patch, pre-release and other (commits)", () => {
    expect(
      [major, minor, patch, commit, pre].map((r) => passesNotificationLevel("MINOR_AND_UP", r)),
    ).toStrictEqual([true, true, false, false, false]);
  });

  it("passesNotificationLevel: MAJOR_ONLY keeps major releases only", () => {
    expect(
      [major, minor, patch, commit, pre].map((r) => passesNotificationLevel("MAJOR_ONLY", r)),
    ).toStrictEqual([true, false, false, false, false]);
    // A pre-release flagged on GitHub never counts as major, whatever its tag says.
    expect(
      passesNotificationLevel(
        "MAJOR_ONLY",
        release("x", 1, { semverType: "MAJOR", isPrerelease: true }),
      ),
    ).toBeFalsy();
  });

  it("isSnoozed only while snoozedUntil lies in the future", () => {
    expect(isSnoozed(null, now)).toBeFalsy();
    expect(isSnoozed(undefined, now)).toBeFalsy();
    expect(isSnoozed(new Date("2026-10-20T12:00:01Z"), now)).toBeTruthy();
    expect(isSnoozed(new Date("2026-10-20T12:00:00Z"), now)).toBeFalsy();
    expect(isSnoozed(new Date("2026-10-19T00:00:00Z"), now)).toBeFalsy();
  });

  it("mayNotify combines both checks", () => {
    expect(mayNotify(subscriber("u"), patch, now)).toBeTruthy();
    expect(mayNotify(subscriber("u", { notificationLevel: "MAJOR_ONLY" }), patch, now)).toBeFalsy();
    expect(
      mayNotify(subscriber("u", { snoozedUntil: new Date("2026-10-21T00:00:00Z") }), major, now),
    ).toBeFalsy();
  });

  it("planFanOut skips notification jobs but keeps unread states and deliveries", () => {
    const rules = [rule("r1")];
    const plan = planFanOut(
      [
        subscriber("all", { rules }),
        subscriber("major-only", { rules, notificationLevel: "MAJOR_ONLY" }),
        subscriber("muted", { rules, notificationLevel: "NONE" }),
        subscriber("snoozed", { rules, snoozedUntil: new Date("2026-10-27T12:00:00Z") }),
        subscriber("snooze-over", { rules, snoozedUntil: new Date("2026-10-19T12:00:00Z") }),
      ],
      [major, minor],
      10,
      now,
    );
    // Everyone still gets both releases as unread, with SSE deliveries.
    expect(plan.states).toHaveLength(10);
    expect(plan.deliveries.map((d) => d.userId)).toStrictEqual([
      "all",
      "major-only",
      "muted",
      "snoozed",
      "snooze-over",
    ]);
    expect(plan.notifications).toStrictEqual([
      { ruleId: "r1", releaseId: "m", userId: "all" },
      { ruleId: "r1", releaseId: "n", userId: "all" },
      { ruleId: "r1", releaseId: "m", userId: "major-only" },
      { ruleId: "r1", releaseId: "m", userId: "snooze-over" },
      { ruleId: "r1", releaseId: "n", userId: "snooze-over" },
    ]);
  });

  it("the level is per subscriber: a second subscriber of the same repository is unaffected", () => {
    const plan = planFanOut(
      [
        subscriber("quiet", { rules: [rule("q")], notificationLevel: "NONE" }),
        subscriber("loud", { rules: [rule("l")] }),
      ],
      [patch],
      10,
      now,
    );
    expect(plan.notifications).toStrictEqual([{ ruleId: "l", releaseId: "p", userId: "loud" }]);
  });
});

describe(rateLimitDelayMs, () => {
  const now = new Date("2026-10-31T12:00:00Z");

  it("waits until the reset plus a second of margin", () => {
    expect(rateLimitDelayMs(new Date("2026-10-31T12:10:00Z"), now)).toBe(10 * 60_000 + 1000);
  });

  it("falls back to a minute without a reset header", () => {
    expect(rateLimitDelayMs(null, now)).toBe(60_000);
  });

  it("clamps to [5 s, 1 h]", () => {
    expect(rateLimitDelayMs(new Date("2026-10-31T11:00:00Z"), now)).toBe(5000);
    expect(rateLimitDelayMs(new Date("2026-10-31T15:00:00Z"), now)).toBe(60 * 60_000);
  });
});

describe(dueRepositoriesWhere, () => {
  const now = new Date("2026-10-31T12:00:00Z");
  const ago = (ms: number) => new Date(now.getTime() - ms);

  it("requires a subscriber and splits by poll status", () => {
    expect(dueRepositoriesWhere(now)).toStrictEqual({
      subscriptions: { some: {} },
      OR: [
        {
          pollStatus: "IDLE",
          OR: [{ lastPolledAt: null }, { lastPolledAt: { lt: ago(REPOLL_AFTER_MS) } }],
        },
        {
          pollStatus: "POLLING",
          updatedAt: { lt: ago(STALE_POLLING_MS) },
          OR: [{ lastPolledAt: null }, { lastPolledAt: { lt: ago(REPOLL_AFTER_MS) } }],
        },
        {
          pollStatus: "ERROR",
          OR: [{ lastPolledAt: null }, { lastPolledAt: { lt: ago(ERROR_REPOLL_AFTER_MS) } }],
        },
      ],
    });
  });

  it("respects custom repollAfterMs while keeping ERROR at least ERROR_REPOLL_AFTER_MS", () => {
    const customMs = 12 * 60_000;
    expect(dueRepositoriesWhere(now, customMs)).toStrictEqual({
      subscriptions: { some: {} },
      OR: [
        {
          pollStatus: "IDLE",
          OR: [{ lastPolledAt: null }, { lastPolledAt: { lt: ago(customMs) } }],
        },
        {
          pollStatus: "POLLING",
          updatedAt: { lt: ago(STALE_POLLING_MS) },
          OR: [{ lastPolledAt: null }, { lastPolledAt: { lt: ago(customMs) } }],
        },
        {
          pollStatus: "ERROR",
          OR: [{ lastPolledAt: null }, { lastPolledAt: { lt: ago(ERROR_REPOLL_AFTER_MS) } }],
        },
      ],
    });

    const longMs = 12 * 60 * 60_000;
    expect(dueRepositoriesWhere(now, longMs)).toStrictEqual({
      subscriptions: { some: {} },
      OR: [
        { pollStatus: "IDLE", OR: [{ lastPolledAt: null }, { lastPolledAt: { lt: ago(longMs) } }] },
        {
          pollStatus: "POLLING",
          updatedAt: { lt: ago(STALE_POLLING_MS) },
          OR: [{ lastPolledAt: null }, { lastPolledAt: { lt: ago(longMs) } }],
        },
        {
          pollStatus: "ERROR",
          OR: [{ lastPolledAt: null }, { lastPolledAt: { lt: ago(longMs) } }],
        },
      ],
    });
  });
});
