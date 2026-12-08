import { describe, expect, it } from "vitest";

import { addDependencyProjectsInput, dependencySettingsInput } from "./dependency-settings-schema";

describe("addDependencyProjectsInput validation", () => {
  it("accepts subscriptions and URLs with defaults", () => {
    const parsed = addDependencyProjectsInput.parse({
      sources: [{ subscriptionId: "s1" }, { repoUrlOrSlug: " vercel/next.js " }],
    });
    expect(parsed).toStrictEqual({
      sources: [{ subscriptionId: "s1" }, { repoUrlOrSlug: "vercel/next.js" }],
      updateMode: "NOTIFY",
      notifyOnFirstScan: false,
    });
  });

  it("rejects empty, too many, unknown keys and mixed sources", () => {
    expect(addDependencyProjectsInput.safeParse({ sources: [] }).success).toBeFalsy();
    const many = Array.from({ length: 21 }, (_, i) => ({ subscriptionId: `s${i}` }));
    expect(addDependencyProjectsInput.safeParse({ sources: many }).success).toBeFalsy();
    expect(
      addDependencyProjectsInput.safeParse({ sources: [{ subscriptionId: "s1" }], extra: true })
        .success,
    ).toBeFalsy();
    expect(
      addDependencyProjectsInput.safeParse({
        sources: [{ subscriptionId: "s1", repoUrlOrSlug: "a/b" }],
      }).success,
    ).toBeFalsy();
    expect(
      addDependencyProjectsInput.safeParse({
        sources: [{ subscriptionId: "s1" }],
        updateMode: "YOLO",
      }).success,
    ).toBeFalsy();
  });
});

describe("dependencySettingsInput validation", () => {
  it("validates ranges and the scan interval", () => {
    expect(
      dependencySettingsInput.safeParse({
        projectId: "p",
        minReleaseAgeDays: 30,
        maxOpenPrs: 20,
        scanIntervalHours: 48,
      }).success,
    ).toBeTruthy();
    expect(
      dependencySettingsInput.safeParse({ projectId: "p", minReleaseAgeDays: 31 }).success,
    ).toBeFalsy();
    expect(
      dependencySettingsInput.safeParse({ projectId: "p", maxOpenPrs: 0 }).success,
    ).toBeFalsy();
    expect(
      dependencySettingsInput.safeParse({ projectId: "p", scanIntervalHours: 7 }).success,
    ).toBeFalsy();
  });

  it("rejects multiline commit prefixes and unknown fields", () => {
    expect(
      dependencySettingsInput.safeParse({ projectId: "p", commitPrefix: "a\nb" }).success,
    ).toBeFalsy();
    expect(dependencySettingsInput.safeParse({ projectId: "p", userId: "u2" }).success).toBeFalsy();
  });
});
