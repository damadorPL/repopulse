import { prisma } from "@repopulse/db";
import {
  checkDatabase as checkDatabaseWithPing,
  getHealthReport as getHealthReportWithPing,
  resolveHealthPort as resolvePort,
  startHealthServer as startSharedHealthServer,
} from "@repopulse/queue";
import type { CheckResult, HealthReport, HealthServer } from "@repopulse/queue";

/**
 * Exported for health unit tests.
 * @internal
 */
export type { CheckResult, HealthReport, HealthServer } from "@repopulse/queue";

const DEFAULT_HEALTH_PORT = 3001;

const pingDb = async () => await prisma.$queryRaw`SELECT 1`;

/**
 * Exported for health unit tests.
 * @internal
 */
export const checkDatabase = async (): Promise<CheckResult> => await checkDatabaseWithPing(pingDb);

/**
 * Exported for health unit tests.
 * @internal
 */
export const getHealthReport = async (): Promise<HealthReport> =>
  await getHealthReportWithPing(pingDb);

export const resolveHealthPort = (): number => resolvePort("HEALTH_PORT", DEFAULT_HEALTH_PORT);

export const startHealthServer = async (port = resolveHealthPort()): Promise<HealthServer> =>
  await startSharedHealthServer({ pingDb, port });
