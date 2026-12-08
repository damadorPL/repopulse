import { beforeEach, describe, expect, it, vi } from "vitest";

const prisma = {
  notificationRule: { findMany: vi.fn() },
};

vi.mock("@repopulse/db", () => ({ prisma }));

const { getNotificationRules } = await import("./notifications");

describe("getNotificationRules", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("queries the user's rules, normalizes events, and masks destinations", async () => {
    const createdAt = new Date("2026-11-01T00:00:00Z");
    prisma.notificationRule.findMany.mockResolvedValueOnce([
      {
        id: "r1",
        channel: "DISCORD_WEBHOOK",
        destinationUrl: "https://discord.com/api/webhooks/123456/super-secret-token",
        onlyMajorReleases: false,
        events: ["DEPENDENCY_PULL_REQUESTS", "RELEASES"],
        enabled: true,
        createdAt,
        tag: null,
      },
      {
        id: "r2",
        channel: "EMAIL_INSTANT",
        destinationUrl: null,
        onlyMajorReleases: true,
        events: ["RELEASES"],
        enabled: true,
        createdAt,
        tag: null,
      },
      {
        id: "r3",
        channel: "EMAIL_INSTANT",
        destinationUrl: "alerts@example.com",
        onlyMajorReleases: false,
        events: ["RELEASES"],
        enabled: true,
        createdAt,
        tag: null,
      },
    ]);

    const rules = await getNotificationRules("u1");
    expect(prisma.notificationRule.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: "u1" } }),
    );
    const [discordRule, , customEmailRule] = rules;
    expect(discordRule?.destination).not.toContain("super-secret-token");
    expect(customEmailRule?.destination).toBe("alerts@example.com");
    expect(rules.every((rule) => !("destinationUrl" in rule))).toBeTruthy();
    expect(
      rules.map((rule) => ({ events: rule.events, usesAccountEmail: rule.usesAccountEmail })),
    ).toStrictEqual([
      { events: ["RELEASES", "DEPENDENCY_PULL_REQUESTS"], usesAccountEmail: false },
      { events: ["RELEASES"], usesAccountEmail: true },
      { events: ["RELEASES"], usesAccountEmail: false },
    ]);
  });
});
