import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as GithubModule from "@repopulse/github";

const makeErrorClass = (name: string) =>
  class extends Error {
    override name = name;
  };

const UnauthorizedError = makeErrorClass("UnauthorizedError");
const ForbiddenError = makeErrorClass("ForbiddenError");
const GitHubRepositoryNotFoundError = makeErrorClass("GitHubRepositoryNotFoundError");
const GitHubRateLimitError = makeErrorClass("GitHubRateLimitError");
const InvalidRepositoryInputError = makeErrorClass("InvalidRepositoryInputError");

const currentUser = { id: "u1", githubAccessTokenEncrypted: "enc(ghp_test)" };

const prisma = {
  repository: { findMany: vi.fn(), findUnique: vi.fn(), upsert: vi.fn(), updateMany: vi.fn() },
  release: { createMany: vi.fn(), findMany: vi.fn(), count: vi.fn() },
  userSubscription: {
    upsert: vi.fn(),
    findFirst: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    deleteMany: vi.fn(),
  },
  tag: { findMany: vi.fn() },
  subscriptionTag: { createMany: vi.fn() },
  userReleaseState: { createMany: vi.fn(), deleteMany: vi.fn() },
  $queryRaw: vi.fn(),
  $transaction: vi.fn(async (arg: unknown) => {
    if (typeof arg === "function") {
      return (arg as (tx: typeof prisma) => unknown)(prisma);
    }
    return Array.isArray(arg) ? await Promise.all(arg) : null;
  }),
};

const validateAndFetchRepo = vi.fn();
const fetchRepoTree = vi.fn();
const enqueueReleaseBackfill = vi.fn();
const syncCommitStates = vi.fn();
const needsPathImport = vi.fn();
const queueRepoImport = vi.fn();
const isRealtimeConfigured = vi.fn();
const decryptToken = vi.fn((val: string) => val.replace(/^enc\((?<inner>.*)\)$/u, "$<inner>"));

vi.mock("@/lib/auth", () => ({
  UnauthorizedError,
  ForbiddenError,
  getCurrentUserOrThrow: vi.fn(async () => currentUser),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/server", () => ({
  after: vi.fn((fn: () => void) => {
    fn();
  }),
}));
vi.mock("@repopulse/db", () => ({ prisma, decryptToken }));
vi.mock("@repopulse/github", async (importOriginal) => ({
  ...(await importOriginal<typeof GithubModule>()),
  GitHubRepositoryNotFoundError,
  GitHubRateLimitError,
  InvalidRepositoryInputError,
  validateAndFetchRepo,
  fetchRepoTree,
}));
vi.mock("@/server/backfill-queue", () => ({ enqueueReleaseBackfill }));
vi.mock("@/server/commit-states", () => ({ syncCommitStates, needsPathImport }));
vi.mock("@/server/realtime", () => ({ isRealtimeConfigured }));
vi.mock("@/server/repo-poll-queue", () => ({ queueRepoImport }));

const { getCurrentUserOrThrow } = await import("@/lib/auth");
const {
  addRepositoryAction,
  listRepositoryPathsAction,
  removeSubscriptionAction,
  updateSubscriptionSettingsAction,
  updateTrackModeAction,
} = await import("./repositories");

const baseRepoState = {
  id: "repo1",
  fullName: "acme/web",
  backfillStatus: "NONE" as const,
  lastTagsPolledAt: null,
  lastPathsPolledAt: null,
  polledPaths: [] as string[],
};

describe("repository actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCurrentUserOrThrow).mockResolvedValue(currentUser as never);
    isRealtimeConfigured.mockReturnValue(true);
    needsPathImport.mockReturnValue(false);
    syncCommitStates.mockResolvedValue({ matching: 0, unread: [], read: [], prune: [] });
    prisma.repository.findMany.mockResolvedValue([]);
    prisma.repository.findUnique.mockResolvedValue(baseRepoState);
    prisma.repository.upsert.mockResolvedValue(baseRepoState);
    prisma.repository.updateMany.mockResolvedValue({ count: 1 });
    prisma.userSubscription.upsert.mockResolvedValue({ id: "sub1" });
    prisma.userSubscription.deleteMany.mockResolvedValue({ count: 1 });
    prisma.$queryRaw.mockResolvedValue([]);
    prisma.release.findMany.mockResolvedValue([{ id: "rel1" }, { id: "rel2" }]);
    prisma.release.count.mockResolvedValue(2);
    validateAndFetchRepo.mockResolvedValue({
      repository: {
        githubRepoId: 100,
        owner: "acme",
        name: "web",
        fullName: "acme/web",
        description: "Desc",
        avatarUrl: null,
        htmlUrl: "https://github.com/acme/web",
        starsCount: 10,
      },
      releases: [{ githubReleaseId: 1, tagName: "v1.0.0" }],
      etag: 'W/"1"',
    });
  });

  describe("addRepositoryAction", () => {
    it("returns UNAUTHORIZED when signed out", async () => {
      vi.mocked(getCurrentUserOrThrow).mockRejectedValueOnce(
        new UnauthorizedError("Not signed in"),
      );
      const result = await addRepositoryAction({
        repoUrlOrSlug: "acme/web",
        includePrereleases: false,
        tagIds: [],
      });
      expect(result).toMatchObject({ ok: false, error: { code: "UNAUTHORIZED" } });
      expect(validateAndFetchRepo).not.toHaveBeenCalled();
    });

    it("validates empty slug, nothing-tracked combination, and invalid or too many watchedPaths", async () => {
      await expect(
        addRepositoryAction({ repoUrlOrSlug: "   ", includePrereleases: false, tagIds: [] }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "INVALID_INPUT" },
      });
      await expect(
        addRepositoryAction({
          repoUrlOrSlug: "acme/web",
          includePrereleases: false,
          trackMode: "NONE",
          trackPaths: false,
          tagIds: [],
        }),
      ).resolves.toMatchObject({ ok: false, error: { code: "INVALID_INPUT" } });
      await expect(
        addRepositoryAction({
          repoUrlOrSlug: "acme/web",
          includePrereleases: false,
          trackMode: "NONE",
          trackPaths: true,
          watchedPaths: ["../secret"],
          tagIds: [],
        }),
      ).resolves.toMatchObject({ ok: false, error: { code: "INVALID_INPUT" } });
      await expect(
        addRepositoryAction({
          repoUrlOrSlug: "acme/web",
          includePrereleases: false,
          trackPaths: true,
          watchedPaths: Array.from({ length: 51 }, (_, i) => `src/file-${i}.ts`),
          tagIds: [],
        }),
      ).resolves.toMatchObject({ ok: false, error: { code: "INVALID_INPUT" } });
      expect(validateAndFetchRepo).not.toHaveBeenCalled();
    });

    it("skips validateAndFetchRepo when the repository already exists with stored releases", async () => {
      prisma.repository.findMany.mockResolvedValueOnce([
        {
          ...baseRepoState,
          backfillStatus: "DONE",
          releases: [{ id: "rel-existing" }],
        },
      ]);

      const result = await addRepositoryAction({
        repoUrlOrSlug: "acme/web",
        includePrereleases: false,
        tagIds: [],
      });
      expect(result).toMatchObject({
        ok: true,
        data: { repositoryId: "repo1", subscriptionId: "sub1" },
      });
      expect(validateAndFetchRepo).not.toHaveBeenCalled();
      expect(prisma.repository.upsert).not.toHaveBeenCalled();
      expect(enqueueReleaseBackfill).not.toHaveBeenCalled();
    });

    it("ignores ILIKE underscore wildcard mismatches and passes BigInt githubRepoId + isDraft: false", async () => {
      prisma.repository.findMany.mockResolvedValueOnce([
        {
          ...baseRepoState,
          fullName: "my-org/web",
          backfillStatus: "DONE",
          releases: [{ id: "rel-other" }],
        },
      ]);

      await addRepositoryAction({
        repoUrlOrSlug: "my_org/web",
        includePrereleases: false,
        tagIds: [],
      });
      expect(validateAndFetchRepo).toHaveBeenCalledWith("my_org", "web", "ghp_test");
      expect(prisma.repository.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { githubRepoId: 100n },
          create: expect.objectContaining({ githubRepoId: 100n }),
        }),
      );
      expect(prisma.release.count).toHaveBeenCalledWith({
        where: { repositoryId: "repo1", isDraft: false, source: "RELEASE" },
      });
    });

    it("attaches only tags belonging to the current user", async () => {
      prisma.tag.findMany.mockResolvedValueOnce([{ id: "tag-mine" }]);

      await addRepositoryAction({
        repoUrlOrSlug: "acme/web",
        includePrereleases: false,
        tagIds: ["tag-mine", "tag-theirs"],
      });

      expect(prisma.tag.findMany).toHaveBeenCalledWith({
        where: { id: { in: ["tag-mine", "tag-theirs"] }, userId: "u1" },
        select: { id: true },
      });
      expect(prisma.subscriptionTag.createMany).toHaveBeenCalledWith({
        data: [{ subscriptionId: "sub1", tagId: "tag-mine" }],
        skipDuplicates: true,
      });
    });

    it("seeds initial userReleaseState respecting includePrereleases and trackMode, and queues backfill & imports", async () => {
      needsPathImport.mockReturnValueOnce(true);
      syncCommitStates.mockResolvedValueOnce({ matching: 3, unread: ["c1"], read: [], prune: [] });

      const result = await addRepositoryAction({
        repoUrlOrSlug: "acme/web",
        includePrereleases: true,
        trackMode: "TAGS_AND_COMMITS",
        trackPaths: true,
        watchedPaths: ["packages/db"],
        tagIds: [],
      });

      expect(result).toStrictEqual({
        ok: true,
        data: {
          subscriptionId: "sub1",
          repositoryId: "repo1",
          fullName: "acme/web",
          releasesCount: 2,
          commitsCount: 3,
          importingTags: true,
          importingPaths: true,
        },
      });
      expect(prisma.release.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            repositoryId: "repo1",
            isDraft: false,
            source: { in: ["RELEASE", "TAG"] },
          },
        }),
      );
      expect(prisma.userReleaseState.createMany).toHaveBeenCalledWith({
        data: [
          { userId: "u1", releaseId: "rel1" },
          { userId: "u1", releaseId: "rel2" },
        ],
        skipDuplicates: true,
      });
      expect(enqueueReleaseBackfill).toHaveBeenCalledWith(
        { repositoryId: "repo1", trigger: "add" },
        expect.any(Number),
      );
      expect(queueRepoImport).toHaveBeenCalledWith("repo1", "addRepositoryAction");
    });

    it("does not seed release states when trackMode is NONE", async () => {
      const result = await addRepositoryAction({
        repoUrlOrSlug: "acme/web",
        includePrereleases: false,
        trackMode: "NONE",
        trackPaths: true,
        watchedPaths: ["src"],
        tagIds: [],
      });
      expect(result).toMatchObject({ ok: true, data: { releasesCount: 0 } });
      expect(prisma.release.findMany).not.toHaveBeenCalled();
      expect(prisma.userReleaseState.createMany).not.toHaveBeenCalled();
    });

    it("maps P2002 unique constraint errors to CONFLICT", async () => {
      prisma.userSubscription.upsert.mockRejectedValueOnce({ code: "P2002" });
      const result = await addRepositoryAction({
        repoUrlOrSlug: "acme/web",
        includePrereleases: false,
        tagIds: [],
      });
      expect(result).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
    });
  });

  describe("updateTrackModeAction", () => {
    it("locks with FOR UPDATE and returns NOT_FOUND for another user's subscription", async () => {
      prisma.$queryRaw.mockResolvedValueOnce([]);
      const result = await updateTrackModeAction({
        subscriptionId: "sub-other",
        trackMode: "RELEASES",
        trackPaths: false,
      });
      expect(result).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
      const [lockCall] = prisma.$queryRaw.mock.calls;
      expect(((lockCall?.[0] as string[] | undefined) ?? []).join("")).toContain("FOR UPDATE");
    });

    it("rejects trackMode NONE with trackPaths false", async () => {
      const result = await updateTrackModeAction({
        subscriptionId: "sub1",
        trackMode: "NONE",
        trackPaths: false,
      });
      expect(result).toMatchObject({ ok: false, error: { code: "INVALID_INPUT" } });
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it("falls back to stored watchedPaths when input.watchedPaths is omitted", async () => {
      prisma.$queryRaw.mockResolvedValueOnce([
        {
          id: "sub1",
          repositoryId: "repo1",
          watchedPaths: ["docs", "apps/web"],
        },
      ]);
      needsPathImport.mockReturnValueOnce(true);

      const result = await updateTrackModeAction({
        subscriptionId: "sub1",
        trackMode: "NONE",
        trackPaths: true,
      });

      expect(result).toStrictEqual({
        ok: true,
        data: {
          subscriptionId: "sub1",
          trackMode: "NONE",
          trackPaths: true,
          watchedPaths: ["docs", "apps/web"],
          importingTags: false,
          importingPaths: true,
        },
      });
      expect(syncCommitStates).toHaveBeenCalledWith(prisma, "u1", "repo1", ["docs", "apps/web"]);
      expect(queueRepoImport).toHaveBeenCalledWith("repo1", "updateTrackModeAction");
    });
  });

  describe("removeSubscriptionAction", () => {
    it("returns NOT_FOUND when subscription does not belong to the user or was concurrently deleted", async () => {
      prisma.userSubscription.findFirst.mockResolvedValueOnce(null);
      const result = await removeSubscriptionAction({ subscriptionId: "sub-other" });
      expect(result).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
      expect(prisma.userSubscription.deleteMany).not.toHaveBeenCalled();

      prisma.userSubscription.findFirst.mockResolvedValueOnce({
        id: "sub1",
        repositoryId: "repo1",
      });
      prisma.userSubscription.deleteMany.mockResolvedValueOnce({ count: 0 });
      const concurrent = await removeSubscriptionAction({ subscriptionId: "sub1" });
      expect(concurrent).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
      expect(prisma.userReleaseState.deleteMany).not.toHaveBeenCalled();
    });

    it("deletes only the user's release states and subscription row in a transaction", async () => {
      prisma.userSubscription.findFirst.mockResolvedValueOnce({
        id: "sub1",
        repositoryId: "repo1",
      });
      prisma.userSubscription.deleteMany.mockResolvedValueOnce({ count: 1 });
      prisma.userReleaseState.deleteMany.mockResolvedValueOnce({ count: 3 });

      const result = await removeSubscriptionAction({ subscriptionId: "sub1" });
      expect(result).toStrictEqual({ ok: true, data: { subscriptionId: "sub1" } });
      expect(prisma.userSubscription.deleteMany).toHaveBeenCalledWith({
        where: { id: "sub1", userId: "u1" },
      });
      expect(prisma.userReleaseState.deleteMany).toHaveBeenCalledWith({
        where: { userId: "u1", release: { repositoryId: "repo1" } },
      });
    });
  });

  describe("listRepositoryPathsAction", () => {
    it("validates input and passes decrypted token to fetchRepoTree", async () => {
      await expect(listRepositoryPathsAction({ repoUrlOrSlug: "  " })).resolves.toMatchObject({
        ok: false,
        error: { code: "INVALID_INPUT" },
      });

      const tree = {
        defaultBranch: "main",
        entries: [{ path: "src", type: "tree" as const }],
        truncated: false,
      };
      fetchRepoTree.mockResolvedValueOnce(tree);

      const result = await listRepositoryPathsAction({ repoUrlOrSlug: "acme/web" });
      expect(result).toStrictEqual({ ok: true, data: tree });
      expect(fetchRepoTree).toHaveBeenCalledWith(
        expect.objectContaining({ owner: "acme", name: "web", accessToken: "ghp_test" }),
      );
    });

    it("maps GitHubRepositoryNotFoundError to NOT_FOUND and GitHubRateLimitError to RATE_LIMITED", async () => {
      fetchRepoTree.mockRejectedValueOnce(new GitHubRepositoryNotFoundError("acme/missing"));
      await expect(
        listRepositoryPathsAction({ repoUrlOrSlug: "acme/missing" }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "NOT_FOUND" },
      });

      fetchRepoTree.mockRejectedValueOnce(new GitHubRateLimitError("Rate limit exceeded"));
      await expect(listRepositoryPathsAction({ repoUrlOrSlug: "acme/web" })).resolves.toMatchObject(
        {
          ok: false,
          error: { code: "RATE_LIMITED" },
        },
      );
    });
  });

  describe("updateSubscriptionSettingsAction", () => {
    const updatedRow = {
      id: "sub1",
      includePrereleases: true,
      isPinned: false,
      note: null,
      notificationLevel: "ALL" as const,
      snoozedUntil: null,
      currentVersion: null,
    };

    it("rejects empty updates, unknown fields, and invalid snooze dates", async () => {
      await expect(
        updateSubscriptionSettingsAction({ subscriptionId: "sub1" }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "INVALID_INPUT" },
      });
      await expect(
        updateSubscriptionSettingsAction({
          subscriptionId: "sub1",
          isPinned: true,
          extra: 1,
        } as never),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "INVALID_INPUT" },
      });
      await expect(
        updateSubscriptionSettingsAction({
          subscriptionId: "sub1",
          snoozedUntil: new Date(Date.now() - 60_000).toISOString(),
        }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "INVALID_INPUT" },
      });
      expect(prisma.userSubscription.findFirst).not.toHaveBeenCalled();
    });

    it("locks with FOR UPDATE and returns NOT_FOUND for another user's subscription", async () => {
      prisma.$queryRaw.mockResolvedValueOnce([]);
      const result = await updateSubscriptionSettingsAction({
        subscriptionId: "sub-other",
        isPinned: true,
      });
      expect(result).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
      const [lockCall] = prisma.$queryRaw.mock.calls;
      expect(((lockCall?.[0] as string[] | undefined) ?? []).join("")).toContain("FOR UPDATE");
    });

    it("seeds unread states for pre-releases when toggling includePrereleases from false to true", async () => {
      prisma.$queryRaw.mockResolvedValueOnce([
        {
          id: "sub1",
          repositoryId: "repo1",
          trackMode: "RELEASES",
          includePrereleases: false,
        },
      ]);
      prisma.userSubscription.update.mockResolvedValueOnce({
        ...updatedRow,
        includePrereleases: true,
      });
      prisma.release.findMany.mockResolvedValueOnce([
        { id: "rel-stable", isPrerelease: false },
        { id: "rel-rc1", isPrerelease: true },
      ]);

      const result = await updateSubscriptionSettingsAction({
        subscriptionId: "sub1",
        includePrereleases: true,
      });
      expect(result).toMatchObject({
        ok: true,
        data: { subscriptionId: "sub1", includePrereleases: true },
      });
      expect(prisma.userReleaseState.createMany).toHaveBeenCalledWith({
        data: [{ userId: "u1", releaseId: "rel-rc1" }],
        skipDuplicates: true,
      });
    });

    it("deletes unread pre-release states (preserving read and commit states) when toggling includePrereleases from true to false", async () => {
      prisma.$queryRaw.mockResolvedValueOnce([
        {
          id: "sub1",
          repositoryId: "repo1",
          trackMode: "TAGS_AND_COMMITS",
          includePrereleases: true,
        },
      ]);
      prisma.userSubscription.update.mockResolvedValueOnce({
        ...updatedRow,
        includePrereleases: false,
      });

      const result = await updateSubscriptionSettingsAction({
        subscriptionId: "sub1",
        includePrereleases: false,
      });
      expect(result).toMatchObject({
        ok: true,
        data: { subscriptionId: "sub1", includePrereleases: false },
      });
      expect(prisma.userReleaseState.deleteMany).toHaveBeenCalledWith({
        where: {
          userId: "u1",
          isRead: false,
          release: {
            repositoryId: "repo1",
            isPrerelease: true,
            source: { in: ["RELEASE", "TAG"] },
          },
        },
      });
    });
  });
});
