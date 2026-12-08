import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as DbModule from "@repopulse/db";

const makeErrorClass = (name: string) =>
  class extends Error {
    override name = name;
  };

const UnauthorizedError = makeErrorClass("UnauthorizedError");
const ForbiddenError = makeErrorClass("ForbiddenError");

const currentUser = { id: "u1" };

const prisma = {
  release: { findFirst: vi.fn() },
  userReleaseState: { upsert: vi.fn(), updateMany: vi.fn() },
  tag: { findMany: vi.fn() },
  userSubscription: { findMany: vi.fn() },
};

vi.mock("@/lib/auth", () => ({
  UnauthorizedError,
  ForbiddenError,
  getCurrentUserOrThrow: vi.fn(async () => currentUser),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@repopulse/db", async (importOriginal) => {
  const actual = await importOriginal<typeof DbModule>();
  return { ...actual, prisma };
});
vi.mock("@repopulse/github", () => ({
  GitHubRateLimitError: makeErrorClass("GitHubRateLimitError"),
  GitHubRepositoryNotFoundError: makeErrorClass("GitHubRepositoryNotFoundError"),
  InvalidRepositoryInputError: makeErrorClass("InvalidRepositoryInputError"),
}));

const { revalidatePath } = await import("next/cache");
const { buildFeedWhereForSubscriptions, visibleReleasesWhere } =
  await import("@/server/queries/feed");
const { markAllReadAction, toggleReleaseReadAction } = await import("./release-state");

describe("release-state actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("toggleReleaseReadAction", () => {
    it("returns NOT_FOUND when release is not visible to the user (unsubscribed or hidden)", async () => {
      prisma.release.findFirst.mockResolvedValueOnce(null);
      const result = await toggleReleaseReadAction({ releaseId: "rel-hidden", isRead: true });
      expect(result).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
      expect(prisma.release.findFirst).toHaveBeenCalledWith({
        where: { AND: [{ id: "rel-hidden" }, visibleReleasesWhere("u1")] },
        select: { id: true },
      });
      expect(prisma.userReleaseState.upsert).not.toHaveBeenCalled();
    });

    it("upserts readAt Date when marking read and null when marking unread", async () => {
      prisma.release.findFirst.mockResolvedValue({ id: "rel1" });

      const readRes = await toggleReleaseReadAction({ releaseId: "rel1", isRead: true });
      expect(readRes).toStrictEqual({ ok: true, data: { releaseId: "rel1", isRead: true } });
      expect(prisma.userReleaseState.upsert).toHaveBeenCalledWith({
        where: { userId_releaseId: { userId: "u1", releaseId: "rel1" } },
        create: { userId: "u1", releaseId: "rel1", isRead: true, readAt: expect.any(Date) },
        update: { isRead: true, readAt: expect.any(Date) },
      });

      const unreadRes = await toggleReleaseReadAction({ releaseId: "rel1", isRead: false });
      expect(unreadRes).toStrictEqual({ ok: true, data: { releaseId: "rel1", isRead: false } });
      expect(prisma.userReleaseState.upsert).toHaveBeenLastCalledWith({
        where: { userId_releaseId: { userId: "u1", releaseId: "rel1" } },
        create: { userId: "u1", releaseId: "rel1", isRead: false, readAt: null },
        update: { isRead: false, readAt: null },
      });
      expect(revalidatePath).toHaveBeenCalledTimes(2);
    });

    it("skips revalidation when skipRevalidate is true", async () => {
      prisma.release.findFirst.mockResolvedValue({ id: "rel1" });
      const skipped = await toggleReleaseReadAction({
        releaseId: "rel1",
        isRead: true,
        skipRevalidate: true,
      });
      expect(skipped).toStrictEqual({ ok: true, data: { releaseId: "rel1", isRead: true } });
      expect(revalidatePath).not.toHaveBeenCalled();
    });
  });

  describe("markAllReadAction", () => {
    it("updates unread release states scoped to the user and subscription visibility filters", async () => {
      prisma.tag.findMany.mockResolvedValueOnce([
        {
          id: "t1",
          name: "Frontend",
          slug: "frontend",
          colorHex: "#3B82F6",
          subscriptions: [{ subscriptionId: "sub1" }],
        },
      ]);
      prisma.userSubscription.findMany.mockResolvedValueOnce([
        {
          id: "sub1",
          repositoryId: "repo1",
          includePrereleases: false,
          trackMode: "RELEASES",
          trackPaths: false,
          currentVersion: null,
          repository: {
            id: "repo1",
            owner: "acme",
            name: "react",
            fullName: "acme/react",
            avatarUrl: null,
            htmlUrl: "https://github.com/acme/react",
          },
          tags: [{ tagId: "t1" }],
        },
      ]);
      prisma.userReleaseState.updateMany.mockResolvedValueOnce({ count: 4 });
      const filters = { tagSlug: "frontend", semverType: "MAJOR" as const, searchQuery: "react" };

      const result = await markAllReadAction(filters);
      expect(result).toStrictEqual({ ok: true, data: { count: 4 } });
      expect(prisma.userReleaseState.updateMany).toHaveBeenCalledWith({
        where: {
          userId: "u1",
          isRead: false,
          release: buildFeedWhereForSubscriptions(
            "u1",
            filters,
            [
              {
                repositoryId: "repo1",
                includePrereleases: false,
                trackMode: "RELEASES",
                trackPaths: false,
                tagSlugs: ["frontend"],
                fullName: "acme/react",
                tagNames: ["Frontend"],
              },
            ],
            { omitOnlyUnread: true, assumeUserStateExists: true },
          ),
        },
        data: { isRead: true, readAt: expect.any(Date) },
      });

      // Short-circuits when no subscription matches without hitting userReleaseState.updateMany.
      prisma.tag.findMany.mockResolvedValueOnce([]);
      prisma.userSubscription.findMany.mockResolvedValueOnce([]);
      prisma.userReleaseState.updateMany.mockClear();
      await expect(markAllReadAction({})).resolves.toStrictEqual({ ok: true, data: { count: 0 } });
      expect(prisma.userReleaseState.updateMany).not.toHaveBeenCalled();
    });

    it("uses $queryRaw searchVector matching IDs when searchQuery and $queryRaw are present", async () => {
      const queryRaw = vi.fn().mockResolvedValueOnce([{ id: "rel-a" }, { id: "rel-b" }]);
      (prisma as { $queryRaw?: unknown }).$queryRaw = queryRaw;
      try {
        prisma.tag.findMany.mockResolvedValueOnce([]);
        prisma.userSubscription.findMany.mockResolvedValueOnce([
          {
            id: "sub1",
            repositoryId: "repo1",
            includePrereleases: false,
            trackMode: "RELEASES",
            trackPaths: false,
            currentVersion: null,
            repository: {
              id: "repo1",
              owner: "acme",
              name: "react",
              fullName: "acme/react",
              avatarUrl: null,
              htmlUrl: "https://github.com/acme/react",
            },
            tags: [],
          },
        ]);
        prisma.userReleaseState.updateMany.mockResolvedValueOnce({ count: 2 });

        const result = await markAllReadAction({ searchQuery: "hooks" });
        expect(result).toStrictEqual({ ok: true, data: { count: 2 } });
        expect(queryRaw).toHaveBeenCalledOnce();
        expect(prisma.userReleaseState.updateMany).toHaveBeenCalledWith({
          where: { userId: "u1", isRead: false, releaseId: { in: ["rel-a", "rel-b"] } },
          data: { isRead: true, readAt: expect.any(Date) },
        });
      } finally {
        delete (prisma as { $queryRaw?: unknown }).$queryRaw;
      }
    });
  });
});
