import { beforeEach, describe, expect, it, vi } from "vitest";

const prisma = {
  instanceSettings: { findUnique: vi.fn() },
  dependencyProject: { count: vi.fn() },
  user: { count: vi.fn() },
  dependencyPullRequest: { count: vi.fn() },
};
const loadDepsEnabled = vi.fn();
const isGitHubAppConfigured = vi.fn();

vi.mock("@repopulse/db", () => ({ prisma, INSTANCE_SETTINGS_ID: 1, loadDepsEnabled }));
vi.mock("@/server/queries/github-app", () => ({ isGitHubAppConfigured }));
vi.mock("@/server/realtime", () => ({
  getRedis: vi.fn(),
  isRealtimeConfigured: () => false,
  withRedisTimeout: vi.fn(),
}));

const { invalidateDepsEnabledCache } = await import("@/server/deps-enabled-cache");
const {
  countOutdatedDependencyProjects,
  getDepsAdminView,
  getDepsSidebarInfo,
  isDepsEnabled,
  lockfileRegenerationAvailable,
  parseDepsWorkerHeartbeat,
  readDepsWorkerStatus,
} = await import("./deps-status");

describe("deps-status", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateDepsEnabledCache();
  });

  describe("parseDepsWorkerHeartbeat", () => {
    it("treats a missing or malformed heartbeat as not running", () => {
      expect(parseDepsWorkerHeartbeat(null)).toStrictEqual({ state: "missing" });
      expect(parseDepsWorkerHeartbeat("not json")).toStrictEqual({ state: "missing" });
      expect(parseDepsWorkerHeartbeat(JSON.stringify({ at: "yesterday", sandbox: null }))).toStrictEqual({
        state: "missing",
      });
      expect(parseDepsWorkerHeartbeat("null")).toStrictEqual({ state: "missing" });
    });

    it("reports an unreachable sandbox", () => {
      expect(parseDepsWorkerHeartbeat(JSON.stringify({ at: "2026-11-03T10:00:00.000Z", sandbox: null }))).toStrictEqual(
        {
          state: "running",
          at: new Date("2026-11-03T10:00:00.000Z"),
          sandbox: null,
        },
      );
    });

    it("keeps only string tool versions", () => {
      const raw = JSON.stringify({
        at: "2026-11-03T10:00:00.000Z",
        sandbox: { status: "ok", tools: { npm: "11.6.0", uv: "0.9.1", bad: 3 } },
      });
      expect(parseDepsWorkerHeartbeat(raw)).toStrictEqual({
        state: "running",
        at: new Date("2026-11-03T10:00:00.000Z"),
        sandbox: { status: "ok", tools: { npm: "11.6.0", uv: "0.9.1" } },
      });
    });
  });

  describe("readDepsWorkerStatus", () => {
    it("is unknown without Redis", async () => {
      await expect(readDepsWorkerStatus()).resolves.toStrictEqual({ state: "unknown" });
    });
  });

  describe("lockfileRegenerationAvailable", () => {
    it("needs a running deps-worker whose last sandbox probe succeeded", () => {
      const at = new Date("2026-11-03T10:00:00.000Z");
      expect(
        lockfileRegenerationAvailable({ state: "running", at, sandbox: { status: "ok", tools: { npm: "12.2.2" } } }),
      ).toBeTruthy();
      expect(lockfileRegenerationAvailable({ state: "running", at, sandbox: null })).toBeFalsy();
      expect(lockfileRegenerationAvailable({ state: "missing" })).toBeFalsy();
      expect(lockfileRegenerationAvailable({ state: "unknown" })).toBeFalsy();
    });
  });

  describe("countOutdatedDependencyProjects and getDepsSidebarInfo", () => {
    it("counts outdated projects scoped to the user and skips counting when disabled", async () => {
      prisma.dependencyProject.count.mockResolvedValueOnce(3);
      await expect(countOutdatedDependencyProjects("u1")).resolves.toBe(3);
      expect(prisma.dependencyProject.count).toHaveBeenCalledWith({
        where: { userId: "u1", updates: { some: { status: "OUTDATED" } } },
      });

      loadDepsEnabled.mockResolvedValueOnce(false);
      await expect(getDepsSidebarInfo("u1")).resolves.toStrictEqual({ enabled: false, outdatedProjects: 0 });
    });

    it("caches the enabled flag until invalidated", async () => {
      loadDepsEnabled.mockResolvedValueOnce(true);
      prisma.dependencyProject.count.mockResolvedValueOnce(2);
      await expect(getDepsSidebarInfo("u2")).resolves.toStrictEqual({ enabled: true, outdatedProjects: 2 });
      await expect(isDepsEnabled()).resolves.toBeTruthy();
      expect(loadDepsEnabled).toHaveBeenCalledOnce();
    });
  });

  describe("getDepsAdminView", () => {
    it("returns instance-wide numbers for the admin dependencies page", async () => {
      prisma.instanceSettings.findUnique.mockResolvedValueOnce({
        depsEnabled: true,
        githubAppId: 123,
        githubAppSlug: "repopulse-bot",
        githubAppPrivateKeyEncrypted: "enc(pem)",
      });
      prisma.dependencyProject.count.mockResolvedValueOnce(12).mockResolvedValueOnce(5);
      prisma.user.count.mockResolvedValueOnce(4);
      prisma.dependencyPullRequest.count.mockResolvedValueOnce(3);

      await expect(getDepsAdminView()).resolves.toStrictEqual({
        enabled: true,
        worker: { state: "unknown" },
        appConfigured: true,
        projects: 12,
        users: 4,
        outdatedProjects: 5,
        openPullRequests: 3,
      });
    });
  });
});
