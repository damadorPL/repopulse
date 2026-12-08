import { prisma } from "@repopulse/db";
import {
  resolveHealthPort as resolvePort,
  startHealthServer as startSharedHealthServer,
} from "@repopulse/queue";

export type { HealthServer } from "@repopulse/queue";

const DEFAULT_HEALTH_PORT = 3002;

const pingDb = async () => await prisma.$queryRaw`SELECT 1`;

export const resolveHealthPort = (): number => resolvePort("DEPS_HEALTH_PORT", DEFAULT_HEALTH_PORT);

export const startHealthServer = async (
  port = resolveHealthPort(),
): ReturnType<typeof startSharedHealthServer> => await startSharedHealthServer({ pingDb, port });
