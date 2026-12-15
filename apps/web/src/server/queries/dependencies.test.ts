import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as GithubModule from "@repopulse/github";

const prisma = {
  dependencyProject: { findMany: vi.fn(), findFirst: vi.fn() },
  dependencyUpdate: { groupBy: vi.fn() },
  dependencyPrOwner: { findUnique: vi.fn(), findMany: vi.fn() },
  userSubscription: { findMany: vi.fn() },
  repository: { findUnique: vi.fn() },
  user: { update: vi.fn(async () => {}) },
};
const loadGitHubApps = vi.fn();
const github = {
  getRepoInstallation: vi.fn(),
  createInstallationToken: vi.fn(),
  getCollaboratorPermission: vi.fn(),
  getUserLoginById: vi.fn(),
};

vi.mock("@repopulse/db", () => ({ prisma, loadGitHubApps }));
vi.mock("@repopulse/github", async (importOriginal) => ({
  ...(await importOriginal<typeof GithubModule>()),
  ...github,
  createOctokit: vi.fn(() => ({})),
}));

const queries = await import("./dependencies");

describe("dependencies queries", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.dependencyUpdate.groupBy.mockResolvedValue([]);
    prisma.userSubscription.findMany.mockResolvedValue([]);
    prisma.dependencyPrOwner.findUnique.mockResolvedValue(null);
    prisma.dependencyPrOwner.findMany.mockResolvedValue([]);
    loadGitHubApps.mockResolvedValue({
      apps: [{ id: "app_1", appId: 1, slug: "repopulse", owner: null, privateKey: "pem" }],
      unreadableAppIds: [],
    });
    github.getRepoInstallation.mockResolvedValue({ installationId: 9, accountLogin: "acme" });
    github.createInstallationToken.mockResolvedValue({ token: "t", expiresAt: new Date() });
  });

  describe("getDependenciesListData", () => {
    it("is scoped to the user and aggregates outdated counts", async () => {
      prisma.dependencyProject.findMany.mockResolvedValue([
        {
          id: "p1",
          owner: "acme",
          name: "web",
          fullName: "acme/web",
          isPrivate: false,
          repositoryId: "r1",
          updateMode: "NOTIFY",
          lastScannedAt: null,
          scanStatus: "IDLE",
          scanError: null,
          repository: { avatarUrl: "https://a/x.png" },
          manifests: [
            { packageManager: "PNPM" },
            { packageManager: "PNPM" },
            { packageManager: "UV" },
          ],
          updates: [
            {
              manifestId: "m1",
              name: "a",
              currentVersion: "1.0.0",
              targetVersion: "2.0.0",
              level: "MAJOR",
              status: "OUTDATED",
            },
            {
              manifestId: "m1",
              name: "b",
              currentVersion: "1.0.0",
              targetVersion: "2.0.0",
              level: "MAJOR",
              status: "OUTDATED",
            },
            {
              manifestId: "m1",
              name: "c",
              currentVersion: "1.0.0",
              targetVersion: "1.0.1",
              level: "PATCH",
              status: "OUTDATED",
            },
            {
              manifestId: "m1",
              name: "d",
              currentVersion: "1.0.0",
              targetVersion: "1.0.1",
              level: null,
              status: "OUTDATED",
            },
            {
              manifestId: "m1",
              name: "e",
              currentVersion: "1.0.0",
              targetVersion: "1.0.1",
              level: null,
              status: "OUTDATED",
            },
            {
              manifestId: "m1",
              name: "f",
              currentVersion: "1.0.0",
              targetVersion: "1.0.1",
              level: null,
              status: "OUTDATED",
            },
            {
              manifestId: "m1",
              name: "g",
              currentVersion: "1.0.0",
              targetVersion: "1.0.1",
              level: null,
              status: "OUTDATED",
            },
          ],
          pullRequests: [],
        },
      ]);
      prisma.userSubscription.findMany.mockResolvedValue([
        {
          repositoryId: "r1",
          repository: { githubRepoId: 1, fullName: "acme/web", description: null, avatarUrl: null },
        },
      ]);

      const { projects } = await queries.getDependenciesListData("u1");
      const [project] = projects;
      if (!project) {
        throw new Error("Expected project fixture");
      }
      expect(prisma.dependencyProject.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { userId: "u1" } }),
      );
      expect(prisma.dependencyUpdate.groupBy).not.toHaveBeenCalled();
      expect(prisma.userSubscription.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { userId: "u1" } }),
      );
      expect(project).toMatchObject({
        packageManagers: ["PNPM", "UV"],
        outdated: { major: 2, minor: 0, patch: 1, other: 4 },
        tracked: true,
      });
      expect(
        queries.planListPullRequests(project, { appConfigured: true, lockfileRegeneration: true }),
      ).toStrictEqual([]);
    });

    it("plans single and multi-group PRs, filters openPullRequests to OPEN, and resolves external PR owners", async () => {
      prisma.dependencyProject.findMany.mockResolvedValue([
        {
          id: "p1",
          githubRepoId: 10,
          owner: "acme",
          name: "web",
          fullName: "acme/web",
          isPrivate: false,
          repositoryId: null,
          updateMode: "MANUAL_PR",
          groupMode: "SEPARATE_MAJORS",
          maxOpenPrs: 5,
          lastScannedAt: new Date(),
          scanStatus: "IDLE",
          scanError: null,
          prOwnership: { projectId: "p1" },
          repository: null,
          manifests: [
            {
              id: "m1",
              path: "package.json",
              ecosystem: "NPM",
              packageManager: "PNPM",
              lockfilePath: "pnpm-lock.yaml",
            },
          ],
          updates: [
            {
              manifestId: "m1",
              name: "react",
              currentVersion: "18.0.0",
              targetVersion: "18.3.0",
              level: "MINOR",
              status: "OUTDATED",
            },
            {
              manifestId: "m1",
              name: "vite",
              currentVersion: "5.0.0",
              targetVersion: "6.0.0",
              level: "MAJOR",
              status: "OUTDATED",
            },
          ],
          pullRequests: [
            {
              id: "pr1",
              number: 12,
              htmlUrl: "https://github.com/acme/web/pull/12",
              groupKey: "all",
              state: "OPEN",
            },
            {
              id: "pr2",
              number: 13,
              htmlUrl: "https://github.com/acme/web/pull/13",
              groupKey: "major-vite",
              state: "EDITED",
            },
          ],
        },
        {
          id: "p2",
          githubRepoId: 20n,
          owner: "acme",
          name: "api",
          fullName: "acme/api",
          isPrivate: false,
          repositoryId: null,
          updateMode: "AUTO_PR",
          groupMode: "SINGLE",
          maxOpenPrs: 5,
          lastScannedAt: new Date(),
          scanStatus: "IDLE",
          scanError: null,
          prOwnership: null,
          repository: null,
          manifests: [
            {
              id: "m2",
              path: "package.json",
              ecosystem: "NPM",
              packageManager: "NONE",
              lockfilePath: null,
            },
          ],
          updates: [
            {
              manifestId: "m2",
              name: "zod",
              currentVersion: "3.0.0",
              targetVersion: "3.1.0",
              level: "MINOR",
              status: "OUTDATED",
            },
          ],
          pullRequests: [],
        },
      ]);
      prisma.dependencyPrOwner.findMany.mockResolvedValue([
        {
          githubRepoId: 20n,
          projectId: "p-other",
          project: { user: { githubLogin: "bob", name: null } },
        },
      ]);

      const { projects } = await queries.getDependenciesListData("u1");
      const [p1, p2] = projects;
      if (!p1 || !p2) {
        throw new Error("Expected two project fixtures");
      }
      expect(p1.openPullRequests).toStrictEqual([
        { id: "pr1", number: 12, htmlUrl: "https://github.com/acme/web/pull/12", groupKey: "all" },
      ]);
      expect(prisma.dependencyPrOwner.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { githubRepoId: { in: [20n] } } }),
      );

      const p1Plans = queries.planListPullRequests(p1, {
        appConfigured: true,
        lockfileRegeneration: true,
      });
      expect(p1Plans.map((p) => [p.groupKey, p.disabledReason])).toStrictEqual([
        ["all", null],
        [
          "major-vite",
          "Someone else pushed to this pull request, so RepoPulse no longer updates it.",
        ],
      ]);
      expect(
        queries.planListPullRequests(p1, { appConfigured: true, lockfileRegeneration: false })[0]
          ?.disabledReason,
      ).toContain("pnpm-lock.yaml");

      const p2Plans = queries.planListPullRequests(p2, {
        appConfigured: true,
        lockfileRegeneration: true,
      });
      expect(p2Plans[0]?.disabledReason).toContain("bob");
    });

    it("disables list PRs when the GitHub App is not set up", async () => {
      prisma.dependencyProject.findMany.mockResolvedValue([
        {
          id: "p1",
          githubRepoId: 10,
          owner: "acme",
          name: "web",
          fullName: "acme/web",
          isPrivate: false,
          repositoryId: null,
          updateMode: "MANUAL_PR",
          groupMode: "SINGLE",
          maxOpenPrs: 5,
          lastScannedAt: new Date(),
          scanStatus: "IDLE",
          scanError: null,
          prOwnership: { projectId: "p1" },
          repository: null,
          manifests: [
            {
              id: "m1",
              path: "package.json",
              ecosystem: "NPM",
              packageManager: "NONE",
              lockfilePath: null,
            },
          ],
          updates: [
            {
              manifestId: "m1",
              name: "react",
              currentVersion: "18.0.0",
              targetVersion: "18.3.0",
              level: "MINOR",
              status: "OUTDATED",
            },
          ],
          pullRequests: [],
        },
      ]);
      const { projects } = await queries.getDependenciesListData("u1");
      const [p1] = projects;
      if (!p1) {
        throw new Error("Expected project fixture");
      }
      expect(
        queries.planListPullRequests(p1, { appConfigured: false, lockfileRegeneration: true })[0]
          ?.disabledReason,
      ).toContain("not set up");
    });

    it("fetches projects and addable subscriptions in a single pass", async () => {
      prisma.dependencyProject.findMany.mockResolvedValue([
        {
          id: "p1",
          githubRepoId: 1,
          owner: "b",
          name: "one",
          fullName: "b/one",
          isPrivate: false,
          repositoryId: "r1",
          updateMode: "NOTIFY",
          lastScannedAt: null,
          scanStatus: "IDLE",
          scanError: null,
          prOwnership: null,
          repository: null,
          manifests: [],
          updates: [],
          pullRequests: [],
        },
      ]);
      prisma.userSubscription.findMany.mockResolvedValue([
        {
          id: "s1",
          repositoryId: "r1",
          repository: { githubRepoId: 1, fullName: "b/one", description: null, avatarUrl: null },
        },
        {
          id: "s2",
          repositoryId: "r2",
          repository: { githubRepoId: 2, fullName: "a/two", description: "d", avatarUrl: null },
        },
      ]);
      const listData = await queries.getDependenciesListData("u1");
      expect(prisma.dependencyProject.findMany).toHaveBeenCalledOnce();
      expect(prisma.userSubscription.findMany).toHaveBeenCalledOnce();
      expect(listData.projects).toHaveLength(1);
      expect(listData.projects[0]?.tracked).toBeTruthy();
      expect(listData.addable).toStrictEqual([
        { subscriptionId: "s2", fullName: "a/two", description: "d", avatarUrl: null },
      ]);
    });
  });

  const storedProject = (overrides: Record<string, unknown> = {}) => ({
    id: "p1",
    githubRepoId: 5n,
    owner: "acme",
    name: "web",
    fullName: "acme/web",
    defaultBranch: "main",
    isPrivate: false,
    repositoryId: null,
    updateMode: "MANUAL_PR",
    maxUpdateLevel: "MINOR",
    includePrereleases: false,
    minReleaseAgeDays: 3,
    groupMode: "SEPARATE_MAJORS",
    rangeStrategy: "BUMP",
    maxOpenPrs: 1,
    scanIntervalHours: 24,
    notificationLevel: "MINOR_AND_UP",
    ignoreRules: [{ name: "vue" }, "junk"],
    manifestPaths: [],
    commitPrefix: "chore(deps):",
    lastScannedAt: new Date(),
    nextScanAt: null,
    scanStatus: "IDLE",
    scanError: null,
    createdAt: new Date(),
    repository: null,
    manifests: [
      {
        id: "m1",
        path: "package.json",
        ecosystem: "NPM",
        packageManager: "NONE",
        lockfilePath: null,
        workspaceRoot: null,
        dependencyCount: 3,
        warnings: [],
      },
    ],
    updates: [
      {
        id: "d1",
        manifestId: "m1",
        name: "react",
        kind: "PROD",
        group: "",
        declared: "^18.0.0",
        currentVersion: "18.0.0",
        wantedVersion: "18.3.0",
        targetVersion: "18.3.0",
        latestVersion: "19.0.0",
        level: "MINOR",
        status: "OUTDATED",
        targetReleasedAt: null,
        sourceRepoUrl: null,
      },
      {
        id: "d2",
        manifestId: "m1",
        name: "vite",
        kind: "DEV",
        group: "",
        declared: "^5.0.0",
        currentVersion: "5.0.0",
        wantedVersion: "5.0.0",
        targetVersion: "6.0.0",
        latestVersion: "6.0.0",
        level: "MAJOR",
        status: "OUTDATED",
        targetReleasedAt: null,
        sourceRepoUrl: null,
      },
      {
        id: "d3",
        manifestId: "m1",
        name: "vue",
        kind: "PROD",
        group: "",
        declared: "^3.0.0",
        currentVersion: "3.0.0",
        wantedVersion: null,
        targetVersion: null,
        latestVersion: "3.5.0",
        level: null,
        status: "IGNORED",
        targetReleasedAt: null,
        sourceRepoUrl: null,
      },
    ],
    pullRequests: [],
    ...overrides,
  });

  describe("getDependencyProject", () => {
    it("looks the project up by user and case-insensitive name", async () => {
      prisma.dependencyProject.findMany.mockResolvedValue([]);
      await expect(queries.getDependencyProject("u2", "Acme", "Web")).resolves.toBeNull();
      expect(prisma.dependencyProject.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: "u2", fullName: { equals: "Acme/Web", mode: "insensitive" } },
          take: 5,
        }),
      );
    });

    it("ignores ILIKE underscore wildcard mismatches", async () => {
      prisma.dependencyProject.findMany.mockResolvedValue([
        storedProject({ fullName: "my-org/web" }),
      ]);
      await expect(queries.getDependencyProject("u1", "my_org", "web")).resolves.toBeNull();
    });

    it("rejects implausible segments without a query", async () => {
      await expect(queries.getDependencyProject("u1", "..", "web")).resolves.toBeNull();
      expect(prisma.dependencyProject.findMany).not.toHaveBeenCalled();
    });

    it("names another user who owns the PRs, converts githubRepoId to number, and reads ignore rules defensively", async () => {
      prisma.dependencyProject.findMany.mockResolvedValue([storedProject()]);
      prisma.dependencyPrOwner.findUnique.mockResolvedValue({
        projectId: "p9",
        project: { user: { githubLogin: "bob", name: null } },
      });
      const project = await queries.getDependencyProject("u1", "acme", "web");
      expect(project?.githubRepoId).toBe(5);
      expect(project?.githubRepoId).toBeTypeOf("number");
      expect(project?.prOwner).toStrictEqual({ kind: "other", ownerName: "bob" });
      expect(project?.settings.ignoreRules).toStrictEqual([{ name: "vue" }]);
      expect(project?.updates[0]).toMatchObject({ manifestPath: "package.json", ecosystem: "NPM" });
    });
  });

  describe("planPullRequests", () => {
    const load = async (overrides?: Record<string, unknown>, owner?: unknown) => {
      prisma.dependencyProject.findMany.mockResolvedValue([storedProject(overrides)]);
      prisma.dependencyPrOwner.findUnique.mockResolvedValue(
        owner === undefined
          ? { projectId: "p1", project: { user: { githubLogin: "me", name: null } } }
          : owner,
      );
      const project = await queries.getDependencyProject("u1", "acme", "web");
      if (!project) {
        throw new Error("Expected dependency project fixture");
      }
      return project;
    };
    const installed = {
      state: "installed" as const,
      appId: 1,
      appSlug: "repopulse",
      installationId: 9,
      accountLogin: "acme",
    };
    const sandbox = { lockfileRegeneration: true };

    it("groups OUTDATED rows (majors last) and gives the slot to the first group", async () => {
      const plans = queries.planPullRequests(await load(), installed, sandbox);
      const [firstPlan, secondPlan] = plans;
      expect(plans.map((p) => [p.groupKey, p.disabledReason === null])).toStrictEqual([
        ["all", true],
        ["major-vite", false],
      ]);
      expect(secondPlan?.disabledReason).toContain("free slot");
      expect(firstPlan?.updates).toStrictEqual([
        {
          name: "react",
          manifestPath: "package.json",
          from: "18.0.0",
          to: "18.3.0",
          level: "MINOR",
        },
      ]);
    });

    it("explains why Create PR is disabled", async () => {
      expect(
        queries.planPullRequests(await load({ updateMode: "NOTIFY" }), installed, sandbox)[0]
          ?.disabledReason,
      ).toContain("only notifies");
      expect(
        queries.planPullRequests(await load(), { state: "not_configured" }, sandbox)[0]
          ?.disabledReason,
      ).toContain("not set up");
      expect(
        queries.planPullRequests(
          await load(),
          {
            state: "not_installed",
            installUrl: "x",
            installOptions: [{ appId: 1, slug: "repopulse", owner: null, installUrl: "x" }],
          },
          sandbox,
        )[0]?.disabledReason,
      ).toContain("Install");
      expect(
        queries.planPullRequests(
          await load(undefined, {
            projectId: "p9",
            project: { user: { githubLogin: "bob", name: null } },
          }),
          installed,
          sandbox,
        )[0]?.disabledReason,
      ).toContain("bob");
      const yarn = await load({
        manifests: [
          {
            id: "m1",
            path: "package.json",
            ecosystem: "NPM",
            packageManager: "YARN",
            lockfilePath: "yarn.lock",
            workspaceRoot: null,
            dependencyCount: 3,
            warnings: [],
          },
        ],
      });
      expect(queries.planPullRequests(yarn, installed, sandbox)[0]?.disabledReason).toContain(
        "Yarn",
      );
    });

    it("disables lockfile groups while the sandbox is unreachable", async () => {
      const pnpm = async () =>
        await load({
          manifests: [
            {
              id: "m1",
              path: "package.json",
              ecosystem: "NPM",
              packageManager: "PNPM",
              lockfilePath: "pnpm-lock.yaml",
              workspaceRoot: null,
              dependencyCount: 3,
              warnings: [],
            },
          ],
        });
      expect(
        queries.planPullRequests(await pnpm(), installed, { lockfileRegeneration: false })[0]
          ?.disabledReason,
      ).toContain("pnpm-lock.yaml");
      expect(
        queries.planPullRequests(await pnpm(), installed, sandbox)[0]?.disabledReason,
      ).toBeNull();
    });
  });

  describe("checkRepoAccess", () => {
    const user = { id: "u1", githubId: "100", githubLogin: "alice" };
    const repo = { owner: "acme", name: "web", githubRepoId: 5 };

    it("needs the App configured and installed", async () => {
      loadGitHubApps.mockResolvedValueOnce({ apps: [], unreadableAppIds: [] });
      await expect(queries.checkRepoAccess(user, repo, "read")).resolves.toMatchObject({
        ok: false,
        code: "UNAVAILABLE",
      });
      github.getRepoInstallation.mockResolvedValueOnce(null);
      await expect(queries.checkRepoAccess(user, repo, "read")).resolves.toMatchObject({
        ok: false,
        code: "CONFLICT",
      });
    });

    it("checks the user's permission with a token narrowed to the repository", async () => {
      github.getCollaboratorPermission.mockResolvedValue("read");
      await expect(queries.checkRepoAccess(user, repo, "read")).resolves.toStrictEqual({
        ok: true,
        installationId: 9,
        appId: 1,
      });
      expect(github.createInstallationToken).toHaveBeenCalledWith(
        expect.anything(),
        9,
        { repositoryIds: [5], permissions: { metadata: "read" } },
        expect.anything(),
      );
      await expect(queries.checkRepoAccess(user, repo, "write")).resolves.toMatchObject({
        ok: false,
        code: "FORBIDDEN",
      });
    });

    it("auto-detects the installed App across multiple configured Apps", async () => {
      loadGitHubApps.mockResolvedValueOnce({
        apps: [
          { id: "a1", appId: 10, slug: "personal", owner: "alice", privateKey: "pem1" },
          { id: "a2", appId: 20, slug: "acme-app", owner: "acme", privateKey: "pem2" },
        ],
        unreadableAppIds: [],
      });
      github.getRepoInstallation.mockImplementation(async (auth: { appId: number }) =>
        auth.appId === 20 ? { installationId: 77, accountLogin: "acme" } : null,
      );
      github.getCollaboratorPermission.mockResolvedValue("write");

      await expect(queries.checkRepoAccess(user, repo, "write")).resolves.toStrictEqual({
        ok: true,
        installationId: 77,
        appId: 20,
      });
      // Owner match puts appId=20 first -> only one lookup needed
      expect(github.getRepoInstallation).toHaveBeenCalledOnce();
    });

    it("re-resolves a changed login on a 404", async () => {
      github.getCollaboratorPermission.mockResolvedValueOnce(null).mockResolvedValueOnce("admin");
      github.getUserLoginById.mockResolvedValue("alice-new");
      await expect(queries.checkRepoAccess(user, repo, "write")).resolves.toStrictEqual({
        ok: true,
        installationId: 9,
        appId: 1,
      });
      expect(github.getCollaboratorPermission).toHaveBeenLastCalledWith(
        expect.anything(),
        "acme",
        "web",
        "alice-new",
      );
      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: "u1" },
        data: { githubLogin: "alice-new" },
      });
    });

    it("reports an unreadable App key when no readable Apps exist", async () => {
      loadGitHubApps.mockResolvedValueOnce({ apps: [], unreadableAppIds: [1] });
      await expect(queries.checkRepoAccess(user, repo, "read")).resolves.toMatchObject({
        ok: false,
        code: "UNAVAILABLE",
      });
    });
  });
});
