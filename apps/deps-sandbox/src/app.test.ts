import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import { MAX_SANDBOX_BODY_BYTES } from "@repopulse/deps/limits";
import type { ParsedLockRequest, ParsedLockResponse } from "@repopulse/deps/sandbox-contract";

import { createSandboxServer, isAuthorized, loadConfig, sweepOrphanedLockDirs } from "./app.js";
import type { SandboxConfig, SandboxServer } from "./app.js";
import type { ToolVersions } from "./commands.js";

const TOKEN = "a".repeat(64);
const TOOLS: ToolVersions = {
  npm: "12.2.3",
  pnpm: "12.21.0",
  bun: "1.4.5",
  uv: "0.13.9",
  poetry: "missing",
};
const CONFIG: SandboxConfig = {
  port: 0,
  token: TOKEN,
  tmpRoot: "/tmp",
  timeoutMs: 60_000,
  proxy: null,
};

const REQUEST = {
  packageManager: "NPM",
  workdir: "",
  files: [{ path: "package.json", contentBase64: Buffer.from("{}").toString("base64") }],
  upgrade: [],
  expectLockfile: "package-lock.json",
};
const OK: ParsedLockResponse = {
  ok: true,
  lockfile: { path: "package-lock.json", contentBase64: "e30=" },
};

let current: SandboxServer | null = null;

const listenLocal = async (server: Server): Promise<string> => {
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
};

const start = async (runLock: (req: ParsedLockRequest) => Promise<ParsedLockResponse>) => {
  const sandbox = createSandboxServer({
    config: CONFIG,
    tools: TOOLS,
    runLock: async (req) => await runLock(req),
  });
  current = sandbox;
  const base = await listenLocal(sandbox.server);
  return { sandbox, base };
};

const post = async (base: string, body: unknown, token: string | null = TOKEN) =>
  await fetch(`${base}/v1/lock`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token !== null && token.length > 0 ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

describe(loadConfig, () => {
  it("refuses to start without a token", () => {
    expect(() => loadConfig({})).toThrow(/DEPS_SANDBOX_TOKEN/u);
    expect(() => loadConfig({ DEPS_SANDBOX_TOKEN: "short" })).toThrow(/DEPS_SANDBOX_TOKEN/u);
  });

  it("reads defaults and overrides and rejects invalid PORT, DEPS_SANDBOX_TIMEOUT_MS, and DEPS_EGRESS_PROXY", () => {
    expect(loadConfig({ DEPS_SANDBOX_TOKEN: TOKEN })).toMatchObject({
      port: 3003,
      timeoutMs: 300_000,
      proxy: "http://deps-egress:3128",
    });
    expect(
      loadConfig({
        DEPS_SANDBOX_TOKEN: TOKEN,
        PORT: "4000",
        DEPS_SANDBOX_TIMEOUT_MS: "5000",
        DEPS_EGRESS_PROXY: "",
      }),
    ).toMatchObject({ port: 4000, timeoutMs: 5000, proxy: null });
    for (const badPort of ["-1", "65536", "abc", "3.14"]) {
      expect(() => loadConfig({ DEPS_SANDBOX_TOKEN: TOKEN, PORT: badPort })).toThrow(
        /Invalid PORT/u,
      );
    }
    for (const badTimeout of ["abc", "999", "3600001"]) {
      expect(() =>
        loadConfig({ DEPS_SANDBOX_TOKEN: TOKEN, DEPS_SANDBOX_TIMEOUT_MS: badTimeout }),
      ).toThrow(/Invalid DEPS_SANDBOX_TIMEOUT_MS/u);
    }
    for (const badProxy of ["socks5://x:1", "https://proxy:3128", "not-a-url"]) {
      expect(() => loadConfig({ DEPS_SANDBOX_TOKEN: TOKEN, DEPS_EGRESS_PROXY: badProxy })).toThrow(
        /DEPS_EGRESS_PROXY must be an http:\/\/ URL/u,
      );
    }
  });
});

describe(isAuthorized, () => {
  it.each([
    { label: "exact Bearer token", header: `Bearer ${TOKEN}`, expected: true },
    { label: "lowercase bearer scheme", header: `bearer ${TOKEN}`, expected: true },
    { label: "extra suffix", header: `Bearer ${TOKEN}x`, expected: false },
    { label: "empty bearer token", header: "Bearer ", expected: false },
    { label: "missing scheme", header: TOKEN, expected: false },
    { label: "undefined header", header: undefined, expected: false },
  ])("compares bearer tokens ($label)", ({ header, expected }) => {
    expect(isAuthorized(header, TOKEN)).toBe(expected);
  });
});

describe("sandbox server", () => {
  afterEach(async () => {
    await current?.close();
    current = null;
  });

  it("GET and HEAD /health report 200 without auth, and POST /health returns 405 with Allow: GET, HEAD", async () => {
    const { base } = await start(async () => OK);
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toStrictEqual({ status: "ok", tools: TOOLS });

    const headRes = await fetch(`${base}/health`, { method: "HEAD" });
    expect(headRes.status).toBe(200);

    const postRes = await fetch(`${base}/health`, { method: "POST" });
    expect(postRes.status).toBe(405);
    expect(postRes.headers.get("allow")).toBe("GET, HEAD");
  });

  it("rejects requests without the right token", async () => {
    const runLock = vi.fn(async () => OK);
    const { base } = await start(runLock);
    for (const token of [null, "wrong-token-wrong-token"]) {
      const res = await post(base, REQUEST, token);
      expect(res.status).toBe(401);
      await expect(res.json()).resolves.toStrictEqual({
        ok: false,
        code: "UNAUTHORIZED",
        stderrTail: "",
      });
    }
    expect(runLock).not.toHaveBeenCalled();
  });

  it("rejects invalid JSON with 400", async () => {
    const { base } = await start(async () => OK);
    const res = await post(base, "{not json");
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ ok: false, code: "BAD_REQUEST" });
  });

  it("validates the body without echoing it back", async () => {
    const { base } = await start(async () => OK);
    const res = await post(base, {
      ...REQUEST,
      files: [{ path: "../etc/passwd", contentBase64: "c2VjcmV0" }],
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { stderrTail: string };
    expect(body).toMatchObject({ ok: false, code: "BAD_REQUEST" });
    expect(body.stderrTail).toBe("invalid request: files.0.path");
    expect(body.stderrTail).not.toContain("passwd");
  });

  it("answers 413 for oversized bodies (with Content-Length and streaming without Content-Length)", async () => {
    const { base } = await start(async () => OK);
    const res = await post(base, "x".repeat(MAX_SANDBOX_BODY_BYTES + 1));
    expect(res.status).toBe(413);
    await expect(res.json()).resolves.toMatchObject({ ok: false, code: "TOO_LARGE" });

    const chunk = new Uint8Array(1024 * 1024).fill(120);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent > MAX_SANDBOX_BODY_BYTES) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
        sent += chunk.byteLength;
      },
    });
    const streamedRes = await fetch(`${base}/v1/lock`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
      body: stream,
      duplex: "half",
    });
    expect(streamedRes.status).toBe(413);
    await expect(streamedRes.json()).resolves.toMatchObject({ ok: false, code: "TOO_LARGE" });
  });

  it("runs one job at a time (503 BUSY)", async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<undefined>();
    const runLock = vi.fn(async (): Promise<ParsedLockResponse> => {
      await gate;
      return OK;
    });
    const { base } = await start(runLock);

    const first = post(base, REQUEST);
    await vi.waitFor(() => {
      expect(runLock).toHaveBeenCalledOnce();
    });
    const second = await post(base, REQUEST);
    expect(second.status).toBe(503);
    expect(second.headers.get("retry-after")).toBe("10");
    await expect(second.json()).resolves.toMatchObject({ ok: false, code: "BUSY" });

    release(undefined);
    const res = await first;
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toStrictEqual(OK);
  });

  it("returns job outcomes as 200", async () => {
    const { base } = await start(async () => ({
      ok: false,
      code: "COMMAND_FAILED",
      stderrTail: "boom",
    }));
    const failed = await post(base, REQUEST);
    expect(failed.status).toBe(200);
    await expect(failed.json()).resolves.toStrictEqual({
      ok: false,
      code: "COMMAND_FAILED",
      stderrTail: "boom",
    });
  });

  it("aborts the running job on close", async () => {
    let signal: AbortSignal | undefined;
    const sandbox = createSandboxServer({
      config: CONFIG,
      tools: TOOLS,
      runLock: async (_req, opts) => {
        ({ signal } = opts);
        const { promise, resolve } = Promise.withResolvers<ParsedLockResponse>();
        opts.signal?.addEventListener("abort", () => {
          resolve({ ok: false, code: "BUSY", stderrTail: "sandbox is shutting down" });
        });
        return await promise;
      },
    });
    const base = await listenLocal(sandbox.server);
    const pending = post(base, REQUEST);
    await vi.waitFor(() => {
      expect(sandbox.isBusy()).toBeTruthy();
    });
    await vi.waitFor(() => {
      expect(signal).toBeDefined();
    });
    const closing = sandbox.close();
    const res = await pending;
    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toMatchObject({ code: "BUSY" });
    await closing;
    expect(sandbox.server.listening).toBeFalsy();
  });

  it("aborts the running job and releases the lock when the client disconnects mid-run", async () => {
    let firstSignal: AbortSignal | undefined;
    let secondSignal: AbortSignal | undefined;
    let calls = 0;
    const sandbox = createSandboxServer({
      config: CONFIG,
      tools: TOOLS,
      runLock: async (_req, opts) => {
        calls += 1;
        if (calls === 1) {
          firstSignal = opts.signal;
          const { promise, resolve } = Promise.withResolvers<ParsedLockResponse>();
          opts.signal?.addEventListener(
            "abort",
            () => {
              resolve({ ok: false, code: "TIMEOUT", stderrTail: "aborted" });
            },
            { once: true },
          );
          return await promise;
        }
        secondSignal = opts.signal;
        return OK;
      },
    });
    current = sandbox;
    const base = await listenLocal(sandbox.server);

    const clientAbort = new AbortController();
    const pending = fetch(`${base}/v1/lock`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify(REQUEST),
      signal: clientAbort.signal,
    });
    await vi.waitFor(() => {
      expect(firstSignal).toBeDefined();
    });
    expect({ aborted: firstSignal?.aborted, busy: sandbox.isBusy() }).toStrictEqual({
      aborted: false,
      busy: true,
    });

    clientAbort.abort();
    await expect(pending).rejects.toThrow(/abort|fetch failed/iu);
    await vi.waitFor(() => {
      expect({ aborted: firstSignal?.aborted, busy: sandbox.isBusy() }).toStrictEqual({
        aborted: true,
        busy: false,
      });
    });

    const followUp = await post(base, REQUEST);
    expect({
      status: followUp.status,
      body: await followUp.json(),
      secondAborted: secondSignal?.aborted,
    }).toStrictEqual({ status: 200, body: OK, secondAborted: false });
  });

  it("returns 503 BUSY when shutting down and 500 INTERNAL when runLock throws or returns invalid schema", async () => {
    const errSpy = vi.spyOn(console, "error").mockReturnValue(undefined);
    try {
      const { sandbox, base } = await start(async () => {
        throw new Error("boom");
      });
      const internalThrow = await post(base, REQUEST);
      expect(internalThrow.status).toBe(500);
      await expect(internalThrow.json()).resolves.toStrictEqual({
        ok: false,
        code: "INTERNAL",
        stderrTail: "",
      });

      await sandbox.close();
      current = null;

      const invalidSandbox = createSandboxServer({
        config: CONFIG,
        tools: TOOLS,
        runLock: async () =>
          ({
            ok: true,
            lockfile: { path: "../escape", contentBase64: "e30=" },
          }) as unknown as ParsedLockResponse,
      });
      current = invalidSandbox;
      const base2 = await listenLocal(invalidSandbox.server);
      const invalidRes = await post(base2, REQUEST);
      expect(invalidRes.status).toBe(500);
      await expect(invalidRes.json()).resolves.toStrictEqual({
        ok: false,
        code: "INTERNAL",
        stderrTail: "",
      });

      // Directly invoke the request listener after close() sets shuttingDown = true.
      await invalidSandbox.close();
      current = null;
      const stream = new PassThrough();
      const req = stream as unknown as IncomingMessage;
      req.url = "/v1/lock";
      req.method = "POST";
      req.headers = { authorization: `Bearer ${TOKEN}` };
      let status = 0;
      let payload = "";
      const res = {
        headersSent: false,
        writeHead(s: number) {
          status = s;
        },
        end(b?: string) {
          payload = b ?? "";
        },
      } as unknown as ServerResponse;
      invalidSandbox.server.emit("request", req, res);
      stream.end();
      await vi.waitFor(() => {
        expect(status).toBe(503);
      });
      expect(JSON.parse(payload)).toStrictEqual({
        ok: false,
        code: "BUSY",
        stderrTail: "sandbox is shutting down",
      });
    } finally {
      errSpy.mockRestore();
    }
  });

  it("404s unknown routes", async () => {
    const { base } = await start(async () => OK);
    const unknownRes = await fetch(`${base}/v1/other`);
    expect(unknownRes.status).toBe(404);
    const getLockRes = await fetch(`${base}/v1/lock`);
    expect(getLockRes.status).toBe(405);
  });

  it("sweeps orphaned lock-* directories in tmpRoot without touching unrelated entries", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "deps-sandbox-sweep-"));
    try {
      const orphanDir = path.join(tmpRoot, "lock-orphan-123");
      const keepDir = path.join(tmpRoot, "other-dir");
      const keepFile = path.join(tmpRoot, "lock-not-a-dir");
      await fs.mkdir(path.join(orphanDir, "nested"), { recursive: true });
      await fs.writeFile(path.join(orphanDir, "nested", "file.txt"), "stale");
      await fs.mkdir(keepDir);
      await fs.writeFile(keepFile, "keep");

      await expect(sweepOrphanedLockDirs(tmpRoot)).resolves.toBe(1);
      const remaining = await fs.readdir(tmpRoot);
      expect(remaining.toSorted()).toStrictEqual(["lock-not-a-dir", "other-dir"]);

      // Missing directory logs best-effort warning and returns 0.
      await expect(sweepOrphanedLockDirs(path.join(tmpRoot, "missing"))).resolves.toBe(0);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
