import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  evaluateFile,
  evaluateRepoMigrationsDir,
  evaluateStagedEnvPaths,
  evaluateStagedMigrationEntries,
  isGeneratedOrVendorPath,
  parseGitNameStatus,
  toPosixPath,
} from "./guardrails/rules.ts";
import type { GuardrailViolation } from "./guardrails/types.ts";

const getGitFileList = (repoRoot: string, args: string[]): string[] => {
  const out = execFileSync("git", args, { cwd: repoRoot, encoding: "utf-8" });
  return out
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map(toPosixPath);
};

const getStagedNameStatus = (repoRoot: string): string =>
  execFileSync("git", ["diff", "--cached", "--name-status"], {
    cwd: repoRoot,
    encoding: "utf-8",
  });

const getBaseDiffNameStatus = (repoRoot: string, baseRef: string): string =>
  execFileSync("git", ["diff", "--name-status", `${baseRef}...HEAD`], {
    cwd: repoRoot,
    encoding: "utf-8",
  });

const parseBaseArg = (argv: readonly string[]): { stagedOnly: boolean; baseRef: string | null } => {
  let stagedOnly = false;
  let baseRef: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === "--staged") {
      stagedOnly = true;
    } else if (arg === "--base") {
      i += 1;
      baseRef = argv[i] ?? null;
    } else if (arg.startsWith("--base=")) {
      const rawBase = arg.slice("--base=".length);
      baseRef = rawBase.length > 0 ? rawBase : null;
    }
  }
  return { stagedOnly, baseRef };
};

const isBinaryContent = (buffer: Buffer): boolean => {
  const sample = buffer.subarray(0, Math.min(buffer.length, 4096));
  return sample.includes(0);
};

const deduplicateViolations = (violations: readonly GuardrailViolation[]): GuardrailViolation[] => {
  const seen = new Set<string>();
  const unique: GuardrailViolation[] = [];

  for (const violation of violations) {
    if (violation.ruleId === "migrations/folder-naming") {
      const folderMatch = /^packages\/db\/prisma\/migrations\/(?<folder>[^/]+)/u.exec(
        violation.filePath,
      );
      const folderName = folderMatch?.groups?.folder;
      if (folderName !== undefined && folderName.length > 0) {
        const folderKey = `migrations/folder-naming:${folderName}`;
        if (seen.has(folderKey)) {
          continue;
        }
        seen.add(folderKey);
        unique.push(violation);
        continue;
      }
    }

    const key = `${violation.ruleId}\0${violation.filePath}\0${violation.line ?? ""}\0${violation.message}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    unique.push(violation);
  }

  return unique;
};

/** Run all repository guardrails across either staged files (`--staged`) or the workspace. */
export const runGuardrailsCli = (
  argv: readonly string[] = process.argv.slice(2),
  repoRoot: string = process.cwd(),
): number => {
  const { stagedOnly, baseRef } = parseBaseArg(argv);

  const candidateFiles = stagedOnly
    ? getGitFileList(repoRoot, ["diff", "--cached", "--name-only", "--diff-filter=ACM"])
    : getGitFileList(repoRoot, ["ls-files", "--cached", "--others", "--exclude-standard"]);

  const violations: GuardrailViolation[] = [];
  let checkedCount = 0;

  for (const relPath of candidateFiles) {
    if (isGeneratedOrVendorPath(relPath)) {
      continue;
    }
    const absPath = path.resolve(repoRoot, relPath);
    if (!existsSync(absPath)) {
      continue;
    }

    const raw = readFileSync(absPath);
    if (isBinaryContent(raw)) {
      continue;
    }

    checkedCount += 1;
    const content = raw.toString("utf-8");
    violations.push(...evaluateFile({ repoRoot, relPath, content }));
  }

  if (stagedOnly) {
    const stagedEntries = parseGitNameStatus(getStagedNameStatus(repoRoot));
    violations.push(
      ...evaluateStagedMigrationEntries(stagedEntries),
      ...evaluateStagedEnvPaths(stagedEntries),
    );
  }

  if (baseRef !== null && baseRef.length > 0) {
    const baseEntries = parseGitNameStatus(getBaseDiffNameStatus(repoRoot, baseRef));
    violations.push(...evaluateStagedMigrationEntries(baseEntries));
  }

  violations.push(...evaluateRepoMigrationsDir(repoRoot));

  const uniqueViolations = deduplicateViolations(violations);

  if (uniqueViolations.length > 0) {
    console.error(`[guardrails] ${uniqueViolations.length} violation(s) detected:`);
    for (const v of uniqueViolations) {
      const loc = v.line === undefined ? v.filePath : `${v.filePath}:${v.line}`;
      console.error(`  - [${v.ruleId}] ${loc} — ${v.message}`);
      console.error(`    Fix: ${v.remediation}`);
    }
    return 1;
  }

  console.log(
    `[guardrails] OK (${checkedCount} ${stagedOnly ? "staged " : ""}files passed all checks).`,
  );
  return 0;
};

const isDirectExecution = (metaUrl: string): boolean => {
  const [, entry] = process.argv;
  if (entry === undefined || entry.length === 0) {
    return false;
  }
  const entryUrl = pathToFileURL(path.resolve(entry)).href;
  return process.platform === "win32"
    ? entryUrl.toLowerCase() === metaUrl.toLowerCase()
    : entryUrl === metaUrl;
};

if (isDirectExecution(import.meta.url)) {
  const exitCode = runGuardrailsCli();
  if (exitCode !== 0) {
    process.exit(exitCode);
  }
}
