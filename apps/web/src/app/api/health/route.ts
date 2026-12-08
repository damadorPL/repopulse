import { connection } from "next/server";

import { prisma } from "@repopulse/db";

const HEALTH_QUERY_TIMEOUT_MS = 3000;

// Never prerender or cache: the health check must hit the database on every
// request, and `next build` must not attempt a DB connection.
export const GET = async (): Promise<Response> => {
  await connection();
  const timestamp = new Date().toISOString();
  const { promise: timeoutPromise, reject: rejectTimeout } = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    rejectTimeout(new Error("health check timeout"));
  }, HEALTH_QUERY_TIMEOUT_MS);
  try {
    await Promise.race([prisma.$queryRaw`SELECT 1`, timeoutPromise]);
    return Response.json({ status: "ok", timestamp }, { status: 200 });
  } catch (error) {
    console.error("[health] database check failed:", error);
    return Response.json(
      { status: "error", message: "database unavailable", timestamp },
      { status: 503 },
    );
  } finally {
    clearTimeout(timer);
  }
};
