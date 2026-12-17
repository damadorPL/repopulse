/**
 * Contract between `apps/deps-worker` (client) and `apps/deps-sandbox` (server).
 * Validated with zod on both sides. The sandbox never sees tokens: only manifests, lockfiles and workspace files.
 *
 * `POST /v1/lock` with `Authorization: Bearer <DEPS_SANDBOX_TOKEN>`.
 */
import { z } from "zod";

import { MAX_SANDBOX_FILES } from "./limits.js";

/** Package managers whose lockfile the sandbox can regenerate. */
export const SANDBOX_PACKAGE_MANAGERS = ["NPM", "PNPM", "BUN", "UV", "POETRY"] as const;
export type SandboxPackageManager = (typeof SANDBOX_PACKAGE_MANAGERS)[number];

/** Repo-relative POSIX path: no leading `/`, no `..` segment, no backslash, no NUL. */
const relativePath = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (p) =>
      !p.startsWith("/") &&
      !p.includes("\\") &&
      !p.includes("\0") &&
      !/^[A-Za-z]:/u.test(p) &&
      p.split("/").every((segment) => segment !== ".." && segment !== "." && segment !== ""),
    { error: "must be a normalized repo-relative path" },
  );

/** `""` = repository root. */
const workdirPath = z.union([z.literal(""), relativePath]);

export const sandboxFileSchema = z.strictObject({ path: relativePath, contentBase64: z.string() });

export const lockRequestSchema = z.strictObject({
  packageManager: z.enum(SANDBOX_PACKAGE_MANAGERS),
  /** Workspace root (where the lockfile lives), relative to the uploaded tree. */
  workdir: workdirPath,
  files: z.array(sandboxFileSchema).min(1).max(MAX_SANDBOX_FILES),
  /** Planned upgrades (uv: `--upgrade-package name==version`; npm / pnpm: `update <name>…` when non-empty). */
  upgrade: z
    .array(
      z.strictObject({ name: z.string().min(1).max(214), version: z.string().min(1).max(128) }),
    )
    .max(1000),
  /**
   * `true` when ranges stay unchanged (`LOCKFILE_ONLY` or any planned update keeps `newDeclared === declared`):
   * npm / pnpm / bun / poetry run `update <name>…` instead of `install` / `lock`.
   */
  lockfileOnly: z.boolean().default(false),
  /** Repo-relative path of the lockfile the worker expects back (e.g. `pnpm-lock.yaml`, `apps/x/uv.lock`). */
  expectLockfile: relativePath,
  /**
   * Optional exact-pinned manifest overrides written for step 1 so range-based package managers
   * (`NPM`, `PNPM`, `BUN`, `POETRY`) resolve each planned upgrade to its exact target version instead
   * of a newer in-range version blocked by policy. The original `files` manifests are restored before
   * step 2 to sync lockfile specifiers / hashes without upgrading past the pinned versions.
   */
  pinnedFiles: z.array(sandboxFileSchema).max(MAX_SANDBOX_FILES).default([]),
});
export type LockRequest = z.input<typeof lockRequestSchema>;
export type ParsedLockRequest = z.output<typeof lockRequestSchema>;

export const LOCK_ERROR_CODES = [
  "BAD_REQUEST",
  "UNAUTHORIZED",
  "BUSY",
  "TOO_LARGE",
  "UNSUPPORTED_REGISTRY",
  "UNSUPPORTED_TOOL_VERSION",
  "TIMEOUT",
  "COMMAND_FAILED",
  "LOCKFILE_MISSING",
  "INTERNAL",
] as const;
export type LockErrorCode = (typeof LOCK_ERROR_CODES)[number];

export const lockResponseSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), lockfile: sandboxFileSchema }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum(LOCK_ERROR_CODES),
    /** Sanitized tail of the tool's stderr (≤ 2 KB). Goes to the job log, never into a PR. */
    stderrTail: z.string().max(4096).default(""),
  }),
]);
export type ParsedLockResponse = z.output<typeof lockResponseSchema>;

/** `GET /health` (no auth). */
export const sandboxHealthSchema = z.object({
  status: z.literal("ok"),
  tools: z.record(z.string(), z.string()),
});
export type SandboxHealth = z.infer<typeof sandboxHealthSchema>;
