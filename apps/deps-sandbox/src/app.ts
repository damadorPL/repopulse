/**
 * HTTP surface of `deps-sandbox`. Plain `node:http`, no framework.
 *
 *   GET  /health   (no auth) 200 { status: "ok", tools: { npm, pnpm, bun, uv, poetry } }
 *   POST /v1/lock  Authorization: Bearer <DEPS_SANDBOX_TOKEN>, body = LockRequest, response = LockResponse
 *
 * `/v1/lock` always answers with a body matching `lockResponseSchema`. Protocol errors use their HTTP status
 * (400 BAD_REQUEST, 401 UNAUTHORIZED, 413 TOO_LARGE, 503 BUSY, 500 INTERNAL); job outcomes (`ok: true`, and
 * UNSUPPORTED_*, TIMEOUT, COMMAND_FAILED, LOCKFILE_MISSING, an oversized generated lockfile) are 200. Clients should
 * parse the body whatever the status. The request content is never echoed back, except inside the sanitized
 * stderr tail.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { MAX_SANDBOX_BODY_BYTES } from "@repopulse/deps/limits";
import { lockRequestSchema, lockResponseSchema } from "@repopulse/deps/sandbox-contract";
import type { LockErrorCode, ParsedLockResponse } from "@repopulse/deps/sandbox-contract";

import type { ToolVersions } from "./commands.js";
import { log } from "./logger.js";
import { DEFAULT_EGRESS_PROXY, DEFAULT_TIMEOUT_MS, runLock } from "./run-lock.js";
import type { RunLockOptions } from "./run-lock.js";

const DEFAULT_PORT = 3003;
const MIN_TOKEN_LENGTH = 16;
const MAX_TIMEOUT_MS = 60 * 60 * 1000;

export interface SandboxConfig {
  port: number;
  token: string;
  tmpRoot: string;
  timeoutMs: number;
  /** `null` = no proxy (local development only). */
  proxy: string | null;
}

const parseIntEnv = (
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
  name: string,
): number => {
  const value = raw !== undefined && raw.length > 0 ? Number(raw) : fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${name} "${raw}"`);
  }
  return value;
};

const parseProxyUrl = (raw: string | undefined): string | null => {
  const value = (raw ?? DEFAULT_EGRESS_PROXY).trim();
  if (value === "") {
    return null;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("DEPS_EGRESS_PROXY must be an http:// URL");
  }
  if (url.protocol !== "http:") {
    throw new Error("DEPS_EGRESS_PROXY must be an http:// URL");
  }
  return value;
};

/** Read the configuration. Throws (refusing to start) when `DEPS_SANDBOX_TOKEN` is missing or too short. */
export const loadConfig = (env: NodeJS.ProcessEnv = process.env): SandboxConfig => {
  const token = env.DEPS_SANDBOX_TOKEN?.trim() ?? "";
  if (token.length < MIN_TOKEN_LENGTH) {
    throw new Error(`DEPS_SANDBOX_TOKEN must be set (at least ${MIN_TOKEN_LENGTH} characters)`);
  }

  const port = parseIntEnv(env.PORT, DEFAULT_PORT, 0, 65_535, "PORT");
  const timeoutMs = parseIntEnv(
    env.DEPS_SANDBOX_TIMEOUT_MS,
    DEFAULT_TIMEOUT_MS,
    1000,
    MAX_TIMEOUT_MS,
    "DEPS_SANDBOX_TIMEOUT_MS",
  );
  const proxy = parseProxyUrl(env.DEPS_EGRESS_PROXY);

  const rawTmpDir = env.DEPS_SANDBOX_TMP_DIR?.trim();
  const tmpRoot = rawTmpDir !== undefined && rawTmpDir.length > 0 ? rawTmpDir : os.tmpdir();
  return { port, token, tmpRoot, timeoutMs, proxy };
};

const sha256 = (value: string) => createHash("sha256").update(value, "utf-8").digest();

/** Constant-time bearer check (hashing first makes the comparison length-independent). */
export const isAuthorized = (header: string | undefined, token: string): boolean => {
  const match = /^Bearer\s+(?<token>\S+)\s*$/iu.exec(header ?? "");
  const presented = match?.groups?.token;
  if (presented === undefined) {
    return false;
  }
  return timingSafeEqual(sha256(presented), sha256(token));
};

const sendJson = (
  res: http.ServerResponse,
  status: number,
  body: unknown,
  headers: http.OutgoingHttpHeaders = {},
) => {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(json),
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(json);
};

const STATUS_FOR: Partial<Record<LockErrorCode, number>> = {
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  BUSY: 503,
  INTERNAL: 500,
};

const sendFailure = (
  res: http.ServerResponse,
  status: number,
  code: LockErrorCode,
  stderrTail = "",
  close = false,
) => {
  const headers: http.OutgoingHttpHeaders = {};
  if (code === "BUSY") {
    headers["Retry-After"] = "10";
  }
  // When the request body was not read, close the connection instead of leaving it half-consumed.
  if (close) {
    headers.Connection = "close";
  }
  sendJson(res, status, { ok: false, code, stderrTail } satisfies ParsedLockResponse, headers);
};

/** Bodies past this are cut off (socket destroyed) instead of drained before an error answer. */
const DRAIN_LIMIT_BYTES = 2 * MAX_SANDBOX_BODY_BYTES;

type BodyResult = { kind: "ok"; body: Buffer } | { kind: "too-large" } | { kind: "aborted" };

const toBuffer = (chunk: unknown): Buffer => {
  if (Buffer.isBuffer(chunk)) {
    return chunk;
  }
  if (typeof chunk === "string") {
    return Buffer.from(chunk, "utf-8");
  }
  if (chunk instanceof Uint8Array) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  throw new TypeError("Unexpected stream chunk type");
};

/**
 * Read the body, keeping at most `keep` bytes. Anything beyond is drained and dropped (so the client reads the
 * error answer instead of a connection reset) up to {@link DRAIN_LIMIT_BYTES}, past which the socket is destroyed.
 */
const readBody = async (req: http.IncomingMessage, keep: number): Promise<BodyResult> => {
  const chunks: Buffer[] = [];
  let size = 0;
  const iterable: AsyncIterable<unknown> = req;
  try {
    for await (const rawChunk of iterable) {
      const chunk = toBuffer(rawChunk);
      size += chunk.length;
      if (size > DRAIN_LIMIT_BYTES) {
        req.destroy();
        return { kind: "aborted" };
      }
      if (size <= keep) {
        chunks.push(chunk);
      }
    }
  } catch {
    return { kind: "aborted" };
  }
  if (!req.readableEnded) {
    return { kind: "aborted" };
  }
  return size > keep ? { kind: "too-large" } : { kind: "ok", body: Buffer.concat(chunks, size) };
};

/** Answer an error before reading the body: drain it first (bounded) so the client sees the answer. */
const rejectEarly = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  status: number,
  code: LockErrorCode,
  stderrTail = "",
): Promise<void> => {
  const declared = Number(req.headers["content-length"] ?? "0");
  if (Number.isFinite(declared) && declared > DRAIN_LIMIT_BYTES) {
    sendFailure(res, status, code, stderrTail, true);
    return;
  }
  const drained = await readBody(req, 0);
  if (drained.kind !== "aborted") {
    sendFailure(res, status, code, stderrTail);
  }
};

/** zod issue locations only (no messages, no values): never echoes request content. */
const describeIssues = (issues: readonly { path: readonly PropertyKey[] }[]): string => {
  const paths = [...new Set(issues.map((issue) => issue.path.map(String).join(".") || "(root)"))];
  return `invalid request: ${paths.slice(0, 10).join(", ")}`.slice(0, 500);
};

export interface SandboxServerOptions {
  config: SandboxConfig;
  tools: ToolVersions;
  /** Injected in tests; defaults to the real job runner. */
  runLock?: (
    request: Parameters<typeof runLock>[0],
    options: RunLockOptions,
  ) => Promise<ParsedLockResponse>;
  /** Extra runner options (tests). */
  runOptions?: Partial<RunLockOptions>;
}

export interface SandboxServer {
  server: http.Server;
  isBusy: () => boolean;
  /** Stop accepting requests, abort the running job (it answers BUSY) and wait for it to clean up. */
  close: () => Promise<void>;
}

const isResponseClosed = (res: http.ServerResponse): boolean => res.closed;

/** Removes orphaned `lock-*` temp directories left behind by a previous crashed sandbox run. */
export const sweepOrphanedLockDirs = async (tmpRoot: string): Promise<number> => {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(tmpRoot, { withFileTypes: true });
  } catch (error) {
    log.warn({ tmpRoot, err: error }, "could not scan tmpRoot for orphaned lock directories");
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith("lock-")) {
      continue;
    }
    const target = path.join(tmpRoot, entry.name);
    try {
      await fs.rm(target, { recursive: true, force: true });
      removed += 1;
    } catch (error) {
      log.warn({ target, err: error }, "could not remove orphaned lock directory");
    }
  }
  if (removed > 0) {
    log.info({ tmpRoot, removed }, `removed ${removed} orphaned lock directory(ies)`);
  }
  return removed;
};

export const createSandboxServer = (options: SandboxServerOptions): SandboxServer => {
  const { config, tools } = options;
  const run = options.runLock ?? runLock;
  let busy = false;
  let shuttingDown = false;
  let current: { abort: AbortController; done: Promise<undefined> } | null = null;

  const handleLock = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    if (!isAuthorized(req.headers.authorization, config.token)) {
      await rejectEarly(req, res, 401, "UNAUTHORIZED");
      return;
    }
    if (shuttingDown) {
      await rejectEarly(req, res, 503, "BUSY", "sandbox is shutting down");
      return;
    }
    if (busy) {
      await rejectEarly(req, res, 503, "BUSY", "another job is running");
      return;
    }
    const declared = Number(req.headers["content-length"] ?? "0");
    if (Number.isFinite(declared) && declared > MAX_SANDBOX_BODY_BYTES) {
      await rejectEarly(req, res, 413, "TOO_LARGE", "request body exceeds the size cap");
      return;
    }

    busy = true;
    const abort = new AbortController();
    const { promise: done, resolve: release } = Promise.withResolvers<undefined>();
    current = { abort, done };
    let onClose: (() => void) | undefined;
    try {
      const read = await readBody(req, MAX_SANDBOX_BODY_BYTES);
      if (read.kind === "aborted") {
        // client went away
        return;
      }
      if (read.kind === "too-large") {
        sendFailure(res, 413, "TOO_LARGE", "request body exceeds the size cap");
        return;
      }
      const { body } = read;

      let json: unknown;
      try {
        json = JSON.parse(body.toString("utf-8"));
      } catch {
        sendFailure(res, 400, "BAD_REQUEST", "request body is not valid JSON");
        return;
      }
      const parsed = lockRequestSchema.safeParse(json);
      if (!parsed.success) {
        sendFailure(res, 400, "BAD_REQUEST", describeIssues(parsed.error.issues));
        return;
      }

      onClose = () => {
        if (!res.writableFinished) {
          abort.abort();
        }
      };
      if (res.closed) {
        onClose();
        return;
      }
      res.once("close", onClose);

      const started = Date.now();
      const result = await run(parsed.data, {
        tmpRoot: config.tmpRoot,
        timeoutMs: config.timeoutMs,
        proxy: config.proxy,
        tools,
        signal: abort.signal,
        ...options.runOptions,
      });
      if (isResponseClosed(res)) {
        return;
      }
      const checked = lockResponseSchema.safeParse(result);
      if (!checked.success) {
        log.error(
          { packageManager: parsed.data.packageManager },
          "job produced an invalid response",
        );
        sendFailure(res, 500, "INTERNAL");
        return;
      }
      const response = checked.data;
      const durationMs = Date.now() - started;
      log.info(
        {
          packageManager: parsed.data.packageManager,
          outcome: response.ok ? "ok" : response.code,
          durationMs,
        },
        `${parsed.data.packageManager} job ${response.ok ? "ok" : response.code} in ${durationMs}ms`,
      );
      sendJson(res, response.ok ? 200 : (STATUS_FOR[response.code] ?? 200), response);
    } finally {
      if (onClose) {
        res.off("close", onClose);
      }
      busy = false;
      current = null;
      release(undefined);
    }
  };

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const [pathname] = (req.url ?? "/").split("?");
    if (pathname === "/health") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendJson(res, 405, { status: "error" }, { Allow: "GET, HEAD" });
        return;
      }
      sendJson(res, 200, { status: "ok", tools });
      return;
    }
    if (pathname === "/v1/lock") {
      if (req.method !== "POST") {
        sendFailure(res, 405, "BAD_REQUEST", "method not allowed", true);
        return;
      }
      await handleLock(req, res);
      return;
    }
    sendFailure(res, 404, "BAD_REQUEST", "not found", true);
  };

  const handleSafe = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    try {
      await handle(req, res);
    } catch (error: unknown) {
      log.error(
        { err: error },
        `unexpected handler error: ${error instanceof Error ? error.message : String(error)}`,
      );
      if (res.headersSent) {
        res.end();
      } else {
        sendFailure(res, 500, "INTERNAL", "", true);
      }
    }
  };

  const server = http.createServer((req, res) => {
    void handleSafe(req, res);
  });
  // Uploads must arrive quickly; the response may take up to the job timeout (server.timeout stays 0).
  server.requestTimeout = 120_000;
  server.headersTimeout = 30_000;
  server.keepAliveTimeout = 5000;

  const close = async () => {
    shuttingDown = true;
    const closed = server.listening ? once(server, "close") : undefined;
    if (server.listening) {
      server.close();
    }
    server.closeIdleConnections();
    const job = current;
    if (job) {
      job.abort.abort();
      await job.done;
      // Let the BUSY answer flush, then drop the keep-alive socket it used.
      await delay(100);
    }
    server.closeAllConnections();
    await closed;
  };

  return { server, isBusy: () => busy, close };
};
