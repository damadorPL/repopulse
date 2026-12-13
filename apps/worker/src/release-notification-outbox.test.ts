import { afterEach, describe, expect, it, vi } from "vitest";

import { JOB_NAMES, notificationJobId } from "@repopulse/queue";
import type { NotificationJobData } from "@repopulse/queue";

import {
  flushReleaseNotificationOutbox,
  MAX_FLUSH_BATCHES,
  OUTBOX_BATCH_SIZE,
  startReleaseNotificationOutbox,
  storeReleaseNotificationIntents,
} from "./release-notification-outbox.js";

interface OutboxRow {
  id: string;
  repositoryId: string;
  payload: unknown;
  createdAt: Date;
}

const createOutboxPrisma = () => {
  const rows: OutboxRow[] = [];
  let seq = 0;

  const prisma = {
    releaseNotificationOutbox: {
      rows,
      createMany: vi.fn(
        async ({
          data,
          skipDuplicates,
        }: {
          data: { id: string; repositoryId: string; payload: unknown }[];
          skipDuplicates?: boolean;
        }) => {
          let count = 0;
          for (const item of data) {
            if (skipDuplicates && rows.some((r) => r.id === item.id)) {
              continue;
            }
            seq += 1;
            rows.push({
              id: item.id,
              repositoryId: item.repositoryId,
              payload: item.payload,
              createdAt: new Date(1_700_000_000_000 + seq),
            });
            count += 1;
          }
          return { count };
        },
      ),
      findMany: vi.fn(async ({ take }: { take?: number }) =>
        rows
          .toSorted(
            (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id),
          )
          .slice(0, take ?? rows.length)
          .map(({ id, payload }) => ({ id, payload })),
      ),
      deleteMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => {
        const ids = new Set(where.id.in);
        const before = rows.length;
        for (let i = rows.length - 1; i >= 0; i -= 1) {
          if (ids.has(rows[i]?.id ?? "")) {
            rows.splice(i, 1);
          }
        }
        return { count: before - rows.length };
      }),
    },
  };

  return prisma;
};

const sampleData: NotificationJobData = {
  ruleId: "rule-1",
  releaseId: "rel-1",
  userId: "user-1",
};

const setup = () => {
  const prisma = createOutboxPrisma();
  const queue = { addBulk: vi.fn(async (_jobs: unknown[]) => []) };
  return { db: prisma as never, prisma, queue };
};

describe("release notification outbox", () => {
  afterEach(() => vi.useRealTimers());

  it("retains durable intents on Redis failure and enqueues them on recovery", async () => {
    const { db, prisma, queue } = setup();
    await storeReleaseNotificationIntents(db, "repo-1", [sampleData]);
    expect(prisma.releaseNotificationOutbox.rows).toHaveLength(1);

    queue.addBulk.mockRejectedValueOnce(new Error("Redis unavailable"));
    await expect(flushReleaseNotificationOutbox(db, queue)).rejects.toThrow("Redis unavailable");
    expect(prisma.releaseNotificationOutbox.rows).toHaveLength(1);

    await expect(flushReleaseNotificationOutbox(db, queue)).resolves.toBe(1);
    expect(queue.addBulk).toHaveBeenLastCalledWith([
      {
        name: JOB_NAMES.notify,
        data: sampleData,
        opts: { jobId: notificationJobId(sampleData.ruleId, sampleData.releaseId) },
      },
    ]);
    expect(prisma.releaseNotificationOutbox.rows).toHaveLength(0);
  });

  it("skips empty intents and deduplicates duplicate intents", async () => {
    const { db, prisma } = setup();
    await storeReleaseNotificationIntents(db, "repo-1", []);
    expect(prisma.releaseNotificationOutbox.createMany).not.toHaveBeenCalled();

    await storeReleaseNotificationIntents(db, "repo-1", [sampleData, sampleData]);
    expect(prisma.releaseNotificationOutbox.rows).toHaveLength(1);
  });

  it("reuses the same deterministic jobId if deleteMany fails after enqueue", async () => {
    const { db, prisma, queue } = setup();
    await storeReleaseNotificationIntents(db, "repo-1", [sampleData]);

    prisma.releaseNotificationOutbox.deleteMany.mockRejectedValueOnce(
      new Error("Database unavailable"),
    );
    await expect(flushReleaseNotificationOutbox(db, queue)).rejects.toThrow("Database unavailable");
    await flushReleaseNotificationOutbox(db, queue);

    expect(queue.addBulk.mock.calls[0]).toStrictEqual(queue.addBulk.mock.calls[1]);
    expect(prisma.releaseNotificationOutbox.rows).toHaveLength(0);
  });

  it("runs a follow-up pass when new intents arrive mid-flush (dirty flag)", async () => {
    const { db, prisma, queue } = setup();
    const secondData: NotificationJobData = {
      ruleId: "rule-2",
      releaseId: "rel-2",
      userId: "user-2",
    };
    await storeReleaseNotificationIntents(db, "repo-1", [sampleData]);

    const { promise: pendingAddBulk, resolve: resolveAddBulk } = Promise.withResolvers<never[]>();
    queue.addBulk.mockImplementationOnce(async () => await pendingAddBulk);

    const first = flushReleaseNotificationOutbox(db, queue);
    await vi.waitFor(() => {
      expect(queue.addBulk).toHaveBeenCalledOnce();
    });

    // Insert a second intent while the first addBulk is still in flight, then call flush again.
    await storeReleaseNotificationIntents(db, "repo-1", [secondData]);
    const second = flushReleaseNotificationOutbox(db, queue);

    resolveAddBulk([]);
    const [count1, count2] = await Promise.all([first, second]);
    expect(count1).toBe(2);
    expect(count2).toBe(2);
    expect(queue.addBulk).toHaveBeenCalledTimes(2);
    expect(prisma.releaseNotificationOutbox.rows).toHaveLength(0);
  });

  it("drains multiple batches up to MAX_FLUSH_BATCHES", async () => {
    const { db, prisma, queue } = setup();
    const total = MAX_FLUSH_BATCHES * OUTBOX_BATCH_SIZE + 5;
    for (let i = 0; i < total; i += 1) {
      prisma.releaseNotificationOutbox.rows.push({
        id: `notify-r-${String(i).padStart(4, "0")}`,
        repositoryId: "repo-1",
        createdAt: new Date(1_700_000_000_000 + i),
        payload: { ruleId: `r-${i}`, releaseId: "rel-1", userId: "u-1" },
      });
    }

    const flushed = await flushReleaseNotificationOutbox(db, queue);
    expect(flushed).toBe(MAX_FLUSH_BATCHES * OUTBOX_BATCH_SIZE);
    expect(queue.addBulk).toHaveBeenCalledTimes(MAX_FLUSH_BATCHES);
    expect(prisma.releaseNotificationOutbox.rows).toHaveLength(5);

    await expect(flushReleaseNotificationOutbox(db, queue)).resolves.toBe(5);
    expect(prisma.releaseNotificationOutbox.rows).toHaveLength(0);
  });

  it("deletes corrupt rows without blocking valid notification payloads", async () => {
    const { db, prisma, queue } = setup();
    const secondValid: NotificationJobData = { ruleId: "r2", releaseId: "rel2", userId: "u2" };
    prisma.releaseNotificationOutbox.rows.push(
      { id: "bad-1", repositoryId: "repo-1", createdAt: new Date(1), payload: "not-an-object" },
      {
        id: "bad-2",
        repositoryId: "repo-1",
        createdAt: new Date(2),
        payload: { ruleId: "", releaseId: "rel1", userId: "u1" },
      },
      {
        id: "bad-3",
        repositoryId: "repo-1",
        createdAt: new Date(3),
        payload: { ruleId: "r1", releaseId: 123, userId: "u1" },
      },
      { id: "good-1", repositoryId: "repo-1", createdAt: new Date(4), payload: sampleData },
      { id: "good-2", repositoryId: "repo-1", createdAt: new Date(5), payload: secondValid },
    );

    await expect(flushReleaseNotificationOutbox(db, queue)).resolves.toBe(2);
    expect(queue.addBulk).toHaveBeenCalledWith([
      { name: JOB_NAMES.notify, data: sampleData, opts: { jobId: "good-1" } },
      { name: JOB_NAMES.notify, data: secondValid, opts: { jobId: "good-2" } },
    ]);
    expect(prisma.releaseNotificationOutbox.rows).toHaveLength(0);
  });

  it("recovers persisted work on the 5s interval and stops cleanly", async () => {
    vi.useFakeTimers();
    const { db, prisma, queue } = setup();
    await storeReleaseNotificationIntents(db, "repo-1", [sampleData]);
    queue.addBulk.mockRejectedValueOnce(new Error("Redis unavailable"));

    const stop = startReleaseNotificationOutbox(db, queue);
    await vi.advanceTimersByTimeAsync(0);
    expect(prisma.releaseNotificationOutbox.rows).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(5000);
    expect(prisma.releaseNotificationOutbox.rows).toHaveLength(0);

    await stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(queue.addBulk).toHaveBeenCalledTimes(2);
  });
});
