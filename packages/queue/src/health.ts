import { once } from "node:events";
import http from "node:http";
import net from "node:net";
import tls from "node:tls";

import { createLogger } from "./logger.js";

const log = createLogger("health");

/**
 * Lightweight healthcheck HTTP server shared by `apps/worker` and `apps/deps-worker`
 * (`wget -qO- http://localhost:3001/health`).
 *
 * GET /health
 *   200 { status: "ok",    checks: { database: "ok", redis: "ok" | "skipped" }, timestamp }
 *   503 { status: "error", checks: { database: "ok" | "error", redis: "ok" | "error" | "skipped" }, timestamp }
 *
 * Error details are logged server-side only; the response never contains
 * connection strings, credentials or driver error messages.
 */

export type CheckResult = "ok" | "error" | "skipped";

export interface HealthReport {
  status: "ok" | "error";
  checks: {
    database: CheckResult;
    redis: CheckResult;
  };
  timestamp: string;
}

export interface HealthServer {
  server: http.Server;
  port: number;
  /** Stop accepting connections, drop idle keep-alive sockets and wait for close. */
  close: () => Promise<void>;
}

const DB_TIMEOUT_MS = 3000;
const REDIS_TIMEOUT_MS = 2000;

/** Reject if `promise` does not settle within `ms`. */
const withTimeout = async <T>(promise: Promise<T>, ms: number, label: string): Promise<T> => {
  const { promise: timeout, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    reject(new Error(`${label} timed out after ${ms}ms`));
  }, ms);
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
};

const formatError = (err: unknown): string =>
  // Collapse Prisma's multi-line messages into a single log line.
  (err instanceof Error ? err.message : String(err)).replaceAll(/\s+/gu, " ").trim();

export const checkDatabase = async (pingDb: () => Promise<unknown>): Promise<CheckResult> => {
  try {
    await withTimeout(pingDb(), DB_TIMEOUT_MS, "database ping");
    return "ok";
  } catch (error) {
    log.error({ err: error, check: "database" }, `database check failed: ${formatError(error)}`);
    return "error";
  }
};

/** Encode a command as a RESP array of bulk strings. */
const encodeCommand = (args: string[]): string => {
  let out = `*${args.length}\r\n`;
  for (const arg of args) {
    out += `$${Buffer.byteLength(arg)}\r\n${arg}\r\n`;
  }
  return out;
};

/**
 * Minimal Redis PING over a raw socket (no client dependency).
 * Supports `redis://[[user]:pass@]host[:port]` and `rediss://` (TLS).
 * Sends AUTH first when the URL carries a password, then expects `+PONG`.
 */
export const pingRedis = async (redisUrl: string, timeoutMs = REDIS_TIMEOUT_MS): Promise<void> => {
  let url: URL;
  try {
    url = new URL(redisUrl);
  } catch {
    throw new Error("REDIS_URL is not a valid URL");
  }
  if (url.protocol !== "redis:" && url.protocol !== "rediss:") {
    throw new Error(`unsupported REDIS_URL protocol "${url.protocol}"`);
  }

  const host = url.hostname.replaceAll(/^\[|\]$/gu, "") || "localhost";
  const port = url.port ? Number(url.port) : 6379;
  const username = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);

  const commands: string[][] = [];
  if (password) {
    commands.push(username ? ["AUTH", username, password] : ["AUTH", password]);
  }
  commands.push(["PING"]);
  const payload = commands.map(encodeCommand).join("");

  let settled = false;
  let buffer = "";
  const replies: string[] = [];

  const socket: net.Socket =
    url.protocol === "rediss:"
      ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host })
      : net.connect({ host, port });

  const { promise, resolve, reject } = Promise.withResolvers<undefined>();

  const finish = (err?: Error) => {
    if (settled) {
      return;
    }
    settled = true;
    clearTimeout(timer);
    socket.destroy();
    if (err) {
      reject(err);
    } else {
      resolve(undefined);
    }
  };

  const timer = setTimeout(() => {
    finish(new Error(`redis ping timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  socket.setNoDelay(true);
  socket.once(url.protocol === "rediss:" ? "secureConnect" : "connect", () => {
    socket.write(payload);
  });
  socket.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf-8");
    let idx: number;
    while ((idx = buffer.indexOf("\r\n")) !== -1) {
      replies.push(buffer.slice(0, idx));
      buffer = buffer.slice(idx + 2);
    }
    if (replies.length < commands.length) {
      return;
    }

    if (password) {
      const authReply = replies[0] ?? "";
      if (!authReply.startsWith("+OK")) {
        // Redis error replies never echo the password back.
        finish(new Error(`redis AUTH failed: ${authReply}`));
        return;
      }
    }
    const pingReply = replies[commands.length - 1] ?? "";
    if (pingReply === "+PONG") {
      finish();
    } else {
      finish(new Error(`unexpected redis PING reply: ${pingReply}`));
    }
  });
  socket.on("error", (err) => {
    finish(new Error(`redis connection error: ${err.message}`));
  });
  socket.on("close", () => {
    finish(new Error("redis connection closed before reply"));
  });

  await promise;
};

export const checkRedis = async (): Promise<CheckResult> => {
  const redisUrl = process.env.REDIS_URL;
  if (redisUrl === undefined || redisUrl === "") {
    return "skipped";
  }
  try {
    await pingRedis(redisUrl);
    return "ok";
  } catch (error) {
    log.error({ err: error, check: "redis" }, `redis check failed: ${formatError(error)}`);
    return "error";
  }
};

export const getHealthReport = async (pingDb: () => Promise<unknown>): Promise<HealthReport> => {
  const [database, redis] = await Promise.all([checkDatabase(pingDb), checkRedis()]);
  const healthy = database !== "error" && redis !== "error";
  return {
    status: healthy ? "ok" : "error",
    checks: { database, redis },
    timestamp: new Date().toISOString(),
  };
};

const sendJson = (res: http.ServerResponse, statusCode: number, body: unknown): void => {
  const json = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(json),
    "Cache-Control": "no-store",
  });
  res.end(json);
};

export const resolveHealthPort = (envVarName: string, defaultPort: number): number => {
  const raw = process.env[envVarName];
  if (raw === undefined || raw === "") {
    return defaultPort;
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error(`Invalid ${envVarName} "${raw}"`);
  }
  return port;
};

/**
 * Start the health server. Resolves once the server is listening.
 */
export const startHealthServer = async (options: {
  pingDb: () => Promise<unknown>;
  port: number;
}): Promise<HealthServer> => {
  const { pingDb, port } = options;
  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const [path] = (req.url ?? "/").split("?");
        if (req.method === "GET" && path === "/health") {
          const report = await getHealthReport(pingDb);
          sendJson(res, report.status === "ok" ? 200 : 503, report);
          return;
        }
        sendJson(res, 404, { status: "not_found" });
      } catch (error: unknown) {
        log.error({ err: error }, `unexpected handler error: ${formatError(error)}`);
        if (res.headersSent) {
          res.end();
        } else {
          sendJson(res, 503, { status: "error", timestamp: new Date().toISOString() });
        }
      }
    })();
  });
  // Health checks are short-lived; avoid holding sockets open during shutdown.
  server.keepAliveTimeout = 1000;

  const close = async () => {
    if (!server.listening) {
      return;
    }
    const closed = once(server, "close");
    server.close();
    server.closeIdleConnections();
    await closed;
  };

  const listening = once(server, "listening");
  server.listen(port);
  await listening;
  const address = server.address();
  const boundPort = typeof address === "object" && address !== null ? address.port : port;
  return { server, port: boundPort, close };
};
