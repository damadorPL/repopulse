import { beforeEach, describe, expect, it, vi } from "vitest";

const prisma = {
  repository: { findMany: vi.fn() },
  userSubscription: { findMany: vi.fn() },
  release: { findMany: vi.fn(), groupBy: vi.fn(), count: vi.fn(), aggregate: vi.fn() },
  tag: { findMany: vi.fn() },
};

vi.mock("@repopulse/db", () => ({ prisma }));
vi.mock("@/server/backfill-settings", () => ({
  getBackfillConfig: vi.fn(async () => ({ hardCap: 1000 })),
}));

const { getRepositoryActivity, getRepositorySettings, parseRepoSegment } =
  await import("./repository-settings");
const { visibleReleasesWhere, visibleReleasesWhereForSubscriptions } = await import("./feed");

const USER = "user_1";

const subscriptionRow = (extra: Record<string, unknown> = {}) => ({
  id: "sub_1",
  includePrereleases: false,
  trackMode: "RELEASES",
  trackPaths: false,
  watchedPaths: [],
  isPinned: true,
  note: "Blocked on v16",
  notificationLevel: "MAJOR_ONLY",
  snoozedUntil: null,
  currentVersion: null,
  createdAt: new Date("2026-10-01T00:00:00Z"),
  tags: [],
  repository: {
    id: "repo_1",
    owner: "vercel",
    name: "next.js",
    fullName: "vercel/next.js",
    avatarUrl: null,
    htmlUrl: "https://github.com/vercel/next.js",
    description: null,
    starsCount: 1,
    lastPolledAt: null,
    pollStatus: "IDLE",
    backfillStatus: "DONE",
    backfillNextPage: null,
    backfillTarget: 100,
    _count: { releases: 2 },
    releases: [
      {
        id: "r2",
        tagName: "v16.0.0",
        semverType: "MAJOR",
        publishedAt: new Date("2026-10-20T00:00:00Z"),
        isPrerelease: false,
        source: "RELEASE",
      },
    ],
  },
  ...extra,
});

describe("repository-settings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.repository.findMany.mockResolvedValue([{ id: "repo_1", fullName: "vercel/next.js" }]);
    prisma.userSubscription.findMany.mockResolvedValue([subscriptionRow()]);
    prisma.release.groupBy.mockResolvedValue([]);
    prisma.release.findMany.mockResolvedValue([]);
    prisma.tag.findMany.mockResolvedValue([
      { id: "t2", name: "zeta", slug: "zeta", colorHex: "#000000" },
      { id: "t1", name: "Alpha", slug: "alpha", colorHex: "#FFFFFF" },
    ]);
  });

  describe("parseRepoSegment", () => {
    it("accepts GitHub names and decodes percent-encoding", () => {
      expect(parseRepoSegment("next.js")).toBe("next.js");
      expect(parseRepoSegment("my%2Drepo")).toBe("my-repo");
    });

    it("rejects anything else", () => {
      expect(parseRepoSegment("..")).toBeNull();
      expect(parseRepoSegment("a%2Fb")).toBeNull();
      expect(parseRepoSegment("%E0%A4%A")).toBeNull();
      expect(parseRepoSegment("x".repeat(101))).toBeNull();
    });
  });

  describe("getRepositorySettings", () => {
    it("resolves the repository case-insensitively, then only the signed-in user's subscription", async () => {
      const settings = await getRepositorySettings(USER, "Vercel", "Next.js");

      expect(prisma.repository.findMany).toHaveBeenCalledWith({
        where: { fullName: { equals: "Vercel/Next.js", mode: "insensitive" } },
        take: 5,
        select: { id: true, fullName: true },
      });
      expect(prisma.userSubscription.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { repositoryId: "repo_1", userId: USER } }),
      );
      expect(prisma.tag.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { userId: USER } }),
      );
      expect(settings).toMatchObject({
        subscriptionId: "sub_1",
        isPinned: true,
        note: "Blocked on v16",
        notificationLevel: "MAJOR_ONLY",
        hardCap: 1000,
        repository: { fullName: "vercel/next.js" },
        latestRelease: { id: "r2" },
        latestActivityAt: new Date("2026-10-20T00:00:00Z"),
      });
      expect(settings?.allTags.map((t) => t.name)).toStrictEqual(["Alpha", "zeta"]);
    });

    it("returns null when the user does not subscribe (e.g. only another user does)", async () => {
      prisma.userSubscription.findMany.mockResolvedValue([]);
      await expect(getRepositorySettings(USER, "vercel", "next.js")).resolves.toBeNull();
    });

    it.each(["TAG", "PRERELEASE"])(
      "keeps the latest stable release behind more than 20 excluded %s rows",
      async (kind) => {
        const [stable] = subscriptionRow().repository.releases;
        if (!stable) {
          throw new Error("Expected stable release fixture");
        }
        const hidden = Array.from({ length: 25 }, (_, i) => ({
          ...stable,
          id: `hidden_${i}`,
          source: kind === "TAG" ? "TAG" : "RELEASE",
          isPrerelease: kind === "PRERELEASE",
          publishedAt: new Date("2026-11-01T00:00:00Z"),
        }));
        prisma.userSubscription.findMany.mockImplementation(
          async ({
            select,
          }: {
            select: {
              repository: {
                select: {
                  releases: {
                    where: { AND?: unknown[] };
                    take: number;
                  };
                };
              };
            };
          }) => {
            const selection = select.repository.select.releases;
            // A visibility predicate must be applied before the database's limit.
            const visible = Boolean(selection.where.AND?.[0]);
            const candidates = visible ? [stable] : [...hidden, stable];
            return [
              {
                ...subscriptionRow(),
                repository: {
                  ...subscriptionRow().repository,
                  releases: candidates.slice(0, selection.take),
                },
              },
            ];
          },
        );
        const settings = await getRepositorySettings(USER, "vercel", "next.js");
        expect(settings?.latestRelease?.id).toBe(stable.id);
        expect(settings?.latestActivityAt).toStrictEqual(stable.publishedAt);
        const firstCall = prisma.userSubscription.findMany.mock.calls[0] as
          | [
              {
                select: {
                  repository: { select: { releases: { where: { AND: unknown[] }; take: number } } };
                };
              },
            ]
          | undefined;
        const selection = firstCall?.[0].select.repository.select.releases;
        expect(selection?.where.AND).toStrictEqual([
          visibleReleasesWhere(USER),
          { source: { in: ["RELEASE", "TAG"] } },
        ]);
        expect(selection?.take).toBe(1);
      },
    );

    it("returns null for an unknown repository without looking for subscriptions", async () => {
      prisma.repository.findMany.mockResolvedValue([]);
      await expect(getRepositorySettings(USER, "nobody", "nothing")).resolves.toBeNull();
      expect(prisma.userSubscription.findMany).not.toHaveBeenCalled();
    });

    it("ignores ILIKE underscore wildcard mismatches", async () => {
      prisma.repository.findMany.mockResolvedValue([
        { id: "repo_other", fullName: "my-org/next.js" },
      ]);
      await expect(getRepositorySettings(USER, "my_org", "next.js")).resolves.toBeNull();
      expect(prisma.userSubscription.findMany).not.toHaveBeenCalled();
    });

    it("returns null for invalid route segments without querying", async () => {
      await expect(getRepositorySettings(USER, "..", "x")).resolves.toBeNull();
      expect(prisma.repository.findMany).not.toHaveBeenCalled();
    });

    it("computes the version status from visible releases only", async () => {
      prisma.userSubscription.findMany.mockResolvedValue([
        subscriptionRow({ currentVersion: "v15.0.0" }),
      ]);
      prisma.release.findMany.mockResolvedValue([
        {
          repositoryId: "repo_1",
          tagName: "v16.0.0",
          publishedAt: new Date("2026-10-20T00:00:00Z"),
          semverType: "MAJOR",
        },
        {
          repositoryId: "repo_1",
          tagName: "v15.1.0",
          publishedAt: new Date("2026-09-20T00:00:00Z"),
          semverType: "MINOR",
        },
        {
          repositoryId: "repo_1",
          tagName: "v15.0.0",
          publishedAt: new Date("2026-08-20T00:00:00Z"),
          semverType: "MAJOR",
        },
      ]);
      const settings = await getRepositorySettings(USER, "vercel", "next.js");
      expect(settings?.versionStatus).toStrictEqual({ behind: 2, major: 1, matched: true });
      const versionQuery = prisma.release.findMany.mock.calls.find(
        ([args]) => "take" in args && args.take === 5000,
      )?.[0];
      expect(versionQuery.where.AND[0]).toStrictEqual(
        visibleReleasesWhereForSubscriptions(USER, [
          {
            repositoryId: "repo_1",
            includePrereleases: false,
            trackMode: "RELEASES",
            trackPaths: false,
            tagSlugs: [],
          },
        ]),
      );
    });
  });

  describe("getRepositoryActivity", () => {
    it("reads through visibleReleasesWhere for the window, the total and the oldest row", async () => {
      const now = new Date("2026-11-02T12:00:00Z");
      prisma.release.findMany.mockResolvedValue([
        {
          id: "r1",
          publishedAt: new Date("2026-10-20T00:00:00Z"),
          source: "RELEASE",
          semverType: "MAJOR",
        },
      ]);
      prisma.release.aggregate.mockResolvedValue({
        _count: { _all: 42 },
        _min: { publishedAt: new Date("2024-01-01T00:00:00Z") },
      });

      const activity = await getRepositoryActivity(USER, "repo_1", now);

      const visible = {
        AND: [visibleReleasesWhere(USER, { repositoryId: "repo_1" }), { repositoryId: "repo_1" }],
      };
      expect(prisma.release.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            AND: [
              visible,
              { publishedAt: { gte: new Date(now.getTime() - 371 * 24 * 60 * 60 * 1000) } },
            ],
          },
          take: 5001,
        }),
      );
      expect(prisma.release.aggregate).toHaveBeenCalledWith({
        where: visible,
        _count: { _all: true },
        _min: { publishedAt: true },
      });
      expect(prisma.release.count).not.toHaveBeenCalled();
      expect(activity).toStrictEqual({
        items: [
          { id: "r1", at: "2026-10-20T00:00:00.000Z", source: "RELEASE", semverType: "MAJOR" },
        ],
        truncated: false,
        total: 42,
        firstStoredAt: new Date("2024-01-01T00:00:00Z"),
      });
    });

    it("caps the items and flags truncation, using flat visibility when subscription is supplied", async () => {
      const rows = Array.from({ length: 5001 }, (_, i) => ({
        id: `r${i}`,
        publishedAt: new Date(Date.UTC(2026, 9, 1, 0, 0, i)),
        source: "COMMIT",
        semverType: "OTHER",
      }));
      prisma.release.findMany.mockResolvedValue(rows);
      prisma.release.aggregate.mockResolvedValue({
        _count: { _all: 9000 },
        _min: { publishedAt: null },
      });
      const sub = {
        repositoryId: "repo_1",
        includePrereleases: false,
        trackMode: "NONE" as const,
        trackPaths: true,
        tagSlugs: [],
      };
      const activity = await getRepositoryActivity(
        USER,
        "repo_1",
        new Date("2026-11-02T12:00:00Z"),
        sub,
      );
      expect(prisma.release.aggregate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            AND: [visibleReleasesWhereForSubscriptions(USER, [sub]), { repositoryId: "repo_1" }],
          },
        }),
      );
      expect(activity.items).toHaveLength(5000);
      expect(activity.truncated).toBeTruthy();
    });
  });
});
