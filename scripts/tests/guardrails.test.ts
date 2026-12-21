import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { runGuardrailsCli } from "../guardrails.ts";
import {
  evaluateFile,
  evaluateRepoMigrationsDir,
  evaluateStagedEnvPaths,
  evaluateStagedMigrationEntries,
  isLineIgnored,
  parseGitNameStatus,
  parseIgnoreDirective,
} from "../guardrails/rules.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

const evalRel = (relPath: string, content: string) =>
  evaluateFile({ repoRoot: REPO_ROOT, relPath, content });

describe("guardrail file rules", () => {
  it("enforces deps/pinned-versions across root, apps, and packages manifests", () => {
    const caretViolations = evalRel(
      "apps/web/package.json",
      JSON.stringify(
        {
          name: "@repopulse/web",
          dependencies: { react: "^19.3.1", zod: "catalog:" },
          devDependencies: { vitest: "~5.1.2" },
        },
        null,
        2,
      ),
    );
    expect(caretViolations.map((v) => v.ruleId)).toStrictEqual([
      "deps/pinned-versions",
      "deps/pinned-versions",
    ]);

    const rootOptionalPeer = evalRel(
      "package.json",
      JSON.stringify(
        {
          name: "repopulse",
          optionalDependencies: { fsevents: "^2.3.3" },
          peerDependencies: { typescript: "~7.0.2" },
        },
        null,
        2,
      ),
    );
    expect(rootOptionalPeer.map((v) => v.ruleId)).toStrictEqual([
      "deps/pinned-versions",
      "deps/pinned-versions",
    ]);

    const npmAliasRange = evalRel(
      "packages/deps/package.json",
      JSON.stringify(
        {
          dependencies: {
            alias: "npm:semver@^7.8.6",
          },
        },
        null,
        2,
      ),
    );
    expect(npmAliasRange.map((v) => v.ruleId)).toStrictEqual(["deps/pinned-versions"]);

    const cleanManifest = evalRel(
      "packages/deps/package.json",
      JSON.stringify(
        {
          dependencies: {
            "@repopulse/tsconfig": "workspace:*",
            semver: "catalog:",
            yaml: "2.9.1",
            alias: "npm:smol-toml@1.9.1",
          },
        },
        null,
        2,
      ),
    );
    expect(cleanManifest).toStrictEqual([]);

    const extendedRangeViolations = evalRel(
      "apps/web/package.json",
      JSON.stringify(
        {
          dependencies: {
            a: "*",
            b: "latest",
            c: ">=1.0.0",
            d: "1.2.x",
            e: "1.0.0 - 2.0.0",
            f: "1.0.0 || 2.0.0",
            g: "catalog:^bad",
          },
        },
        null,
        2,
      ),
    );
    expect(extendedRangeViolations.map((v) => v.ruleId)).toStrictEqual(
      Array.from({ length: 7 }, () => "deps/pinned-versions"),
    );
  });

  it("enforces deps/pinned-versions in pnpm-workspace.yaml", () => {
    const workspaceYamlViolations = evalRel(
      "pnpm-workspace.yaml",
      [
        "catalog:",
        '  typescript: "7.0.2"',
        "  vitest: ^5.1.2",
        "overrides:",
        "  effect: ~3.22.5",
      ].join("\n"),
    );
    expect(workspaceYamlViolations.map((v) => v.ruleId)).toStrictEqual([
      "deps/pinned-versions",
      "deps/pinned-versions",
    ]);

    const entriesYamlViolations = evalRel(
      "pnpm-workspace.yaml",
      [
        "catalog:",
        "  unused: prune",
        "  entries:",
        '    typescript: "7.1.2"',
        "    vitest: ^5.1.2",
      ].join("\n"),
    );
    expect(entriesYamlViolations.map((v) => v.ruleId)).toStrictEqual(["deps/pinned-versions"]);
  });

  it("enforces security/no-raw-sql-unsafe and supports guardrail-ignore", () => {
    const rawViolations = evalRel(
      "apps/web/src/server/bad-query.ts",
      'await prisma.$queryRawUnsafe("SELECT 1");\nawait prisma.$executeRawUnsafe("DELETE FROM t");\n',
    );
    expect(rawViolations.map((v) => v.ruleId)).toStrictEqual([
      "security/no-raw-sql-unsafe",
      "security/no-raw-sql-unsafe",
    ]);

    const suppressed = evalRel(
      "apps/web/src/server/ok-query.ts",
      '// guardrail-ignore: security/no-raw-sql-unsafe — static DDL migration check\nawait prisma.$queryRawUnsafe("SELECT 1");\n',
    );
    expect(suppressed).toStrictEqual([]);

    expect(
      evalRel("apps/web/src/server/safe.test.ts", 'await prisma.$queryRawUnsafe("SELECT 1");\n'),
    ).toStrictEqual([]);
    expect(
      evalRel(
        "packages/db/src/generated/prisma/client.ts",
        'await prisma.$queryRawUnsafe("SELECT 1");\n',
      ),
    ).toStrictEqual([]);
    expect(
      evalRel("apps/web/src/server/safe.ts", "await prisma.$queryRaw`SELECT 1`;\n"),
    ).toStrictEqual([]);
  });

  it("enforces security/no-hardcoded-secrets outside test files and allows suppression", () => {
    const pemCases = [
      "-----BEGIN PRIVATE KEY-----",
      "-----BEGIN RSA PRIVATE KEY-----",
      "-----BEGIN EC PRIVATE KEY-----",
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      "-----BEGIN DSA PRIVATE KEY-----",
    ];
    for (const header of pemCases) {
      expect(
        evalRel("apps/worker/src/auth/key.ts", `const key = "${header}";\n`).map((v) => v.ruleId),
      ).toContain("security/no-hardcoded-secrets");
    }

    expect(
      evalRel(
        "apps/worker/src/auth/key.ts",
        '// guardrail-ignore: security/no-hardcoded-secrets -- format parser header check\nconst header = "-----BEGIN RSA PRIVATE KEY-----";\n',
      ),
    ).toStrictEqual([]);

    expect(
      evalRel(
        "packages/github/src/app.test.ts",
        'const pem = "-----BEGIN RSA PRIVATE KEY-----\\nsecret";\n',
      ),
    ).toStrictEqual([]);

    expect(
      evalRel(
        "apps/web/src/components/admin/github-app-settings.tsx",
        'placeholder={"-----BEGIN RSA PRIVATE KEY-----\\n…\\n-----END RSA PRIVATE KEY-----"}\n',
      ),
    ).toStrictEqual([]);

    expect(
      evalRel(
        "apps/web/src/lib/leak.ts",
        'const tok = "ghp_abcdefghijklmnopqrstuvwxyz1234567890";\n',
      ).map((v) => v.ruleId),
    ).toStrictEqual(["security/no-hardcoded-secrets"]);
    expect(
      evalRel(
        "apps/web/src/lib/leak2.ts",
        'const pat = "github_pat_11AAAAAA_abcdefghijklmnopqrstuvwxyz";\n',
      ).map((v) => v.ruleId),
    ).toStrictEqual(["security/no-hardcoded-secrets"]);
  });

  it("enforces security/no-env-files for staged .env paths", () => {
    const envEntries = parseGitNameStatus(
      "A\t.env\nM\tapps/web/.env.local\nA\t.env.example\nD\t.env.old\n",
    );
    expect(evaluateStagedEnvPaths(envEntries).map((v) => v.filePath)).toStrictEqual([
      ".env",
      "apps/web/.env.local",
    ]);
  });

  it("enforces migrations/folder-naming for directories and migration files", () => {
    expect(
      evalRel(
        "packages/db/prisma/migrations/bad-folder/migration.sql",
        "CREATE TABLE test (id int);\n",
      ).map((v) => v.ruleId),
    ).toContain("migrations/folder-naming");

    expect(
      evalRel(
        "packages/db/prisma/migrations/20261127180000_valid_name/migration.sql",
        "CREATE TABLE test (id int);\n",
      ),
    ).toStrictEqual([]);

    expect(
      evalRel("packages/db/prisma/migrations/migration_lock.toml", 'provider = "postgresql"\n'),
    ).toStrictEqual([]);

    const tempRoot = mkdtempSync(path.join(tmpdir(), "repopulse-mig-test-"));
    try {
      const migBase = path.join(tempRoot, "packages/db/prisma/migrations");
      mkdirSync(path.join(migBase, "20261127180000_valid_init"), { recursive: true });
      mkdirSync(path.join(migBase, "invalid_folder"), { recursive: true });
      writeFileSync(
        path.join(migBase, "migration_lock.toml"),
        'provider = "postgresql"\n',
        "utf-8",
      );

      const dirViolations = evaluateRepoMigrationsDir(tempRoot);
      expect(dirViolations).toHaveLength(1);
      expect(dirViolations[0]?.ruleId).toBe("migrations/folder-naming");
      expect(dirViolations[0]?.filePath).toBe("packages/db/prisma/migrations/invalid_folder");
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("enforces migrations/no-shipped-migration-edits on staged M/D/R entries and allows A and pre-baseline retirement", () => {
    const rawStatus = [
      "A\tpackages/db/prisma/migrations/20261129000000_brand_new/migration.sql",
      "M\tpackages/db/prisma/migrations/20261128000000_init/migration.sql",
      "D\tpackages/db/prisma/migrations/20261128120000_extra/migration.sql",
      "R100\tpackages/db/prisma/migrations/20261128090000_tag_tracking/migration.sql\tpackages/db/prisma/migrations/20261128090000_tag_renamed/migration.sql",
      "D\tpackages/db/prisma/migrations/20261031120000_release_backfill/migration.sql",
      "R100\tpackages/db/prisma/migrations/20261031000000_init/migration.sql\tpackages/db/prisma/migrations/20261128000000_init/migration.sql",
      "M\tpackages/db/prisma/schema.prisma",
    ].join("\n");

    const entries = parseGitNameStatus(rawStatus);
    const violations = evaluateStagedMigrationEntries(entries);
    expect(violations).toHaveLength(3);
    expect(
      violations.every((v) => v.ruleId === "migrations/no-shipped-migration-edits"),
    ).toBeTruthy();
    expect(violations.map((v) => v.filePath)).toStrictEqual([
      "packages/db/prisma/migrations/20261128000000_init/migration.sql",
      "packages/db/prisma/migrations/20261128120000_extra/migration.sql",
      "packages/db/prisma/migrations/20261128090000_tag_tracking/migration.sql",
    ]);

    const cleanEntries = parseGitNameStatus(
      "A\tpackages/db/prisma/migrations/20261129000000_new_migration/migration.sql\nM\tapps/web/src/app/page.tsx\n",
    );
    expect(evaluateStagedMigrationEntries(cleanEntries)).toStrictEqual([]);
  });

  it("enforces arch/workspace-dep-isolation boundaries", () => {
    expect(
      evalRel(
        "packages/deps/package.json",
        JSON.stringify({
          dependencies: { "@repopulse/db": "workspace:*", "@octokit/rest": "21.0.0" },
        }),
      ).map((v) => v.ruleId),
    ).toStrictEqual(["arch/workspace-dep-isolation", "arch/workspace-dep-isolation"]);

    expect(
      evalRel(
        "packages/notifications/package.json",
        JSON.stringify({ dependencies: { "@repopulse/db": "workspace:*" } }),
      ).map((v) => v.ruleId),
    ).toStrictEqual(["arch/workspace-dep-isolation"]);

    expect(
      evalRel(
        "apps/worker/package.json",
        JSON.stringify({
          files: ["dist"],
          dependencies: { "@repopulse/deps-worker": "workspace:*" },
        }),
      ).map((v) => v.ruleId),
    ).toStrictEqual(["arch/workspace-dep-isolation"]);

    expect(
      evalRel(
        "apps/deps-worker/package.json",
        JSON.stringify({
          files: ["dist"],
          devDependencies: { "@repopulse/worker": "workspace:*" },
        }),
      ).map((v) => v.ruleId),
    ).toStrictEqual(["arch/workspace-dep-isolation"]);

    expect(
      evalRel(
        "packages/deps/package.json",
        JSON.stringify({ dependencies: { semver: "catalog:", zod: "catalog:" } }),
      ),
    ).toStrictEqual([]);
  });

  it("forbids packages/* from depending on apps/* and enforces deps-sandbox isolation", () => {
    expect(
      evalRel(
        "packages/github/package.json",
        JSON.stringify({ dependencies: { "@repopulse/web": "workspace:*" } }),
      ).map((v) => v.ruleId),
    ).toStrictEqual(["arch/workspace-dep-isolation"]);

    expect(
      evalRel(
        "apps/deps-sandbox/package.json",
        JSON.stringify({
          files: ["dist"],
          dependencies: { "@repopulse/db": "workspace:*", "@repopulse/github": "workspace:*" },
        }),
      ).map((v) => v.ruleId),
    ).toStrictEqual(["arch/workspace-dep-isolation", "arch/workspace-dep-isolation"]);
  });

  it("checks migration immutability against --base <ref> in git history", () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), "repopulse-base-test-"));
    try {
      const git = (args: string[]) =>
        execFileSync("git", args, { cwd: tempRoot, encoding: "utf-8" });
      git(["init", "-q"]);
      git(["config", "user.email", "test@repopulse.local"]);
      git(["config", "user.name", "Test"]);
      const migDir = path.join(tempRoot, "packages/db/prisma/migrations/20261128000000_init");
      mkdirSync(migDir, { recursive: true });
      writeFileSync(path.join(migDir, "migration.sql"), "CREATE TABLE a (id int);\n", "utf-8");
      git(["add", "."]);
      git(["commit", "-q", "-m", "init"]);
      const baseSha = git(["rev-parse", "HEAD"]).trim();

      writeFileSync(path.join(migDir, "migration.sql"), "CREATE TABLE a (id bigint);\n", "utf-8");
      git(["add", "."]);
      git(["commit", "-q", "-m", "edit shipped migration"]);

      expect(runGuardrailsCli(["--base", baseSha], tempRoot)).toBe(1);
      expect(runGuardrailsCli(["--base=HEAD"], tempRoot)).toBe(0);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("parses guardrail-ignore directives with em-dash or double-hyphen and >=5 non-ws chars", () => {
    expect(parseIgnoreDirective("// guardrail-ignore: security/no-raw-sql-unsafe — ok")).toBeNull();
    expect(
      parseIgnoreDirective("// guardrail-ignore: security/no-raw-sql-unsafe —     "),
    ).toBeNull();
    expect(
      parseIgnoreDirective("// guardrail-ignore: security/no-raw-sql-unsafe — static DDL"),
    ).toStrictEqual({
      ruleId: "security/no-raw-sql-unsafe",
      reason: "static DDL",
    });
    expect(
      parseIgnoreDirective("// guardrail-ignore: security/no-hardcoded-secrets -- fixture regex"),
    ).toStrictEqual({
      ruleId: "security/no-hardcoded-secrets",
      reason: "fixture regex",
    });
  });

  it("applies guardrail-ignore directives via isLineIgnored", () => {
    const lines = [
      "// guardrail-ignore: security/no-raw-sql-unsafe — intentional static query",
      'await prisma.$queryRawUnsafe("SELECT 1");',
    ];
    expect(isLineIgnored(lines, 1, "security/no-raw-sql-unsafe")).toBeTruthy();
    expect(isLineIgnored(lines, 1, "security/no-hardcoded-secrets")).toBeFalsy();
  });

  it("enforces docker/minimal-runtime on deployed manifests", () => {
    expect(
      evalRel(
        "apps/worker/package.json",
        JSON.stringify({ name: "@repopulse/worker", files: ["dist"] }),
      ),
    ).toStrictEqual([]);

    expect(
      evalRel("apps/worker/package.json", JSON.stringify({ name: "@repopulse/worker" })).map(
        (v) => v.ruleId,
      ),
    ).toStrictEqual(["docker/minimal-runtime"]);

    expect(
      evalRel(
        "apps/deps-worker/package.json",
        JSON.stringify({ name: "@repopulse/deps-worker", files: ["dist", "src"] }),
      ).map((v) => v.ruleId),
    ).toStrictEqual(["docker/minimal-runtime"]);
  });

  it("enforces docker/minimal-runtime on production Dockerfiles", () => {
    const validSandboxDockerfile = [
      "FROM node:26-trixie-slim AS base",
      `RUN npm install -g pnpm@12.26.0 "npm@\${NPM_VERSION}"`,
      "FROM node:26-trixie-slim AS runner-prep",
      "FROM scratch AS runner",
      "COPY --from=runner-prep / /",
      "COPY --from=installer /prod/deps-sandbox /app",
      "USER sandbox",
      'CMD ["node", "dist/server.js"]',
    ].join("\n");
    expect(evalRel("apps/deps-sandbox/Dockerfile", validSandboxDockerfile)).toStrictEqual([]);

    const invalidSandboxDockerfile = [
      "FROM node:26-trixie-slim AS base",
      "RUN npm install -g pnpm turbo@^2.0.0",
      "FROM node:26-trixie-slim AS runner",
      "RUN echo extra-layer",
      "COPY apps/deps-sandbox/src /app/src",
      "USER root",
    ].join("\n");
    const sandboxViolations = evalRel("apps/deps-sandbox/Dockerfile", invalidSandboxDockerfile);
    expect(sandboxViolations.map((v) => v.ruleId)).toStrictEqual([
      "docker/minimal-runtime",
      "docker/minimal-runtime",
      "docker/minimal-runtime",
      "docker/minimal-runtime",
      "docker/minimal-runtime",
      "docker/minimal-runtime",
      "docker/minimal-runtime",
    ]);

    const validAlpineDockerfile = [
      "FROM node:26-alpine AS runtime-prep",
      "FROM scratch AS runtime-base",
      "COPY --from=runtime-prep / /",
      "FROM runtime-base AS migrator",
      "COPY --from=build-migrator /prod/migrator ./",
      "USER node",
      "FROM runtime-base AS worker",
      "COPY --from=build-worker /prod/worker ./",
      "USER node",
      "FROM runtime-base AS deps-worker",
      "COPY --from=build-deps-worker /prod/deps-worker ./",
      "USER node",
      "FROM runtime-base AS web",
      "COPY --from=build-web /prod/web ./",
      "USER nextjs",
    ].join("\n");
    expect(evalRel("deploy/alpine/Dockerfile", validAlpineDockerfile)).toStrictEqual([]);
  });

  it("enforces react/compiler-clean across apps/web/src", () => {
    const cleanComponent = [
      'import { useState } from "react";',
      "export const Counter = () => {",
      "  const [count, setCount] = useState(0);",
      "  return <button onClick={() => setCount((n) => n + 1)}>{count}</button>;",
      "};",
    ].join("\n");
    expect(evalRel("apps/web/src/components/example.tsx", cleanComponent)).toStrictEqual([]);

    const refInRender = [
      'import { useRef } from "react";',
      "export const Bad = () => {",
      "  const ref = useRef(0);",
      "  ref.current = 1;",
      "  return <div>{ref.current}</div>;",
      "};",
    ].join("\n");
    const refViolations = evalRel("apps/web/src/components/bad.tsx", refInRender);
    expect(refViolations.map((v) => ({ ruleId: v.ruleId, line: v.line }))).toStrictEqual([
      { ruleId: "react/compiler-clean", line: 4 },
      { ruleId: "react/compiler-clean", line: 5 },
    ]);

    const optOut = [
      "export const Skipped = () => {",
      '  "use no memo";',
      "  return <div />;",
      "};",
    ].join("\n");
    expect(evalRel("apps/web/src/components/skip.tsx", optOut).map((v) => v.ruleId)).toStrictEqual([
      "react/compiler-clean",
    ]);

    const ignoredOptOut = [
      "export const Skipped = () => {",
      "  // guardrail-ignore: react/compiler-clean — intentional opt-out",
      '  "use no memo";',
      "  return <div />;",
      "};",
    ].join("\n");
    expect(evalRel("apps/web/src/components/skip.tsx", ignoredOptOut)).toStrictEqual([]);

    // Test files and files outside apps/web/src are not checked.
    expect(evalRel("apps/web/src/components/bad.test.tsx", refInRender)).toStrictEqual([]);
    expect(evalRel("packages/github/src/bad.tsx", refInRender)).toStrictEqual([]);

    // `.ts` hook file using React hooks and `"use no memo"` is also checked.
    const hookOptOutInTs = [
      'import { use, useState } from "react";',
      "export const useFlag = (p: Promise<boolean>) => {",
      '  "use no memo";',
      "  const [ready] = useState(() => use(p));",
      "  return ready;",
      "};",
    ].join("\n");
    expect(
      evalRel("apps/web/src/components/use-flag.ts", hookOptOutInTs).map((v) => v.ruleId),
    ).toStrictEqual(["react/compiler-clean"]);
  });

  it("enforces react/modern-patterns across apps/web/src", () => {
    const legacyPatterns = [
      "export const ProviderWrap = () => <MyContext.Provider value={1}>x</MyContext.Provider>;",
      "export const RefComp = React.forwardRef(() => null);",
      "export const MemoVal = () => React.useMemo(() => 1, []);",
      "export const CtxVal = () => React.useContext(MyContext);",
      'export const isBrowser = () => typeof window !== "undefined" && typeof document !== "undefined";',
    ].join("\n");
    const violations = evalRel("apps/web/src/components/legacy.tsx", legacyPatterns);
    expect(violations.map((v) => ({ ruleId: v.ruleId, line: v.line }))).toStrictEqual([
      { ruleId: "react/modern-patterns", line: 1 },
      { ruleId: "react/modern-patterns", line: 2 },
      { ruleId: "react/modern-patterns", line: 3 },
      { ruleId: "react/modern-patterns", line: 4 },
      { ruleId: "react/modern-patterns", line: 5 },
    ]);

    const cleanPatterns = [
      'import { use } from "react";',
      'import { browser } from "react-dom";',
      "export const ProviderWrap = () => <MyContext value={1}>x</MyContext>;",
      "export const BrowserOnly = () => { use(browser()); return <div />; };",
    ].join("\n");
    expect(evalRel("apps/web/src/components/modern.tsx", cleanPatterns)).toStrictEqual([]);

    const ignoredLegacy = [
      "// guardrail-ignore: react/modern-patterns — intentional non-render callback check",
      'export const hasDoc = () => typeof document !== "undefined";',
    ].join("\n");
    expect(evalRel("apps/web/src/components/callback.tsx", ignoredLegacy)).toStrictEqual([]);

    // Non-component server helper may check typeof window if needed, and test files are skipped.
    expect(
      evalRel("apps/web/src/server/env.ts", 'export const w = typeof window === "undefined";'),
    ).toStrictEqual([]);
    expect(evalRel("apps/web/src/components/legacy.test.tsx", legacyPatterns)).toStrictEqual([]);
  });

  it("enforces arch/client-bundle-boundaries for web client modules and browser-safe subpaths", () => {
    const badComponent = [
      'import { prisma } from "@repopulse/db";',
      'import { z } from "zod";',
      'import { smtpSchema } from "@/lib/smtp-schema";',
      "import {",
      "  getReleaseFeed,",
      '} from "@/server/queries/feed";',
      "import type {",
      "  FeedItem,",
      '} from "@/server/queries/feed";',
      "import {",
      "  markAllReadAction,",
      '} from "@/server/actions/release-state";',
    ].join("\n");
    const componentViolations = evalRel("apps/web/src/components/bad-client.tsx", badComponent);
    expect(componentViolations.map((v) => ({ ruleId: v.ruleId, line: v.line }))).toStrictEqual([
      { ruleId: "arch/client-bundle-boundaries", line: 1 },
      { ruleId: "arch/client-bundle-boundaries", line: 2 },
      { ruleId: "arch/client-bundle-boundaries", line: 3 },
      { ruleId: "arch/client-bundle-boundaries", line: 6 },
    ]);

    const badSharedLib = [
      'import { prisma } from "@repopulse/db";',
      'import { z } from "zod";',
      'import { doThingAction } from "@/server/actions/tags";',
      'import type { FeedItem } from "@/server/queries/feed";',
    ].join("\n");
    expect(
      evalRel("apps/web/src/lib/feed-filters.ts", badSharedLib).map((v) => ({
        ruleId: v.ruleId,
        line: v.line,
      })),
    ).toStrictEqual([
      { ruleId: "arch/client-bundle-boundaries", line: 1 },
      { ruleId: "arch/client-bundle-boundaries", line: 2 },
      { ruleId: "arch/client-bundle-boundaries", line: 3 },
    ]);

    // Server-only `lib/auth.ts` and `lib/*-schema.ts` are exempt.
    expect(
      evalRel(
        "apps/web/src/lib/auth.ts",
        'import { prisma } from "@repopulse/db";\nimport { admitNewGitHubUser } from "@/server/registration";\n',
      ),
    ).toStrictEqual([]);
    expect(evalRel("apps/web/src/lib/smtp-schema.ts", 'import { z } from "zod";\n')).toStrictEqual(
      [],
    );

    const badSubpath = [
      'import { createHmac } from "node:crypto";',
      'import Redis from "ioredis";',
      'import { Queue } from "bullmq";',
      'import nodemailer from "nodemailer";',
      'import { Octokit } from "@octokit/rest";',
      'import { prisma } from "@repopulse/db";',
    ].join("\n");
    expect(
      evalRel("packages/queue/src/events.ts", badSubpath).map((v) => ({
        ruleId: v.ruleId,
        line: v.line,
      })),
    ).toStrictEqual([
      { ruleId: "arch/client-bundle-boundaries", line: 1 },
      { ruleId: "arch/client-bundle-boundaries", line: 2 },
      { ruleId: "arch/client-bundle-boundaries", line: 3 },
      { ruleId: "arch/client-bundle-boundaries", line: 4 },
      { ruleId: "arch/client-bundle-boundaries", line: 5 },
      { ruleId: "arch/client-bundle-boundaries", line: 6 },
    ]);

    expect(
      evalRel("packages/github/src/watched-paths.ts", 'import { normalize } from "./text.js";\n'),
    ).toStrictEqual([]);
  });
});
