import { describe, expect, it, vi } from "vitest";

import { GitHubRateLimitError } from "@repopulse/github";
import type { CommitDetail, PathCommitSummary } from "@repopulse/github";

import { planPathFanOut, pollRepoPaths, tracksPaths } from "./repo-paths.js";

const REPO = { id: "repo1", owner: "acme", name: "widget", fullName: "acme/widget" };
const DAY = 24 * 60 * 60 * 1000;
const BASE = new Date("2026-10-01T00:00:00Z").getTime();
const NOW = new Date("2026-10-31T12:00:00Z");

/** Commit `n` (40-char SHA whose short SHA is `n` zero-padded), committed `n` days after BASE. */
const commit = (n: number): PathCommitSummary => {
  const sha = String(n).padStart(7, "0").padEnd(40, "a");
  return {
    sha,
    htmlUrl: `https://github.com/acme/widget/commit/${sha}`,
    message: `change ${n}\n\nbody ${n}`,
    committedDate: new Date(BASE + n * DAY),
    authorName: "Octo",
    authorLogin: "octocat",
  };
};
const short = (n: number) => commit(n).sha.slice(0, 7);

interface Sub {
  userId: string;
  trackMode: "RELEASES" | "TAGS_AND_COMMITS" | "NONE";
  trackPaths?: boolean;
  watchedPaths?: string[];
}
interface StoredRow {
  id: string;
  tagName: string;
  tagSha: string;
  changedPaths: string[];
  publishedAt: Date;
}

const fakePrisma = (options: {
  subscribers: Sub[];
  polledPaths?: string[];
  stored?: StoredRow[];
  existingStates?: { userId: string; releaseId: string }[];
}) => {
  const inserted: Record<string, unknown>[] = [];
  const states: { userId: string; releaseId: string; isRead: boolean }[] = [];
  const repoUpdates: Record<string, unknown>[] = [];
  const releaseUpdates: { id: string; data: Record<string, unknown> }[] = [];
  const outboxIntents: { id: string; repositoryId: string; payload: unknown }[] = [];
  const toStored = (row: StoredRow) => ({ ...row, isPrerelease: false, semverType: "OTHER" });
  const prisma = {
    repository: {
      findUnique: vi.fn(async () => ({ polledPaths: options.polledPaths ?? [] })),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        repoUpdates.push(data);
        return {};
      }),
    },
    release: {
      findMany: vi.fn(
        async ({ where }: { where: { source: string; tagName: { in: string[] } } }) => {
          expect(where.source).toBe("COMMIT");
          return (options.stored ?? [])
            .filter((r) => where.tagName.in.includes(r.tagName))
            .map(toStored);
        },
      ),
      createManyAndReturn: vi.fn(async ({ data }: { data: Record<string, unknown>[] }) => {
        inserted.push(...data);
        return data.map((row) => ({
          id: `id-${String(row.tagName)}`,
          tagName: row.tagName,
          tagSha: row.tagSha,
          changedPaths: row.changedPaths,
          isPrerelease: false,
          semverType: "OTHER",
          publishedAt: row.publishedAt,
        }));
      }),
      update: vi.fn(
        async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          releaseUpdates.push({ id: where.id, data });
          return { id: where.id };
        },
      ),
    },
    userSubscription: {
      findMany: vi.fn(async () =>
        options.subscribers.map((s) => ({
          userId: s.userId,
          includePrereleases: false,
          trackMode: s.trackMode,
          trackPaths: s.trackPaths ?? false,
          watchedPaths: s.watchedPaths ?? [],
          tags: [],
          user: {
            notificationRules: [
              {
                id: `rule-${s.userId}`,
                tagId: null,
                channel: "DISCORD_WEBHOOK",
                onlyMajorReleases: false,
                events: ["RELEASES"],
              },
            ],
          },
        })),
      ),
    },
    userReleaseState: {
      findMany: vi.fn(
        async ({ where }: { where: { userId: { in: string[] }; releaseId: { in: string[] } } }) =>
          (options.existingStates ?? []).filter(
            (s) => where.userId.in.includes(s.userId) && where.releaseId.in.includes(s.releaseId),
          ),
      ),
      createMany: vi.fn(async ({ data }: { data: typeof states }) => {
        states.push(...data);
        return { count: data.length };
      }),
    },
    releaseNotificationOutbox: {
      createMany: vi.fn(async ({ data }: { data: typeof outboxIntents }) => {
        outboxIntents.push(...data);
        return { count: data.length };
      }),
    },
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
  };
  return { prisma, inserted, states, repoUpdates, releaseUpdates, outboxIntents };
};

const TOKENS = [
  { userId: "u1", token: "t1" },
  { userId: null, token: undefined },
];

const commitsByPath = (map: Record<string, PathCommitSummary[]>) =>
  vi.fn(async ({ path }: { path: string }) => map[path] ?? []);

const detailStub = (filesBySha: Record<string, string[]> = {}) =>
  vi.fn(async ({ ref }: { ref: string }): Promise<CommitDetail> => ({
    sha: ref,
    stats: { additions: 3, deletions: 1, total: 4 },
    files: (filesBySha[ref] ?? []).map((filename) => ({
      filename,
      status: "modified",
      additions: 3,
      deletions: 1,
    })),
  }));

const byUser = (states: { userId: string; releaseId: string; isRead: boolean }[], userId: string) =>
  states.filter((s) => s.userId === userId);

describe(pollRepoPaths, () => {
  it("imports newly watched paths quietly: one row per commit, only each user's own commits, no notification rules", async () => {
    const db = fakePrisma({
      subscribers: [
        { userId: "db-fan", trackMode: "NONE", trackPaths: true, watchedPaths: ["packages/db"] },
        // Releases + tags and "Files / folders" at once.
        {
          userId: "docs-fan",
          trackMode: "TAGS_AND_COMMITS",
          trackPaths: true,
          watchedPaths: ["docs/", "packages/db"],
        },
        { userId: "cli-fan", trackMode: "NONE", trackPaths: true, watchedPaths: ["packages/cli"] },
        // Paths kept from earlier, but "Files / folders" is off.
        { userId: "releaser", trackMode: "RELEASES", watchedPaths: ["docs"] },
      ],
    });
    // Commit 3 touches both packages/db and docs.
    const fetchCommits = commitsByPath({
      "packages/db": [commit(3), commit(2)],
      docs: [commit(4), commit(3)],
      "packages/cli": [],
    });
    const fetchDetail = detailStub({
      [commit(3).sha]: ["packages/db/schema.prisma", "docs/db.md"],
      [commit(2).sha]: ["packages/db/x.ts"],
    });

    const result = await pollRepoPaths(
      { prisma: db.prisma as never, fetchCommits, fetchDetail, now: () => NOW },
      REPO,
      TOKENS,
    );

    // Paths deduplicated across subscribers, in first-seen order; each commit's detail read once.
    expect(fetchCommits.mock.calls.map(([p]) => p.path)).toStrictEqual([
      "packages/db",
      "docs",
      "packages/cli",
    ]);
    expect(fetchCommits).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "acme", name: "widget", accessToken: "t1" }),
    );
    expect(fetchDetail.mock.calls.map(([p]) => p.ref).toSorted()).toStrictEqual(
      [commit(2).sha, commit(3).sha, commit(4).sha].toSorted(),
    );
    if (!result) {
      throw new Error("expected result");
    }
    expect(db.inserted.find((r) => r.tagName === short(3))).toMatchObject({
      source: "COMMIT",
      repositoryId: "repo1",
      tagSha: commit(3).sha,
      title: "change 3",
      changedPaths: ["packages/db/schema.prisma", "docs/db.md", "docs", "packages/db"],
    });

    // Live updates, but existing history never triggers webhook or email rules.
    expect({
      insertedCount: db.inserted.length,
      counts: result.counts,
      polledAt: result.polledAt,
      polledPaths: result.polledPaths,
      notifications: result.plan.notifications,
      deliveries: result.plan.deliveries.map((d) => d.userId).toSorted(),
      repoUpdates: db.repoUpdates,
      allUnread: db.states.every((s) => !s.isRead),
      statesByUser: {
        dbFan: byUser(db.states, "db-fan")
          .map((s) => s.releaseId)
          .toSorted(),
        docsFan: byUser(db.states, "docs-fan")
          .map((s) => s.releaseId)
          .toSorted(),
        cliFan: byUser(db.states, "cli-fan"),
        releaser: byUser(db.states, "releaser"),
      },
    }).toStrictEqual({
      insertedCount: 3,
      counts: { paths: 3, received: 3, stored: 3, fresh: 0, imported: 3 },
      polledAt: NOW,
      polledPaths: ["packages/db", "docs", "packages/cli"],
      notifications: [],
      deliveries: ["db-fan", "docs-fan"],
      repoUpdates: [],
      allUnread: true,
      statesByUser: {
        dbFan: [`id-${short(2)}`, `id-${short(3)}`],
        docsFan: [`id-${short(2)}`, `id-${short(3)}`, `id-${short(4)}`],
        cliFan: [],
        releaser: [],
      },
    });
  });

  it("marks only the 10 newest imported commits unread and the rest read", async () => {
    const db = fakePrisma({
      subscribers: [{ userId: "u", trackMode: "NONE", trackPaths: true, watchedPaths: ["src"] }],
    });
    const commits = Array.from({ length: 12 }, (_, i) => commit(12 - i));
    await pollRepoPaths(
      {
        prisma: db.prisma as never,
        fetchCommits: commitsByPath({ src: commits }),
        fetchDetail: detailStub(),
      },
      REPO,
      TOKENS,
    );
    expect(db.states.filter((s) => !s.isRead)).toHaveLength(10);
    expect(db.states.filter((s) => s.isRead).map((s) => s.releaseId)).toStrictEqual([
      `id-${short(2)}`,
      `id-${short(1)}`,
    ]);
  });

  it("fans genuinely new commits of an already polled path out to its watchers, with notification rules", async () => {
    const db = fakePrisma({
      polledPaths: ["packages/db", "docs"],
      subscribers: [
        { userId: "db-fan", trackMode: "NONE", trackPaths: true, watchedPaths: ["packages/db"] },
        { userId: "docs-fan", trackMode: "NONE", trackPaths: true, watchedPaths: ["docs"] },
        { userId: "tagger", trackMode: "TAGS_AND_COMMITS" },
      ],
      stored: [
        {
          id: "old2",
          tagName: short(2),
          tagSha: commit(2).sha,
          changedPaths: ["packages/db/x.ts", "packages/db"],
          publishedAt: commit(2).committedDate,
        },
      ],
    });
    // Commit 1 is older than the stored commit 2 but new on the branch (e.g. a merged branch): still new.
    const fetchCommits = commitsByPath({
      "packages/db": [commit(5), commit(2), commit(1)],
      docs: [],
    });
    const fetchDetail = detailStub();

    const result = await pollRepoPaths(
      { prisma: db.prisma as never, fetchCommits, fetchDetail },
      REPO,
      TOKENS,
    );
    if (!result) {
      throw new Error("expected result");
    }

    expect(fetchDetail.mock.calls.map(([p]) => p.ref)).toStrictEqual([
      commit(5).sha,
      commit(1).sha,
    ]);
    expect(result.counts).toMatchObject({ received: 3, stored: 2, fresh: 2, imported: 0 });
    expect(db.states).toStrictEqual([
      { userId: "db-fan", releaseId: `id-${short(5)}`, isRead: false },
      { userId: "db-fan", releaseId: `id-${short(1)}`, isRead: false },
    ]);
    expect(result.plan.notifications).toStrictEqual([
      { ruleId: "rule-db-fan", releaseId: `id-${short(5)}`, userId: "db-fan" },
      { ruleId: "rule-db-fan", releaseId: `id-${short(1)}`, userId: "db-fan" },
    ]);
    expect(db.outboxIntents).toStrictEqual([
      {
        id: `notify-rule-db-fan-id-${short(5)}`,
        repositoryId: "repo1",
        payload: { ruleId: "rule-db-fan", releaseId: `id-${short(5)}`, userId: "db-fan" },
      },
      {
        id: `notify-rule-db-fan-id-${short(1)}`,
        repositoryId: "repo1",
        payload: { ruleId: "rule-db-fan", releaseId: `id-${short(1)}`, userId: "db-fan" },
      },
    ]);
    expect(db.releaseUpdates).toStrictEqual([]);
  });

  it("mixes both for a user who adds a path: new commits notify, the new path's history is imported quietly", async () => {
    const db = fakePrisma({
      polledPaths: ["packages/db"],
      subscribers: [
        {
          userId: "u",
          trackMode: "NONE",
          trackPaths: true,
          watchedPaths: ["packages/db", "README.md"],
        },
      ],
      stored: [
        {
          id: "old2",
          tagName: short(2),
          tagSha: commit(2).sha,
          changedPaths: [],
          publishedAt: commit(2).committedDate,
        },
      ],
      // The user was already seeded with the stored commit 2 when they added the path.
      existingStates: [{ userId: "u", releaseId: "old2" }],
    });
    const fetchCommits = commitsByPath({
      "packages/db": [commit(6)],
      "README.md": [commit(4), commit(2)],
    });

    const result = await pollRepoPaths(
      { prisma: db.prisma as never, fetchCommits, fetchDetail: detailStub() },
      REPO,
      TOKENS,
    );
    if (!result) {
      throw new Error("expected result");
    }

    expect(result.counts).toMatchObject({ fresh: 1, imported: 2 });
    expect(db.states).toStrictEqual(
      expect.arrayContaining([
        { userId: "u", releaseId: `id-${short(6)}`, isRead: false },
        { userId: "u", releaseId: `id-${short(4)}`, isRead: false },
      ]),
    );
    expect(db.states).toHaveLength(2);
    expect({
      notifications: result.plan.notifications.map((n) => n.releaseId),
      deliveries: result.plan.deliveries,
      polledPaths: result.polledPaths,
    }).toStrictEqual({
      notifications: [`id-${short(6)}`],
      deliveries: [
        {
          userId: "u",
          releases: [
            expect.objectContaining({ id: `id-${short(6)}` }),
            expect.objectContaining({ id: `id-${short(4)}` }),
          ],
        },
      ],
      polledPaths: ["packages/db", "README.md"],
    });
    // The stored commit now also lists the path it was found through.
    expect({ releaseUpdates: db.releaseUpdates, repoUpdates: db.repoUpdates }).toStrictEqual({
      releaseUpdates: [{ id: "old2", data: { changedPaths: ["README.md"] } }],
      repoUpdates: [],
    });
  });

  it("stores a commit without files when its detail request fails", async () => {
    const db = fakePrisma({
      subscribers: [{ userId: "u", trackMode: "NONE", trackPaths: true, watchedPaths: ["docs"] }],
    });
    const fetchDetail = vi.fn(async () => {
      throw new Error("502 Bad Gateway");
    });
    await pollRepoPaths(
      {
        prisma: db.prisma as never,
        fetchCommits: commitsByPath({ docs: [commit(1)] }),
        fetchDetail,
      },
      REPO,
      TOKENS,
    );
    expect(db.inserted[0]).toMatchObject({ changedPaths: ["docs"] });
    expect(String(db.inserted.at(0)?.bodyMarkdown)).toContain("### Watched paths");
  });

  it("is best effort: a rate limit (list or detail) skips the step instead of throwing", async () => {
    const limited = vi.fn(async () => {
      throw new GitHubRateLimitError(null);
    });
    const subscribers: Sub[] = [
      { userId: "u", trackMode: "NONE", trackPaths: true, watchedPaths: ["docs"] },
    ];

    const listDb = fakePrisma({ subscribers });
    await expect(
      pollRepoPaths({ prisma: listDb.prisma as never, fetchCommits: limited }, REPO, TOKENS),
    ).resolves.toBeNull();
    expect(listDb.repoUpdates).toStrictEqual([]);

    const detailDb = fakePrisma({ subscribers });
    await expect(
      pollRepoPaths(
        {
          prisma: detailDb.prisma as never,
          fetchCommits: commitsByPath({ docs: [commit(1)] }),
          fetchDetail: limited,
        },
        REPO,
        TOKENS,
      ),
    ).resolves.toBeNull();
    expect(detailDb.inserted).toStrictEqual([]);
    expect(detailDb.repoUpdates).toStrictEqual([]);
  });

  it("falls back past a rejected (401) token and keeps using the one that worked", async () => {
    const db = fakePrisma({
      subscribers: [{ userId: "u", trackMode: "NONE", trackPaths: true, watchedPaths: ["a", "b"] }],
    });
    const fetchCommits = vi.fn(async ({ accessToken }: { accessToken?: string | null }) => {
      if (accessToken === "t1") {
        throw Object.assign(new Error("Bad credentials"), { status: 401 });
      }
      return [];
    });
    await pollRepoPaths({ prisma: db.prisma as never, fetchCommits }, REPO, [
      { userId: "u1", token: "t1" },
      { userId: "u2", token: "t2" },
      { userId: null, token: undefined },
    ]);
    expect(fetchCommits.mock.calls.map(([p]) => p.accessToken)).toStrictEqual(["t1", "t2", "t2"]);
  });

  it("does nothing without a subscriber watching valid paths", async () => {
    const db = fakePrisma({
      subscribers: [
        { userId: "u", trackMode: "NONE", trackPaths: true, watchedPaths: [] },
        { userId: "r", trackMode: "RELEASES", watchedPaths: ["docs"] },
      ],
    });
    const fetchCommits = vi.fn();
    await expect(
      pollRepoPaths({ prisma: db.prisma as never, fetchCommits }, REPO, TOKENS),
    ).resolves.toBeNull();
    expect(fetchCommits).not.toHaveBeenCalled();

    const invalidOnly = fakePrisma({
      subscribers: [
        { userId: "u", trackMode: "NONE", trackPaths: true, watchedPaths: ["/", "../bad", "   "] },
      ],
    });
    await expect(
      pollRepoPaths({ prisma: invalidOnly.prisma as never, fetchCommits }, REPO, TOKENS),
    ).resolves.toBeNull();
    expect(fetchCommits).not.toHaveBeenCalled();
  });

  it("does nothing when the repository is missing", async () => {
    const fetchCommits = vi.fn();
    const missingRepo = fakePrisma({
      subscribers: [{ userId: "u", trackMode: "NONE", trackPaths: true, watchedPaths: ["docs"] }],
    });
    missingRepo.prisma.repository.findUnique.mockResolvedValueOnce(null as never);
    await expect(
      pollRepoPaths({ prisma: missingRepo.prisma as never, fetchCommits }, REPO, TOKENS),
    ).resolves.toBeNull();
    expect(fetchCommits).not.toHaveBeenCalled();
  });

  it("skips a commit whose short SHA collides with an already stored different commit", async () => {
    const c1 = commit(1);
    const collidingSha = c1.sha.slice(0, 7) + "b".repeat(33);
    const db = fakePrisma({
      polledPaths: ["docs"],
      subscribers: [
        { userId: "u", trackMode: "NONE", trackPaths: true, watchedPaths: ["docs", "./docs/"] },
      ],
      stored: [
        {
          id: "existing-c1",
          tagName: short(1),
          tagSha: collidingSha,
          changedPaths: ["docs"],
          publishedAt: c1.committedDate,
        },
      ],
    });
    const fetchCommits = commitsByPath({ docs: [c1] });
    const fetchDetail = detailStub();

    const result = await pollRepoPaths(
      { prisma: db.prisma as never, fetchCommits, fetchDetail },
      REPO,
      TOKENS,
    );
    if (!result) {
      throw new Error("expected result");
    }

    expect(fetchDetail).not.toHaveBeenCalled();
    expect(db.inserted).toStrictEqual([]);
    expect(result.counts).toStrictEqual({
      paths: 1,
      received: 1,
      stored: 0,
      fresh: 0,
      imported: 0,
    });
  });

  it("returns null when token fallback fails with a non-401 error or no candidates exist", async () => {
    const db = fakePrisma({
      subscribers: [{ userId: "u", trackMode: "NONE", trackPaths: true, watchedPaths: ["docs"] }],
    });
    const fetchCommits500 = vi.fn(async () => {
      throw Object.assign(new Error("Server error"), { status: 500 });
    });
    await expect(
      pollRepoPaths({ prisma: db.prisma as never, fetchCommits: fetchCommits500 }, REPO, TOKENS),
    ).resolves.toBeNull();
    expect(fetchCommits500).toHaveBeenCalledOnce();

    await expect(
      pollRepoPaths(
        { prisma: db.prisma as never, fetchCommits: commitsByPath({ docs: [] }) },
        REPO,
        [],
      ),
    ).resolves.toBeNull();
  });

  it("caches and sends path ETags for already-polled paths and skips ETags for newly added paths", async () => {
    const db = fakePrisma({
      polledPaths: ["docs"],
      subscribers: [
        { userId: "u1", trackMode: "NONE", trackPaths: true, watchedPaths: ["docs", "src"] },
      ],
    });
    const etagStore = new Map<string, string>();
    const redis = {
      get: vi.fn(async (key: string) => etagStore.get(key) ?? null),
      set: vi.fn(async (key: string, val: string) => {
        etagStore.set(key, val);
        return "OK" as const;
      }),
    };
    const seenCalls: { path: string; etag?: string | null }[] = [];
    const fetchCommits = vi.fn(
      async (p: { path: string; etag?: string | null; onEtag?: (etag: string | null) => void }) => {
        seenCalls.push(p.etag === undefined ? { path: p.path } : { path: p.path, etag: p.etag });
        p.onEtag?.(`etag-${p.path}`);
        return [];
      },
    );

    // First run: docs is already polled (no cached ETag yet), src is newlyAdded (no ETag read).
    await pollRepoPaths({ prisma: db.prisma as never, redis, fetchCommits }, REPO, TOKENS);
    expect(redis.get).toHaveBeenCalledOnce();
    expect([
      seenCalls.find((c) => c.path === "docs")?.etag,
      seenCalls.find((c) => c.path === "src")?.etag,
    ]).toStrictEqual([undefined, undefined]);
    expect(redis.set).toHaveBeenCalledTimes(2);

    // Second run: both docs and src are in polledPaths -> both pass cached ETags.
    seenCalls.length = 0;
    const db2 = fakePrisma({
      polledPaths: ["docs", "src"],
      subscribers: [
        { userId: "u1", trackMode: "NONE", trackPaths: true, watchedPaths: ["docs", "src"] },
      ],
    });
    await pollRepoPaths({ prisma: db2.prisma as never, redis, fetchCommits }, REPO, TOKENS);
    expect([
      seenCalls.find((c) => c.path === "docs")?.etag,
      seenCalls.find((c) => c.path === "src")?.etag,
    ]).toStrictEqual(["etag-docs", "etag-src"]);
  });

  it("batches changedPaths Release updates with atomic SQL array merge when $executeRaw is available", async () => {
    const db = fakePrisma({
      polledPaths: ["packages/db"],
      subscribers: [
        {
          userId: "u",
          trackMode: "NONE",
          trackPaths: true,
          watchedPaths: ["packages/db", "README.md"],
        },
      ],
      stored: [
        {
          id: "old2",
          tagName: short(2),
          tagSha: commit(2).sha,
          changedPaths: [],
          publishedAt: commit(2).committedDate,
        },
        {
          id: "old3",
          tagName: short(3),
          tagSha: commit(3).sha,
          changedPaths: ["existing"],
          publishedAt: commit(3).committedDate,
        },
      ],
    });
    const executeRaw = vi.fn(async (_strings: TemplateStringsArray, ..._values: unknown[]) => 2);
    (db.prisma as Record<string, unknown>).$executeRaw = executeRaw;

    const fetchCommits = commitsByPath({ "packages/db": [], "README.md": [commit(3), commit(2)] });
    await pollRepoPaths(
      { prisma: db.prisma as never, fetchCommits, fetchDetail: detailStub() },
      REPO,
      TOKENS,
    );

    expect(executeRaw).toHaveBeenCalledOnce();
    expect(db.releaseUpdates).toStrictEqual([]);
    const firstCall = executeRaw.mock.calls.at(0);
    if (!firstCall) {
      throw new Error("expected $executeRaw call");
    }
    const [strings, jsonArg] = firstCall;
    const sql = strings.join("?");
    expect(sql).toContain('UPDATE "Release" AS r');
    expect(sql).toContain(
      'ARRAY(SELECT DISTINCT p FROM unnest(r."changedPaths" || v.paths) AS p ORDER BY p)',
    );
    expect(sql).toContain("jsonb_to_recordset");
    expect(JSON.parse(String(jsonArg))).toStrictEqual(
      expect.arrayContaining([
        { id: "old2", paths: ["README.md"] },
        { id: "old3", paths: ["README.md"] },
      ]),
    );
  });

  it("does not save path ETags if the database transaction fails", async () => {
    const db = fakePrisma({
      polledPaths: ["docs"],
      subscribers: [{ userId: "u1", trackMode: "NONE", trackPaths: true, watchedPaths: ["docs"] }],
    });
    db.prisma.$transaction.mockRejectedValueOnce(new Error("db failed"));
    const redis = {
      get: vi.fn(async () => null),
      set: vi.fn(async () => "OK" as const),
    };
    const fetchCommits = vi.fn(async (p: { onEtag?: (etag: string | null) => void }) => {
      p.onEtag?.("etag-new");
      return [commit(1)];
    });

    await expect(
      pollRepoPaths(
        { prisma: db.prisma as never, redis, fetchCommits, fetchDetail: detailStub() },
        REPO,
        TOKENS,
      ),
    ).resolves.toBeNull();
    expect(redis.set).not.toHaveBeenCalled();
  });

  it("re-queries skipped COMMIT rows when createManyAndReturn skips concurrent duplicates", async () => {
    const c1 = commit(1);
    const db = fakePrisma({
      polledPaths: ["docs"],
      subscribers: [
        { userId: "u1", trackMode: "NONE", trackPaths: true, watchedPaths: ["docs", "newdir"] },
      ],
    });
    // Simulate a concurrent poll having inserted c1 before our createManyAndReturn ran.
    db.prisma.release.createManyAndReturn.mockResolvedValueOnce([]);
    db.prisma.release.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([
      {
        id: "raced-c1",
        tagName: short(1),
        tagSha: c1.sha,
        changedPaths: ["docs"],
        isPrerelease: false,
        semverType: "OTHER",
        publishedAt: c1.committedDate,
      },
    ]);

    const result = await pollRepoPaths(
      {
        prisma: db.prisma as never,
        fetchCommits: commitsByPath({ docs: [], newdir: [c1] }),
        fetchDetail: detailStub(),
      },
      REPO,
      TOKENS,
    );

    expect(result?.counts).toMatchObject({ received: 1, stored: 0, imported: 1 });
    expect(db.prisma.release.findMany).toHaveBeenLastCalledWith({
      where: {
        repositoryId: "repo1",
        source: "COMMIT",
        tagName: { in: [short(1)] },
      },
      select: expect.objectContaining({ tagSha: true, changedPaths: true }),
    });
    expect(db.releaseUpdates).toStrictEqual([
      { id: "raced-c1", data: { changedPaths: ["docs", "newdir"] } },
    ]);
  });
});

describe(planPathFanOut, () => {
  it("classifies overlapping paths: newly created commit on both existing + new path is fresh; already stored commit on both is imported", () => {
    const storedCommit = (id: string, day: number) => ({
      id,
      tagName: id,
      tagSha: `${id}sha`,
      changedPaths: ["old", "new"],
      isPrerelease: false,
      semverType: "OTHER" as const,
      publishedAt: new Date(BASE + day * DAY),
    });

    const cFresh = storedCommit("c-fresh", 5);
    const cImported = storedCommit("c-imported", 4);
    const cUnwatched = storedCommit("c-other", 6);

    const out = planPathFanOut({
      subscribers: [
        {
          userId: "u1",
          includePrereleases: false,
          trackMode: "NONE",
          trackPaths: true,
          watchedPaths: ["old", "new"],
          tagIds: [],
          rules: [
            {
              id: "r1",
              tagId: null,
              channel: "DISCORD_WEBHOOK",
              onlyMajorReleases: false,
              events: ["RELEASES"],
            },
          ],
        },
      ],
      commits: [
        { stored: cFresh, matchedBy: new Set(["old", "new"]) },
        { stored: cImported, matchedBy: new Set(["old", "new"]) },
        { stored: cUnwatched, matchedBy: new Set(["unwatched"]) },
      ],
      createdIds: new Set(["c-fresh"]),
      newlyAdded: new Set(["new"]),
    });

    expect([...out.freshIds]).toStrictEqual(["c-fresh"]);
    expect([...out.importedIds]).toStrictEqual(["c-imported"]);
    expect(out.plan.notifications).toStrictEqual([
      { ruleId: "r1", releaseId: "c-fresh", userId: "u1" },
    ]);
    expect(out.plan.states).toStrictEqual([
      { userId: "u1", releaseId: "c-fresh" },
      { userId: "u1", releaseId: "c-imported" },
    ]);
    expect(out.readStates).toStrictEqual([]);
  });
});

describe(tracksPaths, () => {
  const base = { userId: "u", includePrereleases: false, tagIds: [], rules: [] };

  it("needs trackPaths and at least one path, whatever the release mode", () => {
    expect(
      tracksPaths({ ...base, trackMode: "NONE", trackPaths: true, watchedPaths: ["a"] }),
    ).toBeTruthy();
    expect(
      tracksPaths({ ...base, trackMode: "RELEASES", trackPaths: true, watchedPaths: ["a"] }),
    ).toBeTruthy();
    expect(
      tracksPaths({ ...base, trackMode: "NONE", trackPaths: true, watchedPaths: [] }),
    ).toBeFalsy();
    expect(
      tracksPaths({
        ...base,
        trackMode: "TAGS_AND_COMMITS",
        trackPaths: false,
        watchedPaths: ["a"],
      }),
    ).toBeFalsy();
  });
});
