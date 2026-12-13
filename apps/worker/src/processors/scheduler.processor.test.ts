import { describe, expect, it, vi } from "vitest";

import {
  BACKFILL_SWEEP_BATCH,
  backfillSweepWhere,
  ENQUEUE_BATCH_SIZE,
  processSchedulerTick,
  STALE_BACKFILL_MS,
} from "./scheduler.processor.js";

const fakePrisma = (due: string[], pendingBackfills: { id: string; backfillStatus: string }[]) => ({
  repository: {
    findMany: vi.fn(
      async (args: {
        where: unknown;
        take?: number;
        skip?: number;
        cursor?: { id: string };
        orderBy?: unknown;
      }) => {
        if (args.where !== undefined && JSON.stringify(args.where).includes("backfillStatus")) {
          return pendingBackfills;
        }
        let items = due.map((id) => ({ id }));
        if (args.cursor) {
          const cursorId = args.cursor.id;
          const idx = items.findIndex((item) => item.id === cursorId);
          items = idx === -1 ? [] : items.slice(idx + (args.skip ?? 0));
        } else if (args.skip !== undefined && args.skip > 0) {
          items = items.slice(args.skip);
        }
        if (args.take !== undefined) {
          items = items.slice(0, args.take);
        }
        return items;
      },
    ),
    updateMany: vi.fn(async () => ({ count: 0 })),
  },
});

describe("processSchedulerTick backfill sweep", () => {
  it("queues never-backfilled repositories and re-asserts in-flight ones", async () => {
    const prisma = fakePrisma(
      ["p1"],
      [
        { id: "a", backfillStatus: "NONE" },
        { id: "b", backfillStatus: "RUNNING" },
      ],
    );
    const repoPollQueue = { addBulk: vi.fn(async (_jobs: unknown[]) => []) };
    const releaseBackfillQueue = { addBulk: vi.fn(async () => []) };

    const result = await processSchedulerTick({
      prisma: prisma as never,
      repoPollQueue,
      releaseBackfillQueue,
    });

    expect(result).toStrictEqual({ due: 1, backfills: 1 });
    expect(repoPollQueue.addBulk).toHaveBeenCalledWith([
      {
        name: "poll-repository",
        data: { repositoryId: "p1", trigger: "schedule" },
        opts: { deduplication: { id: "poll-p1" }, priority: 10 },
      },
    ]);
    expect(releaseBackfillQueue.addBulk).toHaveBeenCalledWith([
      {
        name: "backfill-releases",
        data: { repositoryId: "a", trigger: "sweep" },
        opts: { deduplication: { id: "backfill-a" }, priority: 10 },
      },
      {
        name: "backfill-releases",
        data: { repositoryId: "b", trigger: "sweep" },
        opts: { deduplication: { id: "backfill-b" }, priority: 10 },
      },
    ]);
    // Only NONE rows move to QUEUED.
    expect(prisma.repository.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["a"] }, backfillStatus: "NONE" },
      data: { backfillStatus: "QUEUED" },
    });
    expect(prisma.repository.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: BACKFILL_SWEEP_BATCH }),
    );
  });

  it("re-asserts QUEUED and RUNNING backfills without calling updateMany when no NONE rows exist", async () => {
    const prisma = fakePrisma(
      [],
      [
        { id: "q1", backfillStatus: "QUEUED" },
        { id: "r1", backfillStatus: "RUNNING" },
      ],
    );
    const repoPollQueue = { addBulk: vi.fn(async (_jobs: unknown[]) => []) };
    const releaseBackfillQueue = { addBulk: vi.fn(async () => []) };

    const result = await processSchedulerTick({
      prisma: prisma as never,
      repoPollQueue,
      releaseBackfillQueue,
    });

    expect(result).toStrictEqual({ due: 0, backfills: 0 });
    expect(repoPollQueue.addBulk).not.toHaveBeenCalled();
    expect(releaseBackfillQueue.addBulk).toHaveBeenCalledOnce();
    expect(prisma.repository.updateMany).not.toHaveBeenCalled();
  });

  it("enqueues > 500 due repositories via keyset cursor pagination in batches of 500", async () => {
    const dueIds = Array.from({ length: 505 }, (_, i) => `repo-${i + 1}`);
    const prisma = fakePrisma(dueIds, []);
    const repoPollQueue = { addBulk: vi.fn(async (_jobs: unknown[]) => []) };
    const releaseBackfillQueue = { addBulk: vi.fn(async () => []) };

    const result = await processSchedulerTick({
      prisma: prisma as never,
      repoPollQueue,
      releaseBackfillQueue,
    });

    expect(result).toStrictEqual({ due: 505, backfills: 0 });
    expect(repoPollQueue.addBulk.mock.calls.map(([jobs]) => jobs.length)).toStrictEqual([
      ENQUEUE_BATCH_SIZE,
      5,
    ]);
    expect(prisma.repository.findMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        take: ENQUEUE_BATCH_SIZE,
        orderBy: [{ id: "asc" }],
      }),
    );
    expect(prisma.repository.findMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        take: ENQUEUE_BATCH_SIZE,
        cursor: { id: "repo-500" },
        skip: 1,
        orderBy: [{ id: "asc" }],
      }),
    );
    expect(releaseBackfillQueue.addBulk).not.toHaveBeenCalled();
  });

  it("stops cleanly when due repositories are an exact multiple of ENQUEUE_BATCH_SIZE", async () => {
    const dueIds = Array.from({ length: ENQUEUE_BATCH_SIZE }, (_, i) => `repo-${i + 1}`);
    const prisma = fakePrisma(dueIds, []);
    const repoPollQueue = { addBulk: vi.fn(async (_jobs: unknown[]) => []) };
    const releaseBackfillQueue = { addBulk: vi.fn(async () => []) };

    const result = await processSchedulerTick({
      prisma: prisma as never,
      repoPollQueue,
      releaseBackfillQueue,
    });

    expect(result).toStrictEqual({ due: ENQUEUE_BATCH_SIZE, backfills: 0 });
    expect(repoPollQueue.addBulk).toHaveBeenCalledOnce();
    expect(prisma.repository.findMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ cursor: { id: `repo-${ENQUEUE_BATCH_SIZE}` }, skip: 1 }),
    );
  });

  it("does not fail the poll tick when the backfill sweep fails", async () => {
    const prisma = fakePrisma(["p1"], [{ id: "a", backfillStatus: "NONE" }]);
    const releaseBackfillQueue = {
      addBulk: vi.fn(async () => {
        throw new Error("redis down");
      }),
    };
    const repoPollQueue = { addBulk: vi.fn(async (_jobs: unknown[]) => []) };

    await expect(
      processSchedulerTick({ prisma: prisma as never, repoPollQueue, releaseBackfillQueue }),
    ).resolves.toStrictEqual({
      due: 1,
      backfills: 0,
    });
    expect(repoPollQueue.addBulk).toHaveBeenCalledOnce();
  });

  it("only sweeps subscribed repositories whose history is not imported yet or RUNNING past STALE_BACKFILL_MS", () => {
    const now = new Date("2026-10-31T12:00:00Z");
    expect(backfillSweepWhere(now)).toStrictEqual({
      subscriptions: { some: {} },
      OR: [
        { backfillStatus: { in: ["NONE", "QUEUED"] } },
        {
          backfillStatus: "RUNNING",
          updatedAt: { lt: new Date(now.getTime() - STALE_BACKFILL_MS) },
        },
      ],
    });
  });
});
