import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as GithubModule from "@repopulse/github";
import type * as QueueModule from "@repopulse/queue";

const makeErrorClass = (name: string) =>
  class extends Error {
    override name = name;
  };

const UnauthorizedError = makeErrorClass("UnauthorizedError");
const ForbiddenError = makeErrorClass("ForbiddenError");
const RealtimeUnavailableError = makeErrorClass("RealtimeUnavailableError");

const currentUser = {
  id: "u1",
  githubId: "100",
  githubLogin: "alice",
  githubAccessTokenEncrypted: null,
  isSuperAdmin: false,
};

const prisma = {
  userSubscription: { findMany: vi.fn() },
  dependencyProject: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    count: vi.fn(),
    createManyAndReturn: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    deleteMany: vi.fn(),
  },
  dependencyPrOwner: { findUnique: vi.fn(), create: vi.fn(), deleteMany: vi.fn() },
  dependencyUpdate: { findMany: vi.fn(), updateMany: vi.fn() },
  gitHubApp: { findUnique: vi.fn() },
  repository: { findMany: vi.fn() },
  $queryRaw: vi.fn(),
  $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
};

const repoGet = vi.fn();
const queueAdd = vi.fn();
const queueGetDeduplicationJobId = vi.fn();
const queueGetJob = vi.fn();
const queues: string[] = [];
const checkRepoAccess = vi.fn();
const getDepsDefaultScanIntervalHours = vi.fn();
const isDepsEnabled = vi.fn();
const readLockfileRegenerationAvailable = vi.fn();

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
vi.mock("@repopulse/db", () => ({ prisma, decryptToken: vi.fn() }));
const fakeQueue = (name: string) => {
  queues.push(name);
  return {
    name,
    on: vi.fn().mockReturnThis(),
    add: (...args: unknown[]) => queueAdd(name, ...args),
    getDeduplicationJobId: (id: string) => queueGetDeduplicationJobId(name, id),
    getJob: (id: string) => queueGetJob(name, id),
  };
};

vi.mock("@repopulse/queue", async (importOriginal) => {
  const actual = await importOriginal<typeof QueueModule>();
  return {
    ...actual,
    createDepsScanQueue: vi.fn(() => fakeQueue(actual.DEPS_QUEUE_NAMES.scan)),
    createDepsUpdateQueue: vi.fn(() => fakeQueue(actual.DEPS_QUEUE_NAMES.update)),
  };
});
vi.mock("@repopulse/github", async (importOriginal) => ({
  ...(await importOriginal<typeof GithubModule>()),
  createOctokit: vi.fn(() => ({ rest: { repos: { get: repoGet } } })),
  createAppOctokit: vi.fn(),
  getRepoInstallation: vi.fn(async () => null),
}));
vi.mock("@/server/deps-status", () => ({
  getDepsDefaultScanIntervalHours,
  isDepsEnabled,
  readLockfileRegenerationAvailable,
}));
vi.mock("@/server/queries/dependencies", () => ({
  checkRepoAccess,
  loadAllAppCredentials: vi.fn(async () => ({ state: "not_configured" })),
  orderApps: <T>(apps: readonly T[]) => [...apps],
  userDisplayName: (u: { githubLogin: string | null; name: string | null }) =>
    u.githubLogin ?? u.name ?? "another RepoPulse user",
}));
vi.mock("@/server/realtime", () => ({
  RealtimeUnavailableError,
  getRedis: vi.fn(() => ({})),
  isRealtimeConfigured: vi.fn(() => true),
  withRedisTimeout: async <T>(operation: Promise<T>) => await operation,
}));

const actions = await import("./dependencies");

const repoData = (id: number, fullName: string, isPrivate = false) => {
  const [owner, name] = fullName.split("/");
  return {
    data: {
      id,
      name,
      full_name: fullName,
      default_branch: "main",
      private: isPrivate,
      owner: { login: owner },
    },
  };
};

describe("dependencies actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getDepsDefaultScanIntervalHours.mockResolvedValue(6);
    isDepsEnabled.mockResolvedValue(true);
    readLockfileRegenerationAvailable.mockResolvedValue(true);
    queueGetDeduplicationJobId.mockResolvedValue(null);
    queueGetJob.mockResolvedValue(null);
    prisma.dependencyProject.findMany.mockResolvedValue([]);
    prisma.dependencyProject.count.mockResolvedValue(0);
    prisma.dependencyProject.updateMany.mockResolvedValue({ count: 1 });
    prisma.$queryRaw.mockResolvedValue([]);
    prisma.repository.findMany.mockResolvedValue([]);
    prisma.dependencyPrOwner.findUnique.mockResolvedValue(null);
    prisma.dependencyUpdate.findMany.mockResolvedValue([]);
    prisma.dependencyUpdate.updateMany.mockResolvedValue({ count: 0 });
    checkRepoAccess.mockResolvedValue({ ok: true, installationId: 7, appId: 1 });
    let n = 0;
    prisma.dependencyProject.createManyAndReturn.mockImplementation(
      async ({ data }: { data: { fullName: string; githubRepoId: bigint }[] }) =>
        data.map((row) => {
          n += 1;
          return {
            id: `p${n}`,
            fullName: row.fullName,
            githubRepoId: row.githubRepoId,
          };
        }),
    );
  });

  describe("addDependencyProjectsAction", () => {
    const subscriptions = [
      { id: "s1", repository: { owner: "acme", name: "web", fullName: "acme/web" } },
      { id: "s2", repository: { owner: "acme", name: "api", fullName: "acme/api" } },
      { id: "s3", repository: { owner: "acme", name: "cli", fullName: "acme/cli" } },
    ];

    it("adds three tracked repositories and links tracked ones", async () => {
      prisma.userSubscription.findMany.mockResolvedValue(subscriptions);
      repoGet.mockImplementation(async ({ owner, repo }: { owner: string; repo: string }) =>
        repoData({ web: 30, api: 31, cli: 32 }[repo] ?? 0, `${owner}/${repo}`),
      );
      prisma.repository.findMany.mockResolvedValue([{ id: "r-web", githubRepoId: 30n }]);

      const result = await actions.addDependencyProjectsAction({
        sources: [{ subscriptionId: "s1" }, { subscriptionId: "s2" }, { subscriptionId: "s3" }],
        notifyOnFirstScan: true,
      });

      expect(result).toMatchObject({
        ok: true,
        data: { failed: [], existing: [], scansQueued: true },
      });
      if (!result.ok) {
        throw new Error("Expected ok result");
      }
      expect(result.data.added.map((a) => a.fullName)).toStrictEqual([
        "acme/web",
        "acme/api",
        "acme/cli",
      ]);
      expect(prisma.userSubscription.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: { in: ["s1", "s2", "s3"] }, userId: "u1" } }),
      );
      expect(prisma.dependencyProject.createManyAndReturn).toHaveBeenCalledTimes(1);
      expect(prisma.dependencyProject.createManyAndReturn).toHaveBeenCalledWith({
        data: [
          expect.objectContaining({
            userId: "u1",
            fullName: "acme/web",
            repositoryId: "r-web",
            updateMode: "NOTIFY",
            scanIntervalHours: 6,
            notifyOnFirstScan: true,
            scanStatus: "QUEUED",
          }),
          expect.objectContaining({
            userId: "u1",
            fullName: "acme/api",
            repositoryId: null,
            updateMode: "NOTIFY",
            scanIntervalHours: 6,
            notifyOnFirstScan: true,
            scanStatus: "QUEUED",
          }),
          expect.objectContaining({
            userId: "u1",
            fullName: "acme/cli",
            repositoryId: null,
            updateMode: "NOTIFY",
            scanIntervalHours: 6,
            notifyOnFirstScan: true,
            scanStatus: "QUEUED",
          }),
        ],
        select: { id: true, fullName: true, githubRepoId: true },
      });
    });

    it("queues first scans without claiming PR ownership in NOTIFY mode", async () => {
      prisma.userSubscription.findMany.mockResolvedValue(subscriptions);
      repoGet.mockImplementation(async ({ owner, repo }: { owner: string; repo: string }) =>
        repoData({ web: 30, api: 31, cli: 32 }[repo] ?? 0, `${owner}/${repo}`),
      );

      await actions.addDependencyProjectsAction({
        sources: [{ subscriptionId: "s1" }, { subscriptionId: "s2" }, { subscriptionId: "s3" }],
        notifyOnFirstScan: true,
      });

      expect(queueAdd).toHaveBeenCalledTimes(3);
      expect(queueAdd).toHaveBeenCalledWith(
        "deps-scan",
        "scan-dependency-project",
        { projectId: "p1", trigger: "add", requestedByUserId: "u1" },
        { deduplication: { id: "deps-scan-p1", keepLastIfActive: true }, priority: 1 },
      );
      expect(prisma.dependencyPrOwner.create).not.toHaveBeenCalled();
    });

    it("rejects another user's subscription id", async () => {
      prisma.userSubscription.findMany.mockResolvedValue([]);
      const result = await actions.addDependencyProjectsAction({
        sources: [{ subscriptionId: "theirs" }],
      });
      expect(result).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
      expect(repoGet).not.toHaveBeenCalled();
      expect(prisma.dependencyProject.createManyAndReturn).not.toHaveBeenCalled();
    });

    it("validates the input", async () => {
      await expect(actions.addDependencyProjectsAction({ sources: [] })).resolves.toMatchObject({
        ok: false,
        error: { code: "INVALID_INPUT" },
      });
      await expect(
        actions.addDependencyProjectsAction({
          sources: [{ subscriptionId: "s1" }],
          userId: "u2",
        } as never),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "INVALID_INPUT" },
      });
      await expect(
        actions.addDependencyProjectsAction({ sources: [{ repoUrlOrSlug: "not a repo" }] }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "INVALID_INPUT" },
      });
    });

    it("offers PR modes only for a single repository", async () => {
      const result = await actions.addDependencyProjectsAction({
        sources: [{ subscriptionId: "s1" }, { subscriptionId: "s2" }],
        updateMode: "MANUAL_PR",
      });
      expect(result).toMatchObject({ ok: false, error: { code: "INVALID_INPUT" } });
    });

    it("is refused while the module is off", async () => {
      isDepsEnabled.mockResolvedValue(false);
      await expect(
        actions.addDependencyProjectsAction({ sources: [{ repoUrlOrSlug: "acme/web" }] }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "UNAVAILABLE" },
      });
    });

    it("reports existing projects instead of duplicating them", async () => {
      repoGet.mockResolvedValue(repoData(5, "acme/web"));
      prisma.dependencyProject.findMany.mockResolvedValue([
        { id: "p-old", fullName: "acme/web", githubRepoId: 5n },
      ]);
      const result = await actions.addDependencyProjectsAction({
        sources: [{ repoUrlOrSlug: "https://github.com/acme/web" }],
      });
      expect(result).toStrictEqual({
        ok: true,
        data: {
          added: [],
          existing: [{ projectId: "p-old", fullName: "acme/web" }],
          failed: [],
          scansQueued: false,
        },
      });
      expect(prisma.dependencyProject.createManyAndReturn).not.toHaveBeenCalled();
    });

    it("allows adding projects beyond 50 per user (no per-user cap)", async () => {
      repoGet.mockResolvedValue(repoData(5, "acme/web"));
      prisma.dependencyProject.count.mockResolvedValue(150);
      const result = await actions.addDependencyProjectsAction({
        sources: [{ repoUrlOrSlug: "acme/web" }],
      });
      expect(result).toMatchObject({
        ok: true,
        data: { added: [{ projectId: "p1", fullName: "acme/web" }] },
      });
      expect(prisma.dependencyProject.createManyAndReturn).toHaveBeenCalledOnce();
    });

    it("needs read access through the App for a private repository, and falls back to the App when user token gets 404", async () => {
      repoGet.mockResolvedValueOnce(repoData(5, "acme/secret", true));
      checkRepoAccess.mockResolvedValueOnce({
        ok: false,
        code: "CONFLICT",
        message: "Install the RepoPulse GitHub App on acme/secret first.",
      });
      const result = await actions.addDependencyProjectsAction({
        sources: [{ repoUrlOrSlug: "acme/secret" }],
      });
      expect(checkRepoAccess).toHaveBeenCalledWith(
        currentUser,
        expect.objectContaining({ githubRepoId: 5 }),
        "read",
        undefined,
      );
      expect(result).toMatchObject({
        ok: true,
        data: { added: [], failed: [{ source: "acme/secret" }] },
      });

      // 404 on user token -> falls back to GitHub App installation token
      const github = await import("@repopulse/github");
      const queries = await import("@/server/queries/dependencies");
      repoGet
        .mockRejectedValueOnce(
          Object.assign(new Error("Not Found"), { status: 404, response: { headers: {} } }),
        )
        .mockResolvedValueOnce(repoData(6, "acme/private-app", true));
      vi.mocked(queries.loadAllAppCredentials).mockResolvedValueOnce({
        state: "ok",
        apps: [{ auth: { appId: 1, privateKey: "pem" }, slug: "app", owner: null }],
        unreadableAppIds: [],
      });
      vi.mocked(github.getRepoInstallation).mockResolvedValueOnce({ installationId: 77 } as never);
      const appRequest = vi.fn(async () => ({ data: { token: "ghs_inst" } }));
      vi.mocked(github.createAppOctokit).mockReturnValueOnce({ request: appRequest } as never);
      checkRepoAccess.mockResolvedValueOnce({ ok: true, installationId: 77, appId: 1 });

      const fallbackRes = await actions.addDependencyProjectsAction({
        sources: [{ repoUrlOrSlug: "acme/private-app" }],
      });
      expect(fallbackRes).toMatchObject({
        ok: true,
        data: { added: [{ fullName: "acme/private-app" }], failed: [] },
      });
      expect(appRequest).toHaveBeenCalledWith(
        "POST /app/installations/{installation_id}/access_tokens",
        expect.objectContaining({ installation_id: 77, repositories: ["private-app"] }),
      );
    });

    it("does not leak private repo existence or canonical casing when checkRepoAccess denies access", async () => {
      const github = await import("@repopulse/github");
      const queries = await import("@/server/queries/dependencies");
      repoGet
        .mockRejectedValueOnce(
          Object.assign(new Error("Not Found"), { status: 404, response: { headers: {} } }),
        )
        .mockResolvedValueOnce(repoData(99, "Org/Secret", true));
      vi.mocked(queries.loadAllAppCredentials).mockResolvedValueOnce({
        state: "ok",
        apps: [{ auth: { appId: 1, privateKey: "pem" }, slug: "app", owner: null }],
        unreadableAppIds: [],
      });
      vi.mocked(github.getRepoInstallation).mockResolvedValueOnce({ installationId: 77 } as never);
      const appRequest = vi.fn(async () => ({ data: { token: "ghs_inst" } }));
      vi.mocked(github.createAppOctokit).mockReturnValueOnce({ request: appRequest } as never);
      checkRepoAccess.mockResolvedValueOnce({
        ok: false,
        code: "FORBIDDEN",
        message: "Your GitHub account can't read Org/Secret.",
      });

      const result = await actions.addDependencyProjectsAction({
        sources: [{ repoUrlOrSlug: "org/secret" }],
      });
      expect(result).toStrictEqual({
        ok: true,
        data: {
          added: [],
          existing: [],
          failed: [
            {
              source: "org/secret",
              message:
                "org/secret was not found. For a private repository, install the RepoPulse GitHub App on it first.",
            },
          ],
          scansQueued: false,
        },
      });
    });

    it("maps P2002 unique constraint violations to CONFLICT", async () => {
      repoGet.mockResolvedValueOnce(repoData(5, "acme/web"));
      prisma.dependencyProject.createManyAndReturn.mockRejectedValueOnce({ code: "P2002" });
      const res = await actions.addDependencyProjectsAction({
        sources: [{ repoUrlOrSlug: "acme/web" }],
      });
      expect(res).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
    });

    it("reports repositories GitHub can't find", async () => {
      repoGet.mockRejectedValue(
        Object.assign(new Error("Not Found"), { status: 404, response: { headers: {} } }),
      );
      const result = await actions.addDependencyProjectsAction({
        sources: [{ repoUrlOrSlug: "acme/missing" }],
      });
      expect(result).toMatchObject({
        ok: true,
        data: { added: [], failed: [{ source: "acme/missing" }] },
      });
    });

    it("claims the PR ownership for a single repository in a PR mode, or names the owner", async () => {
      repoGet.mockResolvedValue(repoData(5, "acme/web"));
      const claimed = await actions.addDependencyProjectsAction({
        sources: [{ repoUrlOrSlug: "acme/web" }],
        updateMode: "MANUAL_PR",
      });
      expect(claimed).toMatchObject({ ok: true });
      expect(checkRepoAccess).toHaveBeenCalledWith(
        currentUser,
        expect.anything(),
        "write",
        undefined,
      );
      expect(prisma.dependencyPrOwner.create).toHaveBeenCalledWith({
        data: { githubRepoId: 5n, projectId: "p1" },
      });

      prisma.dependencyPrOwner.findUnique.mockResolvedValue({
        projectId: "other",
        project: { user: { githubLogin: "bob", name: null } },
      });
      const conflict = await actions.addDependencyProjectsAction({
        sources: [{ repoUrlOrSlug: "acme/web" }],
        updateMode: "AUTO_PR",
      });
      expect(conflict).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
      if (!conflict.ok) {
        expect(conflict.error.message).toContain("bob");
      }

      // Concurrent P2002 on claimPrOwnership maps to PrOwnerConflictError (CONFLICT)
      prisma.dependencyPrOwner.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({
        project: { user: { githubLogin: "carol", name: null } },
      });
      prisma.dependencyPrOwner.create.mockRejectedValueOnce({ code: "P2002" });
      const raceConflict = await actions.addDependencyProjectsAction({
        sources: [{ repoUrlOrSlug: "acme/web" }],
        updateMode: "MANUAL_PR",
      });
      expect(raceConflict).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
      if (!raceConflict.ok) {
        expect(raceConflict.error.message).toContain("carol");
      }
      const [lockCall] = prisma.$queryRaw.mock.calls;
      expect(((lockCall?.[0] as string[] | undefined) ?? []).join("")).toContain("FOR UPDATE");
    });
  });

  describe("removeDependencyProjectAction", () => {
    it("deletes only the user's project", async () => {
      prisma.dependencyProject.deleteMany.mockResolvedValue({ count: 1 });
      await expect(
        actions.removeDependencyProjectAction({ projectId: "p1" }),
      ).resolves.toStrictEqual({
        ok: true,
        data: { projectId: "p1" },
      });
      expect(prisma.dependencyProject.deleteMany).toHaveBeenCalledWith({
        where: { id: "p1", userId: "u1" },
      });
    });

    it("is NOT_FOUND for another user's project", async () => {
      prisma.dependencyProject.deleteMany.mockResolvedValue({ count: 0 });
      await expect(
        actions.removeDependencyProjectAction({ projectId: "theirs" }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "NOT_FOUND" },
      });
    });

    it("refuses when the Dependencies module is disabled", async () => {
      isDepsEnabled.mockResolvedValueOnce(false);
      await expect(
        actions.removeDependencyProjectAction({ projectId: "p1" }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "UNAVAILABLE" },
      });
      expect(prisma.dependencyProject.deleteMany).not.toHaveBeenCalled();
    });
  });

  const storedProject = {
    id: "p1",
    owner: "acme",
    name: "web",
    githubRepoId: 5,
    updateMode: "NOTIFY" as const,
    maxUpdateLevel: "MINOR" as const,
    includePrereleases: false,
    minReleaseAgeDays: 3,
    groupMode: "SEPARATE_MAJORS" as const,
    rangeStrategy: "BUMP" as const,
    ignoreRules: [],
    manifestPaths: [],
    lastScannedAt: null,
    scanStatus: "IDLE" as const,
    prOwnership: null,
  };

  describe("updateDependencyProjectSettingsAction", () => {
    it("scopes the lookup to the user", async () => {
      prisma.dependencyProject.findFirst.mockResolvedValue(null);
      await expect(
        actions.updateDependencyProjectSettingsAction({ projectId: "theirs", maxOpenPrs: 3 }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "NOT_FOUND" },
      });
      expect(prisma.dependencyProject.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "theirs", userId: "u1" } }),
      );
    });

    it("validates fields and ignore rules", async () => {
      await expect(
        actions.updateDependencyProjectSettingsAction({ projectId: "p1", minReleaseAgeDays: 31 }),
      ).resolves.toMatchObject({ ok: false, error: { code: "INVALID_INPUT" } });
      await expect(
        actions.updateDependencyProjectSettingsAction({
          projectId: "p1",
          ignoreRules: [{ name: "re*act" }],
        }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "INVALID_INPUT" },
      });
      await expect(
        actions.updateDependencyProjectSettingsAction({
          projectId: "p1",
          manifestPaths: ["../etc/passwd"],
        }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "INVALID_INPUT" },
      });
      expect(prisma.dependencyProject.update).not.toHaveBeenCalled();
    });

    it("claims the PR ownership when switching to a PR mode", async () => {
      prisma.dependencyProject.findFirst.mockResolvedValue(storedProject);
      prisma.$queryRaw.mockResolvedValueOnce([storedProject]);
      const result = await actions.updateDependencyProjectSettingsAction({
        projectId: "p1",
        updateMode: "AUTO_PR",
      });
      expect(result).toMatchObject({
        ok: true,
        data: { updateMode: "AUTO_PR", rescanQueued: false },
      });
      expect(checkRepoAccess).toHaveBeenCalledWith(currentUser, storedProject, "write", undefined);
      expect(prisma.dependencyPrOwner.create).toHaveBeenCalledWith({
        data: { githubRepoId: 5n, projectId: "p1" },
      });
    });

    it("rejects with CONFLICT if prOwnership was released concurrently before the lock", async () => {
      prisma.dependencyProject.findFirst.mockResolvedValue({
        ...storedProject,
        updateMode: "MANUAL_PR",
        prOwnership: { projectId: "p1" },
      });
      prisma.$queryRaw.mockResolvedValueOnce([storedProject]);
      prisma.dependencyPrOwner.findUnique.mockResolvedValueOnce(null);

      const result = await actions.updateDependencyProjectSettingsAction({
        projectId: "p1",
        updateMode: "AUTO_PR",
      });
      expect(result).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
      expect(checkRepoAccess).not.toHaveBeenCalled();
      expect(prisma.dependencyProject.update).not.toHaveBeenCalled();
    });

    it("is a CONFLICT naming the owner when another project owns the PRs", async () => {
      prisma.dependencyProject.findFirst.mockResolvedValue(storedProject);
      prisma.$queryRaw.mockResolvedValueOnce([storedProject]);
      prisma.dependencyPrOwner.findUnique.mockResolvedValue({
        projectId: "p9",
        project: { user: { githubLogin: null, name: "Bob Builder" } },
      });
      const result = await actions.updateDependencyProjectSettingsAction({
        projectId: "p1",
        updateMode: "MANUAL_PR",
      });
      expect(result).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
      if (!result.ok) {
        expect(result.error.message).toContain("Bob Builder");
      }
      expect(prisma.dependencyProject.update).not.toHaveBeenCalled();
    });

    it("refuses a PR mode without write access", async () => {
      prisma.dependencyProject.findFirst.mockResolvedValue(storedProject);
      checkRepoAccess.mockResolvedValue({ ok: false, code: "FORBIDDEN", message: "no write" });
      await expect(
        actions.updateDependencyProjectSettingsAction({ projectId: "p1", updateMode: "MANUAL_PR" }),
      ).resolves.toStrictEqual({
        ok: false,
        error: { code: "FORBIDDEN", message: "no write" },
      });
    });

    it("releases the ownership when switching back to NOTIFY", async () => {
      const owned = {
        ...storedProject,
        updateMode: "MANUAL_PR" as const,
        prOwnership: { projectId: "p1" },
      };
      prisma.dependencyProject.findFirst.mockResolvedValue(owned);
      prisma.$queryRaw.mockResolvedValueOnce([owned]);
      await expect(
        actions.updateDependencyProjectSettingsAction({ projectId: "p1", updateMode: "NOTIFY" }),
      ).resolves.toMatchObject({ ok: true });
      expect(prisma.dependencyPrOwner.deleteMany).toHaveBeenCalledWith({
        where: { projectId: "p1" },
      });
      expect(checkRepoAccess).not.toHaveBeenCalled();
    });

    it("queues a re-check when the policy changes and reverts QUEUED if enqueue fails", async () => {
      prisma.dependencyProject.findFirst.mockResolvedValue(storedProject);
      prisma.$queryRaw.mockResolvedValueOnce([storedProject]);
      const result = await actions.updateDependencyProjectSettingsAction({
        projectId: "p1",
        maxUpdateLevel: "MAJOR",
        scanIntervalHours: 6,
      });
      expect(result).toMatchObject({ ok: true, data: { rescanQueued: true } });
      expect(prisma.dependencyProject.update).toHaveBeenCalledWith({
        where: { id: "p1" },
        data: expect.objectContaining({
          maxUpdateLevel: "MAJOR",
          scanIntervalHours: 6,
          nextScanAt: expect.any(Date),
        }),
      });
      expect(queueAdd).toHaveBeenCalledWith(
        "deps-scan",
        "scan-dependency-project",
        expect.objectContaining({ trigger: "manual" }),
        expect.anything(),
      );

      // Enqueue failure reverts QUEUED back to previous scanStatus ("ERROR").
      prisma.dependencyProject.findFirst.mockResolvedValueOnce(storedProject);
      prisma.$queryRaw.mockResolvedValueOnce([{ ...storedProject, scanStatus: "ERROR" }]);
      queueAdd.mockRejectedValueOnce(new Error("redis down"));
      const failedRescan = await actions.updateDependencyProjectSettingsAction({
        projectId: "p1",
        maxUpdateLevel: "PATCH",
      });
      expect(failedRescan).toMatchObject({ ok: true, data: { rescanQueued: false } });
      expect(prisma.dependencyProject.updateMany).toHaveBeenLastCalledWith({
        where: { id: "p1", userId: "u1", scanStatus: "QUEUED" },
        data: { scanStatus: "ERROR" },
      });
    });

    it("validates and saves an explicit githubAppId or clears it back to auto-detect", async () => {
      prisma.dependencyProject.findFirst.mockResolvedValue(storedProject);
      prisma.gitHubApp.findUnique.mockResolvedValueOnce(null);
      await expect(
        actions.updateDependencyProjectSettingsAction({ projectId: "p1", githubAppId: 999 }),
      ).resolves.toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
      expect(prisma.dependencyProject.update).not.toHaveBeenCalled();

      prisma.gitHubApp.findUnique.mockResolvedValueOnce({ appId: 42 });
      prisma.$queryRaw.mockResolvedValueOnce([storedProject]);
      await expect(
        actions.updateDependencyProjectSettingsAction({ projectId: "p1", githubAppId: 42 }),
      ).resolves.toMatchObject({ ok: true });
      expect(prisma.dependencyProject.update).toHaveBeenCalledWith({
        where: { id: "p1" },
        data: expect.objectContaining({ githubAppId: 42 }),
      });

      prisma.$queryRaw.mockResolvedValueOnce([storedProject]);
      await expect(
        actions.updateDependencyProjectSettingsAction({ projectId: "p1", githubAppId: null }),
      ).resolves.toMatchObject({ ok: true });
      expect(prisma.dependencyProject.update).toHaveBeenLastCalledWith({
        where: { id: "p1" },
        data: expect.objectContaining({ githubAppId: null }),
      });
    });
  });

  describe("triggerDependencyScanAction", () => {
    it("is NOT_FOUND for another user's project", async () => {
      prisma.dependencyProject.findFirst.mockResolvedValue(null);
      await expect(
        actions.triggerDependencyScanAction({ projectId: "theirs" }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "NOT_FOUND" },
      });
      expect(prisma.dependencyProject.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "theirs", userId: "u1" } }),
      );
    });

    it("returns CONFLICT when the project is already QUEUED or SCANNING", async () => {
      prisma.dependencyProject.findFirst.mockResolvedValueOnce({
        id: "p1",
        fullName: "acme/web",
        lastScannedAt: null,
        scanStatus: "QUEUED",
      });
      await expect(actions.triggerDependencyScanAction({ projectId: "p1" })).resolves.toMatchObject(
        {
          ok: false,
          error: { code: "CONFLICT" },
        },
      );

      prisma.dependencyProject.findFirst.mockResolvedValueOnce({
        id: "p1",
        fullName: "acme/web",
        lastScannedAt: null,
        scanStatus: "SCANNING",
      });
      await expect(actions.triggerDependencyScanAction({ projectId: "p1" })).resolves.toMatchObject(
        {
          ok: false,
          error: { code: "CONFLICT" },
        },
      );
      expect(queueAdd).not.toHaveBeenCalled();
    });

    it("applies the 5-minute cooldown", async () => {
      prisma.dependencyProject.findFirst.mockResolvedValue({
        id: "p1",
        fullName: "acme/web",
        lastScannedAt: new Date(Date.now() - 60_000),
        scanStatus: "IDLE",
      });
      const result = await actions.triggerDependencyScanAction({ projectId: "p1" });
      expect(result).toMatchObject({
        ok: true,
        data: { status: "COOLDOWN", fullName: "acme/web" },
      });
      if (result.ok && result.data.status === "COOLDOWN") {
        expect(result.data.retryAfterSeconds).toBeGreaterThan(200);
      }
      expect(queueAdd).not.toHaveBeenCalled();
    });

    it("marks the project QUEUED before enqueueing, passes queueIfActive: false, and reverts if enqueue fails", async () => {
      prisma.dependencyProject.findFirst.mockResolvedValue({
        id: "p1",
        fullName: "acme/web",
        lastScannedAt: new Date(Date.now() - 10 * 60_000),
        scanStatus: "IDLE",
      });
      await expect(actions.triggerDependencyScanAction({ projectId: "p1" })).resolves.toStrictEqual(
        {
          ok: true,
          data: { status: "QUEUED", fullName: "acme/web" },
        },
      );
      expect(prisma.dependencyProject.updateMany).toHaveBeenCalledWith({
        where: { id: "p1", userId: "u1", scanStatus: { notIn: ["QUEUED", "SCANNING"] } },
        data: { scanStatus: "QUEUED" },
      });
      expect(prisma.dependencyProject.updateMany).toHaveBeenCalledBefore(queueAdd);
      expect(queueAdd).toHaveBeenCalledWith(
        "deps-scan",
        "scan-dependency-project",
        { projectId: "p1", trigger: "manual", requestedByUserId: "u1" },
        { deduplication: { id: "deps-scan-p1", keepLastIfActive: true }, priority: 1 },
      );

      // Active job is NOT re-queued (queueIfActive: false)
      queueAdd.mockClear();
      queueGetDeduplicationJobId.mockResolvedValueOnce("42");
      queueGetJob.mockResolvedValueOnce({ getState: vi.fn(async () => "active") });
      await expect(actions.triggerDependencyScanAction({ projectId: "p1" })).resolves.toStrictEqual(
        {
          ok: true,
          data: { status: "QUEUED", fullName: "acme/web" },
        },
      );
      expect(queueAdd).not.toHaveBeenCalled();

      // Revert on enqueue error
      prisma.dependencyProject.findFirst.mockResolvedValueOnce({
        id: "p1",
        fullName: "acme/web",
        lastScannedAt: null,
        scanStatus: "ERROR",
      });
      queueAdd.mockRejectedValueOnce(new Error("Redis unavailable"));
      await expect(actions.triggerDependencyScanAction({ projectId: "p1" })).resolves.toMatchObject(
        {
          ok: false,
          error: { code: "INTERNAL" },
        },
      );
      expect(prisma.dependencyProject.updateMany).toHaveBeenLastCalledWith({
        where: { id: "p1", userId: "u1", scanStatus: "QUEUED" },
        data: { scanStatus: "ERROR" },
      });
    });

    it("validates and saves an explicit githubAppId or clears it back to auto-detect", async () => {
      prisma.dependencyProject.findFirst.mockResolvedValue(storedProject);
      prisma.gitHubApp.findUnique.mockResolvedValueOnce(null);
      await expect(
        actions.updateDependencyProjectSettingsAction({ projectId: "p1", githubAppId: 999 }),
      ).resolves.toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
      expect(prisma.dependencyProject.update).not.toHaveBeenCalled();

      prisma.gitHubApp.findUnique.mockResolvedValueOnce({ appId: 42 });
      prisma.$queryRaw.mockResolvedValueOnce([storedProject]);
      await expect(
        actions.updateDependencyProjectSettingsAction({ projectId: "p1", githubAppId: 42 }),
      ).resolves.toMatchObject({ ok: true });
      expect(prisma.dependencyProject.update).toHaveBeenCalledWith({
        where: { id: "p1" },
        data: expect.objectContaining({ githubAppId: 42 }),
      });

      prisma.$queryRaw.mockResolvedValueOnce([storedProject]);
      await expect(
        actions.updateDependencyProjectSettingsAction({ projectId: "p1", githubAppId: null }),
      ).resolves.toMatchObject({ ok: true });
      expect(prisma.dependencyProject.update).toHaveBeenLastCalledWith({
        where: { id: "p1" },
        data: expect.objectContaining({ githubAppId: null }),
      });
    });
  });

  describe("createDependencyPullRequestAction", () => {
    const prProject = {
      id: "p1",
      owner: "acme",
      name: "web",
      githubRepoId: 5,
      updateMode: "MANUAL_PR",
      groupMode: "SINGLE",
      maxOpenPrs: 5,
      prOwnership: { projectId: "p1" },
      pullRequests: [],
      updates: [
        {
          name: "react",
          level: "MINOR",
          manifest: {
            path: "package.json",
            ecosystem: "NPM",
            packageManager: "NONE",
            lockfilePath: null,
          },
        },
      ],
    };

    it("refuses NOTIFY projects", async () => {
      prisma.dependencyProject.findFirst.mockResolvedValue({ ...prProject, updateMode: "NOTIFY" });
      await expect(
        actions.createDependencyPullRequestAction({ projectId: "p1", groupKey: "all" }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "CONFLICT" },
      });
      expect(queueAdd).not.toHaveBeenCalled();
    });

    it("refuses when another project owns the PRs", async () => {
      prisma.dependencyProject.findFirst.mockResolvedValue({ ...prProject, prOwnership: null });
      prisma.dependencyPrOwner.findUnique.mockResolvedValue({
        project: { user: { githubLogin: "bob", name: null } },
      });
      const result = await actions.createDependencyPullRequestAction({
        projectId: "p1",
        groupKey: "all",
      });
      expect(result).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
      if (!result.ok) {
        expect(result.error.message).toContain("bob");
      }
      expect(queueAdd).not.toHaveBeenCalled();
    });

    it("is NOT_FOUND for another user's project or an unknown group", async () => {
      prisma.dependencyProject.findFirst.mockResolvedValueOnce(null);
      await expect(
        actions.createDependencyPullRequestAction({ projectId: "theirs", groupKey: "all" }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "NOT_FOUND" },
      });
      prisma.dependencyProject.findFirst.mockResolvedValueOnce(prProject);
      await expect(
        actions.createDependencyPullRequestAction({ projectId: "p1", groupKey: "major-react" }),
      ).resolves.toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
      await expect(
        actions.createDependencyPullRequestAction({ projectId: "p1", groupKey: "Bad:Key" }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "INVALID_INPUT" },
      });
    });

    it("refuses EDITED pull requests", async () => {
      prisma.dependencyProject.findFirst.mockResolvedValue({
        ...prProject,
        pullRequests: [{ groupKey: "all", state: "EDITED" }],
      });
      const result = await actions.createDependencyPullRequestAction({
        projectId: "p1",
        groupKey: "all",
      });
      expect(result).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
      if (!result.ok) {
        expect(result.error.message).toContain("Someone else pushed");
      }
      expect(queueAdd).not.toHaveBeenCalled();
    });

    it("refuses check-only package managers and missing write access", async () => {
      prisma.dependencyProject.findFirst.mockResolvedValueOnce({
        ...prProject,
        updates: [
          {
            name: "react",
            level: "MINOR",
            manifest: {
              path: "package.json",
              ecosystem: "NPM",
              packageManager: "YARN",
              lockfilePath: "yarn.lock",
            },
          },
        ],
      });
      await expect(
        actions.createDependencyPullRequestAction({ projectId: "p1", groupKey: "all" }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "CONFLICT" },
      });
      prisma.dependencyProject.findFirst.mockResolvedValueOnce(prProject);
      checkRepoAccess.mockResolvedValueOnce({ ok: false, code: "FORBIDDEN", message: "no write" });
      await expect(
        actions.createDependencyPullRequestAction({ projectId: "p1", groupKey: "all" }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "FORBIDDEN" },
      });
      expect(queueAdd).not.toHaveBeenCalled();
    });

    it("refuses groups that need a lockfile while the sandbox is unreachable", async () => {
      const pnpmProject = {
        ...prProject,
        updates: [
          {
            name: "react",
            level: "MINOR",
            manifest: {
              path: "package.json",
              ecosystem: "NPM",
              packageManager: "PNPM",
              lockfilePath: "pnpm-lock.yaml",
            },
          },
        ],
      };
      prisma.dependencyProject.findFirst.mockResolvedValue(pnpmProject);
      checkRepoAccess.mockResolvedValue({ ok: true, installationId: 9, appId: 1 });
      readLockfileRegenerationAvailable.mockResolvedValueOnce(false);
      const refused = await actions.createDependencyPullRequestAction({
        projectId: "p1",
        groupKey: "all",
      });
      expect(refused).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
      if (!refused.ok) {
        expect(refused.error.message).toContain("pnpm-lock.yaml");
      }
      expect(queueAdd).not.toHaveBeenCalled();

      // Sandbox reachable (heartbeat with a sandbox): queued.
      await expect(
        actions.createDependencyPullRequestAction({ projectId: "p1", groupKey: "all" }),
      ).resolves.toMatchObject({
        ok: true,
      });
      expect(queueAdd).toHaveBeenCalledOnce();
    });

    it("enqueues deps-update with priority 1 and takes over waiting jobs", async () => {
      prisma.dependencyProject.findFirst.mockResolvedValue(prProject);
      await expect(
        actions.createDependencyPullRequestAction({ projectId: "p1", groupKey: "all" }),
      ).resolves.toStrictEqual({
        ok: true,
        data: { status: "QUEUED", groupKey: "all" },
      });
      expect(checkRepoAccess).toHaveBeenCalledWith(
        currentUser,
        expect.objectContaining({ githubRepoId: 5 }),
        "write",
        undefined,
      );
      expect(queueAdd).toHaveBeenCalledWith(
        "deps-update",
        "update-dependency-group",
        { projectId: "p1", groupKey: "all", trigger: "manual" },
        { deduplication: { id: "deps-update-p1-all", keepLastIfActive: true }, priority: 1 },
      );

      const changePriority = vi.fn();
      const updateData = vi.fn();
      queueGetDeduplicationJobId.mockResolvedValueOnce("42");
      queueGetJob.mockResolvedValueOnce({
        getState: vi.fn(async () => "waiting"),
        updateData,
        changePriority,
      });
      await expect(
        actions.createDependencyPullRequestAction({ projectId: "p1", groupKey: "all" }),
      ).resolves.toStrictEqual({
        ok: true,
        data: { status: "QUEUED", groupKey: "all" },
      });
      expect(updateData).toHaveBeenCalledWith({
        projectId: "p1",
        groupKey: "all",
        trigger: "manual",
      });
      expect(changePriority).toHaveBeenCalledWith({ priority: 1 });

      // Leaves active PR update jobs alone (queueIfActive: false)
      queueAdd.mockClear();
      queueGetDeduplicationJobId.mockResolvedValueOnce("42");
      queueGetJob.mockResolvedValueOnce({ getState: vi.fn(async () => "active") });
      await expect(
        actions.createDependencyPullRequestAction({ projectId: "p1", groupKey: "all" }),
      ).resolves.toStrictEqual({
        ok: true,
        data: { status: "QUEUED", groupKey: "all" },
      });
      expect(queueAdd).not.toHaveBeenCalled();
    });

    it("takes over prioritized and delayed scan jobs in enqueueScan", async () => {
      const scanUpdateData = vi.fn();
      const scanChangePriority = vi.fn();
      queueGetDeduplicationJobId.mockResolvedValueOnce("43");
      queueGetJob.mockResolvedValueOnce({
        getState: vi.fn(async () => "prioritized"),
        updateData: scanUpdateData,
        changePriority: scanChangePriority,
      });
      prisma.dependencyProject.findFirst.mockResolvedValueOnce({
        id: "p1",
        fullName: "acme/web",
        lastScannedAt: null,
        scanStatus: "IDLE",
      });
      await actions.triggerDependencyScanAction({ projectId: "p1" });
      expect(scanUpdateData).toHaveBeenCalledWith({
        projectId: "p1",
        trigger: "manual",
        requestedByUserId: "u1",
      });
      expect(scanChangePriority).toHaveBeenCalledWith({ priority: 1 });

      const delayedUpdateData = vi.fn();
      const delayedChangePriority = vi.fn();
      queueGetDeduplicationJobId.mockResolvedValueOnce("44");
      queueGetJob.mockResolvedValueOnce({
        getState: vi.fn(async () => "delayed"),
        updateData: delayedUpdateData,
        changePriority: delayedChangePriority,
      });
      prisma.dependencyProject.findFirst.mockResolvedValueOnce({
        id: "p1",
        fullName: "acme/web",
        lastScannedAt: null,
        scanStatus: "IDLE",
      });
      await actions.triggerDependencyScanAction({ projectId: "p1" });
      expect(delayedUpdateData).toHaveBeenCalledOnce();
      expect(delayedChangePriority).not.toHaveBeenCalled();
    });
  });

  describe("createProjectDependencyPullRequestsAction", () => {
    const baseProject = {
      id: "p1",
      owner: "acme",
      name: "web",
      githubRepoId: 5,
      updateMode: "MANUAL_PR",
      groupMode: "SEPARATE_MAJORS",
      maxOpenPrs: 2,
      prOwnership: { projectId: "p1" },
      pullRequests: [],
      updates: [
        {
          name: "react",
          level: "MINOR",
          manifest: {
            path: "package.json",
            ecosystem: "NPM",
            packageManager: "NONE",
            lockfilePath: null,
          },
        },
        {
          name: "vite",
          level: "MAJOR",
          manifest: {
            path: "package.json",
            ecosystem: "NPM",
            packageManager: "NONE",
            lockfilePath: null,
          },
        },
        {
          name: "zod",
          level: "MAJOR",
          manifest: {
            path: "package.json",
            ecosystem: "NPM",
            packageManager: "NONE",
            lockfilePath: null,
          },
        },
      ],
    };

    it("validates input, checks module status, and scopes to the signed-in user", async () => {
      await expect(
        actions.createProjectDependencyPullRequestsAction({ projectId: "" }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "INVALID_INPUT" },
      });

      prisma.dependencyProject.findFirst.mockResolvedValueOnce(null);
      await expect(
        actions.createProjectDependencyPullRequestsAction({ projectId: "theirs" }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "NOT_FOUND" },
      });
      expect(prisma.dependencyProject.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "theirs", userId: "u1" } }),
      );

      prisma.dependencyProject.findFirst.mockResolvedValueOnce(baseProject);
      isDepsEnabled.mockResolvedValueOnce(false);
      await expect(
        actions.createProjectDependencyPullRequestsAction({ projectId: "p1" }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "UNAVAILABLE" },
      });
    });

    it("refuses NOTIFY mode and PR ownership conflicts", async () => {
      prisma.dependencyProject.findFirst.mockResolvedValueOnce({
        ...baseProject,
        updateMode: "NOTIFY",
      });
      await expect(
        actions.createProjectDependencyPullRequestsAction({ projectId: "p1" }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "CONFLICT" },
      });

      prisma.dependencyProject.findFirst.mockResolvedValueOnce({
        ...baseProject,
        prOwnership: null,
      });
      prisma.dependencyPrOwner.findUnique.mockResolvedValueOnce({
        project: { user: { githubLogin: "bob", name: null } },
      });
      const conflict = await actions.createProjectDependencyPullRequestsAction({ projectId: "p1" });
      expect(conflict).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
      if (!conflict.ok) {
        expect(conflict.error.message).toContain("bob");
      }
      expect(queueAdd).not.toHaveBeenCalled();
    });

    it("returns NOT_FOUND when nothing is outdated and CONFLICT when every group is blocked", async () => {
      prisma.dependencyProject.findFirst.mockResolvedValueOnce({ ...baseProject, updates: [] });
      await expect(
        actions.createProjectDependencyPullRequestsAction({ projectId: "p1" }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "NOT_FOUND" },
      });

      prisma.dependencyProject.findFirst.mockResolvedValueOnce({
        ...baseProject,
        updates: [
          {
            name: "react",
            level: "MINOR",
            manifest: {
              path: "package.json",
              ecosystem: "NPM",
              packageManager: "PNPM",
              lockfilePath: "pnpm-lock.yaml",
            },
          },
        ],
      });
      readLockfileRegenerationAvailable.mockResolvedValueOnce(false);
      const blocked = await actions.createProjectDependencyPullRequestsAction({ projectId: "p1" });
      expect(blocked).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
      if (!blocked.ok) {
        expect(blocked.error.message).toContain("pnpm-lock.yaml");
      }
      expect(checkRepoAccess).not.toHaveBeenCalled();
      expect(queueAdd).not.toHaveBeenCalled();
    });

    it("skips EDITED or slot-limited groups when queueing PRs", async () => {
      prisma.dependencyProject.findFirst.mockResolvedValueOnce({
        ...baseProject,
        pullRequests: [{ groupKey: "major-vite", state: "EDITED" }],
      });
      const result = await actions.createProjectDependencyPullRequestsAction({ projectId: "p1" });
      // maxOpenPrs=2 gives slots to "all" and "major-vite"; "major-vite" is EDITED, "major-zod" has no slot.
      expect(result).toStrictEqual({ ok: true, data: { status: "QUEUED", groupKeys: ["all"] } });
      expect(checkRepoAccess).toHaveBeenCalledExactlyOnceWith(
        currentUser,
        expect.objectContaining({ githubRepoId: 5 }),
        "write",
        undefined,
      );
      expect(queueAdd).toHaveBeenCalledExactlyOnceWith(
        "deps-update",
        "update-dependency-group",
        { projectId: "p1", groupKey: "all", trigger: "manual" },
        { deduplication: { id: "deps-update-p1-all", keepLastIfActive: true }, priority: 1 },
      );
    });

    it("enqueues all eligible groups with a single write check", async () => {
      prisma.dependencyProject.findFirst.mockResolvedValueOnce(baseProject);
      const multi = await actions.createProjectDependencyPullRequestsAction({ projectId: "p1" });
      expect(multi).toStrictEqual({
        ok: true,
        data: { status: "QUEUED", groupKeys: ["all", "major-vite"] },
      });
      expect(checkRepoAccess).toHaveBeenCalledOnce();
      expect(queueAdd).toHaveBeenCalledTimes(2);
    });
  });

  describe("ignore rules", () => {
    const rows = [
      {
        id: "d1",
        name: "react",
        targetVersion: "18.3.0",
        latestVersion: "19.0.0",
        manifest: { ecosystem: "NPM", packageManager: "PNPM" },
      },
      {
        id: "d2",
        name: "react-dom",
        targetVersion: "18.3.0",
        latestVersion: "19.0.0",
        manifest: { ecosystem: "NPM", packageManager: "PNPM" },
      },
      {
        id: "d3",
        name: "Django",
        targetVersion: null,
        latestVersion: "5.1",
        manifest: { ecosystem: "PYPI", packageManager: "UV" },
      },
      {
        id: "d4",
        name: "fastapi",
        targetVersion: "0.115.2",
        latestVersion: "0.115.2",
        manifest: { ecosystem: "PYPI", packageManager: "POETRY" },
      },
    ];

    it("adds a rule and marks the matching stored rows IGNORED at once", async () => {
      prisma.$queryRaw.mockResolvedValueOnce([
        { ignoreRules: [{ name: "vue" }], scanStatus: "IDLE" },
      ]);
      prisma.dependencyUpdate.findMany.mockResolvedValue(rows);
      prisma.dependencyUpdate.updateMany.mockResolvedValue({ count: 1 });
      const result = await actions.ignoreDependencyAction({ projectId: "p1", name: "react" });
      expect(result).toStrictEqual({
        ok: true,
        data: {
          ignoreRules: [{ name: "vue" }, { name: "react" }],
          ignored: 1,
          rescanQueued: false,
        },
      });
      const [lockCall] = prisma.$queryRaw.mock.calls;
      expect(((lockCall?.[0] as string[] | undefined) ?? []).join("")).toContain("FOR UPDATE");
      expect(prisma.dependencyProject.update).toHaveBeenCalledWith({
        where: { id: "p1" },
        data: { ignoreRules: [{ name: "vue" }, { name: "react" }] },
      });
      expect(prisma.dependencyUpdate.updateMany).toHaveBeenCalledWith({
        where: { projectId: "p1", id: { in: ["d1"] } },
        data: { status: "IGNORED", targetVersion: null },
      });
    });

    it("matches globs and version ranges in the row's own syntax (including Poetry caret syntax), then re-checks", async () => {
      prisma.$queryRaw.mockResolvedValue([{ ignoreRules: [], scanStatus: "IDLE" }]);
      prisma.dependencyUpdate.findMany.mockResolvedValue(rows);
      await actions.ignoreDependencyAction({ projectId: "p1", name: "react*", versions: ">=19" });
      // targets 18.3.0 are outside >=19
      expect(prisma.dependencyUpdate.updateMany).not.toHaveBeenCalled();

      await actions.ignoreDependencyAction({ projectId: "p1", name: "react*", versions: "^18" });
      expect(prisma.dependencyUpdate.updateMany).toHaveBeenLastCalledWith({
        where: { projectId: "p1", id: { in: ["d1", "d2"] } },
        data: { status: "IGNORED", targetVersion: null },
      });

      await actions.ignoreDependencyAction({ projectId: "p1", name: "django", versions: ">=5" });
      expect(prisma.dependencyUpdate.updateMany).toHaveBeenLastCalledWith({
        where: { projectId: "p1", id: { in: ["d3"] } },
        data: { status: "IGNORED", targetVersion: null },
      });

      await actions.ignoreDependencyAction({
        projectId: "p1",
        name: "fastapi",
        versions: "^0.115.0",
      });
      expect(prisma.dependencyUpdate.updateMany).toHaveBeenLastCalledWith({
        where: { projectId: "p1", id: { in: ["d4"] } },
        data: { status: "IGNORED", targetVersion: null },
      });
      expect(queueAdd).toHaveBeenCalledWith(
        "deps-scan",
        "scan-dependency-project",
        expect.objectContaining({ trigger: "manual" }),
        expect.anything(),
      );
    });

    it("validates the pattern, ignores duplicates and caps the rule count", async () => {
      await expect(
        actions.ignoreDependencyAction({ projectId: "p1", name: "re*act" }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "INVALID_INPUT" },
      });
      prisma.$queryRaw.mockResolvedValueOnce([
        { ignoreRules: [{ name: "React" }], scanStatus: "IDLE" },
      ]);
      await expect(
        actions.ignoreDependencyAction({ projectId: "p1", name: "react" }),
      ).resolves.toMatchObject({
        ok: true,
        data: { ignored: 0 },
      });
      prisma.$queryRaw.mockResolvedValueOnce([
        {
          ignoreRules: Array.from({ length: 50 }, (_, i) => ({ name: `pkg${i}` })),
          scanStatus: "IDLE",
        },
      ]);
      await expect(
        actions.ignoreDependencyAction({ projectId: "p1", name: "react" }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "INVALID_INPUT" },
      });
      prisma.$queryRaw.mockResolvedValueOnce([]);
      await expect(
        actions.ignoreDependencyAction({ projectId: "theirs", name: "react" }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "NOT_FOUND" },
      });
      expect(prisma.dependencyProject.update).not.toHaveBeenCalled();
    });

    it("removing a rule rewrites the list and queues a re-check (no cooldown)", async () => {
      prisma.$queryRaw.mockResolvedValue([
        { ignoreRules: [{ name: "react" }, { name: "vue", versions: ">=3" }], scanStatus: "IDLE" },
      ]);
      const result = await actions.removeIgnoreRuleAction({
        projectId: "p1",
        name: "vue",
        versions: ">=3",
      });
      expect(result).toStrictEqual({
        ok: true,
        data: { ignoreRules: [{ name: "react" }], ignored: 0, rescanQueued: true },
      });
      expect(prisma.dependencyProject.update).toHaveBeenCalledWith({
        where: { id: "p1" },
        data: { ignoreRules: [{ name: "react" }] },
      });
      expect(queueAdd).toHaveBeenCalledWith(
        "deps-scan",
        "scan-dependency-project",
        { projectId: "p1", trigger: "manual", requestedByUserId: "u1" },
        expect.anything(),
      );

      await expect(
        actions.removeIgnoreRuleAction({ projectId: "p1", name: "angular" }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "NOT_FOUND" },
      });
    });

    it("locks the project row with FOR UPDATE inside $transaction for ignore rule actions", async () => {
      prisma.$queryRaw.mockResolvedValueOnce([
        { ignoreRules: [{ name: "vue" }], scanStatus: "IDLE" },
      ]);
      const addRes = await actions.ignoreDependencyAction({ projectId: "p1", name: "react" });
      expect(addRes).toStrictEqual({
        ok: true,
        data: {
          ignoreRules: [{ name: "vue" }, { name: "react" }],
          ignored: 0,
          rescanQueued: false,
        },
      });
      const [addCall] = prisma.$queryRaw.mock.calls;
      const addSql = ((addCall?.[0] as string[] | undefined) ?? []).join("");
      expect(addSql).toContain("FOR UPDATE");

      prisma.$queryRaw.mockResolvedValueOnce([
        { ignoreRules: [{ name: "vue" }, { name: "react" }], scanStatus: "IDLE" },
      ]);
      const rmRes = await actions.removeIgnoreRuleAction({ projectId: "p1", name: "react" });
      expect(rmRes).toStrictEqual({
        ok: true,
        data: { ignoreRules: [{ name: "vue" }], ignored: 0, rescanQueued: true },
      });
      const [, rmCall] = prisma.$queryRaw.mock.calls;
      const rmSql = ((rmCall?.[0] as string[] | undefined) ?? []).join("");
      expect(rmSql).toContain("FOR UPDATE");
    });

    it("locks the project row with FOR UPDATE inside $transaction for settings updates", async () => {
      prisma.dependencyProject.findFirst.mockResolvedValueOnce({
        ...storedProject,
        githubRepoId: 5n,
      });
      prisma.$queryRaw.mockResolvedValueOnce([
        { ...storedProject, ignoreRules: [{ name: "vue" }] },
      ]);
      const settingsRes = await actions.updateDependencyProjectSettingsAction({
        projectId: "p1",
        ignoreRules: [{ name: "vue" }, { name: "lodash" }],
      });
      expect(settingsRes).toMatchObject({
        ok: true,
        data: { ignoreRules: [{ name: "vue" }, { name: "lodash" }] },
      });
      const [settingsCall] = prisma.$queryRaw.mock.calls;
      const settingsSql = ((settingsCall?.[0] as string[] | undefined) ?? []).join("");
      expect(settingsSql).toContain("FOR UPDATE");
    });

    it("refuses settings and ignore-rule mutations when the Dependencies module is disabled", async () => {
      isDepsEnabled.mockResolvedValue(false);
      await expect(
        actions.updateDependencyProjectSettingsAction({ projectId: "p1", maxOpenPrs: 3 }),
      ).resolves.toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
      await expect(
        actions.ignoreDependencyAction({ projectId: "p1", name: "react" }),
      ).resolves.toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
      await expect(
        actions.removeIgnoreRuleAction({ projectId: "p1", name: "react" }),
      ).resolves.toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
      expect(prisma.dependencyProject.findFirst).not.toHaveBeenCalled();
      expect(prisma.dependencyProject.update).not.toHaveBeenCalled();
      expect(queueAdd).not.toHaveBeenCalled();
    });
  });
});
