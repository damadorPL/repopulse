import { describe, expect, it, vi } from "vitest";

import {
  BRANCH_WRITE_INTENT_RETENTION_DAYS,
  INVITE_RETENTION_DAYS,
  MAINTENANCE_BATCH_SIZE,
  MAINTENANCE_MAX_BATCHES,
  NOTIFICATION_DELIVERY_SENT_RETENTION_DAYS,
  NOTIFICATION_DELIVERY_STALE_DAYS,
  processMaintenanceTick,
  READ_STATE_RETENTION_DAYS,
} from "./maintenance.processor.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-10-31T03:17:00Z");

describe(processMaintenanceTick, () => {
  it("runs bounded ctid batch deletes for all 6 tables with exact cutoffs and excludes COMMIT rows", async () => {
    const queries: { sql: string; values: unknown[] }[] = [];
    const executeRaw = vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      queries.push({ sql: strings.join("?"), values });
      return 12;
    });

    const result = await processMaintenanceTick({
      prisma: { $executeRaw: executeRaw as never },
      now: () => NOW,
    });

    expect(result).toStrictEqual({
      sessions: 12,
      verifications: 12,
      invites: 12,
      branchWriteIntents: 12,
      releaseStates: 12,
      notificationDeliveries: 12,
    });
    expect(queries).toHaveLength(6);

    const missingSqlClauses = (sql: string | undefined, expected: string[]) =>
      expected.filter((part) => !(sql ?? "").includes(part));

    expect(
      [
        ['DELETE FROM "Session"', 'WHERE "expiresAt" < ?'],
        ['DELETE FROM "Verification"', 'WHERE "expiresAt" < ?'],
        ['DELETE FROM "Invite"', '"usedAt" IS NULL AND "expiresAt" < ?'],
        ['DELETE FROM "DependencyBranchWriteIntent"', '"createdAt" < ?'],
        [
          'DELETE FROM "UserReleaseState"',
          'JOIN "Release" r ON r."id" = urs."releaseId"',
          'urs."isRead" = true',
          'urs."readAt" < ?',
          `r."source" <> 'COMMIT'::"ReleaseSource"`,
        ],
        [
          'DELETE FROM "NotificationDelivery"',
          '"status" = \'SENT\'::"NotificationDeliveryStatus" AND "sentAt" < ?',
          '"status" = \'SENDING\'::"NotificationDeliveryStatus" AND "claimedAt" < ?',
        ],
      ].map((expected, index) => missingSqlClauses(queries.at(index)?.sql, expected)),
    ).toStrictEqual([[], [], [], [], [], []]);
    expect(queries.map((q) => q.values)).toStrictEqual([
      [NOW, MAINTENANCE_BATCH_SIZE],
      [NOW, MAINTENANCE_BATCH_SIZE],
      [new Date(NOW.getTime() - INVITE_RETENTION_DAYS * DAY_MS), MAINTENANCE_BATCH_SIZE],
      [
        new Date(NOW.getTime() - BRANCH_WRITE_INTENT_RETENTION_DAYS * DAY_MS),
        MAINTENANCE_BATCH_SIZE,
      ],
      [new Date(NOW.getTime() - READ_STATE_RETENTION_DAYS * DAY_MS), MAINTENANCE_BATCH_SIZE],
      [
        new Date(NOW.getTime() - NOTIFICATION_DELIVERY_SENT_RETENTION_DAYS * DAY_MS),
        new Date(NOW.getTime() - NOTIFICATION_DELIVERY_STALE_DAYS * DAY_MS),
        MAINTENANCE_BATCH_SIZE,
      ],
    ]);
  });

  it("loops batches while full pages are deleted and stops early when a partial batch is returned", async () => {
    let sessionCalls = 0;
    const executeRaw = vi.fn(async (strings: TemplateStringsArray) => {
      const sql = strings.join("?");
      if (sql.includes('"Session"')) {
        sessionCalls += 1;
        return sessionCalls < 3 ? MAINTENANCE_BATCH_SIZE : 42;
      }
      return 0;
    });

    const result = await processMaintenanceTick({
      prisma: { $executeRaw: executeRaw as never },
      now: () => NOW,
    });

    expect(sessionCalls).toBe(3);
    expect(result.sessions).toBe(MAINTENANCE_BATCH_SIZE * 2 + 42);
    expect(result.verifications).toBe(0);
    expect(executeRaw).toHaveBeenCalledTimes(3 + 5);
  });

  it("caps per-table cleanup at MAINTENANCE_MAX_BATCHES even when every batch is full", async () => {
    const callsByTable: Record<string, number> = {};
    const executeRaw = vi.fn(async (strings: TemplateStringsArray) => {
      const sql = strings.join("?");
      const match = /DELETE FROM "(?<table>[^"]+)"/u.exec(sql);
      const table = match?.groups?.table;
      if (table === undefined) {
        throw new Error(`unexpected SQL: ${sql}`);
      }
      callsByTable[table] = (callsByTable[table] ?? 0) + 1;
      return table === "UserReleaseState" ? MAINTENANCE_BATCH_SIZE : 0;
    });

    const result = await processMaintenanceTick({
      prisma: { $executeRaw: executeRaw as never },
      now: () => NOW,
    });

    expect(callsByTable).toStrictEqual({
      Session: 1,
      Verification: 1,
      Invite: 1,
      DependencyBranchWriteIntent: 1,
      UserReleaseState: MAINTENANCE_MAX_BATCHES,
      NotificationDelivery: 1,
    });
    expect(result.releaseStates).toBe(MAINTENANCE_BATCH_SIZE * MAINTENANCE_MAX_BATCHES);
  });
});
