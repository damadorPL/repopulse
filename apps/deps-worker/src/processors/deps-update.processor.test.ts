import { UnrecoverableError } from "bullmq";
import { describe, expect, it, vi } from "vitest";

import type { LockRequest } from "@repopulse/deps";
import { formatBaseFile } from "@repopulse/deps";
import {
  GitHubAppAuthError,
  gitBlobSha,
  GitHubRateLimitError,
  RefUpdateConflictError,
} from "@repopulse/github";
import type { DepsUpdateJobData } from "@repopulse/queue";

import { SandboxBusyError, SandboxLockError } from "../sandbox-client.js";
import type { SandboxClient } from "../sandbox-client.js";
import { flushNotificationOutbox } from "../notification-outbox.js";
import { createFakeGitHub } from "../testing/fake-github.js";
import { createFakePrisma, seed } from "../testing/fake-prisma.js";
import type { FakePrisma } from "../testing/fake-prisma.js";
import {
  fakeAccess,
  fakeQueues,
  fakeRegistry,
  HASHED_REQUIREMENTS,
  hex,
  job,
  NOW,
  published,
  pypiRegistry,
  version,
} from "../testing/fixtures.js";
import {
  EMPTY_GROUP_COMMENT,
  processDepsUpdate,
  workspaceFilePaths,
} from "./deps-update.processor.js";

const BRANCH = "repopulse/deps/all";

const seedRows = (
  prisma: FakePrisma,
  manifest: {
    path: string;
    packageManager: string;
    lockfilePath?: string | null;
    ecosystem: string;
  },
  rows: Record<string, unknown>[],
) => {
  prisma.dependencyManifest.rows.push({
    id: "m1",
    projectId: "p1",
    blobSha: "x",
    lockfilePath: null,
    workspaceRoot: null,
    dependencyCount: rows.length,
    warnings: [],
    ...manifest,
  });
  for (const [index, row] of rows.entries()) {
    prisma.dependencyUpdate.rows.push({
      id: `d${index}`,
      projectId: "p1",
      manifestId: "m1",
      kind: "PROD",
      group: "",
      status: "OUTDATED",
      notifiedAt: null,
      firstSeenAt: NOW,
      ...row,
    });
  }
};

const setup = (
  options: {
    files?: Record<string, string>;
    project?: Record<string, unknown>;
    user?: Record<string, unknown>;
    owner?: boolean;
    installed?: boolean;
    isPrivate?: boolean;
    sandbox?: SandboxClient | null;
    registry?: ReturnType<typeof fakeRegistry>;
  } = {},
) => {
  const prisma = createFakePrisma();
  seed(prisma, {
    project: { updateMode: "MANUAL_PR", lastScannedAt: NOW, ...options.project },
    ...(options.user ? { user: options.user } : {}),
  });
  if (options.owner !== false) {
    prisma.dependencyPrOwner.rows.push({ githubRepoId: 42n, projectId: "p1" });
  }
  prisma.notificationRule.rows.push({
    id: "r1",
    userId: "u1",
    tagId: null,
    channel: "SLACK_WEBHOOK",
    destinationUrl: "https://hooks.slack.com/x",
    enabled: true,
    events: ["DEPENDENCY_PULL_REQUESTS"],
  });
  const files = options.files ?? {
    "requirements.txt": HASHED_REQUIREMENTS,
    "README.md": "# widget\n",
  };
  const github = createFakeGitHub({
    files,
    ...(options.isPrivate === undefined ? {} : { isPrivate: options.isPrivate }),
  });
  if (!options.files) {
    seedRows(prisma, { path: "requirements.txt", packageManager: "PIP", ecosystem: "PYPI" }, [
      {
        name: "requests",
        declared: "==2.31.0",
        currentVersion: "2.31.0",
        targetVersion: "2.32.3",
        level: "MINOR",
      },
    ]);
  }
  const queues = fakeQueues();
  const deps = {
    prisma: prisma as never,
    redis: queues.redis,
    updateQueue: queues.updateQueue,
    notifyQueue: queues.notifyQueue,
    access: fakeAccess(github, { installed: options.installed ?? true }),
    github: github.api,
    registry: options.registry ?? pypiRegistry(),
    sandbox: options.sandbox ?? null,
    appBaseUrl: "https://pulse.example.com",
    now: () => NOW,
  };
  return { prisma, github, queues, deps };
};

const updateJob = (groupKey = "all") =>
  job<DepsUpdateJobData>({ projectId: "p1", groupKey, trigger: "manual" });

const notifyJobs = (queues: ReturnType<typeof fakeQueues>) =>
  queues.notifyQueue.addBulk.mock.calls.flatMap(([jobs]) =>
    jobs.map((j) => j.data as Record<string, unknown>),
  );

const commits = (github: ReturnType<typeof createFakeGitHub>) =>
  github.state.calls.filter((call) => call.startsWith("commitFiles"));

const firstRow = <T>(items: readonly T[]): T => {
  const item = items.at(0);
  if (item === undefined) {
    throw new Error("Expected at least one item");
  }
  return item;
};

describe("processDepsUpdate: server-side checks", () => {
  it("skips a queued automatic update after switching to manual mode", async () => {
    const { deps, github } = setup({ project: { updateMode: "MANUAL_PR" } });
    const queued = job<DepsUpdateJobData>({ projectId: "p1", groupKey: "all", trigger: "auto" });
    await expect(processDepsUpdate(queued, deps)).resolves.toStrictEqual({
      status: "SKIPPED",
      reason: "MODE_CHANGED",
    });
    expect(commits(github)).toStrictEqual([]);
  });

  it("rechecks current PR slots for queued groups, while allowing an existing PR to be maintained", async () => {
    const { deps, prisma, github } = setup({
      project: { groupMode: "PER_DEPENDENCY", maxOpenPrs: 2 },
      registry: fakeRegistry({
        "PYPI:requests": [version("2.31.0"), version("2.32.3", 40, { sha256: [hex("c")] })],
        "PYPI:flask": [version("3.0.0"), version("3.1.0")],
      }),
    });
    prisma.dependencyUpdate.rows.push({
      id: "flask",
      projectId: "p1",
      manifestId: "m1",
      name: "flask",
      kind: "PROD",
      group: "",
      status: "OUTDATED",
      declared: "==3.0.0",
      currentVersion: "3.0.0",
      targetVersion: "3.1.0",
      level: "MINOR",
    });
    // flask sorts first. The queued requests group loses its slot before it executes.
    const proj = firstRow(prisma.dependencyProject.rows);
    proj.maxOpenPrs = 1;
    await expect(processDepsUpdate(updateJob("pypi-requests"), deps)).resolves.toStrictEqual({
      status: "SKIPPED",
      reason: "NO_PR_SLOT",
    });
    expect(commits(github)).toStrictEqual([]);
    proj.maxOpenPrs = 2;
    await expect(processDepsUpdate(updateJob("pypi-requests"), deps)).resolves.toMatchObject({
      status: "OPENED",
    });
    proj.maxOpenPrs = 1;
    await expect(processDepsUpdate(updateJob("pypi-requests"), deps)).resolves.toMatchObject({
      status: "UNCHANGED",
    });
  });

  it("refuses a project in NOTIFY mode", async () => {
    const { deps, queues, github } = setup({ project: { updateMode: "NOTIFY" } });
    await expect(processDepsUpdate(updateJob(), deps)).rejects.toBeInstanceOf(UnrecoverableError);
    expect(published(queues.redis)).toStrictEqual([
      expect.objectContaining({
        type: "DEPS_PULL_REQUEST_UPDATED",
        state: "FAILED",
        message: expect.stringContaining("notify-only"),
      }),
    ]);
    expect(commits(github)).toStrictEqual([]);
  });

  it("refuses when another project owns PRs for the repository", async () => {
    const { deps, prisma, github } = setup({ owner: false });
    prisma.dependencyPrOwner.rows.push({ githubRepoId: 42n, projectId: "someone-else" });
    await expect(processDepsUpdate(updateJob(), deps)).rejects.toThrow(
      "Another RepoPulse user manages pull requests",
    );
    expect(commits(github)).toStrictEqual([]);
  });

  it("switches to NOTIFY, releases ownership and notifies once when the owner lost write access", async () => {
    const { deps, prisma, github, queues } = setup();
    github.state.permissions.set("dev", "read");
    await expect(processDepsUpdate(updateJob(), deps)).rejects.toThrow(
      "You no longer have write access to acme/widget. The project was switched to notify-only.",
    );
    expect(firstRow(prisma.dependencyProject.rows).updateMode).toBe("NOTIFY");
    expect(prisma.dependencyPrOwner.rows).toStrictEqual([]);
    expect(notifyJobs(queues)).toStrictEqual([
      expect.objectContaining({ ruleId: "r1", kind: "pull_request", event: "access_lost" }),
    ]);
    expect(commits(github)).toStrictEqual([]);
  });

  it("stops at the mode check without sending a second notification after losing access", async () => {
    const { deps, github, queues } = setup();
    github.state.permissions.set("dev", "read");
    await expect(processDepsUpdate(updateJob(), deps)).rejects.toThrow("notify-only");
    await expect(processDepsUpdate(updateJob(), deps)).rejects.toThrow("notify-only");
    expect(notifyJobs(queues)).toHaveLength(1);
  });

  it("treats a removed App installation as lost access", async () => {
    const { deps, prisma } = setup({ installed: false });
    await expect(processDepsUpdate(updateJob(), deps)).rejects.toThrow(
      "The GitHub App is not installed on acme/widget",
    );
    expect(firstRow(prisma.dependencyProject.rows).updateMode).toBe("NOTIFY");
  });

  it("keeps the mode and PR ownership when the App credentials fail (refused, not lost access)", async () => {
    const { deps, prisma, github } = setup();
    deps.access = fakeAccess(github, {
      installationError: new GitHubAppAuthError(
        "Could not sign a GitHub App token with this private key.",
      ),
    });
    await expect(processDepsUpdate(updateJob(), deps)).rejects.toThrow("credentials were rejected");
    expect(firstRow(prisma.dependencyProject.rows).updateMode).toBe("MANUAL_PR");
    expect(prisma.dependencyPrOwner.rows).toHaveLength(1);
    expect(commits(github)).toStrictEqual([]);
  });

  it("re-resolves a renamed login from the GitHub id before failing", async () => {
    const { deps, prisma } = setup({ user: { githubLogin: "old-name" } });
    await expect(processDepsUpdate(updateJob(), deps)).resolves.toMatchObject({ status: "OPENED" });
    expect(firstRow(prisma.user.rows).githubLogin).toBe("dev");
  });

  it("rejects invalid groupKey and empty default branch", async () => {
    const { deps, github } = setup();
    await expect(processDepsUpdate(updateJob("../invalid"), deps)).rejects.toBeInstanceOf(
      UnrecoverableError,
    );

    const origTree = github.raw.fetchGitTree;
    vi.spyOn(github.raw, "fetchGitTree").mockImplementationOnce(async (p) => ({
      ...(await origTree(p)),
      commitSha: null,
    }));
    await expect(processDepsUpdate(updateJob(), deps)).rejects.toBeInstanceOf(UnrecoverableError);
  });

  it("retries RefUpdateConflictError once and pauses updateQueue on GitHubRateLimitError", async () => {
    const { deps, github, queues } = setup();
    const origCommit = github.raw.commitFiles;
    const commitSpy = vi
      .spyOn(github.raw, "commitFiles")
      .mockRejectedValueOnce(
        new RefUpdateConflictError("refs/heads/repopulse/deps/all", 422, "conflict"),
      )
      .mockImplementation(origCommit);
    await expect(processDepsUpdate(updateJob(), deps)).resolves.toMatchObject({ status: "OPENED" });
    expect(commitSpy).toHaveBeenCalledTimes(2);
    commitSpy.mockRestore();

    vi.spyOn(github.raw, "fetchGitTree").mockRejectedValueOnce(
      new GitHubRateLimitError(new Date(NOW.getTime() + 120_000)),
    );
    await expect(processDepsUpdate(updateJob(), deps)).rejects.toMatchObject({
      name: "RateLimitError",
    });
    expect(queues.updateQueue.rateLimit).toHaveBeenCalledWith(121_000);
  });

  it("returns NOTHING_TO_DO when no PR is open and group is empty or all updates are no-ops", async () => {
    const { deps, prisma } = setup();
    prisma.dependencyPullRequest.rows = [];
    deps.registry = fakeRegistry({ "PYPI:requests": [version("2.31.0", 300)] });
    await expect(processDepsUpdate(updateJob(), deps)).resolves.toStrictEqual({
      status: "NOTHING_TO_DO",
    });

    const noopCtx = setup({
      files: { "requirements.txt": "requests>=2.31.0\n" },
      project: { rangeStrategy: "LOCKFILE_ONLY" },
      registry: fakeRegistry({ "PYPI:requests": [version("2.31.0", 300), version("2.32.3", 40)] }),
    });
    seedRows(
      noopCtx.prisma,
      { path: "requirements.txt", packageManager: "PIP", ecosystem: "PYPI" },
      [
        {
          name: "requests",
          declared: ">=2.31.0",
          currentVersion: "2.31.0",
          targetVersion: "2.32.3",
          level: "MINOR",
        },
      ],
    );
    await expect(processDepsUpdate(updateJob(), noopCtx.deps)).resolves.toStrictEqual({
      status: "NOTHING_TO_DO",
    });
  });
});

describe("processDepsUpdate: hashed requirements (no lockfile)", () => {
  it("recovers a bot push when the PR API fails before the first PR is saved", async () => {
    const { deps, prisma, github } = setup();
    const upsert = github.raw.upsertPullRequest;
    const spy = vi
      .spyOn(github.raw, "upsertPullRequest")
      .mockRejectedValueOnce(new Error("GitHub unavailable"))
      .mockImplementation(upsert);
    await expect(processDepsUpdate(updateJob(), deps)).rejects.toThrow("GitHub unavailable");
    expect(firstRow(prisma.dependencyBranchWriteIntent.rows).commitSha).toBe(
      github.branches.get(BRANCH),
    );
    await expect(processDepsUpdate(updateJob(), deps)).resolves.toMatchObject({ status: "OPENED" });
    expect(spy).toHaveBeenCalledTimes(2);
    expect({
      commits: commits(github).length,
      intents: prisma.dependencyBranchWriteIntent.rows.length,
    }).toStrictEqual({
      commits: 1,
      intents: 0,
    });
  });

  it("recovers a bot push when persistence of an existing PR fails", async () => {
    const { deps, prisma, github, queues } = setup();
    await processDepsUpdate(updateJob(), deps);
    // A newer target requires a new commit on the existing branch.
    deps.registry = fakeRegistry({
      "PYPI:requests": [version("2.31.0"), version("2.33.0", 40, { sha256: [hex("c")] })],
      "PYPI:flask": [version("3.0.0")],
    });
    const save = prisma.dependencyPullRequest.upsert;
    vi.spyOn(prisma.dependencyPullRequest, "upsert")
      .mockRejectedValueOnce(new Error("Database unavailable"))
      .mockImplementation(save);
    const previousHead = firstRow(prisma.dependencyPullRequest.rows).headSha;
    await expect(processDepsUpdate(updateJob(), deps)).rejects.toThrow("Database unavailable");
    expect(github.branches.get(BRANCH)).not.toBe(previousHead);
    await expect(processDepsUpdate(updateJob(), deps)).resolves.toMatchObject({
      status: "UPDATED",
    });
    expect({
      pr: firstRow(prisma.dependencyPullRequest.rows),
      intents: prisma.dependencyBranchWriteIntent.rows,
    }).toMatchObject({
      pr: { state: "OPEN", headSha: github.branches.get(BRANCH) },
      intents: [],
    });
    expect(notifyJobs(queues)).toContainEqual(expect.objectContaining({ event: "updated" }));
  });

  it("announces a first PR recovered after its initial persistence failed", async () => {
    const { deps, prisma, github, queues } = setup();
    const save = prisma.dependencyPullRequest.upsert;
    vi.spyOn(prisma.dependencyPullRequest, "upsert")
      .mockRejectedValueOnce(new Error("Database unavailable"))
      .mockImplementation(save);
    await expect(processDepsUpdate(updateJob(), deps)).rejects.toThrow("Database unavailable");
    expect(prisma.dependencyPullRequest.rows).toHaveLength(0);
    await expect(processDepsUpdate(updateJob(), deps)).resolves.toMatchObject({ status: "OPENED" });
    expect(github.prs).toHaveLength(1);
    expect(notifyJobs(queues)).toContainEqual(expect.objectContaining({ event: "opened" }));
  });

  it("preserves human edits after a failed bot push workflow", async () => {
    const { deps, github } = setup();
    vi.spyOn(github.raw, "upsertPullRequest").mockRejectedValueOnce(
      new Error("GitHub unavailable"),
    );
    await expect(processDepsUpdate(updateJob(), deps)).rejects.toThrow("GitHub unavailable");
    github.push(BRANCH, { "human.txt": "do not overwrite" });
    const humanHead = github.branches.get(BRANCH);
    await expect(processDepsUpdate(updateJob(), deps)).rejects.toThrow(
      "already exists and was not created by RepoPulse",
    );
    expect(github.branches.get(BRANCH)).toBe(humanHead);
  });

  it("does not push when persisting the write intent fails", async () => {
    const { deps, prisma, github } = setup();
    const save = prisma.dependencyBranchWriteIntent.upsert;
    vi.spyOn(prisma.dependencyBranchWriteIntent, "upsert")
      .mockRejectedValueOnce(new Error("Database unavailable"))
      .mockImplementation(save);
    await expect(processDepsUpdate(updateJob(), deps)).rejects.toThrow("Database unavailable");
    expect(github.branches.has(BRANCH)).toBeFalsy();
    await expect(processDepsUpdate(updateJob(), deps)).resolves.toMatchObject({ status: "OPENED" });
  });

  it("retries from the original bot head when a ref write fails after intent persistence", async () => {
    const { deps, prisma, github } = setup();
    await processDepsUpdate(updateJob(), deps);
    deps.registry = fakeRegistry({
      "PYPI:requests": [version("2.31.0"), version("2.33.0", 40, { sha256: [hex("c")] })],
      "PYPI:flask": [version("3.0.0")],
    });
    const write = github.raw.commitFiles;
    vi.spyOn(github.raw, "commitFiles")
      .mockImplementationOnce(async (_octokit, params) => {
        await params.onPrepared?.("prepared-but-not-pushed");
        throw new Error("Ref API unavailable");
      })
      .mockImplementation(write);
    await expect(processDepsUpdate(updateJob(), deps)).rejects.toThrow("Ref API unavailable");
    expect(firstRow(prisma.dependencyBranchWriteIntent.rows).commitSha).toBe(
      "prepared-but-not-pushed",
    );
    await expect(processDepsUpdate(updateJob(), deps)).resolves.toMatchObject({
      status: "UPDATED",
    });
    expect(firstRow(prisma.dependencyPullRequest.rows).state).toBe("OPEN");
  });

  it("retains an unsaved bot head when a later replacement ref write fails", async () => {
    const { deps, prisma, github } = setup();
    const upsert = github.raw.upsertPullRequest;
    vi.spyOn(github.raw, "upsertPullRequest")
      .mockRejectedValueOnce(new Error("PR API unavailable"))
      .mockImplementation(upsert);
    await expect(processDepsUpdate(updateJob(), deps)).rejects.toThrow("PR API unavailable");
    const firstHead = github.branches.get(BRANCH);
    expect(prisma.dependencyPullRequest.rows).toHaveLength(0);

    deps.registry = fakeRegistry({
      "PYPI:requests": [version("2.31.0"), version("2.33.0", 40, { sha256: [hex("c")] })],
      "PYPI:flask": [version("3.0.0")],
    });
    const write = github.raw.commitFiles;
    vi.spyOn(github.raw, "commitFiles")
      .mockImplementationOnce(async (_octokit, params) => {
        await params.onPrepared?.("replacement-not-pushed");
        throw new Error("Ref API unavailable");
      })
      .mockImplementation(write);
    await expect(processDepsUpdate(updateJob(), deps)).rejects.toThrow("Ref API unavailable");
    expect(firstRow(prisma.dependencyBranchWriteIntent.rows)).toMatchObject({
      commitSha: "replacement-not-pushed",
      previousHeadSha: firstHead,
    });
    expect(github.branches.get(BRANCH)).toBe(firstHead);
  });

  it("recovers and opens a PR from a retained unsaved bot head after a failed replacement write", async () => {
    const { deps, prisma, github } = setup();
    const upsert = github.raw.upsertPullRequest;
    vi.spyOn(github.raw, "upsertPullRequest")
      .mockRejectedValueOnce(new Error("PR API unavailable"))
      .mockImplementation(upsert);
    await expect(processDepsUpdate(updateJob(), deps)).rejects.toThrow("PR API unavailable");

    deps.registry = fakeRegistry({
      "PYPI:requests": [version("2.31.0"), version("2.33.0", 40, { sha256: [hex("c")] })],
      "PYPI:flask": [version("3.0.0")],
    });
    const write = github.raw.commitFiles;
    vi.spyOn(github.raw, "commitFiles")
      .mockImplementationOnce(async (_octokit, params) => {
        await params.onPrepared?.("replacement-not-pushed");
        throw new Error("Ref API unavailable");
      })
      .mockImplementation(write);
    await expect(processDepsUpdate(updateJob(), deps)).rejects.toThrow("Ref API unavailable");

    await expect(processDepsUpdate(updateJob(), deps)).resolves.toMatchObject({ status: "OPENED" });
    expect({
      content: github.files(BRANCH)["requirements.txt"],
      state: firstRow(prisma.dependencyPullRequest.rows).state,
      intents: prisma.dependencyBranchWriteIntent.rows,
    }).toStrictEqual({
      content: expect.stringContaining("requests==2.33.0"),
      state: "OPEN",
      intents: [],
    });
  });

  it("opens a PR that changes only requirements.txt, with every sha256 of the target", async () => {
    const { deps, github } = setup();
    const outcome = await processDepsUpdate(updateJob(), deps);
    expect(outcome).toMatchObject({ status: "OPENED", number: 1, files: ["requirements.txt"] });

    const main = github.files("main");
    const branch = github.files(BRANCH);
    const changed = Object.keys(branch).filter((path) => branch[path] !== main[path]);
    expect(changed).toStrictEqual(["requirements.txt"]);
    expect(branch["requirements.txt"]).toBe(
      `requests==2.32.3 \\\n    --hash=sha256:${hex("c")} \\\n    --hash=sha256:${hex("d")}\nflask==3.0.0\n`,
    );
    expect(github.commitMessage(BRANCH)).toBe("chore(deps): update requests to 2.32.3");
  });

  it("formats PR metadata and persists the PR row on open", async () => {
    const { deps, prisma, github } = setup();
    await processDepsUpdate(updateJob(), deps);

    const pr = firstRow(github.prs);
    expect(pr).toMatchObject({
      head: BRANCH,
      base: "main",
      title: "chore(deps): update requests to 2.32.3",
    });
    expect(pr.body).toContain("<!-- repopulse:deps:all -->");
    expect(pr.body).toContain("Opened by RepoPulse");
    expect(pr.body).not.toMatch(/pulse\.example\.com|settings:|inst-token/u);
    expect(firstRow(prisma.dependencyPullRequest.rows)).toMatchObject({
      groupKey: "all",
      branch: BRANCH,
      number: 1,
      state: "OPEN",
      headSha: github.branches.get(BRANCH),
      targets: ["requirements.txt#requests@2.32.3"],
    });
  });

  it("includes the RepoPulse settings link in the PR body for private repositories", async () => {
    const { deps, github } = setup({ isPrivate: true, project: { isPrivate: true } });
    await processDepsUpdate(updateJob(), deps);

    const pr = firstRow(github.prs);
    expect(pr.body).toContain(
      "Opened by RepoPulse · settings: https://pulse.example.com/dependencies/acme/widget",
    );
  });

  it("emits SSE event and notification job when opening a PR", async () => {
    const { deps, prisma, queues } = setup();
    await processDepsUpdate(updateJob(), deps);
    expect(published(queues.redis)).toContainEqual(
      expect.objectContaining({ type: "DEPS_PULL_REQUEST_UPDATED", state: "OPEN", number: 1 }),
    );
    expect(notifyJobs(queues)).toStrictEqual([
      expect.objectContaining({
        event: "opened",
        prId: firstRow(prisma.dependencyPullRequest.rows).id,
      }),
    ]);
  });

  it("no-ops on a second run with no new versions", async () => {
    const { deps, prisma, github, queues } = setup();
    await processDepsUpdate(updateJob(), deps);

    const prUpsertSpy = vi.spyOn(prisma.dependencyPullRequest, "upsert");
    await expect(processDepsUpdate(updateJob(), deps)).resolves.toMatchObject({
      status: "UNCHANGED",
      number: 1,
    });
    expect(prUpsertSpy).not.toHaveBeenCalled();
    expect(commits(github)).toHaveLength(1);
    expect(notifyJobs(queues)).toHaveLength(1);
  });

  it("persists baseSha and baseFiles when opening a PR", async () => {
    const { deps, prisma, github } = setup();
    const initialBaseSha = github.branches.get("main");
    await processDepsUpdate(updateJob(), deps);

    expect(firstRow(prisma.dependencyPullRequest.rows)).toMatchObject({
      baseSha: initialBaseSha,
      baseFiles: [formatBaseFile("requirements.txt", gitBlobSha(HASHED_REQUIREMENTS))],
    });
  });

  it("silently rebases an open PR when a manifest changes on main with unchanged targets", async () => {
    const { deps, prisma, github, queues } = setup({
      files: { "requirements.txt": "requests==2.31.0\nflask==2.3.0\n" },
      registry: fakeRegistry({
        "PYPI:requests": [version("2.31.0"), version("2.32.3")],
        "PYPI:flask": [version("2.3.0")],
      }),
    });
    seedRows(prisma, { path: "requirements.txt", packageManager: "PIP", ecosystem: "PYPI" }, [
      {
        name: "requests",
        declared: "==2.31.0",
        currentVersion: "2.31.0",
        targetVersion: "2.32.3",
        level: "MINOR",
      },
    ]);
    await processDepsUpdate(updateJob(), deps);
    const firstHead = github.branches.get(BRANCH);
    expect(notifyJobs(queues).map((j) => j.event)).toStrictEqual(["opened"]);

    // Another commit changes the manifest on main while requests' planned target stays 2.32.3.
    const nextManifest = "requests==2.31.0\nflask==2.3.0\n# merged sibling change\n";
    github.push("main", { "requirements.txt": nextManifest });
    const newBaseSha = github.branches.get("main");

    await expect(processDepsUpdate(updateJob(), deps)).resolves.toMatchObject({
      status: "UPDATED",
      number: 1,
      files: ["requirements.txt"],
    });
    expect(github.branches.get(BRANCH)).not.toBe(firstHead);
    expect(github.files(BRANCH)["requirements.txt"]).toBe(
      "requests==2.32.3\nflask==2.3.0\n# merged sibling change\n",
    );
    expect(firstRow(prisma.dependencyPullRequest.rows)).toMatchObject({
      baseSha: newBaseSha,
      baseFiles: [formatBaseFile("requirements.txt", gitBlobSha(nextManifest))],
      headSha: github.branches.get(BRANCH),
    });
    // Pure rebase must not send a second "updated" notification.
    expect(notifyJobs(queues).map((j) => j.event)).toStrictEqual(["opened"]);
  });

  it("bypasses treeHasContent when baseSha moved or a legacy PR is conflicted", async () => {
    const { deps, prisma, github } = setup();
    await processDepsUpdate(updateJob(), deps);
    const firstHead = github.branches.get(BRANCH);

    // Case 1: main moved on an unrelated file -> baseSha !== baseCommitSha -> fresh commit.
    github.push("main", { "README.md": "unrelated\n" });
    const movedBaseSha = github.branches.get("main");
    const treeSpy = vi.spyOn(github.raw, "treeHasContent");
    await expect(processDepsUpdate(updateJob(), deps)).resolves.toMatchObject({
      status: "UPDATED",
      number: 1,
    });
    expect(treeSpy).not.toHaveBeenCalled();
    expect(github.branches.get(BRANCH)).not.toBe(firstHead);
    expect(firstRow(prisma.dependencyPullRequest.rows).baseSha).toBe(movedBaseSha);

    // Case 2: legacy PR (baseSha: null) with remote conflicted === true -> fresh commit.
    const secondHead = github.branches.get(BRANCH);
    firstRow(prisma.dependencyPullRequest.rows).baseSha = null;
    github.setPrConflicted(1, true);
    treeSpy.mockClear();
    await expect(processDepsUpdate(updateJob(), deps)).resolves.toMatchObject({
      status: "UPDATED",
      number: 1,
    });
    expect(treeSpy).not.toHaveBeenCalled();
    expect(github.branches.get(BRANCH)).not.toBe(secondHead);
    expect(firstRow(prisma.dependencyPullRequest.rows).baseSha).toBe(movedBaseSha);
  });

  it("stops for good when someone else pushed to the bot branch", async () => {
    const { deps, prisma, github, queues } = setup();
    await processDepsUpdate(updateJob(), deps);
    prisma.dependencyBranchWriteIntent.rows.push({
      projectId: "p1",
      groupKey: "all",
      commitSha: "stale-intent",
      previousHeadSha: null,
    });
    github.push(BRANCH, { "requirements.txt": "requests==2.32.3\nflask==3.0.0\n" });
    const humanHead = github.branches.get(BRANCH);

    await expect(processDepsUpdate(updateJob(), deps)).resolves.toStrictEqual({
      status: "EDITED",
      number: 1,
    });
    expect(github.branches.get(BRANCH)).toBe(humanHead);
    expect(firstRow(prisma.dependencyPullRequest.rows).state).toBe("EDITED");
    expect(prisma.dependencyBranchWriteIntent.rows).toStrictEqual([]);
    expect(notifyJobs(queues).map((j) => j.event)).toStrictEqual(["opened", "edited"]);
  });

  it.each(["MERGED", "CLOSED"] as const)(
    "refuses a leftover edited branch without overwriting a %s PR to EDITED",
    async (terminalState) => {
      const { deps, prisma, github, queues } = setup();
      await processDepsUpdate(updateJob(), deps);
      const closedAt = new Date("2026-12-08T21:07:09.000Z");
      const prRow = firstRow(prisma.dependencyPullRequest.rows);
      prRow.state = terminalState;
      prRow.closedAt = closedAt;
      github.push(BRANCH, { "README.md": "leftover human commit" });

      await expect(processDepsUpdate(updateJob(), deps)).rejects.toThrow(
        /already exists and was not created by RepoPulse/,
      );
      expect(firstRow(prisma.dependencyPullRequest.rows)).toMatchObject({
        state: terminalState,
        closedAt,
      });
      expect(notifyJobs(queues).map((j) => j.event)).toStrictEqual(["opened"]);
    },
  );

  it("closes the PR with a comment when the group became empty", async () => {
    const { deps, prisma, github } = setup();
    await processDepsUpdate(updateJob(), deps);
    prisma.dependencyBranchWriteIntent.rows.push({
      projectId: "p1",
      groupKey: "all",
      commitSha: "stale-intent",
      previousHeadSha: null,
    });
    deps.registry = fakeRegistry({ "PYPI:requests": [version("2.31.0", 300)] });
    await expect(processDepsUpdate(updateJob(), deps)).resolves.toStrictEqual({
      status: "CLOSED",
      number: 1,
    });
    expect(github.prs[0]).toMatchObject({ state: "closed", comments: [EMPTY_GROUP_COMMENT] });
    expect(prisma.dependencyPullRequest.rows[0]).toMatchObject({ state: "CLOSED", closedAt: NOW });
    expect(prisma.dependencyBranchWriteIntent.rows).toStrictEqual([]);
  });

  it("leaves an edited PR open (EDITED) instead of closing it when the group became empty", async () => {
    const { deps, prisma, github } = setup();
    await processDepsUpdate(updateJob(), deps);
    github.push(BRANCH, { "README.md": "human change" });
    deps.registry = fakeRegistry({ "PYPI:requests": [version("2.31.0", 300)] });
    await expect(processDepsUpdate(updateJob(), deps)).resolves.toStrictEqual({
      status: "EDITED",
      number: 1,
    });
    expect(github.prs[0]).toMatchObject({ state: "open", comments: [] });
    expect(firstRow(prisma.dependencyPullRequest.rows).state).toBe("EDITED");
  });

  it("keeps the commit message and title verbatim and puts names in code spans in the body", async () => {
    const { deps, github } = setup({ project: { commitPrefix: "chore(@acme/deps):" } });
    await processDepsUpdate(updateJob(), deps);
    expect(github.commitMessage(BRANCH)).toBe("chore(@acme/deps): update requests to 2.32.3");
    const pr = firstRow(github.prs);
    expect(pr.title).toBe("chore(@acme/deps): update requests to 2.32.3");
    expect(pr.title).not.toContain(String.fromCodePoint(0x20_0b));
    expect(pr.body).toContain("| `requests` |");
  });
});

describe("processDepsUpdate: lockfiles through the sandbox", () => {
  const PACKAGE_JSON = `{\n  "name": "widget",\n  "dependencies": {\n    "left-pad": "^1.0.0"\n  }\n}\n`;
  const lock = (leftPad: string, lockfileVersion = 3) =>
    `${JSON.stringify(
      {
        name: "widget",
        lockfileVersion,
        requires: true,
        packages: {
          "": { name: "widget", dependencies: { "left-pad": "^1.0.0" } },
          "node_modules/left-pad": { version: leftPad },
        },
      },
      null,
      2,
    )}\n`;

  const npmSetup = (sandbox: SandboxClient | null) => {
    const ctx = setup({
      files: {
        "package.json": PACKAGE_JSON,
        "package-lock.json": lock("1.0.0"),
        "src/index.js": "code",
        "node_modules/x/package.json": "{}",
      },
      sandbox,
      registry: fakeRegistry({ "NPM:left-pad": [version("1.0.0", 300), version("1.3.0", 40)] }),
    });
    seedRows(
      ctx.prisma,
      {
        path: "package.json",
        packageManager: "NPM",
        lockfilePath: "package-lock.json",
        ecosystem: "NPM",
      },
      [
        {
          name: "left-pad",
          declared: "^1.0.0",
          currentVersion: "1.0.0",
          targetVersion: "1.3.0",
          level: "MINOR",
        },
      ],
    );
    return ctx;
  };

  const fakeSandbox = (respond: (request: LockRequest) => { path: string; text: string }) =>
    ({
      lock: vi.fn(async (request: LockRequest) => respond(request)),
      health: async () => null,
    }) satisfies SandboxClient;

  it("sends the rewritten manifests and the current lockfile, validates and commits both", async () => {
    const sandbox = fakeSandbox((request) => ({
      path: request.expectLockfile,
      text: lock("1.3.0"),
    }));
    const { deps, github } = npmSetup(sandbox);
    await expect(processDepsUpdate(updateJob(), deps)).resolves.toMatchObject({
      status: "OPENED",
      files: ["package-lock.json", "package.json"],
    });

    const firstCall = sandbox.lock.mock.calls.at(0);
    if (firstCall === undefined) {
      throw new Error("Expected sandbox.lock call");
    }
    const [request] = firstCall;
    expect(request).toMatchObject({
      packageManager: "NPM",
      workdir: "",
      expectLockfile: "package-lock.json",
      upgrade: [{ name: "left-pad", version: "1.3.0" }],
      lockfileOnly: false,
    });
    // Workspace manifests and the lockfile only: no source code, nothing from node_modules.
    expect(request.files.map((f) => f.path)).toStrictEqual(["package-lock.json", "package.json"]);
    const pkgFile = request.files.find((f) => f.path === "package.json");
    if (pkgFile === undefined) {
      throw new Error("Expected package.json in lock request");
    }
    const sentManifest = Buffer.from(pkgFile.contentBase64, "base64").toString("utf-8");
    expect(sentManifest).toContain('"left-pad": "^1.3.0"');
    expect(github.files(BRANCH)["package-lock.json"]).toBe(lock("1.3.0"));
  });

  it("sets lockfileOnly=true in BUMP mode when a planned update keeps newDeclared === declared (e.g. ^26)", async () => {
    const pkg = `${JSON.stringify(
      { name: "widget", dependencies: { "left-pad": "^1" } },
      null,
      2,
    )}\n`;
    const lockWithMajor = (leftPad: string) =>
      `${JSON.stringify(
        {
          name: "widget",
          lockfileVersion: 3,
          requires: true,
          packages: {
            "": { name: "widget", dependencies: { "left-pad": "^1" } },
            "node_modules/left-pad": { version: leftPad },
          },
        },
        null,
        2,
      )}\n`;
    const sandbox = fakeSandbox((request) => ({
      path: request.expectLockfile,
      text: lockWithMajor("1.3.0"),
    }));
    const ctx = setup({
      files: { "package.json": pkg, "package-lock.json": lockWithMajor("1.0.0") },
      sandbox,
      registry: fakeRegistry({ "NPM:left-pad": [version("1.0.0", 300), version("1.3.0", 40)] }),
    });
    seedRows(
      ctx.prisma,
      {
        path: "package.json",
        packageManager: "NPM",
        lockfilePath: "package-lock.json",
        ecosystem: "NPM",
      },
      [
        {
          name: "left-pad",
          declared: "^1",
          currentVersion: "1.0.0",
          targetVersion: "1.3.0",
          level: "MINOR",
        },
      ],
    );

    await expect(processDepsUpdate(updateJob(), ctx.deps)).resolves.toMatchObject({
      status: "OPENED",
      files: ["package-lock.json"],
    });
    const firstCall = sandbox.lock.mock.calls.at(0);
    if (firstCall === undefined) {
      throw new Error("Expected sandbox.lock call");
    }
    expect(firstCall[0]).toMatchObject({
      packageManager: "NPM",
      upgrade: [{ name: "left-pad", version: "1.3.0" }],
      lockfileOnly: true,
    });
    const sentPinned = firstCall[0].pinnedFiles?.find((f) => f.path === "package.json");
    expect(sentPinned).toBeDefined();
    expect(Buffer.from(sentPinned?.contentBase64 ?? "", "base64").toString("utf-8")).toContain(
      '"left-pad": "1.3.0"',
    );
  });

  it("sends pinnedFiles with exact targets when minReleaseAgeDays holds back a newer in-range version", async () => {
    const sandbox = fakeSandbox((request) => ({
      path: request.expectLockfile,
      text: lock("1.3.0"),
    }));
    const ctx = setup({
      project: { minReleaseAgeDays: 1 },
      files: { "package.json": PACKAGE_JSON, "package-lock.json": lock("1.0.0") },
      sandbox,
      registry: fakeRegistry({
        "NPM:left-pad": [version("1.0.0", 300), version("1.3.0", 40), version("1.4.0", 0)],
      }),
    });
    seedRows(
      ctx.prisma,
      {
        path: "package.json",
        packageManager: "NPM",
        lockfilePath: "package-lock.json",
        ecosystem: "NPM",
      },
      [
        {
          name: "left-pad",
          declared: "^1.0.0",
          currentVersion: "1.0.0",
          targetVersion: "1.3.0",
          level: "MINOR",
        },
      ],
    );

    await expect(processDepsUpdate(updateJob(), ctx.deps)).resolves.toMatchObject({
      status: "OPENED",
      files: ["package-lock.json", "package.json"],
    });
    const request = sandbox.lock.mock.calls.at(0)?.[0];
    expect(request).toBeDefined();
    const sentManifest = request?.files.find((f) => f.path === "package.json");
    const sentPinned = request?.pinnedFiles?.find((f) => f.path === "package.json");
    expect(Buffer.from(sentManifest?.contentBase64 ?? "", "base64").toString("utf-8")).toContain(
      '"left-pad": "^1.3.0"',
    );
    expect(Buffer.from(sentPinned?.contentBase64 ?? "", "base64").toString("utf-8")).toContain(
      '"left-pad": "1.3.0"',
    );
  });

  it("sends pinnedFiles in LOCKFILE_ONLY mode while keeping the original range in files", async () => {
    const sandbox = fakeSandbox((request) => ({
      path: request.expectLockfile,
      text: lock("1.3.0"),
    }));
    const ctx = setup({
      project: { rangeStrategy: "LOCKFILE_ONLY", minReleaseAgeDays: 1 },
      files: { "package.json": PACKAGE_JSON, "package-lock.json": lock("1.0.0") },
      sandbox,
      registry: fakeRegistry({
        "NPM:left-pad": [version("1.0.0", 300), version("1.3.0", 40), version("1.4.0", 0)],
      }),
    });
    seedRows(
      ctx.prisma,
      {
        path: "package.json",
        packageManager: "NPM",
        lockfilePath: "package-lock.json",
        ecosystem: "NPM",
      },
      [
        {
          name: "left-pad",
          declared: "^1.0.0",
          currentVersion: "1.0.0",
          targetVersion: "1.3.0",
          level: "MINOR",
        },
      ],
    );

    await expect(processDepsUpdate(updateJob(), ctx.deps)).resolves.toMatchObject({
      status: "OPENED",
      files: ["package-lock.json"],
    });
    const request = sandbox.lock.mock.calls.at(0)?.[0];
    const sentManifest = request?.files.find((f) => f.path === "package.json");
    const sentPinned = request?.pinnedFiles?.find((f) => f.path === "package.json");
    expect(Buffer.from(sentManifest?.contentBase64 ?? "", "base64").toString("utf-8")).toContain(
      '"left-pad": "^1.0.0"',
    );
    expect(Buffer.from(sentPinned?.contentBase64 ?? "", "base64").toString("utf-8")).toContain(
      '"left-pad": "1.3.0"',
    );
  });

  it("omits pinnedFiles when the planned manifest spec is already an exact pin", async () => {
    const exactPkg = `{\n  "name": "widget",\n  "dependencies": {\n    "left-pad": "1.0.0"\n  }\n}\n`;
    const sandbox = fakeSandbox((request) => ({
      path: request.expectLockfile,
      text: lock("1.3.0"),
    }));
    const ctx = setup({
      files: { "package.json": exactPkg, "package-lock.json": lock("1.0.0") },
      sandbox,
      registry: fakeRegistry({ "NPM:left-pad": [version("1.0.0", 300), version("1.3.0", 40)] }),
    });
    seedRows(
      ctx.prisma,
      {
        path: "package.json",
        packageManager: "NPM",
        lockfilePath: "package-lock.json",
        ecosystem: "NPM",
      },
      [
        {
          name: "left-pad",
          declared: "1.0.0",
          currentVersion: "1.0.0",
          targetVersion: "1.3.0",
          level: "MINOR",
        },
      ],
    );

    await expect(processDepsUpdate(updateJob(), ctx.deps)).resolves.toMatchObject({
      status: "OPENED",
      files: ["package-lock.json", "package.json"],
    });
    const request = sandbox.lock.mock.calls.at(0)?.[0];
    expect(request?.pinnedFiles).toBeUndefined();
  });

  it("sends pinnedFiles with ==version for POETRY and omits pinnedFiles for UV", async () => {
    const poetryToml =
      '[tool.poetry]\nname = "demo"\nversion = "0.1.0"\n\n[tool.poetry.dependencies]\npython = "^3.12"\ndjango = "^5.0.0"\n';
    const poetryLock = (ver: string) =>
      `[[package]]\nname = "django"\nversion = "${ver}"\nfiles = []\n\n[metadata]\nlock-version = "2.1"\npython-versions = "^3.12"\ncontent-hash = "abc"\n`;
    const poetrySandbox = fakeSandbox((request) => ({
      path: request.expectLockfile,
      text: poetryLock("5.1.2"),
    }));
    const poetryCtx = setup({
      project: { minReleaseAgeDays: 1 },
      files: { "pyproject.toml": poetryToml, "poetry.lock": poetryLock("5.0.3") },
      sandbox: poetrySandbox,
      registry: fakeRegistry({
        "PYPI:django": [version("5.0.3", 300), version("5.1.2", 40), version("5.2.0", 0)],
      }),
    });
    seedRows(
      poetryCtx.prisma,
      {
        path: "pyproject.toml",
        packageManager: "POETRY",
        lockfilePath: "poetry.lock",
        ecosystem: "PYPI",
      },
      [
        {
          name: "django",
          declared: "^5.0.0",
          currentVersion: "5.0.3",
          targetVersion: "5.1.2",
          level: "MINOR",
        },
      ],
    );
    await expect(processDepsUpdate(updateJob(), poetryCtx.deps)).resolves.toMatchObject({
      status: "OPENED",
      files: ["poetry.lock", "pyproject.toml"],
    });
    const poetryReq = poetrySandbox.lock.mock.calls.at(0)?.[0];
    expect(
      Buffer.from(
        poetryReq?.files.find((f) => f.path === "pyproject.toml")?.contentBase64 ?? "",
        "base64",
      ).toString("utf-8"),
    ).toContain('django = "^5.1.2"');
    expect(
      Buffer.from(
        poetryReq?.pinnedFiles?.find((f) => f.path === "pyproject.toml")?.contentBase64 ?? "",
        "base64",
      ).toString("utf-8"),
    ).toContain('django = "==5.1.2"');

    const uvToml =
      '[project]\nname = "demo"\nversion = "0.1.0"\nrequires-python = ">=3.12"\ndependencies = ["django>=5.0.0,<6"]\n';
    const uvLock = (ver: string) =>
      `version = 1\nrevision = 2\nrequires-python = ">=3.12"\n\n[[package]]\nname = "django"\nversion = "${ver}"\nsource = { registry = "https://pypi.org/simple" }\n`;
    const uvSandbox = fakeSandbox((request) => ({
      path: request.expectLockfile,
      text: uvLock("5.1.2"),
    }));
    const uvCtx = setup({
      project: { minReleaseAgeDays: 1 },
      files: { "pyproject.toml": uvToml, "uv.lock": uvLock("5.0.3") },
      sandbox: uvSandbox,
      registry: fakeRegistry({
        "PYPI:django": [version("5.0.3", 300), version("5.1.2", 40), version("5.2.0", 0)],
      }),
    });
    seedRows(
      uvCtx.prisma,
      {
        path: "pyproject.toml",
        packageManager: "UV",
        lockfilePath: "uv.lock",
        ecosystem: "PYPI",
      },
      [
        {
          name: "django",
          declared: ">=5.0.0,<6",
          currentVersion: "5.0.3",
          targetVersion: "5.1.2",
          level: "MINOR",
        },
      ],
    );
    await expect(processDepsUpdate(updateJob(), uvCtx.deps)).resolves.toMatchObject({
      status: "OPENED",
      files: ["pyproject.toml", "uv.lock"],
    });
    expect(uvSandbox.lock.mock.calls.at(0)?.[0]?.pinnedFiles).toBeUndefined();
  });

  it("rejects a lockfile at another path", async () => {
    const { deps, github } = npmSetup(
      fakeSandbox(() => ({ path: "other/package-lock.json", text: lock("1.3.0") })),
    );
    await expect(processDepsUpdate(updateJob(), deps)).rejects.toThrow("unexpected path");
    expect(commits(github)).toStrictEqual([]);
  });

  it("rejects a lockfile in another format version", async () => {
    const { deps, github } = npmSetup(
      fakeSandbox((request) => ({ path: request.expectLockfile, text: lock("1.3.0", 2) })),
    );
    await expect(processDepsUpdate(updateJob(), deps)).rejects.toThrow(
      "format changed from 3 to 2",
    );
    expect(commits(github)).toStrictEqual([]);
  });

  it("rejects a lockfile that does not resolve the planned version", async () => {
    const { deps } = npmSetup(
      fakeSandbox((request) => ({ path: request.expectLockfile, text: lock("1.2.0") })),
    );
    await expect(processDepsUpdate(updateJob(), deps)).rejects.toThrow(
      "left-pad resolves to 1.2.0 instead of 1.3.0",
    );
  });

  it("keeps the sandbox's stderr in the job log only", async () => {
    const sandbox = {
      lock: vi.fn(async () => {
        throw new SandboxLockError(
          "COMMAND_FAILED",
          "The package manager could not regenerate the lockfile with these versions.",
          "npm ERR! secret-ish detail",
        );
      }),
      health: async () => null,
    };
    const { deps, queues } = npmSetup(sandbox);
    const j = updateJob();
    await expect(processDepsUpdate(j, deps)).rejects.toThrow("could not regenerate the lockfile");
    expect(j.log).toHaveBeenCalledWith(expect.stringContaining("npm ERR! secret-ish detail"));
    expect(JSON.stringify(published(queues.redis))).not.toContain("secret-ish");
  });

  it("refuses groups that need a lockfile when no sandbox is configured", async () => {
    const { deps } = npmSetup(null);
    await expect(processDepsUpdate(updateJob(), deps)).rejects.toThrow(
      "Needs a regenerated lockfile",
    );
  });

  it("refuses check-only package managers", async () => {
    const ctx = setup({
      files: { "package.json": PACKAGE_JSON, "yarn.lock": "# yarn lockfile v1\n" },
      registry: fakeRegistry({ "NPM:left-pad": [version("1.0.0", 300), version("1.3.0", 40)] }),
    });
    seedRows(
      ctx.prisma,
      { path: "package.json", packageManager: "YARN", lockfilePath: "yarn.lock", ecosystem: "NPM" },
      [{ name: "left-pad", declared: "^1.0.0", targetVersion: "1.3.0", level: "MINOR" }],
    );
    await expect(processDepsUpdate(updateJob(), ctx.deps)).rejects.toThrow(
      "Yarn projects are check only",
    );
  });

  it("rewrites pnpm-workspace.yaml catalog entries and regenerates pnpm-lock.yaml through the sandbox", async () => {
    const initialWorkspace = [
      "packages:",
      "  - 'apps/*'",
      "catalog:",
      '  zod: "^3.23.0"',
      "catalogs:",
      "  react19:",
      "    react: ^19.0.0",
      "",
    ].join("\n");
    const initialLock = [
      "lockfileVersion: '9.0'",
      "catalogs:",
      "  default:",
      "    zod:",
      "      specifier: ^3.23.0",
      "      version: 3.23.8",
      "  react19:",
      "    react:",
      "      specifier: ^19.0.0",
      "      version: 19.0.0",
      "importers:",
      "  apps/web:",
      "    dependencies:",
      "      zod:",
      "        specifier: 'catalog:'",
      "        version: 3.23.8",
      "      react:",
      "        specifier: 'catalog:react19'",
      "        version: 19.0.0",
      "",
    ].join("\n");
    const updatedLock = initialLock
      .replace(
        "specifier: ^3.23.0\n      version: 3.23.8",
        "specifier: ^3.24.1\n      version: 3.24.1",
      )
      .replace(
        "specifier: ^19.0.0\n      version: 19.0.0",
        "specifier: ^19.1.0\n      version: 19.1.0",
      )
      .replaceAll("version: 3.23.8", "version: 3.24.1")
      .replaceAll("version: 19.0.0", "version: 19.1.0");

    let sandboxWorkspace = "";
    const sandbox: SandboxClient = {
      async lock(request: LockRequest) {
        const ws = request.files.find((f) => f.path === "pnpm-workspace.yaml");
        sandboxWorkspace = ws ? Buffer.from(ws.contentBase64, "base64").toString("utf-8") : "";
        return { path: "pnpm-lock.yaml", text: updatedLock };
      },
      async health() {
        return null;
      },
    };

    const ctx = setup({
      files: {
        "package.json": JSON.stringify({ name: "root", packageManager: "pnpm@9.12.0" }),
        "pnpm-workspace.yaml": initialWorkspace,
        "apps/web/package.json": JSON.stringify({
          dependencies: { zod: "catalog:", react: "catalog:react19" },
        }),
        "pnpm-lock.yaml": initialLock,
      },
      sandbox,
      registry: fakeRegistry({
        "NPM:zod": [version("3.23.8", 200), version("3.24.1", 40)],
        "NPM:react": [version("19.0.0", 200), version("19.1.0", 40)],
      }),
    });
    seedRows(
      ctx.prisma,
      {
        path: "pnpm-workspace.yaml",
        packageManager: "PNPM",
        lockfilePath: "pnpm-lock.yaml",
        ecosystem: "NPM",
      },
      [
        {
          name: "zod",
          kind: "GROUP",
          group: "catalog",
          declared: "^3.23.0",
          currentVersion: "3.23.8",
          targetVersion: "3.24.1",
          level: "MINOR",
        },
        {
          name: "react",
          kind: "GROUP",
          group: "catalog:react19",
          declared: "^19.0.0",
          currentVersion: "19.0.0",
          targetVersion: "19.1.0",
          level: "MINOR",
        },
      ],
    );

    const outcome = await processDepsUpdate(updateJob(), ctx.deps);
    expect(outcome).toMatchObject({
      status: "OPENED",
      files: ["pnpm-lock.yaml", "pnpm-workspace.yaml"],
    });
    expect(sandboxWorkspace).toContain('zod: "^3.24.1"');
    expect(sandboxWorkspace).toContain("react: ^19.1.0");
    expect({
      lock: ctx.github.files(BRANCH)["pnpm-lock.yaml"],
      workspace: ctx.github.files(BRANCH)["pnpm-workspace.yaml"],
    }).toStrictEqual({
      lock: updatedLock,
      workspace: sandboxWorkspace,
    });
  });

  it("skips no-op LOCKFILE_ONLY updates for unreferenced catalog entries", async () => {
    const ctx = setup({
      project: { rangeStrategy: "LOCKFILE_ONLY" },
      files: {
        "package.json": JSON.stringify({ name: "root", packageManager: "pnpm@9.12.0" }),
        "pnpm-workspace.yaml": "packages:\n  - 'apps/*'\ncatalog:\n  unused: ^1.0.0\n",
        "pnpm-lock.yaml": "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies: {}\n",
      },
      sandbox: {
        async lock() {
          throw new Error(
            "sandbox should not be called for unreferenced LOCKFILE_ONLY catalog entry",
          );
        },
        async health() {
          return null;
        },
      },
      registry: fakeRegistry({
        "NPM:unused": [version("1.0.0", 200), version("1.2.0", 40)],
      }),
    });
    seedRows(
      ctx.prisma,
      {
        path: "pnpm-workspace.yaml",
        packageManager: "PNPM",
        lockfilePath: "pnpm-lock.yaml",
        ecosystem: "NPM",
      },
      [
        {
          name: "unused",
          kind: "GROUP",
          group: "catalog",
          declared: "^1.0.0",
          currentVersion: null,
          targetVersion: "1.2.0",
          level: "MINOR",
        },
      ],
    );

    const outcome = await processDepsUpdate(updateJob(), ctx.deps);
    expect(outcome).toStrictEqual({ status: "NOTHING_TO_DO" });
  });
});

describe("processDepsUpdate: Phase 2 concurrency & reliability regressions", () => {
  it("stores PR notification intents in the outbox transaction and uses edited-<number> dedupKey", async () => {
    const { deps, prisma, github, queues } = setup();
    queues.notifyQueue.addBulk.mockRejectedValueOnce(new Error("Redis unavailable"));
    await expect(processDepsUpdate(updateJob(), deps)).resolves.toMatchObject({ status: "OPENED" });
    expect(prisma.dependencyNotificationOutbox.rows).toHaveLength(1);

    await flushNotificationOutbox(deps.prisma, deps.notifyQueue);
    expect(prisma.dependencyNotificationOutbox.rows).toHaveLength(0);

    github.push(BRANCH, { "README.md": "human commit" });
    await expect(processDepsUpdate(updateJob(), deps)).resolves.toStrictEqual({
      status: "EDITED",
      number: 1,
    });
    expect(notifyJobs(queues)).toContainEqual(
      expect.objectContaining({ event: "edited", dedupKey: "edited-1" }),
    );
  });

  it("aborts cleanly when an OPEN PR transitions to CLOSED/MERGED/EDITED during sandbox execution or RefUpdateConflictError retry", async () => {
    // Case 1: transition during sandbox execution
    let sandboxGateTriggered = false;
    const npmPkg = `{\n  "name": "widget",\n  "dependencies": {\n    "left-pad": "^1.0.0"\n  }\n}\n`;
    const npmLock = (ver: string) =>
      `${JSON.stringify({
        name: "widget",
        lockfileVersion: 3,
        requires: true,
        packages: {
          "": { name: "widget", dependencies: { "left-pad": "^1.0.0" } },
          "node_modules/left-pad": { version: ver },
        },
      })}\n`;
    const ctx1 = setup({
      files: { "package.json": npmPkg, "package-lock.json": npmLock("1.0.0") },
      registry: fakeRegistry({ "NPM:left-pad": [version("1.0.0", 300), version("1.3.0", 40)] }),
      sandbox: {
        health: async () => null,
        lock: async () => {
          sandboxGateTriggered = true;
          firstRow(ctx1.prisma.dependencyPullRequest.rows).state = "CLOSED";
          return { path: "package-lock.json", text: npmLock("1.3.0") };
        },
      },
    });
    seedRows(
      ctx1.prisma,
      {
        path: "package.json",
        packageManager: "NPM",
        lockfilePath: "package-lock.json",
        ecosystem: "NPM",
      },
      [
        {
          name: "left-pad",
          declared: "^1.0.0",
          currentVersion: "1.0.0",
          targetVersion: "1.3.0",
          level: "MINOR",
        },
      ],
    );
    ctx1.prisma.dependencyPullRequest.rows.push({
      id: "pr1",
      projectId: "p1",
      groupKey: "all",
      branch: BRANCH,
      number: 1,
      htmlUrl: "https://github.com/acme/widget/pull/1",
      state: "OPEN",
      headSha: "old-sha",
      targets: ["package.json#left-pad@1.2.0"],
    });
    await expect(processDepsUpdate(updateJob(), ctx1.deps)).resolves.toStrictEqual({
      status: "NOTHING_TO_DO",
    });
    expect(sandboxGateTriggered).toBeTruthy();
    expect(commits(ctx1.github)).toStrictEqual([]);

    // Case 2: transition before RefUpdateConflictError retry
    const ctx2 = setup();
    await processDepsUpdate(updateJob(), ctx2.deps);
    ctx2.deps.registry = fakeRegistry({
      "PYPI:requests": [version("2.31.0"), version("2.33.0", 40, { sha256: [hex("c")] })],
      "PYPI:flask": [version("3.0.0")],
    });
    vi.spyOn(ctx2.github.raw, "commitFiles").mockImplementationOnce(async () => {
      firstRow(ctx2.prisma.dependencyPullRequest.rows).state = "MERGED";
      throw new RefUpdateConflictError("refs/heads/repopulse/deps/all", 422, "conflict");
    });
    await expect(processDepsUpdate(updateJob(), ctx2.deps)).resolves.toStrictEqual({
      status: "NOTHING_TO_DO",
    });
    expect(ctx2.github.prs).toHaveLength(1);
  });

  it("reconciles instead of resurrecting an OPEN PR already closed or merged on GitHub", async () => {
    const { deps, prisma, github } = setup();
    await processDepsUpdate(updateJob(), deps);
    github.closePr(1);
    deps.registry = fakeRegistry({
      "PYPI:requests": [version("2.31.0"), version("2.33.0", 40, { sha256: [hex("c")] })],
      "PYPI:flask": [version("3.0.0")],
    });

    await expect(processDepsUpdate(updateJob(), deps)).resolves.toStrictEqual({
      status: "CLOSED",
      number: 1,
    });
    expect(firstRow(prisma.dependencyPullRequest.rows).state).toBe("CLOSED");
    expect(firstRow(prisma.dependencyUpdate.rows)).toMatchObject({
      status: "DISMISSED",
      targetVersion: "2.32.3",
    });
    expect(commits(github)).toHaveLength(1);
    expect(github.prs).toHaveLength(1);
  });

  it("skips closePullRequest and reconciles directly in closeEmptyGroup when PR was already merged on GitHub", async () => {
    const { deps, prisma, github } = setup();
    await processDepsUpdate(updateJob(), deps);
    github.mergePr(1);
    const closeSpy = vi.spyOn(github.raw, "closePullRequest");
    deps.registry = fakeRegistry({ "PYPI:requests": [version("2.31.0", 300)] });

    await expect(processDepsUpdate(updateJob(), deps)).resolves.toStrictEqual({
      status: "MERGED",
      number: 1,
    });
    expect(closeSpy).not.toHaveBeenCalled();
    expect(firstRow(prisma.dependencyPullRequest.rows)).toMatchObject({
      state: "MERGED",
      closedAt: NOW,
    });
  });

  it("sets openedAt and emits opened when recovering a new PR over a previously CLOSED PR row", async () => {
    const { deps, prisma, github, queues } = setup();
    const oldOpenedAt = new Date("2026-09-01T00:00:00Z");
    await processDepsUpdate(updateJob(), deps);
    const prRow = firstRow(prisma.dependencyPullRequest.rows);
    prRow.state = "CLOSED";
    prRow.openedAt = oldOpenedAt;
    prRow.closedAt = new Date("2026-09-02T00:00:00Z");
    github.closePr(1);
    queues.notifyQueue.addBulk.mockClear();

    // New target creates PR #2, then DB fails before persisting PR #2.
    deps.registry = fakeRegistry({
      "PYPI:requests": [version("2.31.0"), version("2.33.0", 40, { sha256: [hex("c")] })],
      "PYPI:flask": [version("3.0.0")],
    });
    const origUpsert = prisma.dependencyPullRequest.upsert;
    vi.spyOn(prisma.dependencyPullRequest, "upsert")
      .mockRejectedValueOnce(new Error("Database unavailable"))
      .mockImplementation(origUpsert);
    await expect(processDepsUpdate(updateJob(), deps)).rejects.toThrow("Database unavailable");

    // Recovery run sees recovered=true with pr.created=false on GitHub PR #2, yet prRow.state was CLOSED.
    await expect(processDepsUpdate(updateJob(), deps)).resolves.toMatchObject({
      status: "OPENED",
      number: 2,
    });
    expect(firstRow(prisma.dependencyPullRequest.rows)).toMatchObject({
      state: "OPEN",
      number: 2,
      openedAt: NOW,
    });
    expect(notifyJobs(queues)).toContainEqual(expect.objectContaining({ event: "opened" }));
  });

  it("does not shortcut via treeHasContent when a previously targeted manifest is no longer planned", async () => {
    const ctx = setup({
      files: {
        "a/requirements.txt": "requests==2.31.0\n",
        "b/requirements.txt": "flask==3.0.0\n",
      },
      registry: fakeRegistry({
        "PYPI:requests": [version("2.31.0", 300), version("2.32.3", 40)],
        "PYPI:flask": [version("3.0.0", 300), version("3.1.0", 40)],
      }),
    });
    ctx.prisma.dependencyManifest.rows.push(
      {
        id: "m1",
        projectId: "p1",
        path: "a/requirements.txt",
        packageManager: "PIP",
        ecosystem: "PYPI",
        lockfilePath: null,
        workspaceRoot: null,
        blobSha: "x1",
        dependencyCount: 1,
        warnings: [],
      },
      {
        id: "m2",
        projectId: "p1",
        path: "b/requirements.txt",
        packageManager: "PIP",
        ecosystem: "PYPI",
        lockfilePath: null,
        workspaceRoot: null,
        blobSha: "x2",
        dependencyCount: 1,
        warnings: [],
      },
    );
    ctx.prisma.dependencyUpdate.rows.push(
      {
        id: "d1",
        projectId: "p1",
        manifestId: "m1",
        name: "requests",
        kind: "PROD",
        group: "",
        status: "OUTDATED",
        declared: "==2.31.0",
        currentVersion: "2.31.0",
        targetVersion: "2.32.3",
        level: "MINOR",
      },
      {
        id: "d2",
        projectId: "p1",
        manifestId: "m2",
        name: "flask",
        kind: "PROD",
        group: "",
        status: "OUTDATED",
        declared: "==3.0.0",
        currentVersion: "3.0.0",
        targetVersion: "3.1.0",
        level: "MINOR",
      },
    );

    await expect(processDepsUpdate(updateJob(), ctx.deps)).resolves.toMatchObject({
      status: "OPENED",
      files: ["a/requirements.txt", "b/requirements.txt"],
    });

    // Now flask is no longer outdated (only a/requirements.txt is planned), while branch still has b/requirements.txt edited.
    ctx.deps.registry = fakeRegistry({
      "PYPI:requests": [version("2.31.0", 300), version("2.32.3", 40)],
      "PYPI:flask": [version("3.0.0", 300)],
    });
    const treeCheckSpy = vi.spyOn(ctx.github.raw, "treeHasContent");
    await expect(processDepsUpdate(updateJob(), ctx.deps)).resolves.toMatchObject({
      status: "UPDATED",
      files: ["a/requirements.txt"],
    });
    expect(treeCheckSpy).not.toHaveBeenCalled();
    expect(commits(ctx.github)).toHaveLength(2);
    expect(ctx.github.files(BRANCH)["b/requirements.txt"]).toBe("flask==3.0.0\n");
  });

  it("aborts force-push and marks EDITED if a human pushes between inspectBranch and writeRef", async () => {
    const { deps, prisma, github } = setup();
    await processDepsUpdate(updateJob(), deps);
    const botHead = github.branches.get(BRANCH);

    deps.registry = fakeRegistry({
      "PYPI:requests": [version("2.31.0"), version("2.33.0", 40, { sha256: [hex("c")] })],
      "PYPI:flask": [version("3.0.0")],
    });
    const origUpsertIntent = prisma.dependencyBranchWriteIntent.upsert;
    vi.spyOn(prisma.dependencyBranchWriteIntent, "upsert").mockImplementationOnce(async (args) => {
      const res = await origUpsertIntent(args);
      // Human pushes to branch right after onPrepared writes the intent and before writeRef!
      github.push(BRANCH, { "README.md": "mid-flight human push" });
      return res;
    });

    await expect(processDepsUpdate(updateJob(), deps)).resolves.toStrictEqual({
      status: "EDITED",
      number: 1,
    });
    expect(github.branches.get(BRANCH)).not.toBe(botHead);
    expect(github.files(BRANCH)["README.md"]).toBe("mid-flight human push");
    expect(firstRow(prisma.dependencyPullRequest.rows).state).toBe("EDITED");
    expect(prisma.dependencyBranchWriteIntent.rows).toStrictEqual([]);
  });

  it("pauses updateQueue via RateLimitError on SandboxBusyError without emitting FAILED SSE", async () => {
    const PACKAGE_JSON = `{\n  "name": "widget",\n  "dependencies": {\n    "left-pad": "^1.0.0"\n  }\n}\n`;
    const lock = JSON.stringify({
      name: "widget",
      lockfileVersion: 3,
      requires: true,
      packages: {
        "": { name: "widget", dependencies: { "left-pad": "^1.0.0" } },
        "node_modules/left-pad": { version: "1.0.0" },
      },
    });
    const ctx = setup({
      files: { "package.json": PACKAGE_JSON, "package-lock.json": lock },
      registry: fakeRegistry({ "NPM:left-pad": [version("1.0.0", 300), version("1.3.0", 40)] }),
      sandbox: {
        health: async () => null,
        lock: async () => {
          throw new SandboxBusyError(25);
        },
      },
    });
    seedRows(
      ctx.prisma,
      {
        path: "package.json",
        packageManager: "NPM",
        lockfilePath: "package-lock.json",
        ecosystem: "NPM",
      },
      [
        {
          name: "left-pad",
          declared: "^1.0.0",
          currentVersion: "1.0.0",
          targetVersion: "1.3.0",
          level: "MINOR",
        },
      ],
    );
    await expect(
      processDepsUpdate(
        job({ projectId: "p1", groupKey: "all", trigger: "manual" }, 2, 3),
        ctx.deps,
      ),
    ).rejects.toMatchObject({
      name: "RateLimitError",
    });
    expect(ctx.queues.updateQueue.rateLimit).toHaveBeenCalledWith(25_000);
    expect(published(ctx.queues.redis)).toStrictEqual([]);
  });

  it("guards revokePullRequestMode against concurrent revocation so access_lost notifies once", async () => {
    const { deps, prisma, github, queues } = setup();
    github.state.permissions.set("dev", "read");
    vi.spyOn(prisma.dependencyProject, "updateMany").mockResolvedValueOnce({ count: 0 });
    await expect(processDepsUpdate(updateJob(), deps)).rejects.toThrow("notify-only");
    expect(prisma.dependencyPrOwner.rows).toHaveLength(1);
    expect(notifyJobs(queues)).toStrictEqual([]);
  });
});

describe(workspaceFilePaths, () => {
  it("lists workspace manifests under the lockfile directory, skipping vendored directories", () => {
    const entries = [
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      "apps/web/package.json",
      "apps/web/src/a.ts",
      "node_modules/x/package.json",
      "py/pyproject.toml",
    ].map((path) => ({ path, type: "blob" }));
    expect(workspaceFilePaths(entries, "pnpm-lock.yaml", "PNPM")).toStrictEqual([
      "apps/web/package.json",
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
    ]);
    expect(workspaceFilePaths(entries, "py/uv.lock", "UV")).toStrictEqual([
      "py/pyproject.toml",
      "py/uv.lock",
    ]);
  });

  it("includes registry config so the sandbox can refuse a custom registry", () => {
    const entries = [
      "package.json",
      ".npmrc",
      "package-lock.json",
      "apps/web/.npmrc",
      ".env",
      "py/pyproject.toml",
      "py/uv.toml",
      "py/uv.lock",
    ].map((path) => ({
      path,
      type: "blob",
    }));
    expect(workspaceFilePaths(entries, "package-lock.json", "NPM")).toStrictEqual([
      ".npmrc",
      "apps/web/.npmrc",
      "package-lock.json",
      "package.json",
    ]);
    expect(workspaceFilePaths(entries, "py/uv.lock", "UV")).toStrictEqual([
      "py/pyproject.toml",
      "py/uv.lock",
      "py/uv.toml",
    ]);
  });
});

describe("pnpm catalog updates", () => {
  it("rewrites pnpm-workspace.yaml catalog entries, regenerates pnpm-lock.yaml, and commits both", async () => {
    const initialWorkspace = [
      "packages:",
      "  - 'apps/*'",
      "catalog:",
      '  zod: "^3.23.0"',
      "catalogs:",
      "  legacy:",
      "    zod: ^3.22.0",
      "",
    ].join("\n");
    const initialLock = [
      "lockfileVersion: '9.0'",
      "catalogs:",
      "  default:",
      "    zod:",
      "      specifier: ^3.23.0",
      "      version: 3.23.8",
      "  legacy:",
      "    zod:",
      "      specifier: ^3.22.0",
      "      version: 3.22.5",
      "",
    ].join("\n");
    const updatedLock = initialLock
      .replace(
        "specifier: ^3.23.0\n      version: 3.23.8",
        "specifier: ^3.24.1\n      version: 3.24.1",
      )
      .replace(
        "specifier: ^3.22.0\n      version: 3.22.5",
        "specifier: ^3.24.1\n      version: 3.24.1",
      );

    const received: LockRequest[] = [];
    const sandbox: SandboxClient = {
      health: async () => null,
      async lock(req) {
        received.push(req);
        return { path: "pnpm-lock.yaml", text: updatedLock };
      },
    };
    const ctx = setup({
      files: {
        "package.json": JSON.stringify({ name: "root", packageManager: "pnpm@9.12.0" }),
        "pnpm-workspace.yaml": initialWorkspace,
        "pnpm-lock.yaml": initialLock,
      },
      registry: fakeRegistry({
        "NPM:zod": [version("3.22.5", 200), version("3.23.8", 120), version("3.24.1", 40)],
      }),
      sandbox,
    });
    seedRows(
      ctx.prisma,
      {
        path: "pnpm-workspace.yaml",
        packageManager: "PNPM",
        lockfilePath: "pnpm-lock.yaml",
        ecosystem: "NPM",
      },
      [
        {
          name: "zod",
          kind: "GROUP",
          group: "catalog",
          declared: "^3.23.0",
          currentVersion: "3.23.8",
          targetVersion: "3.24.1",
          level: "MINOR",
        },
        {
          name: "zod",
          kind: "GROUP",
          group: "catalog:legacy",
          declared: "^3.22.0",
          currentVersion: "3.22.5",
          targetVersion: "3.24.1",
          level: "MINOR",
        },
      ],
    );

    const outcome = await processDepsUpdate(updateJob(), ctx.deps);
    expect(outcome).toMatchObject({
      status: "OPENED",
      files: ["pnpm-lock.yaml", "pnpm-workspace.yaml"],
    });
    const sentWorkspace = received[0]?.files.find((f) => f.path === "pnpm-workspace.yaml");
    expect(Buffer.from(sentWorkspace?.contentBase64 ?? "", "base64").toString("utf-8")).toBe(
      initialWorkspace.replace('"^3.23.0"', '"^3.24.1"').replace("zod: ^3.22.0", "zod: ^3.24.1"),
    );
    const sentPinnedWorkspace = received[0]?.pinnedFiles?.find(
      (f) => f.path === "pnpm-workspace.yaml",
    );
    expect(Buffer.from(sentPinnedWorkspace?.contentBase64 ?? "", "base64").toString("utf-8")).toBe(
      initialWorkspace.replace('"^3.23.0"', '"3.24.1"').replace("zod: ^3.22.0", "zod: 3.24.1"),
    );
  });

  it("skips LOCKFILE_ONLY catalog entries not referenced in pnpm-lock.yaml", async () => {
    const initialWorkspace = "packages:\n  - 'apps/*'\ncatalog:\n  zod: ^3.23.0\n";
    const initialLock = "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies: {}\n";
    const sandbox: SandboxClient = {
      health: async () => null,
      lock: async () => ({ path: "pnpm-lock.yaml", text: initialLock }),
    };
    const ctx = setup({
      project: { rangeStrategy: "LOCKFILE_ONLY" },
      files: {
        "package.json": JSON.stringify({ name: "root", packageManager: "pnpm@9.12.0" }),
        "pnpm-workspace.yaml": initialWorkspace,
        "pnpm-lock.yaml": initialLock,
      },
      registry: fakeRegistry({
        "NPM:zod": [version("3.23.0", 200), version("3.23.8", 40)],
      }),
      sandbox,
    });
    seedRows(
      ctx.prisma,
      {
        path: "pnpm-workspace.yaml",
        packageManager: "PNPM",
        lockfilePath: "pnpm-lock.yaml",
        ecosystem: "NPM",
      },
      [
        {
          name: "zod",
          kind: "GROUP",
          group: "catalog",
          declared: "^3.23.0",
          currentVersion: null,
          targetVersion: "3.23.8",
          level: "PATCH",
        },
      ],
    );

    const outcome = await processDepsUpdate(updateJob(), ctx.deps);
    expect(outcome).toStrictEqual({ status: "NOTHING_TO_DO" });
  });
});

describe("processDepsUpdate: Phase 2 concurrency & reliability regressions", () => {
  it("stores PR notification intents in the outbox transaction and uses edited-<number> dedupKey", async () => {
    const { deps, prisma, github, queues } = setup();
    queues.notifyQueue.addBulk.mockRejectedValueOnce(new Error("Redis unavailable"));
    await expect(processDepsUpdate(updateJob(), deps)).resolves.toMatchObject({ status: "OPENED" });
    expect(prisma.dependencyNotificationOutbox.rows).toHaveLength(1);

    await flushNotificationOutbox(deps.prisma, deps.notifyQueue);
    expect(prisma.dependencyNotificationOutbox.rows).toHaveLength(0);

    github.push(BRANCH, { "README.md": "human commit" });
    await expect(processDepsUpdate(updateJob(), deps)).resolves.toStrictEqual({
      status: "EDITED",
      number: 1,
    });
    expect(notifyJobs(queues)).toContainEqual(
      expect.objectContaining({ event: "edited", dedupKey: "edited-1" }),
    );
  });

  it("aborts cleanly when an OPEN PR transitions to CLOSED/MERGED/EDITED during sandbox execution or RefUpdateConflictError retry", async () => {
    // Case 1: transition during sandbox execution
    let sandboxGateTriggered = false;
    const npmPkg = `{\n  "name": "widget",\n  "dependencies": {\n    "left-pad": "^1.0.0"\n  }\n}\n`;
    const npmLock = (ver: string) =>
      `${JSON.stringify({
        name: "widget",
        lockfileVersion: 3,
        requires: true,
        packages: {
          "": { name: "widget", dependencies: { "left-pad": "^1.0.0" } },
          "node_modules/left-pad": { version: ver },
        },
      })}\n`;
    const ctx1 = setup({
      files: { "package.json": npmPkg, "package-lock.json": npmLock("1.0.0") },
      registry: fakeRegistry({ "NPM:left-pad": [version("1.0.0", 300), version("1.3.0", 40)] }),
      sandbox: {
        health: async () => null,
        lock: async () => {
          sandboxGateTriggered = true;
          firstRow(ctx1.prisma.dependencyPullRequest.rows).state = "CLOSED";
          return { path: "package-lock.json", text: npmLock("1.3.0") };
        },
      },
    });
    seedRows(
      ctx1.prisma,
      {
        path: "package.json",
        packageManager: "NPM",
        lockfilePath: "package-lock.json",
        ecosystem: "NPM",
      },
      [
        {
          name: "left-pad",
          declared: "^1.0.0",
          currentVersion: "1.0.0",
          targetVersion: "1.3.0",
          level: "MINOR",
        },
      ],
    );
    ctx1.prisma.dependencyPullRequest.rows.push({
      id: "pr1",
      projectId: "p1",
      groupKey: "all",
      branch: BRANCH,
      number: 1,
      htmlUrl: "https://github.com/acme/widget/pull/1",
      state: "OPEN",
      headSha: "old-sha",
      targets: ["package.json#left-pad@1.2.0"],
    });
    await expect(processDepsUpdate(updateJob(), ctx1.deps)).resolves.toStrictEqual({
      status: "NOTHING_TO_DO",
    });
    expect(sandboxGateTriggered).toBeTruthy();
    expect(commits(ctx1.github)).toStrictEqual([]);

    // Case 2: transition before RefUpdateConflictError retry
    const ctx2 = setup();
    await processDepsUpdate(updateJob(), ctx2.deps);
    ctx2.deps.registry = fakeRegistry({
      "PYPI:requests": [version("2.31.0"), version("2.33.0", 40, { sha256: [hex("c")] })],
      "PYPI:flask": [version("3.0.0")],
    });
    vi.spyOn(ctx2.github.raw, "commitFiles").mockImplementationOnce(async () => {
      firstRow(ctx2.prisma.dependencyPullRequest.rows).state = "MERGED";
      throw new RefUpdateConflictError("refs/heads/repopulse/deps/all", 422, "conflict");
    });
    await expect(processDepsUpdate(updateJob(), ctx2.deps)).resolves.toStrictEqual({
      status: "NOTHING_TO_DO",
    });
    expect(ctx2.github.prs).toHaveLength(1);
  });

  it("reconciles instead of resurrecting an OPEN PR already closed or merged on GitHub", async () => {
    const { deps, prisma, github } = setup();
    await processDepsUpdate(updateJob(), deps);
    github.closePr(1);
    deps.registry = fakeRegistry({
      "PYPI:requests": [version("2.31.0"), version("2.33.0", 40, { sha256: [hex("c")] })],
      "PYPI:flask": [version("3.0.0")],
    });

    await expect(processDepsUpdate(updateJob(), deps)).resolves.toStrictEqual({
      status: "CLOSED",
      number: 1,
    });
    expect(firstRow(prisma.dependencyPullRequest.rows).state).toBe("CLOSED");
    expect(firstRow(prisma.dependencyUpdate.rows)).toMatchObject({
      status: "DISMISSED",
      targetVersion: "2.32.3",
    });
    expect(commits(github)).toHaveLength(1);
    expect(github.prs).toHaveLength(1);
  });

  it("skips closePullRequest and reconciles directly in closeEmptyGroup when PR was already merged on GitHub", async () => {
    const { deps, prisma, github } = setup();
    await processDepsUpdate(updateJob(), deps);
    github.mergePr(1);
    const closeSpy = vi.spyOn(github.raw, "closePullRequest");
    deps.registry = fakeRegistry({ "PYPI:requests": [version("2.31.0", 300)] });

    await expect(processDepsUpdate(updateJob(), deps)).resolves.toStrictEqual({
      status: "MERGED",
      number: 1,
    });
    expect(closeSpy).not.toHaveBeenCalled();
    expect(firstRow(prisma.dependencyPullRequest.rows)).toMatchObject({
      state: "MERGED",
      closedAt: NOW,
    });
  });

  it("sets openedAt and emits opened when recovering a new PR over a previously CLOSED PR row", async () => {
    const { deps, prisma, github, queues } = setup();
    const oldOpenedAt = new Date("2026-09-01T00:00:00Z");
    await processDepsUpdate(updateJob(), deps);
    const prRow = firstRow(prisma.dependencyPullRequest.rows);
    prRow.state = "CLOSED";
    prRow.openedAt = oldOpenedAt;
    prRow.closedAt = new Date("2026-09-02T00:00:00Z");
    github.closePr(1);
    queues.notifyQueue.addBulk.mockClear();

    // New target creates PR #2, then DB fails before persisting PR #2.
    deps.registry = fakeRegistry({
      "PYPI:requests": [version("2.31.0"), version("2.33.0", 40, { sha256: [hex("c")] })],
      "PYPI:flask": [version("3.0.0")],
    });
    const origUpsert = prisma.dependencyPullRequest.upsert;
    vi.spyOn(prisma.dependencyPullRequest, "upsert")
      .mockRejectedValueOnce(new Error("Database unavailable"))
      .mockImplementation(origUpsert);
    await expect(processDepsUpdate(updateJob(), deps)).rejects.toThrow("Database unavailable");

    // Recovery run sees recovered=true with pr.created=false on GitHub PR #2, yet prRow.state was CLOSED.
    await expect(processDepsUpdate(updateJob(), deps)).resolves.toMatchObject({
      status: "OPENED",
      number: 2,
    });
    expect(firstRow(prisma.dependencyPullRequest.rows)).toMatchObject({
      state: "OPEN",
      number: 2,
      openedAt: NOW,
    });
    expect(notifyJobs(queues)).toContainEqual(expect.objectContaining({ event: "opened" }));
  });

  it("does not shortcut via treeHasContent when a previously targeted manifest is no longer planned", async () => {
    const ctx = setup({
      files: {
        "a/requirements.txt": "requests==2.31.0\n",
        "b/requirements.txt": "flask==3.0.0\n",
      },
      registry: fakeRegistry({
        "PYPI:requests": [version("2.31.0", 300), version("2.32.3", 40)],
        "PYPI:flask": [version("3.0.0", 300), version("3.1.0", 40)],
      }),
    });
    ctx.prisma.dependencyManifest.rows.push(
      {
        id: "m1",
        projectId: "p1",
        path: "a/requirements.txt",
        packageManager: "PIP",
        ecosystem: "PYPI",
        lockfilePath: null,
        workspaceRoot: null,
        blobSha: "x1",
        dependencyCount: 1,
        warnings: [],
      },
      {
        id: "m2",
        projectId: "p1",
        path: "b/requirements.txt",
        packageManager: "PIP",
        ecosystem: "PYPI",
        lockfilePath: null,
        workspaceRoot: null,
        blobSha: "x2",
        dependencyCount: 1,
        warnings: [],
      },
    );
    ctx.prisma.dependencyUpdate.rows.push(
      {
        id: "d1",
        projectId: "p1",
        manifestId: "m1",
        name: "requests",
        kind: "PROD",
        group: "",
        status: "OUTDATED",
        declared: "==2.31.0",
        currentVersion: "2.31.0",
        targetVersion: "2.32.3",
        level: "MINOR",
      },
      {
        id: "d2",
        projectId: "p1",
        manifestId: "m2",
        name: "flask",
        kind: "PROD",
        group: "",
        status: "OUTDATED",
        declared: "==3.0.0",
        currentVersion: "3.0.0",
        targetVersion: "3.1.0",
        level: "MINOR",
      },
    );

    await expect(processDepsUpdate(updateJob(), ctx.deps)).resolves.toMatchObject({
      status: "OPENED",
      files: ["a/requirements.txt", "b/requirements.txt"],
    });

    // Now flask is no longer outdated (only a/requirements.txt is planned), while branch still has b/requirements.txt edited.
    ctx.deps.registry = fakeRegistry({
      "PYPI:requests": [version("2.31.0", 300), version("2.32.3", 40)],
      "PYPI:flask": [version("3.0.0", 300)],
    });
    const treeCheckSpy = vi.spyOn(ctx.github.raw, "treeHasContent");
    await expect(processDepsUpdate(updateJob(), ctx.deps)).resolves.toMatchObject({
      status: "UPDATED",
      files: ["a/requirements.txt"],
    });
    expect(treeCheckSpy).not.toHaveBeenCalled();
    expect(commits(ctx.github)).toHaveLength(2);
    expect(ctx.github.files(BRANCH)["b/requirements.txt"]).toBe("flask==3.0.0\n");
  });

  it("aborts force-push and marks EDITED if a human pushes between inspectBranch and writeRef", async () => {
    const { deps, prisma, github } = setup();
    await processDepsUpdate(updateJob(), deps);
    const botHead = github.branches.get(BRANCH);

    deps.registry = fakeRegistry({
      "PYPI:requests": [version("2.31.0"), version("2.33.0", 40, { sha256: [hex("c")] })],
      "PYPI:flask": [version("3.0.0")],
    });
    const origUpsertIntent = prisma.dependencyBranchWriteIntent.upsert;
    vi.spyOn(prisma.dependencyBranchWriteIntent, "upsert").mockImplementationOnce(async (args) => {
      const res = await origUpsertIntent(args);
      // Human pushes to branch right after onPrepared writes the intent and before writeRef!
      github.push(BRANCH, { "README.md": "mid-flight human push" });
      return res;
    });

    await expect(processDepsUpdate(updateJob(), deps)).resolves.toStrictEqual({
      status: "EDITED",
      number: 1,
    });
    expect(github.branches.get(BRANCH)).not.toBe(botHead);
    expect(github.files(BRANCH)["README.md"]).toBe("mid-flight human push");
    expect(firstRow(prisma.dependencyPullRequest.rows).state).toBe("EDITED");
    expect(prisma.dependencyBranchWriteIntent.rows).toStrictEqual([]);
  });

  it("pauses updateQueue via RateLimitError on SandboxBusyError without emitting FAILED SSE", async () => {
    const PACKAGE_JSON = `{\n  "name": "widget",\n  "dependencies": {\n    "left-pad": "^1.0.0"\n  }\n}\n`;
    const lock = JSON.stringify({
      name: "widget",
      lockfileVersion: 3,
      requires: true,
      packages: {
        "": { name: "widget", dependencies: { "left-pad": "^1.0.0" } },
        "node_modules/left-pad": { version: "1.0.0" },
      },
    });
    const ctx = setup({
      files: { "package.json": PACKAGE_JSON, "package-lock.json": lock },
      registry: fakeRegistry({ "NPM:left-pad": [version("1.0.0", 300), version("1.3.0", 40)] }),
      sandbox: {
        health: async () => null,
        lock: async () => {
          throw new SandboxBusyError(25);
        },
      },
    });
    seedRows(
      ctx.prisma,
      {
        path: "package.json",
        packageManager: "NPM",
        lockfilePath: "package-lock.json",
        ecosystem: "NPM",
      },
      [
        {
          name: "left-pad",
          declared: "^1.0.0",
          currentVersion: "1.0.0",
          targetVersion: "1.3.0",
          level: "MINOR",
        },
      ],
    );
    await expect(
      processDepsUpdate(
        job({ projectId: "p1", groupKey: "all", trigger: "manual" }, 2, 3),
        ctx.deps,
      ),
    ).rejects.toMatchObject({
      name: "RateLimitError",
    });
    expect(ctx.queues.updateQueue.rateLimit).toHaveBeenCalledWith(25_000);
    expect(published(ctx.queues.redis)).toStrictEqual([]);
  });

  it("guards revokePullRequestMode against concurrent revocation so access_lost notifies once", async () => {
    const { deps, prisma, github, queues } = setup();
    github.state.permissions.set("dev", "read");
    vi.spyOn(prisma.dependencyProject, "updateMany").mockResolvedValueOnce({ count: 0 });
    await expect(processDepsUpdate(updateJob(), deps)).rejects.toThrow("notify-only");
    expect(prisma.dependencyPrOwner.rows).toHaveLength(1);
    expect(notifyJobs(queues)).toStrictEqual([]);
  });
});
