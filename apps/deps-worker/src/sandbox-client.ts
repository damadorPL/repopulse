import {
  compareVersions,
  lockRequestSchema,
  lockResponseSchema,
  MAX_LOCKFILE_BYTES,
  MAX_SANDBOX_BODY_BYTES,
  PNPM_CATALOG_IMPORTER,
  pnpmCatalogLockfileKey,
  readLockfile,
  sandboxHealthSchema,
} from "@repopulse/deps";
import type {
  DependencyEcosystem,
  LockErrorCode,
  LockRequest,
  PackageManager,
  SandboxHealth,
} from "@repopulse/deps";

import { SandboxBusyError } from "./sandbox-busy-error.js";
import { SandboxUnavailableError } from "./sandbox-unavailable-error.js";

export { SandboxBusyError } from "./sandbox-busy-error.js";
export { SandboxUnavailableError } from "./sandbox-unavailable-error.js";

/**
 * HTTP client of `deps-sandbox`: `POST /v1/lock` with the bearer token, a timeout above the
 * sandbox's own (300 s), zod validation of the response, plus the worker-side checks of the returned lockfile.
 * The token is never logged and never part of an error message.
 */

/** Above `DEPS_SANDBOX_TIMEOUT_MS` (300 s), so the sandbox reports its own timeout first. */
const SANDBOX_LOCK_TIMEOUT_MS = 330_000;
const SANDBOX_HEALTH_TIMEOUT_MS = 3000;
/** base64 inflates by 4/3; plus JSON framing. */
const MAX_RESPONSE_BYTES = Math.ceil((MAX_LOCKFILE_BYTES * 4) / 3) + 64 * 1024;

/**
 * The sandbox could not produce a lockfile (`ok: false`), or its lockfile failed validation. Permanent. `message`
 * is user-safe; `stderrTail` goes to the job log only, never into a PR or an SSE event.
 */
export class SandboxLockError extends Error {
  readonly code: LockErrorCode | "INVALID_LOCKFILE";
  readonly stderrTail: string;

  constructor(code: LockErrorCode | "INVALID_LOCKFILE", message: string, stderrTail = "") {
    super(message);
    this.name = "SandboxLockError";
    this.code = code;
    this.stderrTail = stderrTail;
  }
}

const USER_MESSAGES: Record<LockErrorCode, string> = {
  BAD_REQUEST: "The lockfile sandbox rejected the request.",
  UNAUTHORIZED: "The lockfile sandbox rejected the worker's token (check DEPS_SANDBOX_TOKEN).",
  BUSY: "The lockfile sandbox is busy.",
  TOO_LARGE: "The project is too large for lockfile regeneration.",
  UNSUPPORTED_REGISTRY:
    "The project uses a custom package registry, which lockfile regeneration does not support.",
  UNSUPPORTED_TOOL_VERSION:
    "The project needs a package manager version the sandbox does not provide.",
  TIMEOUT: "Regenerating the lockfile timed out.",
  COMMAND_FAILED: "The package manager could not regenerate the lockfile with these versions.",
  LOCKFILE_MISSING: "The package manager did not write a lockfile.",
  INTERNAL: "The lockfile sandbox failed.",
};

export interface SandboxClient {
  /** Returns the new lockfile text (decoded); throws the errors above. */
  lock: (request: LockRequest, signal?: AbortSignal) => Promise<{ path: string; text: string }>;
  /** `GET /health`; `null` when unreachable or malformed. */
  health: () => Promise<SandboxHealth | null>;
}

export interface SandboxClientOptions {
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_BUSY_RETRY_AFTER_SECONDS = 10;

const parseRetryAfterSeconds = (
  response: Response,
  fallback = DEFAULT_BUSY_RETRY_AFTER_SECONDS,
): number => {
  const raw = response.headers.get("retry-after")?.trim();
  if (raw === undefined || raw.length === 0) {
    return fallback;
  }
  if (/^\d+$/u.test(raw)) {
    const seconds = Number(raw);
    return Number.isFinite(seconds) && seconds > 0 ? seconds : fallback;
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    const diffSec = Math.ceil((dateMs - Date.now()) / 1000);
    return diffSec > 0 ? diffSec : fallback;
  }
  return fallback;
};

const withTimeout = (ms: number, signal?: AbortSignal): AbortSignal => {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
};

export const createSandboxClient = (options: SandboxClientOptions): SandboxClient => {
  const fetchImpl = options.fetch ?? fetch;
  const base = options.baseUrl.replace(/\/+$/u, "");

  return {
    async lock(request, signal) {
      const parsed = lockRequestSchema.safeParse(request);
      if (!parsed.success) {
        throw new SandboxLockError("BAD_REQUEST", "The lockfile request is invalid.");
      }
      const body = JSON.stringify(parsed.data);
      if (Buffer.byteLength(body) > MAX_SANDBOX_BODY_BYTES) {
        throw new SandboxLockError("TOO_LARGE", USER_MESSAGES.TOO_LARGE);
      }
      let response: Response;
      try {
        response = await fetchImpl(`${base}/v1/lock`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${options.token}` },
          body,
          signal: withTimeout(options.timeoutMs ?? SANDBOX_LOCK_TIMEOUT_MS, signal),
        });
      } catch (error) {
        if (signal?.aborted === true) {
          throw error;
        }
        const timedOut =
          error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
        throw new SandboxUnavailableError(
          timedOut
            ? "The lockfile sandbox did not answer in time."
            : "The lockfile sandbox is unreachable.",
        );
      }

      const text = await response.text();
      if (text.length > MAX_RESPONSE_BYTES) {
        throw new SandboxLockError("INVALID_LOCKFILE", "The regenerated lockfile is too large.");
      }
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        if (response.status === 503) {
          throw new SandboxBusyError(parseRetryAfterSeconds(response));
        }
        throw new SandboxUnavailableError(
          `The lockfile sandbox answered HTTP ${response.status} without a valid body.`,
        );
      }
      const result = lockResponseSchema.safeParse(json);
      if (!result.success) {
        if (response.status === 503) {
          throw new SandboxBusyError(parseRetryAfterSeconds(response));
        }
        throw new SandboxUnavailableError(
          `The lockfile sandbox answered HTTP ${response.status} outside the contract.`,
        );
      }
      const { data } = result;
      if (!data.ok) {
        if (data.code === "BUSY") {
          throw new SandboxBusyError(parseRetryAfterSeconds(response));
        }
        throw new SandboxLockError(data.code, USER_MESSAGES[data.code], data.stderrTail);
      }
      if (!response.ok) {
        throw new SandboxUnavailableError(`The lockfile sandbox answered HTTP ${response.status}.`);
      }
      const bytes = Buffer.from(data.lockfile.contentBase64, "base64");
      if (bytes.byteLength > MAX_LOCKFILE_BYTES) {
        throw new SandboxLockError("INVALID_LOCKFILE", "The regenerated lockfile is too large.");
      }
      return { path: data.lockfile.path, text: bytes.toString("utf-8") };
    },

    async health() {
      try {
        const response = await fetchImpl(`${base}/health`, {
          signal: AbortSignal.timeout(SANDBOX_HEALTH_TIMEOUT_MS),
        });
        if (!response.ok) {
          return null;
        }
        const parsed = sandboxHealthSchema.safeParse(await response.json());
        return parsed.success ? parsed.data : null;
      } catch {
        return null;
      }
    },
  };
};

export interface LockfileExpectation {
  packageManager: PackageManager;
  /** The lockfile path the request asked for. */
  expectLockfile: string;
  /** `formatVersion` read from the current lockfile (must be kept). */
  inputFormatVersion: string | null;
  /** Each importer (manifest) whose planned upgrades must resolve to their targets. */
  importers: readonly {
    importer: string;
    ecosystem: DependencyEcosystem;
    dependencies: readonly { name: string; declared: string; group?: string }[];
    expected: readonly {
      name: string;
      version: string;
      group?: string;
      optionalInLockfile?: boolean;
    }[];
  }[];
}

const failLockfileValidation: (detail: string) => never = (detail) => {
  throw new SandboxLockError(
    "INVALID_LOCKFILE",
    `The regenerated lockfile was rejected: ${detail}.`,
  );
};

/**
 * Worker-side validation of a sandbox lockfile: only the expected path, ≤ 20 MiB, parses with
 * `readLockfile`, the same format version as the input, and every planned dependency resolves to its target.
 * Throws {@link SandboxLockError} (`INVALID_LOCKFILE`) otherwise.
 */
export const validateLockfile = (
  result: { path: string; text: string },
  expectation: LockfileExpectation,
): void => {
  if (result.path !== expectation.expectLockfile) {
    failLockfileValidation(`unexpected path ${JSON.stringify(result.path)}`);
  }
  if (Buffer.byteLength(result.text) > MAX_LOCKFILE_BYTES) {
    failLockfileValidation("it is larger than 20 MiB");
  }
  for (const importer of expectation.importers) {
    const read = readLockfile({
      packageManager: expectation.packageManager,
      lockfilePath: expectation.expectLockfile,
      text: result.text,
      importer: importer.importer,
      dependencies: importer.dependencies,
    });
    if (read.warnings.length > 0) {
      failLockfileValidation("it could not be parsed");
    }
    if (read.formatVersion !== expectation.inputFormatVersion) {
      failLockfileValidation(
        `its format changed from ${expectation.inputFormatVersion ?? "unknown"} to ${read.formatVersion ?? "unknown"}`,
      );
    }
    for (const planned of importer.expected) {
      const lookupKey =
        importer.importer === PNPM_CATALOG_IMPORTER && planned.group !== undefined
          ? pnpmCatalogLockfileKey(planned.group, planned.name)
          : planned.name;
      const resolved = read.versions.get(lookupKey);
      if (resolved === undefined || resolved.length === 0) {
        if (planned.optionalInLockfile === true) {
          continue;
        }
        failLockfileValidation(`${planned.name} resolves to nothing instead of ${planned.version}`);
      }
      if (compareVersions(importer.ecosystem, resolved, planned.version) !== 0) {
        failLockfileValidation(
          `${planned.name} resolves to ${resolved} instead of ${planned.version}`,
        );
      }
    }
  }
};
