import { describe, expect, it } from "vitest";

import { partitionStagedFiles, runPreCommitLint } from "../pre-commit-lint.ts";

describe("pre-commit-lint", () => {
  it("partitions staged files into format and lint buckets while skipping ignored paths", () => {
    const result = partitionStagedFiles([
      "apps/web/src/app/page.tsx",
      "apps/web/src/app/globals.css",
      "packages/db/prisma/migrations/migration_lock.toml",
      "apps/web/package.json",
      "oxlint.config.ts",
      "README.md",
      "docs/CODING_STANDARDS.md",
      "CHANGELOG.md",
      "pnpm-lock.yaml",
      "packages/db/src/generated/prisma/index.ts",
      "apps/web/next-env.d.ts",
      "apps/web/public/logo.png",
      "packages/db/prisma/migrations/20261127_init/migration.sql",
      "./scripts/verify.ts",
      "scripts/verify.ts",
    ]);

    expect(result).toStrictEqual({
      formatFiles: [
        "apps/web/src/app/page.tsx",
        "apps/web/src/app/globals.css",
        "packages/db/prisma/migrations/migration_lock.toml",
        "apps/web/package.json",
        "oxlint.config.ts",
        "README.md",
        "scripts/verify.ts",
      ],
      lintFiles: ["apps/web/src/app/page.tsx", "oxlint.config.ts", "scripts/verify.ts"],
      hasManifestChange: true,
    });
  });

  it("skips tool execution when no staged files match", () => {
    const calls: (readonly string[])[] = [];
    const logs: string[] = [];
    const exitCode = runPreCommitLint({
      cwd: "/repo",
      getStaged: () => ["docs/README.md", "CHANGELOG.md"],
      runner: (args) => {
        calls.push(args);
        return 0;
      },
      log: (msg) => {
        logs.push(msg);
      },
    });

    expect(exitCode).toBe(0);
    expect(calls).toStrictEqual([]);
    expect(logs).toStrictEqual(["[pre-commit] No staged code or config files to format/lint."]);
  });

  it("runs oxfmt --check and oxlint on web files", () => {
    const webCalls: (readonly string[])[] = [];
    const webOk = runPreCommitLint({
      cwd: "/repo",
      getStaged: () => ["apps/web/src/app/page.tsx", "apps/web/src/app/globals.css"],
      runner: (args) => {
        webCalls.push(args);
        return 0;
      },
      log: () => {},
    });
    expect(webOk).toBe(0);
    expect(webCalls).toStrictEqual([
      ["oxfmt", "--check", "apps/web/src/app/page.tsx", "apps/web/src/app/globals.css"],
      ["oxlint", "apps/web/src/app/page.tsx"],
    ]);
  });

  it("runs sherif when package.json manifests are staged", () => {
    const manifestCalls: (readonly string[])[] = [];
    const manifestOk = runPreCommitLint({
      cwd: "/repo",
      getStaged: () => ["apps/web/package.json"],
      runner: (args) => {
        manifestCalls.push(args);
        return 0;
      },
      log: () => {},
    });
    expect(manifestOk).toBe(0);
    expect(manifestCalls).toStrictEqual([
      ["oxfmt", "--check", "apps/web/package.json"],
      ["sherif", "--fail-on-warnings"],
    ]);
  });

  it("runs oxfmt --check and oxlint on script files", () => {
    const scriptCalls: (readonly string[])[] = [];
    const scriptOk = runPreCommitLint({
      cwd: "/repo",
      getStaged: () => ["scripts/verify.ts"],
      runner: (args) => {
        scriptCalls.push(args);
        return 0;
      },
      log: () => {},
    });
    expect(scriptOk).toBe(0);
    expect(scriptCalls).toStrictEqual([
      ["oxfmt", "--check", "scripts/verify.ts"],
      ["oxlint", "scripts/verify.ts"],
    ]);
  });

  it("returns non-zero exit code when oxlint fails", () => {
    const failCalls: (readonly string[])[] = [];
    const failed = runPreCommitLint({
      cwd: "/repo",
      getStaged: () => ["apps/web/src/app/page.tsx", "apps/web/src/app/globals.css"],
      runner: (args) => {
        failCalls.push(args);
        return args[0] === "oxlint" ? 1 : 0;
      },
      log: () => {},
    });
    expect(failed).toBe(1);
    expect(failCalls).toHaveLength(2);
  });
});
