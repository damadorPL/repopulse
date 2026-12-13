/**
 * `deps-sandbox` entry point: runs package managers on untrusted manifests with no secrets.
 * Refuses to start without `DEPS_SANDBOX_TOKEN`. Handles SIGTERM / SIGINT gracefully: stops accepting requests,
 * aborts the running job (the caller gets BUSY and retries) and removes its temp dir.
 */
import { once } from "node:events";

import { createSandboxServer, loadConfig, sweepOrphanedLockDirs } from "./app.js";
import { log } from "./logger.js";
import { detectToolVersions } from "./tools.js";

const SHUTDOWN_GRACE_MS = 20_000;

let closeSandbox: (() => Promise<void>) | undefined;
let stopping = false;

const runShutdown = async (reason: string, exitCode: number): Promise<void> => {
  log.info({ reason }, `${reason} received, shutting down`);
  const force = setTimeout(() => {
    log.error("shutdown timed out, exiting");
    process.exit(1);
  }, SHUTDOWN_GRACE_MS);
  force.unref();
  try {
    await closeSandbox?.();
    clearTimeout(force);
    process.exit(exitCode);
  } catch (error) {
    clearTimeout(force);
    log.error("shutdown error", error);
    process.exit(1);
  }
};

const shutdown = (reason: string, exitCode = 0): void => {
  if (stopping) {
    return;
  }
  stopping = true;
  void runShutdown(reason, exitCode);
};

process.on("SIGTERM", () => {
  shutdown("SIGTERM");
});
process.on("SIGINT", () => {
  shutdown("SIGINT");
});
process.on("unhandledRejection", (reason) => {
  log.error("unhandledRejection", reason);
  shutdown("unhandledRejection", 1);
});
process.on("uncaughtException", (err) => {
  log.error("uncaughtException", err);
  // State may be corrupt after an uncaught exception: exit immediately
  // rather than attempting a graceful shutdown.
  process.exit(1);
});

const main = async (): Promise<void> => {
  const config = loadConfig();
  const rawHost = process.env.HOST?.trim();
  const host = rawHost !== undefined && rawHost.length > 0 ? rawHost : undefined;
  // The token stays in memory only; children get an environment built from scratch anyway.
  delete process.env.DEPS_SANDBOX_TOKEN;

  await sweepOrphanedLockDirs(config.tmpRoot);
  const tools = await detectToolVersions();
  const { server, close } = createSandboxServer({ config, tools });
  closeSandbox = close;

  const listening = once(server, "listening");
  if (host === undefined) {
    server.listen(config.port);
  } else {
    server.listen(config.port, host);
  }
  await listening;
  const toolList = Object.entries(tools)
    .map(([name, version]) => `${name} ${version}`)
    .join(", ");
  log.info(
    { host: host ?? null, port: config.port, tools, proxy: Boolean(config.proxy) },
    `listening on ${host ?? ""}:${config.port} (${toolList}; proxy ${config.proxy !== null && config.proxy.length > 0 ? "on" : "off"})`,
  );
};

try {
  await main();
} catch (error: unknown) {
  log.error("failed to start", error);
  process.exit(1);
}
