import { describe, expect, it, vi } from "vitest";

import { MAX_LOCKFILE_BYTES, MAX_SANDBOX_BODY_BYTES, PNPM_CATALOG_IMPORTER } from "@repopulse/deps";
import type { LockRequest } from "@repopulse/deps";

import {
  createSandboxClient,
  SandboxBusyError,
  SandboxLockError,
  SandboxUnavailableError,
  validateLockfile,
} from "./sandbox-client.js";
import type { LockfileExpectation } from "./sandbox-client.js";

const b64 = (text: string) => Buffer.from(text, "utf-8").toString("base64");

const REQUEST: LockRequest = {
  packageManager: "NPM",
  workdir: "",
  files: [{ path: "package.json", contentBase64: b64("{}") }],
  upgrade: [{ name: "left-pad", version: "1.3.0" }],
  expectLockfile: "package-lock.json",
};

const respond = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  vi.fn(
    async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers }),
  );

describe("createSandboxClient().lock", () => {
  it("posts the request with the bearer token and returns the decoded lockfile", async () => {
    const fetch = respond(200, {
      ok: true,
      lockfile: { path: "package-lock.json", contentBase64: b64("LOCK") },
    });
    const client = createSandboxClient({
      baseUrl: "http://deps-sandbox:3003/",
      token: "sandbox-token",
      fetch,
    });
    await expect(client.lock(REQUEST)).resolves.toStrictEqual({
      path: "package-lock.json",
      text: "LOCK",
    });
    const firstCall = fetch.mock.calls.at(0);
    if (firstCall === undefined) {
      throw new Error("Expected fetch call");
    }
    const [url, init] = firstCall;
    expect(url).toBe("http://deps-sandbox:3003/v1/lock");
    expect(init).toMatchObject({
      method: "POST",
      headers: { Authorization: "Bearer sandbox-token", "Content-Type": "application/json" },
    });
    expect(JSON.parse(init?.body as string)).toMatchObject({
      packageManager: "NPM",
      lockfileOnly: false,
      expectLockfile: "package-lock.json",
    });
  });

  it("maps 503 BUSY to a retryable error and parses Retry-After seconds", async () => {
    const defaultClient = createSandboxClient({
      baseUrl: "http://s",
      token: "t",
      fetch: respond(503, { ok: false, code: "BUSY", stderrTail: "" }),
    });
    const defaultErr = await defaultClient.lock(REQUEST).catch((error_: unknown) => error_);
    expect(defaultErr).toBeInstanceOf(SandboxBusyError);
    expect((defaultErr as SandboxBusyError).retryAfterSeconds).toBe(10);

    const customClient = createSandboxClient({
      baseUrl: "http://s",
      token: "t",
      fetch: respond(503, { ok: false, code: "BUSY", stderrTail: "" }, { "Retry-After": "25" }),
    });
    const customErr = await customClient.lock(REQUEST).catch((error_: unknown) => error_);
    expect(customErr).toBeInstanceOf(SandboxBusyError);
    expect((customErr as SandboxBusyError).retryAfterSeconds).toBe(25);
  });

  it("maps ok:false to a permanent error that keeps stderr out of the message", async () => {
    const client = createSandboxClient({
      baseUrl: "http://s",
      token: "t",
      fetch: respond(422, { ok: false, code: "COMMAND_FAILED", stderrTail: "npm ERR! E404" }),
    });
    const error = await client.lock(REQUEST).catch((error_: unknown) => error_);
    expect(error).toBeInstanceOf(SandboxLockError);
    expect(error).toMatchObject({ code: "COMMAND_FAILED", stderrTail: "npm ERR! E404" });
    expect((error as Error).message).not.toContain("E404");
  });

  it("rejects responses outside the contract", async () => {
    const extra = createSandboxClient({
      baseUrl: "http://s",
      token: "t",
      fetch: respond(200, { ok: true, lockfile: { path: "../etc/passwd", contentBase64: "" } }),
    });
    await expect(extra.lock(REQUEST)).rejects.toBeInstanceOf(SandboxUnavailableError);
    const garbage = createSandboxClient({
      baseUrl: "http://s",
      token: "t",
      fetch: respond(200, "<html>"),
    });
    await expect(garbage.lock(REQUEST)).rejects.toBeInstanceOf(SandboxUnavailableError);
  });

  it("rejects an invalid request before sending it", async () => {
    const fetch = respond(200, {});
    const client = createSandboxClient({ baseUrl: "http://s", token: "t", fetch });
    await expect(client.lock({ ...REQUEST, expectLockfile: "../x" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reports timeouts and unreachable sandboxes as retryable, without the token, and rethrows caller AbortSignal", async () => {
    const fetch = vi.fn(async () => {
      throw Object.assign(new Error("The operation was aborted due to timeout"), {
        name: "TimeoutError",
      });
    });
    const client = createSandboxClient({
      baseUrl: "http://s",
      token: "very-secret",
      fetch,
      timeoutMs: 10,
    });
    const error = await client.lock(REQUEST).catch((error_: unknown) => error_);
    expect(error).toBeInstanceOf(SandboxUnavailableError);
    expect((error as Error).message).not.toContain("very-secret");

    const controller = new AbortController();
    const abortErr = new DOMException("Worker shutting down", "AbortError");
    controller.abort(abortErr);
    const abortClient = createSandboxClient({
      baseUrl: "http://s",
      token: "t",
      fetch: vi.fn(async () => {
        throw abortErr;
      }),
    });
    await expect(abortClient.lock(REQUEST, controller.signal)).rejects.toBe(abortErr);
  });

  it("rejects oversized requests (> MAX_SANDBOX_BODY_BYTES) and oversized decoded responses", async () => {
    const fetch = respond(200, {});
    const client = createSandboxClient({ baseUrl: "http://s", token: "t", fetch });
    const hugeFiles = Array.from({ length: 12 }, (_, i) => ({
      path: `p${i}/package.json`,
      contentBase64: "A".repeat(4 * 1024 * 1024),
    }));
    await expect(client.lock({ ...REQUEST, files: hugeFiles })).rejects.toMatchObject({
      name: "SandboxLockError",
      code: "TOO_LARGE",
    });
    expect(Buffer.byteLength(JSON.stringify({ ...REQUEST, files: hugeFiles }))).toBeGreaterThan(
      MAX_SANDBOX_BODY_BYTES,
    );
    expect(fetch).not.toHaveBeenCalled();

    // Decoded lockfile > MAX_LOCKFILE_BYTES
    const hugeBase64 = Buffer.alloc(MAX_LOCKFILE_BYTES + 4, 65).toString("base64");
    const oversizeDecoded = createSandboxClient({
      baseUrl: "http://s",
      token: "t",
      fetch: respond(200, {
        ok: true,
        lockfile: { path: "package-lock.json", contentBase64: hugeBase64 },
      }),
    });
    await expect(oversizeDecoded.lock(REQUEST)).rejects.toMatchObject({
      name: "SandboxLockError",
      code: "INVALID_LOCKFILE",
    });
  });

  it("maps 503 non-JSON and non-contract JSON responses to SandboxBusyError", async () => {
    const busyHtml = createSandboxClient({
      baseUrl: "http://s",
      token: "t",
      fetch: respond(503, "Service Unavailable"),
    });
    await expect(busyHtml.lock(REQUEST)).rejects.toBeInstanceOf(SandboxBusyError);
    const busyBadJson = createSandboxClient({
      baseUrl: "http://s",
      token: "t",
      fetch: respond(503, { status: "busy" }),
    });
    await expect(busyBadJson.lock(REQUEST)).rejects.toBeInstanceOf(SandboxBusyError);
  });
});

describe("createSandboxClient().health", () => {
  it("returns the tools, or null when unreachable, non-200, or invalid schema", async () => {
    const ok = createSandboxClient({
      baseUrl: "http://s",
      token: "",
      fetch: respond(200, { status: "ok", tools: { npm: "11.0.0" } }),
    });
    await expect(ok.health()).resolves.toStrictEqual({ status: "ok", tools: { npm: "11.0.0" } });
    const down = createSandboxClient({
      baseUrl: "http://s",
      token: "",
      fetch: vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
    });
    await expect(down.health()).resolves.toBeNull();
    const status500 = createSandboxClient({
      baseUrl: "http://s",
      token: "",
      fetch: respond(500, { status: "ok", tools: {} }),
    });
    await expect(status500.health()).resolves.toBeNull();
    const badSchema = createSandboxClient({
      baseUrl: "http://s",
      token: "",
      fetch: respond(200, { status: "wrong" }),
    });
    await expect(badSchema.health()).resolves.toBeNull();
  });
});

describe(validateLockfile, () => {
  const lock = (version: string, lockfileVersion = 3) =>
    JSON.stringify({
      lockfileVersion,
      packages: {
        "": { dependencies: { "left-pad": "^1.3.0" } },
        "node_modules/left-pad": { version },
      },
    });
  const expectation: LockfileExpectation = {
    packageManager: "NPM",
    expectLockfile: "package-lock.json",
    inputFormatVersion: "3",
    importers: [
      {
        importer: "",
        ecosystem: "NPM",
        dependencies: [{ name: "left-pad", declared: "^1.3.0" }],
        expected: [{ name: "left-pad", version: "1.3.0" }],
      },
    ],
  };

  it("accepts a lockfile at the expected path, same format, targets resolved", () => {
    expect(() => {
      validateLockfile({ path: "package-lock.json", text: lock("1.3.0") }, expectation);
    }).not.toThrow();
  });

  it.each([
    ["another path", { path: "apps/x/package-lock.json", text: lock("1.3.0") }, "unexpected path"],
    [
      "another format",
      { path: "package-lock.json", text: lock("1.3.0", 2) },
      "format changed from 3 to 2",
    ],
    [
      "an unresolved target",
      { path: "package-lock.json", text: lock("1.2.0") },
      "resolves to 1.2.0",
    ],
    ["an unparsable file", { path: "package-lock.json", text: "{not json" }, "could not be parsed"],
  ])("rejects %s", (_label, result, message) => {
    expect(() => {
      validateLockfile(result, expectation);
    }).toThrow(message);
  });

  it("accepts a regenerated multi-document pnpm-lock.yaml", () => {
    const multiDocPnpm = [
      "---",
      "lockfileVersion: '9.0'",
      "importers:",
      "  .:",
      "    configDependencies: {}",
      "    packageManagerDependencies:",
      "      pnpm:",
      "        specifier: 12.16.1",
      "        version: 12.16.1",
      "---",
      "lockfileVersion: '9.0'",
      "importers:",
      "  .:",
      "    dependencies:",
      "      zod:",
      "        specifier: 4.6.7",
      "        version: 4.6.7",
      "",
    ].join("\n");
    expect(() => {
      validateLockfile(
        { path: "pnpm-lock.yaml", text: multiDocPnpm },
        {
          packageManager: "PNPM",
          expectLockfile: "pnpm-lock.yaml",
          inputFormatVersion: "9.0",
          importers: [
            {
              importer: ".",
              ecosystem: "NPM",
              dependencies: [{ name: "zod", declared: "4.6.7" }],
              expected: [{ name: "zod", version: "4.6.7" }],
            },
          ],
        },
      );
    }).not.toThrow();
  });

  it("validates pnpm-workspace.yaml catalog entries including duplicate names across catalogs and optional unused entries", () => {
    const catalogLock = [
      "lockfileVersion: '9.0'",
      "catalogs:",
      "  default:",
      "    react:",
      "      specifier: ^18.3.1",
      "      version: 18.3.1",
      "  react19:",
      "    react:",
      "      specifier: ^19.1.0",
      "      version: 19.1.0",
      "",
    ].join("\n");

    expect(() => {
      validateLockfile(
        { path: "pnpm-lock.yaml", text: catalogLock },
        {
          packageManager: "PNPM",
          expectLockfile: "pnpm-lock.yaml",
          inputFormatVersion: "9.0",
          importers: [
            {
              importer: PNPM_CATALOG_IMPORTER,
              ecosystem: "NPM",
              dependencies: [
                { name: "react", declared: "^18.3.1", group: "catalog" },
                { name: "react", declared: "^19.1.0", group: "catalog:react19" },
                { name: "unused", declared: "^2.0.0", group: "catalog" },
              ],
              expected: [
                { name: "react", version: "18.3.1", group: "catalog", optionalInLockfile: false },
                {
                  name: "react",
                  version: "19.1.0",
                  group: "catalog:react19",
                  optionalInLockfile: false,
                },
                { name: "unused", version: "2.0.0", group: "catalog", optionalInLockfile: true },
              ],
            },
          ],
        },
      );
    }).not.toThrow();

    expect(() => {
      validateLockfile(
        { path: "pnpm-lock.yaml", text: catalogLock },
        {
          packageManager: "PNPM",
          expectLockfile: "pnpm-lock.yaml",
          inputFormatVersion: "9.0",
          importers: [
            {
              importer: PNPM_CATALOG_IMPORTER,
              ecosystem: "NPM",
              dependencies: [{ name: "react", declared: "^19.2.0", group: "catalog:react19" }],
              expected: [
                {
                  name: "react",
                  version: "19.2.0",
                  group: "catalog:react19",
                  optionalInLockfile: false,
                },
              ],
            },
          ],
        },
      );
    }).toThrow("react resolves to 19.1.0 instead of 19.2.0");
  });
});
