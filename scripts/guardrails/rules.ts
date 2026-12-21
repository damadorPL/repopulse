import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

import { checkReactCompilerClean } from "./react-compiler.ts";
import type {
  FileEvaluationInput,
  GitChangeStatus,
  GuardrailRuleId,
  GuardrailViolation,
  ParsedIgnoreDirective,
  StagedStatusEntry,
} from "./types.ts";

const IGNORE_DIRECTIVE_RE =
  /guardrail-ignore:\s*(?<ruleId>[a-z0-9-]+(?:\/[a-z0-9-]+)+)\s*(?:—|--)\s*(?<reason>.+?)(?:\*\/|$)/iu;

const DEPENDENCY_SECTIONS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

const MIGRATION_BASELINE_TIMESTAMP = "20261128000000";
const MIGRATION_FOLDER_RE = /^\d{14}_[a-z0-9_]+$/u;
const MIGRATION_SQL_PATH_RE =
  /^packages\/db\/prisma\/migrations\/(?<folder>[^/]+)\/migration\.sql$/u;
const MIGRATION_ANY_PATH_RE = /^packages\/db\/prisma\/migrations\/(?<folder>[^/]+)\/.+$/u;
const PEM_PRIVATE_KEY_RE = /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/u;
const GITHUB_TOKEN_RE =
  /\b(?:ghp|gho|ghs|ghu)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/u;
const FORBIDDEN_ENV_FILE_RE = /(?:^|\/)\.env(?:\..+)?$/u;
const UI_PLACEHOLDER_PEM_RE =
  /\bplaceholder\s*=\s*\{?\s*["'`].*-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----.*(?:…|\.\.\.).*-----END/u;

/**
 * Documented bootstrap DDL exception: `bootstrap-app-role.ts` creates/alters the runtime
 * PostgreSQL role using parameterized `set_config` and static `DO $do$` DDL statements.
 */
const RAW_SQL_UNSAFE_ALLOWLIST = new Set(["packages/db/src/bootstrap-app-role.ts"]);
const DEPLOYED_APP_MANIFESTS = new Set([
  "apps/worker/package.json",
  "apps/deps-worker/package.json",
  "apps/deps-sandbox/package.json",
]);
const DOCKERFILE_RUNTIME_TARGETS: Readonly<Record<string, readonly string[]>> = {
  "deploy/alpine/Dockerfile": ["migrator", "worker", "deps-worker", "web"],
  "apps/deps-sandbox/Dockerfile": ["runner"],
};
const DOCKERFILE_FROM_RE = /^FROM\s+(?:--platform=\S+\s+)?(?<base>\S+)(?:\s+AS\s+(?<name>\S+))?/iu;
const DOCKERFILE_USER_RE = /^USER\s+(?<user>\S+)/iu;
const DOCKERFILE_RUN_RE = /^RUN\s+/iu;
const DOCKERFILE_COPY_RE = /^COPY\s+(?<rest>.+)$/iu;
const DOCKERFILE_COPY_FROM_RE = /(?:^|\s)--from=\S+/iu;
const DOCKERFILE_NPM_GLOBAL_RE = /\bnpm\s+(?:install|i)\s+[^\n]*?-g\s+(?<packages>[^&|;\n]+)/gu;

export const toPosixPath = (filePath: string): string => filePath.replaceAll("\\", "/");

export const isGeneratedOrVendorPath = (relPath: string): boolean => {
  const norm = toPosixPath(relPath);
  return (
    norm.includes("/node_modules/") ||
    norm.startsWith("node_modules/") ||
    norm.includes("/dist/") ||
    norm.includes("/.next/") ||
    norm.includes("/.turbo/") ||
    norm.includes("/coverage/") ||
    norm.includes("/generated/") ||
    norm === "apps/web/next-env.d.ts" ||
    norm === "next-env.d.ts"
  );
};

const isTestFilePath = (relPath: string): boolean => {
  const norm = toPosixPath(relPath);
  return (
    norm.includes("/tests/") ||
    norm.startsWith("e2e/") ||
    /\.test\.(?:ts|tsx|js|jsx|mts|cts)$/u.test(norm) ||
    /\.spec\.(?:ts|tsx|js|jsx|mts|cts)$/u.test(norm) ||
    /\.test-data\.(?:ts|tsx|js|jsx)$/u.test(norm)
  );
};

const isGuardrailSelfPath = (relPath: string): boolean => {
  const norm = toPosixPath(relPath);
  return (
    norm === "scripts/guardrails.ts" ||
    norm.startsWith("scripts/guardrails/") ||
    norm.startsWith("scripts/tests/")
  );
};

/**
 * Parse a `guardrail-ignore: <rule-id> — <reason>` (or `--`) directive from a line.
 * Requires a reason containing at least 5 non-whitespace characters.
 */
export const parseIgnoreDirective = (line: string): ParsedIgnoreDirective | null => {
  const match = IGNORE_DIRECTIVE_RE.exec(line);
  if (!match) {
    return null;
  }
  const ruleId = match.groups?.ruleId?.trim() ?? "";
  const reason = match.groups?.reason?.trim() ?? "";
  if (!ruleId || reason.replaceAll(/\s+/gu, "").length < 5) {
    return null;
  }
  return { ruleId, reason };
};

/**
 * Check whether `ruleId` is suppressed for `lineIndex` via an inline comment on the
 * same line, the immediately preceding line, or 2 lines above inside a JSX opening tag.
 */
export const isLineIgnored = (
  lines: readonly string[],
  lineIndex: number,
  ruleId: GuardrailRuleId,
): boolean => {
  const candidates = [lineIndex, lineIndex - 1, lineIndex - 2];
  for (const idx of candidates) {
    if (idx < 0 || idx >= lines.length) {
      continue;
    }
    if (idx === lineIndex - 2) {
      const between = lines[lineIndex - 1]?.trim() ?? "";
      if (
        between.length > 0 &&
        !between.startsWith("<") &&
        !between.startsWith("className=") &&
        !between.startsWith("aria-")
      ) {
        continue;
      }
    }
    const parsed = parseIgnoreDirective(lines[idx] ?? "");
    if (parsed?.ruleId === ruleId) {
      return true;
    }
  }
  return false;
};

const addViolation = (
  out: GuardrailViolation[],
  lines: readonly string[],
  violation: Omit<GuardrailViolation, "severity">,
): void => {
  if (violation.line !== undefined && isLineIgnored(lines, violation.line - 1, violation.ruleId)) {
    return;
  }
  out.push({ ...violation, severity: "error" });
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseJsonObject = (content: string): Record<string, unknown> | null => {
  try {
    const parsed: unknown = JSON.parse(content);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

const findPackagePropertyLine = (
  lines: readonly string[],
  pkgName: string,
  specifier?: string,
): number | undefined => {
  const quotedKey = `"${pkgName}"`;
  const quotedSpec = specifier === undefined ? null : `"${specifier}"`;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (!line.includes(quotedKey)) {
      continue;
    }
    if (quotedSpec === null || line.includes(quotedSpec)) {
      return i + 1;
    }
  }
  return undefined;
};

const isUnpinnedRangeSpecifier = (specifier: string): boolean => {
  const trimmed = specifier.trim();
  if (!trimmed) {
    return false;
  }
  if (trimmed === "workspace:*" || /^catalog:(?:[A-Za-z0-9_.-]+)?$/u.test(trimmed)) {
    return false;
  }
  const normalized = trimmed.replace(/^npm:(?:@[^@/]+\/)?[^@]+@/u, "");
  return (
    normalized === "*" ||
    normalized === "latest" ||
    normalized.includes("^") ||
    normalized.includes("~") ||
    /(?:>=|<=|>|<|\|\|| - )/u.test(normalized) ||
    /(?:^|\.)[xX*](?:\b|$)/u.test(normalized)
  );
};

const stripYamlScalarQuotes = (value: string): string => {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  const inlineComment = trimmed.indexOf(" #");
  return (inlineComment === -1 ? trimmed : trimmed.slice(0, inlineComment)).trim();
};

const checkPnpmWorkspaceYaml = (
  relPath: string,
  lines: readonly string[],
): GuardrailViolation[] => {
  if (relPath !== "pnpm-workspace.yaml") {
    return [];
  }

  const violations: GuardrailViolation[] = [];
  let section: "catalog" | "catalogs" | "overrides" | null = null;
  let subCatalog = false;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i] ?? "";
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const indent = rawLine.length - rawLine.trimStart().length;
    if (indent === 0) {
      subCatalog = false;
      if (trimmed === "catalog:") {
        section = "catalog";
      } else if (trimmed === "catalogs:") {
        section = "catalogs";
      } else if (trimmed === "overrides:") {
        section = "overrides";
      } else {
        section = null;
      }
      continue;
    }

    if (section === null) {
      continue;
    }
    if (section === "catalog" && indent <= 2) {
      if (trimmed === "entries:") {
        subCatalog = true;
        continue;
      }
      if (trimmed.startsWith("unused:")) {
        subCatalog = false;
        continue;
      }
    }
    if (section === "catalogs" && indent <= 2 && trimmed.endsWith(":")) {
      subCatalog = true;
      continue;
    }
    if (section === "catalogs" && !subCatalog) {
      continue;
    }

    const colonIdx = trimmed.indexOf(": ");
    if (colonIdx === -1) {
      continue;
    }
    const depName = stripYamlScalarQuotes(trimmed.slice(0, colonIdx));
    const specifier = stripYamlScalarQuotes(trimmed.slice(colonIdx + 2));
    if (isUnpinnedRangeSpecifier(specifier)) {
      addViolation(violations, lines, {
        ruleId: "deps/pinned-versions",
        filePath: relPath,
        line: i + 1,
        message: `Unpinned dependency range "${depName}": "${specifier}" in pnpm-workspace.yaml (${section}).`,
        remediation: "Pin an exact version in `pnpm-workspace.yaml` `catalog:` / `overrides:`.",
      });
    }
  }

  return violations;
};

/**
 * Rule 1: `deps/pinned-versions`
 * Enforce exact dependency versions across root, workspace manifests, and `pnpm-workspace.yaml`.
 */
const checkPinnedVersions = (
  relPath: string,
  content: string,
  lines: readonly string[],
): GuardrailViolation[] => {
  if (relPath === "pnpm-workspace.yaml") {
    return checkPnpmWorkspaceYaml(relPath, lines);
  }
  if (relPath !== "package.json" && !/^(?:apps|packages)\/[^/]+\/package\.json$/u.test(relPath)) {
    return [];
  }

  const pkg = parseJsonObject(content);
  if (!pkg) {
    return [];
  }

  const violations: GuardrailViolation[] = [];
  for (const sectionName of DEPENDENCY_SECTIONS) {
    const rawSection = pkg[sectionName];
    if (typeof rawSection !== "object" || rawSection === null || Array.isArray(rawSection)) {
      continue;
    }
    for (const [depName, rawVersion] of Object.entries(rawSection)) {
      if (typeof rawVersion !== "string") {
        continue;
      }
      if (isUnpinnedRangeSpecifier(rawVersion)) {
        const line = findPackagePropertyLine(lines, depName, rawVersion);
        addViolation(violations, lines, {
          ruleId: "deps/pinned-versions",
          filePath: relPath,
          ...(line === undefined ? {} : { line }),
          message: `Unpinned dependency range "${depName}": "${rawVersion}" in ${sectionName}.`,
          remediation:
            'Pin an exact version (e.g. `pnpm add -E`) or use `"workspace:*"` / `"catalog:"`.',
        });
      }
    }
  }
  return violations;
};

/**
 * Rule 2: `security/no-raw-sql-unsafe`
 * Forbid `$queryRawUnsafe` and `$executeRawUnsafe` in `apps/**` and `packages/**` `.ts`/`.tsx` files.
 */
const checkNoRawSqlUnsafe = (relPath: string, lines: readonly string[]): GuardrailViolation[] => {
  if (!/^(?:apps|packages)\/.+\.(?:ts|tsx)$/u.test(relPath)) {
    return [];
  }
  if (relPath.endsWith(".d.ts") || isTestFilePath(relPath) || relPath.includes("/generated/")) {
    return [];
  }
  if (RAW_SQL_UNSAFE_ALLOWLIST.has(relPath)) {
    return [];
  }

  const violations: GuardrailViolation[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) {
      continue;
    }
    if (/\$(?:queryRawUnsafe|executeRawUnsafe)\b/u.test(line)) {
      addViolation(violations, lines, {
        ruleId: "security/no-raw-sql-unsafe",
        filePath: relPath,
        line: i + 1,
        message: "Avoid `$queryRawUnsafe` / `$executeRawUnsafe` in application or package source.",
        remediation:
          "Use tagged template `$queryRaw` / `$executeRaw` with `Prisma.sql`, or add `guardrail-ignore: security/no-raw-sql-unsafe — <reason>` for static DDL.",
      });
    }
  }
  return violations;
};

/**
 * Rule 3: `security/no-hardcoded-secrets`
 * Forbid committed PEM private key blocks and GitHub API tokens outside tests and UI placeholders.
 */
const checkNoHardcodedSecrets = (
  relPath: string,
  lines: readonly string[],
): GuardrailViolation[] => {
  if (isTestFilePath(relPath) || isGuardrailSelfPath(relPath)) {
    return [];
  }

  const violations: GuardrailViolation[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (PEM_PRIVATE_KEY_RE.test(line) && !UI_PLACEHOLDER_PEM_RE.test(line)) {
      addViolation(violations, lines, {
        ruleId: "security/no-hardcoded-secrets",
        filePath: relPath,
        line: i + 1,
        message: "Hardcoded PEM private key material detected.",
        remediation:
          "Load private keys from encrypted database settings, environment variables, or secret mounts.",
      });
    }
    if (GITHUB_TOKEN_RE.test(line)) {
      addViolation(violations, lines, {
        ruleId: "security/no-hardcoded-secrets",
        filePath: relPath,
        line: i + 1,
        message: "Hardcoded GitHub token literal detected.",
        remediation:
          "Load GitHub tokens from environment variables or encrypted database settings, never source files.",
      });
    }
  }
  return violations;
};

/**
 * Rule 3b: `security/no-env-files`
 * Forbid staging `.env*` files (except `.env.example`).
 */
export const evaluateStagedEnvPaths = (
  entries: readonly StagedStatusEntry[],
): GuardrailViolation[] => {
  const violations: GuardrailViolation[] = [];
  for (const entry of entries) {
    if (entry.status === "D") {
      continue;
    }
    const norm = toPosixPath(entry.path).replace(/^\.\//u, "");
    if (norm === ".env.example" || norm.endsWith("/.env.example")) {
      continue;
    }
    if (!FORBIDDEN_ENV_FILE_RE.test(norm)) {
      continue;
    }
    violations.push({
      ruleId: "security/no-env-files",
      severity: "error",
      filePath: norm,
      message: `Staged environment file "${norm}" must never be committed.`,
      remediation:
        "Unstage the `.env*` file (`git reset HEAD <file>`); only `.env.example` belongs in Git.",
    });
  }
  return violations;
};

/**
 * Rule 4 (file-level): `migrations/folder-naming`
 * Validate the migration directory segment for files under `packages/db/prisma/migrations/`.
 */
const checkMigrationFolderNaming = (
  relPath: string,
  lines: readonly string[],
): GuardrailViolation[] => {
  const match = MIGRATION_ANY_PATH_RE.exec(relPath);
  if (!match) {
    return [];
  }

  const folder = match.groups?.folder ?? "";
  if (MIGRATION_FOLDER_RE.test(folder)) {
    return [];
  }

  const violations: GuardrailViolation[] = [];
  addViolation(violations, lines, {
    ruleId: "migrations/folder-naming",
    filePath: relPath,
    message: `Prisma migration folder "${folder}" must match \`YYYYMMDDHHMMSS_snake_case\` (^\\d{14}_[a-z0-9_]+$).`,
    remediation: "Rename the migration directory to `<14-digit-timestamp>_<snake_case_name>`.",
  });
  return violations;
};

/**
 * Rule 4 (directory scan): `migrations/folder-naming`
 * Check every subdirectory under `packages/db/prisma/migrations/`, skipping non-directories
 * such as `migration_lock.toml`.
 */
export const evaluateRepoMigrationsDir = (repoRoot: string): GuardrailViolation[] => {
  const migrationsRel = "packages/db/prisma/migrations";
  const migrationsAbs = path.resolve(repoRoot, migrationsRel);
  if (!existsSync(migrationsAbs)) {
    return [];
  }

  const violations: GuardrailViolation[] = [];
  for (const entry of readdirSync(migrationsAbs, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    if (!MIGRATION_FOLDER_RE.test(entry.name)) {
      violations.push({
        ruleId: "migrations/folder-naming",
        severity: "error",
        filePath: `${migrationsRel}/${entry.name}`,
        message: `Prisma migration folder "${entry.name}" must match \`YYYYMMDDHHMMSS_snake_case\` (^\\d{14}_[a-z0-9_]+$).`,
        remediation: "Rename the migration directory to `<14-digit-timestamp>_<snake_case_name>`.",
      });
    }
  }
  return violations;
};

const toGitChangeStatus = (char: string): GitChangeStatus => {
  switch (char) {
    case "A":
    case "M":
    case "D":
    case "R":
    case "C":
    case "T":
    case "U": {
      return char;
    }
    default: {
      return "M";
    }
  }
};

/**
 * Parse `git diff --name-status` output into normalized status entries.
 */
export const parseGitNameStatus = (output: string): StagedStatusEntry[] => {
  const entries: StagedStatusEntry[] = [];
  for (const rawLine of output.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const parts = line.split("\t");
    const rawCode = parts[0] ?? "";
    const statusChar = toGitChangeStatus(rawCode.charAt(0));

    if (statusChar === "R" || statusChar === "C") {
      const previousPath = toPosixPath(parts[1] ?? "");
      const nextPath = toPosixPath(parts[2] ?? "");
      if (nextPath) {
        entries.push({ status: statusChar, path: nextPath, previousPath });
      }
      continue;
    }

    const filePath = toPosixPath(parts[1] ?? "");
    if (filePath) {
      entries.push({ status: statusChar, path: filePath });
    }
  }
  return entries;
};

const isPreBaselineMigrationPath = (filePath: string): boolean => {
  const match = MIGRATION_SQL_PATH_RE.exec(filePath);
  if (!match) {
    return false;
  }
  const folder = match.groups?.folder ?? "";
  if (!MIGRATION_FOLDER_RE.test(folder)) {
    return false;
  }
  return folder.slice(0, 14) < MIGRATION_BASELINE_TIMESTAMP;
};

/**
 * Rule 5: `migrations/no-shipped-migration-edits`
 * Forbid modifying (`M`), deleting (`D`), or renaming (`R`) existing `migration.sql` files.
 * Newly added (`A`) migrations and retiring pre-baseline (`< 20261128000000`) migrations are permitted.
 */
export const evaluateStagedMigrationEntries = (
  entries: readonly StagedStatusEntry[],
): GuardrailViolation[] => {
  const violations: GuardrailViolation[] = [];

  for (const entry of entries) {
    if (entry.status === "A") {
      continue;
    }

    if (entry.status === "M" || entry.status === "D") {
      if (MIGRATION_SQL_PATH_RE.test(entry.path)) {
        if (entry.status === "D" && isPreBaselineMigrationPath(entry.path)) {
          continue;
        }
        const verb = entry.status === "M" ? "Modified" : "Deleted";
        violations.push({
          ruleId: "migrations/no-shipped-migration-edits",
          severity: "error",
          filePath: entry.path,
          message: `${verb} existing migration "${entry.path}". Shipped migrations are immutable.`,
          remediation:
            "Revert changes to shipped migrations and create a new migration under `packages/db/prisma/migrations/`.",
        });
      }
      continue;
    }

    if (entry.status === "R") {
      const isBaselineSquashRename =
        entry.previousPath !== undefined &&
        isPreBaselineMigrationPath(entry.previousPath) &&
        MIGRATION_SQL_PATH_RE.test(entry.path) &&
        !isPreBaselineMigrationPath(entry.path);
      if (isBaselineSquashRename) {
        continue;
      }

      const touchesShipped =
        (entry.previousPath !== undefined && MIGRATION_SQL_PATH_RE.test(entry.previousPath)) ||
        MIGRATION_SQL_PATH_RE.test(entry.path);
      if (touchesShipped) {
        violations.push({
          ruleId: "migrations/no-shipped-migration-edits",
          severity: "error",
          filePath: entry.previousPath ?? entry.path,
          message: `Renamed existing migration "${entry.previousPath ?? entry.path}" -> "${entry.path}". Shipped migrations are immutable.`,
          remediation:
            "Keep shipped migration paths unchanged and create a new migration if schema changes are needed.",
        });
      }
    }
  }

  return violations;
};

interface IsolationRule {
  forbiddenExact: readonly string[];
  forbiddenPrefixes: readonly string[];
  reason: string;
}

const WORKSPACE_ISOLATION_RULES: Readonly<Record<string, IsolationRule>> = {
  "packages/deps/package.json": {
    forbiddenExact: ["@repopulse/db"],
    forbiddenPrefixes: ["@octokit/"],
    reason: "@repopulse/deps must never depend on @repopulse/db or @octokit/*.",
  },
  "packages/notifications/package.json": {
    forbiddenExact: ["@repopulse/db"],
    forbiddenPrefixes: [],
    reason: "@repopulse/notifications must never depend on @repopulse/db.",
  },
  "apps/worker/package.json": {
    forbiddenExact: ["@repopulse/deps-worker"],
    forbiddenPrefixes: [],
    reason: "apps/worker and apps/deps-worker must never depend on each other.",
  },
  "apps/deps-worker/package.json": {
    forbiddenExact: ["@repopulse/worker"],
    forbiddenPrefixes: [],
    reason: "apps/worker and apps/deps-worker must never depend on each other.",
  },
  "apps/deps-sandbox/package.json": {
    forbiddenExact: ["@repopulse/db", "@repopulse/github", "@repopulse/notifications"],
    forbiddenPrefixes: [],
    reason:
      "apps/deps-sandbox runs isolated and must never depend on db, github, or notifications.",
  },
};

const APP_PACKAGE_NAMES = new Set([
  "@repopulse/web",
  "@repopulse/worker",
  "@repopulse/deps-worker",
  "@repopulse/deps-sandbox",
]);

const isolationRulesFor = (relPath: string): IsolationRule[] => {
  const rules: IsolationRule[] = [];
  const exact = WORKSPACE_ISOLATION_RULES[relPath];
  if (exact) {
    rules.push(exact);
  }
  if (/^packages\/[^/]+\/package\.json$/u.test(relPath)) {
    rules.push({
      forbiddenExact: [...APP_PACKAGE_NAMES],
      forbiddenPrefixes: [],
      reason: "packages/* must never depend on apps/*.",
    });
  }
  return rules;
};

/**
 * Rule 6: `arch/workspace-dep-isolation`
 * Verify forbidden cross-package dependencies are absent in package manifests.
 */
const checkWorkspaceDepIsolation = (
  relPath: string,
  content: string,
  lines: readonly string[],
): GuardrailViolation[] => {
  const rules = isolationRulesFor(relPath);
  if (rules.length === 0) {
    return [];
  }

  const pkg = parseJsonObject(content);
  if (!pkg) {
    return [];
  }

  const violations: GuardrailViolation[] = [];
  for (const sectionName of DEPENDENCY_SECTIONS) {
    const rawSection = pkg[sectionName];
    if (typeof rawSection !== "object" || rawSection === null || Array.isArray(rawSection)) {
      continue;
    }
    for (const depName of Object.keys(rawSection)) {
      for (const rule of rules) {
        const isForbidden =
          rule.forbiddenExact.includes(depName) ||
          rule.forbiddenPrefixes.some((prefix) => depName.startsWith(prefix));
        if (!isForbidden) {
          continue;
        }

        const line = findPackagePropertyLine(lines, depName);
        addViolation(violations, lines, {
          ruleId: "arch/workspace-dep-isolation",
          filePath: relPath,
          ...(line === undefined ? {} : { line }),
          message: `Forbidden dependency "${depName}" in ${sectionName}: ${rule.reason}`,
          remediation: `Remove "${depName}" from ${relPath} to preserve package boundaries.`,
        });
      }
    }
  }
  return violations;
};

interface DockerStageInfo {
  name: string;
  base: string;
  fromLine: number;
  finalUser: string | null;
  runLines: number[];
  rawCopyLines: number[];
  copySrcLines: number[];
}

interface DockerfileLogicalLine {
  line: number;
  text: string;
}

const joinDockerfileLogicalLines = (lines: readonly string[]): DockerfileLogicalLine[] => {
  const logicalLines: DockerfileLogicalLine[] = [];
  let currentText = "";
  let startLine = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i] ?? "";
    const trimmed = raw.trim();
    if (startLine === 0) {
      if (!trimmed || trimmed.startsWith("#")) {
        continue;
      }
      startLine = i + 1;
    } else if (trimmed.startsWith("#")) {
      continue;
    }

    const trimmedRight = raw.trimEnd();
    if (trimmedRight.endsWith("\\")) {
      currentText += `${trimmedRight.slice(0, -1)} `;
    } else {
      currentText += trimmedRight;
      logicalLines.push({ line: startLine, text: currentText.trim() });
      currentText = "";
      startLine = 0;
    }
  }

  if (startLine > 0 && currentText.trim().length > 0) {
    logicalLines.push({ line: startLine, text: currentText.trim() });
  }
  return logicalLines;
};

const derivesFromScratch = (base: string, stageBases: ReadonlyMap<string, string>): boolean => {
  let current = base.toLowerCase();
  const visited = new Set<string>();
  while (current !== "scratch") {
    if (visited.has(current)) {
      return false;
    }
    visited.add(current);
    const parent = stageBases.get(current);
    if (parent === undefined) {
      return false;
    }
    current = parent.toLowerCase();
  }
  return true;
};

const copyCommandTouchesSrc = (copyRest: string): boolean => {
  const tokens = copyRest
    .trim()
    .split(/\s+/u)
    .filter((token) => token.length > 0 && !token.startsWith("--"));
  if (tokens.length < 2) {
    return false;
  }
  const sourceTokens = tokens.slice(0, -1);
  return sourceTokens.some((token) => {
    const clean = token.replaceAll(/^["']|["']$/gu, "").replaceAll("\\", "/");
    return /(?:^|\/)src(?:\/|$)/u.test(clean);
  });
};

const checkDeployedManifestMinimalFiles = (
  relPath: string,
  content: string,
  lines: readonly string[],
): GuardrailViolation[] => {
  const pkg = parseJsonObject(content);
  if (!pkg) {
    return [];
  }

  const violations: GuardrailViolation[] = [];
  const filesLine = findPackagePropertyLine(lines, "files") ?? 1;
  const rawFiles = pkg.files;

  if (!Array.isArray(rawFiles) || !rawFiles.every((entry) => typeof entry === "string")) {
    addViolation(violations, lines, {
      ruleId: "docker/minimal-runtime",
      filePath: relPath,
      line: filesLine,
      message: `${relPath} must declare \`"files": ["dist"]\` so \`pnpm deploy\` excludes source files.`,
      remediation: 'Add `"files": ["dist"]` to the deployed app manifest.',
    });
    return violations;
  }

  const normalized = rawFiles.map((entry) =>
    entry.trim().replace(/^\.\//u, "").replace(/\/+$/u, ""),
  );
  if (!normalized.includes("dist")) {
    addViolation(violations, lines, {
      ruleId: "docker/minimal-runtime",
      filePath: relPath,
      line: filesLine,
      message: `${relPath} \`files\` array must include \`"dist"\` for minimal production deploys.`,
      remediation: 'Include `"dist"` in `"files"` (e.g. `"files": ["dist"]`).',
    });
  }

  if (normalized.some((entry) => /(?:^|\/)src(?:\/|$)/u.test(entry))) {
    addViolation(violations, lines, {
      ruleId: "docker/minimal-runtime",
      filePath: relPath,
      line: filesLine,
      message: `${relPath} \`files\` array must not ship \`src\` in production deploys.`,
      remediation: 'Remove `"src"` from `"files"` and ship compiled `"dist"` only.',
    });
  }

  return violations;
};

const collectGlobalNpmViolations = (
  relPath: string,
  lines: readonly string[],
  entry: DockerfileLogicalLine,
  violations: GuardrailViolation[],
): void => {
  for (const match of entry.text.matchAll(DOCKERFILE_NPM_GLOBAL_RE)) {
    const rawPackages = match.groups?.packages ?? "";
    for (const token of rawPackages.trim().split(/\s+/u)) {
      if (!token || token.startsWith("-")) {
        continue;
      }
      const clean = token.replaceAll(/^["']|["']$/gu, "");
      const lastAt = clean.lastIndexOf("@");
      const version = lastAt > 0 ? clean.slice(lastAt + 1) : "";
      const isPinned =
        version.length > 0 && (version.includes("$") || !isUnpinnedRangeSpecifier(version));
      if (!isPinned) {
        addViolation(violations, lines, {
          ruleId: "docker/minimal-runtime",
          filePath: relPath,
          line: entry.line,
          message: `Unpinned global npm install "${clean}" in ${relPath}.`,
          remediation: "Pin an exact version (e.g. `pnpm@12.29.0` or an ARG-pinned version).",
        });
      }
    }
  }
};

const recordStageInstruction = (stage: DockerStageInfo, entry: DockerfileLogicalLine): void => {
  const userMatch = DOCKERFILE_USER_RE.exec(entry.text);
  if (userMatch) {
    stage.finalUser = userMatch.groups?.user ?? null;
  }

  if (DOCKERFILE_RUN_RE.test(entry.text)) {
    stage.runLines.push(entry.line);
  }

  const copyMatch = DOCKERFILE_COPY_RE.exec(entry.text);
  const copyRest = copyMatch?.groups?.rest;
  if (copyRest !== undefined) {
    if (!DOCKERFILE_COPY_FROM_RE.test(copyRest)) {
      stage.rawCopyLines.push(entry.line);
    }
    if (copyCommandTouchesSrc(copyRest)) {
      stage.copySrcLines.push(entry.line);
    }
  }
};

const validateRuntimeTargetStage = (
  relPath: string,
  lines: readonly string[],
  target: string,
  stages: ReadonlyMap<string, DockerStageInfo>,
  stageBases: ReadonlyMap<string, string>,
  violations: GuardrailViolation[],
): void => {
  const stage = stages.get(target.toLowerCase());
  if (!stage) {
    addViolation(violations, lines, {
      ruleId: "docker/minimal-runtime",
      filePath: relPath,
      line: 1,
      message: `Missing required minimal runtime target "${target}" in ${relPath}.`,
      remediation: `Define a final \`FROM ... AS ${target}\` stage derived from \`scratch\`.`,
    });
    return;
  }

  if (!derivesFromScratch(stage.base, stageBases)) {
    addViolation(violations, lines, {
      ruleId: "docker/minimal-runtime",
      filePath: relPath,
      line: stage.fromLine,
      message: `Final runtime stage "${stage.name}" must derive from \`scratch\` (flattened rootfs without intermediate layers).`,
      remediation: `Base "${stage.name}" on \`FROM scratch\` or a stage copied into \`scratch\`.`,
    });
  }

  const userName = (stage.finalUser?.split(":")[0] ?? "").toLowerCase();
  if (stage.finalUser === null || userName === "root" || userName === "0") {
    addViolation(violations, lines, {
      ruleId: "docker/minimal-runtime",
      filePath: relPath,
      line: stage.fromLine,
      message: `Final runtime stage "${stage.name}" must set a non-root \`USER\`.`,
      remediation: `Add a non-root \`USER\` directive (e.g. \`USER node\`, \`USER nextjs\`, or \`USER sandbox\`) to "${stage.name}".`,
    });
  }

  for (const runLine of stage.runLines) {
    addViolation(violations, lines, {
      ruleId: "docker/minimal-runtime",
      filePath: relPath,
      line: runLine,
      message: `Final runtime stage "${stage.name}" must not run \`RUN\` commands (keep prep work in build/prep stages).`,
      remediation: "Move setup commands into the prep stage before flattening into `scratch`.",
    });
  }

  for (const rawCopyLine of stage.rawCopyLines) {
    addViolation(violations, lines, {
      ruleId: "docker/minimal-runtime",
      filePath: relPath,
      line: rawCopyLine,
      message: `Final runtime stage "${stage.name}" must only \`COPY --from=<stage>\` built artifacts, never raw build context.`,
      remediation: "Copy staged output from a builder stage using `COPY --from=...`.",
    });
  }

  for (const copyLine of stage.copySrcLines) {
    addViolation(violations, lines, {
      ruleId: "docker/minimal-runtime",
      filePath: relPath,
      line: copyLine,
      message: `Final runtime stage "${stage.name}" must not \`COPY\` raw \`src\` directories.`,
      remediation: "Copy only compiled production bundles into the final runtime stage.",
    });
  }
};

const checkDockerfileMinimalRuntime = (
  relPath: string,
  lines: readonly string[],
  requiredTargets: readonly string[],
): GuardrailViolation[] => {
  const violations: GuardrailViolation[] = [];
  const stages = new Map<string, DockerStageInfo>();
  const stageBases = new Map<string, string>();
  let currentStage: DockerStageInfo | null = null;
  let anonymousCount = 0;

  for (const entry of joinDockerfileLogicalLines(lines)) {
    const fromMatch = DOCKERFILE_FROM_RE.exec(entry.text);
    if (fromMatch) {
      const base = fromMatch.groups?.base ?? "";
      const stageName = fromMatch.groups?.name ?? `stage_${anonymousCount}`;
      anonymousCount += 1;
      const key = stageName.toLowerCase();
      const stage: DockerStageInfo = {
        name: stageName,
        base,
        fromLine: entry.line,
        finalUser: null,
        runLines: [],
        rawCopyLines: [],
        copySrcLines: [],
      };
      stages.set(key, stage);
      stageBases.set(key, base);
      currentStage = stage;
      continue;
    }

    if (currentStage) {
      recordStageInstruction(currentStage, entry);
    }
    collectGlobalNpmViolations(relPath, lines, entry, violations);
  }

  for (const target of requiredTargets) {
    validateRuntimeTargetStage(relPath, lines, target, stages, stageBases, violations);
  }

  return violations;
};

/**
 * Rule 7: `docker/minimal-runtime`
 * Enforce minimal production Docker runtime packaging: `"files": ["dist"]` on deployed Node apps,
 * flattened `scratch`-derived final targets with non-root `USER` and no `src` copies, and pinned global npm tools.
 */
const checkDockerMinimalRuntime = (
  relPath: string,
  content: string,
  lines: readonly string[],
): GuardrailViolation[] => {
  if (DEPLOYED_APP_MANIFESTS.has(relPath)) {
    return checkDeployedManifestMinimalFiles(relPath, content, lines);
  }
  const requiredTargets = DOCKERFILE_RUNTIME_TARGETS[relPath];
  if (requiredTargets !== undefined) {
    return checkDockerfileMinimalRuntime(relPath, lines, requiredTargets);
  }
  return [];
};

const CONTEXT_PROVIDER_JSX_RE = /<[A-Z][A-Za-z0-9_]*\.Provider\b/u;
const REACT_NAMESPACE_LEGACY_RE = /\bReact\.(?:forwardRef|memo|useMemo|useCallback|useContext)\b/u;
const BROWSER_GLOBAL_CHECK_RE = /\btypeof\s+(?:window|document)\b/u;

const BROWSER_SAFE_PACKAGE_SUBPATHS = new Set([
  "packages/queue/src/events.ts",
  "packages/notifications/src/channels.ts",
  "packages/github/src/watched-paths.ts",
  "packages/deps/src/limits.ts",
  "packages/deps/src/sandbox-contract.ts",
]);

const BROWSER_SAFE_FORBIDDEN_PACKAGES = new Set([
  "ioredis",
  "bullmq",
  "nodemailer",
  "@repopulse/db",
]);

const SCHEMA_IMPORT_RE = /(?:^|\/)[^/]+-schema(?:\.[cm]?[jt]s)?$/u;
const IMPORT_EXPORT_START_RE = /^(?<kind>import|export)\s+(?<typeKw>type\s+)?/u;
const FROM_SPECIFIER_RE = /\bfrom\s+["'](?<spec>[^"']+)["']/u;
const SIDE_EFFECT_IMPORT_RE = /^import\s+["'](?<spec>[^"']+)["']/u;

interface StaticModuleImport {
  specifier: string;
  isTypeOnly: boolean;
  line: number;
}

const isCommentLine = (trimmed: string): boolean =>
  trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*");

/**
 * Extracts static ES module import/export-from specifiers with accurate `type`-only tracking,
 * including multi-line `import {\n  ...\n} from "..."` blocks.
 */
const collectStaticModuleImports = (lines: readonly string[]): StaticModuleImport[] => {
  const results: StaticModuleImport[] = [];
  let pending: { isTypeOnly: boolean; startLine: number } | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed || isCommentLine(trimmed)) {
      continue;
    }

    if (pending === null) {
      const sideEffectMatch = SIDE_EFFECT_IMPORT_RE.exec(trimmed);
      const sideEffectSpec = sideEffectMatch?.groups?.spec;
      if (sideEffectSpec !== undefined) {
        results.push({ specifier: sideEffectSpec, isTypeOnly: false, line: i + 1 });
        continue;
      }

      const startMatch = IMPORT_EXPORT_START_RE.exec(trimmed);
      if (!startMatch) {
        continue;
      }
      const rest = trimmed.slice(startMatch[0].length);
      if (startMatch.groups?.kind === "export" && !rest.startsWith("{") && !rest.startsWith("*")) {
        continue;
      }
      const isTypeOnly = startMatch.groups?.typeKw !== undefined;
      const fromMatch = FROM_SPECIFIER_RE.exec(trimmed);
      const spec = fromMatch?.groups?.spec;
      if (spec !== undefined) {
        results.push({ specifier: spec, isTypeOnly, line: i + 1 });
      } else if (!trimmed.endsWith(";")) {
        pending = { isTypeOnly, startLine: i + 1 };
      }
      continue;
    }

    const fromMatch = FROM_SPECIFIER_RE.exec(trimmed);
    const spec = fromMatch?.groups?.spec;
    if (spec !== undefined) {
      results.push({ specifier: spec, isTypeOnly: pending.isTypeOnly, line: i + 1 });
      pending = null;
      continue;
    }
    if (trimmed.endsWith(";")) {
      pending = null;
    }
  }

  return results;
};

/**
 * Rule 9: `react/modern-patterns`
 * Enforce React 19.3+ authoring patterns in `apps/web/src` (no `<Context.Provider>`, no
 * `React.forwardRef`/`React.memo`/`React.useMemo`/`React.useCallback`/`React.useContext`, and
 * no `typeof window`/`typeof document` browser checks in components).
 */
const checkReactModernPatterns = (
  relPath: string,
  lines: readonly string[],
): GuardrailViolation[] => {
  if (!relPath.startsWith("apps/web/src/") || relPath.endsWith(".d.ts")) {
    return [];
  }
  if (!/\.(?:ts|tsx)$/u.test(relPath)) {
    return [];
  }

  const isComponentFile = relPath.startsWith("apps/web/src/components/");
  const violations: GuardrailViolation[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed || isCommentLine(trimmed)) {
      continue;
    }

    if (CONTEXT_PROVIDER_JSX_RE.test(line)) {
      addViolation(violations, lines, {
        ruleId: "react/modern-patterns",
        filePath: relPath,
        line: i + 1,
        message:
          "Avoid `<Context.Provider>` in React 19+; render `<Context value={...}>` directly.",
        remediation: "Replace `<MyContext.Provider value={...}>` with `<MyContext value={...}>`.",
      });
    }

    if (REACT_NAMESPACE_LEGACY_RE.test(line)) {
      addViolation(violations, lines, {
        ruleId: "react/modern-patterns",
        filePath: relPath,
        line: i + 1,
        message:
          "Avoid legacy/manual `React.*` APIs (`forwardRef`, `memo`, `useMemo`, `useCallback`, `useContext`) in React 19 with React Compiler.",
        remediation:
          "Pass `ref` as a regular prop, use `use(Context)`, and rely on React Compiler instead of manual memoization.",
      });
    }

    if (isComponentFile && BROWSER_GLOBAL_CHECK_RE.test(line)) {
      addViolation(violations, lines, {
        ruleId: "react/modern-patterns",
        filePath: relPath,
        line: i + 1,
        message:
          "Avoid `typeof window` / `typeof document` browser checks inside React components.",
        remediation:
          "Gate browser-only subtrees with React 19.3 `use(browser())` inside `<Suspense>`, or add `// guardrail-ignore: react/modern-patterns — <reason>` for non-render callbacks.",
      });
    }
  }

  return violations;
};

const checkWebClientImportSpec = (
  relPath: string,
  lines: readonly string[],
  imp: StaticModuleImport,
  allowServerActions: boolean,
  violations: GuardrailViolation[],
): void => {
  const { specifier, isTypeOnly, line } = imp;

  if (specifier === "@repopulse/db" || specifier.startsWith("@repopulse/db/")) {
    addViolation(violations, lines, {
      ruleId: "arch/client-bundle-boundaries",
      filePath: relPath,
      line,
      message: `Client-reachable module "${relPath}" must not import "${specifier}".`,
      remediation:
        "Pass plain serialized data from Server Components or invoke a Server Action instead of importing `@repopulse/db`.",
    });
    return;
  }

  if (specifier === "zod" || specifier.startsWith("zod/")) {
    addViolation(violations, lines, {
      ruleId: "arch/client-bundle-boundaries",
      filePath: relPath,
      line,
      message: `Client-reachable module "${relPath}" must not import "${specifier}".`,
      remediation:
        'Keep Zod validation in server-only `src/lib/*-schema.ts` modules or inline inside `"use server"` actions.',
    });
    return;
  }

  if (SCHEMA_IMPORT_RE.test(specifier)) {
    addViolation(violations, lines, {
      ruleId: "arch/client-bundle-boundaries",
      filePath: relPath,
      line,
      message: `Client-reachable module "${relPath}" must not import server-only schema "${specifier}".`,
      remediation:
        "Keep `*-schema` imports inside Server Actions or server-only modules so Zod is never bundled for the browser.",
    });
    return;
  }

  if (!isTypeOnly && specifier.startsWith("@/server/")) {
    if (allowServerActions && specifier.startsWith("@/server/actions/")) {
      return;
    }
    addViolation(violations, lines, {
      ruleId: "arch/client-bundle-boundaries",
      filePath: relPath,
      line,
      message: `Client-reachable module "${relPath}" must not value-import server module "${specifier}".`,
      remediation: allowServerActions
        ? "Use `import type` for view types from `@/server/*`, or invoke Server Actions under `@/server/actions/*`."
        : "Use `import type` if only types are needed, or move shared server helpers out of `src/lib/`.",
    });
  }
};

const isForbiddenBrowserSubpathImport = (specifier: string): boolean => {
  if (specifier.startsWith("node:") || specifier.startsWith("@octokit/")) {
    return true;
  }
  return BROWSER_SAFE_FORBIDDEN_PACKAGES.has(specifier) || specifier.startsWith("@repopulse/db/");
};

/**
 * Rule 10: `arch/client-bundle-boundaries`
 * Keep `@repopulse/db`, `zod`, `*-schema`, and non-action `@/server/*` values out of client-reachable
 * `apps/web/src/components` and `apps/web/src/lib` modules (except server-only `lib/auth.ts` and
 * `lib/*-schema.ts`), and keep Node/server packages out of browser-safe package subpaths.
 */
const checkClientBundleBoundaries = (
  relPath: string,
  lines: readonly string[],
): GuardrailViolation[] => {
  if (relPath.endsWith(".d.ts") || !/\.(?:ts|tsx)$/u.test(relPath)) {
    return [];
  }

  const isWebComponent = relPath.startsWith("apps/web/src/components/");
  const isSharedWebLib =
    relPath.startsWith("apps/web/src/lib/") &&
    relPath !== "apps/web/src/lib/auth.ts" &&
    !SCHEMA_IMPORT_RE.test(relPath);
  const isBrowserSubpath = BROWSER_SAFE_PACKAGE_SUBPATHS.has(relPath);

  if (!isWebComponent && !isSharedWebLib && !isBrowserSubpath) {
    return [];
  }

  const imports = collectStaticModuleImports(lines);
  const violations: GuardrailViolation[] = [];

  for (const imp of imports) {
    if (isWebComponent || isSharedWebLib) {
      checkWebClientImportSpec(relPath, lines, imp, isWebComponent, violations);
      continue;
    }

    if (isBrowserSubpath && isForbiddenBrowserSubpathImport(imp.specifier)) {
      addViolation(violations, lines, {
        ruleId: "arch/client-bundle-boundaries",
        filePath: relPath,
        line: imp.line,
        message: `Browser-safe subpath "${relPath}" must not import server/Node module "${imp.specifier}".`,
        remediation:
          "Keep browser-safe subpaths free of `node:*`, `ioredis`, `bullmq`, `nodemailer`, `@octokit/*`, and `@repopulse/db`.",
      });
    }
  }

  return violations;
};

/** Evaluate a single repository file against all file-level guardrail rules. */
export const evaluateFile = (input: FileEvaluationInput): GuardrailViolation[] => {
  const relPath = toPosixPath(input.relPath).replace(/^\.\//u, "");
  if (!relPath || isGeneratedOrVendorPath(relPath)) {
    return [];
  }

  const lines = input.content.split(/\r?\n/u);
  const skipTestRules = isTestFilePath(relPath);
  return [
    ...checkPinnedVersions(relPath, input.content, lines),
    ...checkNoRawSqlUnsafe(relPath, lines),
    ...checkNoHardcodedSecrets(relPath, lines),
    ...checkMigrationFolderNaming(relPath, lines),
    ...checkWorkspaceDepIsolation(relPath, input.content, lines),
    ...checkDockerMinimalRuntime(relPath, input.content, lines),
    ...(skipTestRules
      ? []
      : checkReactCompilerClean({
          repoRoot: input.repoRoot,
          relPath,
          content: input.content,
          lines,
          isLineIgnored,
        })),
    ...(skipTestRules ? [] : checkReactModernPatterns(relPath, lines)),
    ...(skipTestRules ? [] : checkClientBundleBoundaries(relPath, lines)),
  ];
};
