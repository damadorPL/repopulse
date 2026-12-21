import {
  allowBreakingRulesSchema,
  applyPolicy,
  applyRegistryPolicy,
  detectManifests,
  ignoreRulesSchema,
  isManifestParseError,
  isDefaultPypiIndex,
  MAX_LOCKFILE_BYTES,
  MAX_MANIFEST_BYTES,
  mapWithConcurrency,
  parseDockerCompose,
  parseDockerfile,
  parseGitHubWorkflow,
  parsePackageJson,
  parsePnpmCatalogRef,
  parsePnpmWorkspace,
  parsePyproject,
  parseRequirements,
  parseRequirementsTree,
  pnpmCatalogLockfileKey,
  prepareLockfile,
  readAllLockfilePackages,
  readLockfile,
  REGISTRY_CONCURRENCY,
  registryConfigPaths,
  resolveManifestGroups,
} from "@repopulse/deps";
import type {
  AllowBreakingRule,
  DependencyEcosystem,
  DepsPolicy,
  DetectedManifest,
  IgnoreRule,
  LockfilePackage,
  LockfileVersions,
  ParsedDependency,
  PreparedLockfile,
  RegistryLookup,
  RegistryVersion,
  TargetSelection,
} from "@repopulse/deps";
import type { GitTreeEntry, ReadBlobResult } from "@repopulse/github";

import { lockfileCacheKey } from "./registry-cache.js";
import type { BlobCache, LockfileCache } from "./registry-cache.js";

/**
 * Pure-ish analysis shared by the scan and update processors: read files of a default-branch snapshot (through
 * the content-addressed caches), detect and parse manifests, read current versions from lockfiles, look up the
 * registries once per `(ecosystem, name)` and run the policy. No database access.
 */

// ─── Reading files ─────────────────────────────────────────────────────────

export type BlobReader = (
  refs: { path: string; sha: string; size: number | null }[],
  maxBytes: number,
) => Promise<ReadBlobResult[]>;

export interface SnapshotReader {
  /** Text of a blob of the snapshot, or `null` (missing, not a blob, larger than `maxBytes`). */
  read: (path: string, maxBytes?: number) => Promise<string | null>;
  /** Reads several small files with one batched blob request for the uncached ones. */
  readMany: (paths: readonly string[], maxBytes?: number) => Promise<Map<string, string>>;
  /** Blob SHA of a path, or `null`. */
  sha: (path: string) => string | null;
  /** Number of blobs downloaded from GitHub (cache misses). */
  readonly downloaded: number;
}

const lookupFromBlobCache = async (
  blobCache: BlobCache,
  toLookup: readonly { path: string; sha: string; size: number | null }[],
  memo: Map<string, string | null>,
): Promise<{ path: string; sha: string; size: number | null }[]> => {
  const refs: { path: string; sha: string; size: number | null }[] = [];
  if (blobCache.getMany) {
    const hits = await blobCache.getMany(toLookup.map((item) => item.sha));
    for (const item of toLookup) {
      const cached = hits.get(item.sha);
      if (cached === undefined) {
        refs.push(item);
      } else {
        memo.set(item.path, cached);
      }
    }
    return refs;
  }
  const values = await Promise.all(toLookup.map(async (item) => await blobCache.get(item.sha)));
  for (const [index, item] of toLookup.entries()) {
    const cached = values[index];
    if (cached !== null && cached !== undefined) {
      memo.set(item.path, cached);
    } else {
      refs.push(item);
    }
  }
  return refs;
};

const writeToBlobCache = async (
  blobCache: BlobCache,
  toCache: readonly { sha: string; text: string }[],
): Promise<void> => {
  if (blobCache.setMany) {
    await blobCache.setMany(toCache);
    return;
  }
  await Promise.all(
    toCache.map(async (item) => {
      await blobCache.set(item.sha, item.text);
    }),
  );
};

export const createSnapshotReader = (
  entries: readonly GitTreeEntry[],
  readBlobs: BlobReader,
  blobCache?: BlobCache | null,
): SnapshotReader => {
  const blobs = new Map(
    entries.filter((entry) => entry.type === "blob").map((entry) => [entry.path, entry]),
  );
  const memo = new Map<string, string | null>();
  let downloaded = 0;

  const fetchMissing = async (paths: readonly string[], maxBytes: number): Promise<void> => {
    const toLookup: { path: string; sha: string; size: number | null }[] = [];
    for (const path of paths) {
      if (memo.has(path)) {
        continue;
      }
      const entry = blobs.get(path);
      if (!entry || (entry.size !== null && entry.size > maxBytes)) {
        memo.set(path, null);
        continue;
      }
      toLookup.push({ path, sha: entry.sha, size: entry.size });
    }
    if (toLookup.length === 0) {
      return;
    }

    const refs =
      blobCache && maxBytes <= MAX_MANIFEST_BYTES
        ? await lookupFromBlobCache(blobCache, toLookup, memo)
        : toLookup;

    if (refs.length === 0) {
      return;
    }
    downloaded += refs.length;
    const toCache: { sha: string; text: string }[] = [];
    for (const result of await readBlobs(refs, maxBytes)) {
      memo.set(result.path, result.content);
      if (result.content !== null && blobCache && result.content.length <= MAX_MANIFEST_BYTES) {
        toCache.push({ sha: result.sha, text: result.content });
      }
    }
    if (blobCache && toCache.length > 0) {
      await writeToBlobCache(blobCache, toCache);
    }
  };

  return {
    async read(path, maxBytes = MAX_MANIFEST_BYTES) {
      await fetchMissing([path], maxBytes);
      return memo.get(path) ?? null;
    },
    async readMany(paths, maxBytes = MAX_MANIFEST_BYTES) {
      await fetchMissing(paths, maxBytes);
      const out = new Map<string, string>();
      for (const path of paths) {
        const text = memo.get(path);
        if (text !== null && text !== undefined) {
          out.set(path, text);
        }
      }
      return out;
    },
    sha: (path) => blobs.get(path)?.sha ?? null,
    get downloaded() {
      return downloaded;
    },
  };
};

// ─── Manifests ─────────────────────────────────────────────────────────────

export interface AnalyzedDependency {
  dependency: ParsedDependency;
  ecosystem: DependencyEcosystem;
  /** From the lockfile / `==` pin / `-c` constraint; `null` when unknown. */
  currentVersion: string | null;
}

export interface AnalyzedManifest {
  detected: DetectedManifest;
  dependencies: AnalyzedDependency[];
  /** `requires-python` of a pyproject (policy input). */
  requiresPython: string | null;
  requiresPythonSyntax: "pep440" | "poetry";
  /** `formatVersion` of the lockfile as read (kept across a regeneration). */
  lockfileFormatVersion: string | null;
  warnings: string[];
}

export interface ProjectAnalysis {
  manifests: AnalyzedManifest[];
  /** Project-level warnings (manifest cap, unreadable files, dependency cap). */
  warnings: string[];
  /** All resolved packages per lockfile path (direct + transitive), when parsed during this scan. */
  lockfilePackagesByPath?: ReadonlyMap<string, readonly LockfilePackage[]>;
}

export interface AuditTargetPackage {
  manifestPath: string;
  ecosystem: DependencyEcosystem;
  name: string;
  version: string;
  isDirect: boolean;
}

/**
 * Collects unique `(manifestPath, ecosystem, name, version)` packages for advisory auditing from direct
 * dependencies with a resolved `currentVersion` and transitive packages in each manifest's lockfile.
 */
export const collectAuditPackages = async (
  analysis: ProjectAnalysis,
  reader: SnapshotReader,
): Promise<AuditTargetPackage[]> => {
  const results: AuditTargetPackage[] = [];
  const seen = new Set<string>();
  const lockfileCache = new Map<string, readonly LockfilePackage[]>();

  for (const manifest of analysis.manifests) {
    const manifestPath = manifest.detected.path;
    const directKeys = new Set<string>();

    for (const dep of manifest.dependencies) {
      if (!dep.dependency.supported || dep.currentVersion === null || dep.currentVersion === "") {
        continue;
      }
      if (dep.ecosystem === "DOCKER") {
        continue;
      }
      directKeys.add(`${dep.ecosystem}\0${dep.dependency.name}\0${dep.currentVersion}`);
      const key = `${manifestPath}\0${dep.ecosystem}\0${dep.dependency.name}\0${dep.currentVersion}`;
      if (!seen.has(key)) {
        seen.add(key);
        results.push({
          manifestPath,
          ecosystem: dep.ecosystem,
          name: dep.dependency.name,
          version: dep.currentVersion,
          isDirect: true,
        });
      }
    }

    const { lockfilePath, packageManager, ecosystem } = manifest.detected;
    if (
      lockfilePath === null ||
      lockfilePath === "" ||
      lockfilePath.endsWith(".lockb") ||
      packageManager === "PIP" ||
      packageManager === "NONE" ||
      ecosystem === "DOCKER"
    ) {
      continue;
    }

    let lockPackages =
      analysis.lockfilePackagesByPath?.get(lockfilePath) ?? lockfileCache.get(lockfilePath);
    if (!lockPackages) {
      const text = await reader.read(lockfilePath, MAX_LOCKFILE_BYTES);
      lockPackages =
        text !== null && text !== ""
          ? readAllLockfilePackages({ packageManager, lockfilePath, text })
          : [];
      lockfileCache.set(lockfilePath, lockPackages);
    }

    for (const pkg of lockPackages) {
      if (directKeys.has(`${ecosystem}\0${pkg.name}\0${pkg.version}`)) {
        continue;
      }
      const key = `${manifestPath}\0${ecosystem}\0${pkg.name}\0${pkg.version}`;
      if (!seen.has(key)) {
        seen.add(key);
        results.push({
          manifestPath,
          ecosystem,
          name: pkg.name,
          version: pkg.version,
          isDirect: false,
        });
      }
    }
  }

  return results;
};

/** `name␀kind␀group`: the unique key of a dependency within one manifest. */
const dependencyKey = (name: string, kind: string, group: string): string =>
  `${name}\u0000${kind}\u0000${group}`;

/** `manifestPath␀name␀kind␀group`. */
export const rowKey = (manifestPath: string, name: string, kind: string, group: string): string =>
  `${manifestPath}\u0000${dependencyKey(name, kind, group)}`;

const readCurrentVersions = async (
  manifest: DetectedManifest,
  dependencies: readonly { name: string; declared: string; group?: string }[],
  reader: SnapshotReader,
  lockCache: LockfileCache | null | undefined,
  preparedLockfiles: Map<string, PreparedLockfile>,
): Promise<LockfileVersions | null> => {
  const { lockfilePath } = manifest;
  if (
    lockfilePath === null ||
    lockfilePath.length === 0 ||
    manifest.packageManager === "PIP" ||
    manifest.packageManager === "NONE"
  ) {
    return null;
  }
  const input = {
    packageManager: manifest.packageManager,
    lockfilePath,
    importer: manifest.lockfileImporter,
    dependencies,
  };
  // Binary: nothing to read (the reader returns the "switch to bun.lock" warning).
  if (lockfilePath.endsWith(".lockb")) {
    return readLockfile({ ...input, text: "" });
  }
  const sha = reader.sha(lockfilePath);
  const key =
    sha !== null && sha.length > 0
      ? lockfileCacheKey(sha, manifest.lockfileImporter, dependencies)
      : null;
  if (key !== null && lockCache) {
    const cached = await lockCache.get(key);
    if (cached) {
      return cached;
    }
  }
  let prepared = preparedLockfiles.get(lockfilePath);
  if (!prepared) {
    const text = await reader.read(lockfilePath, MAX_LOCKFILE_BYTES);
    if (text === null) {
      return {
        versions: new Map(),
        formatVersion: null,
        warnings: [
          `${lockfilePath} could not be read (larger than 20 MiB?): current versions are taken from the declared ranges`,
        ],
      };
    }
    prepared = prepareLockfile({ packageManager: manifest.packageManager, lockfilePath, text });
    preparedLockfiles.set(lockfilePath, prepared);
  }
  const result = prepared.readFor(manifest.lockfileImporter, dependencies);
  if (key !== null && lockCache && result.warnings.length === 0) {
    await lockCache.set(key, result);
  }
  return result;
};

interface ParsedManifestResult {
  parsed: ParsedDependency[];
  requiresPython: string | null;
  requiresPythonSyntax: "pep440" | "poetry";
  fallbackVersions: Map<string, string>;
  warnings: string[];
}

const hasCustomRequirementsSource = async (
  files: readonly string[],
  detectedPath: string,
  text: string,
  reader: SnapshotReader,
): Promise<boolean> => {
  for (const path of files) {
    const source = path === detectedPath ? text : await reader.read(path);
    if (source === null) {
      continue;
    }
    const requirement = parseRequirements(source, path);
    const custom =
      (requirement.indexUrl !== null && !isDefaultPypiIndex(requirement.indexUrl)) ||
      requirement.extraIndexUrls.some((url) => !isDefaultPypiIndex(url)) ||
      /^\s*(?:-f\s*|--find-links(?:=|\s+))/mu.test(source);
    if (custom) {
      return true;
    }
  }
  return false;
};

const parseRequirementsManifest = async (
  detected: DetectedManifest,
  text: string,
  manifestPaths: ReadonlySet<string>,
  reader: SnapshotReader,
): Promise<Omit<ParsedManifestResult, "requiresPython" | "requiresPythonSyntax">> => {
  const skipPaths = new Set([...manifestPaths].filter((path) => path !== detected.path));
  const reqTree = await parseRequirementsTree(
    detected.path,
    async (path) => await reader.read(path),
    {
      text,
      skipPaths,
    },
  );
  let parsed = reqTree.dependencies;
  // Index options in any included requirements/constraints file affect the whole installation, not
  // merely dependencies declared in that file. Never fall back to public names for extra indexes.
  if (await hasCustomRequirementsSource(reqTree.files, detected.path, text, reader)) {
    parsed = parsed.map((dependency) =>
      dependency.supported
        ? {
            ...dependency,
            supported: false,
            unsupportedReason: "Resolved from a custom requirements index or source",
          }
        : dependency,
    );
  }
  const fallbackVersions = new Map<string, string>();
  for (const dependency of reqTree.dependencies) {
    if (
      dependency.pinnedVersion !== null &&
      dependency.pinnedVersion.length > 0 &&
      !fallbackVersions.has(dependency.name)
    ) {
      fallbackVersions.set(dependency.name, dependency.pinnedVersion);
    }
  }
  for (const [name, version] of reqTree.constraints) {
    if (!fallbackVersions.has(name)) {
      fallbackVersions.set(name, version);
    }
  }
  return { parsed, fallbackVersions, warnings: [...reqTree.warnings] };
};

const parseManifestContent = async (
  detected: DetectedManifest,
  text: string | null,
  manifestPaths: ReadonlySet<string>,
  reader: SnapshotReader,
): Promise<ParsedManifestResult> => {
  if (text === null) {
    return {
      parsed: [],
      requiresPython: null,
      requiresPythonSyntax: "pep440",
      fallbackVersions: new Map(),
      warnings: [`${detected.path} could not be read (larger than 1 MiB?)`],
    };
  }
  try {
    if (detected.format === "package.json") {
      return {
        parsed: parsePackageJson(text, detected.path).dependencies,
        requiresPython: null,
        requiresPythonSyntax: "pep440",
        fallbackVersions: new Map(),
        warnings: [],
      };
    }
    if (detected.format === "pnpm-workspace") {
      return {
        parsed: parsePnpmWorkspace(text, detected.path).dependencies,
        requiresPython: null,
        requiresPythonSyntax: "pep440",
        fallbackVersions: new Map(),
        warnings: [],
      };
    }
    if (detected.format === "pyproject") {
      const { dependencies, requiresPython, requiresPythonSyntax, warnings } = parsePyproject(
        text,
        detected.path,
      );
      return {
        parsed: dependencies,
        requiresPython,
        requiresPythonSyntax,
        fallbackVersions: new Map(),
        warnings,
      };
    }
    if (detected.format === "dockerfile") {
      const { dependencies, warnings } = parseDockerfile(text, detected.path);
      return {
        parsed: dependencies,
        requiresPython: null,
        requiresPythonSyntax: "pep440",
        fallbackVersions: new Map(),
        warnings,
      };
    }
    if (detected.format === "docker-compose") {
      const { dependencies, warnings } = parseDockerCompose(text, detected.path);
      return {
        parsed: dependencies,
        requiresPython: null,
        requiresPythonSyntax: "pep440",
        fallbackVersions: new Map(),
        warnings,
      };
    }
    if (detected.format === "github-actions") {
      const { dependencies, warnings } = parseGitHubWorkflow(text, detected.path);
      return {
        parsed: dependencies,
        requiresPython: null,
        requiresPythonSyntax: "pep440",
        fallbackVersions: new Map(),
        warnings,
      };
    }
    const reqResult = await parseRequirementsManifest(detected, text, manifestPaths, reader);
    return { ...reqResult, requiresPython: null, requiresPythonSyntax: "pep440" };
  } catch (error) {
    if (!isManifestParseError(error)) {
      throw error;
    }
    return {
      parsed: [],
      requiresPython: null,
      requiresPythonSyntax: "pep440",
      fallbackVersions: new Map(),
      warnings: [error.message],
    };
  }
};

const buildCatalogIndex = (dependencies: readonly ParsedDependency[]): Set<string> =>
  new Set(
    dependencies.map((dependency) => pnpmCatalogLockfileKey(dependency.group, dependency.name)),
  );

const filterResolvedCatalogRefs = (
  dependencies: readonly ParsedDependency[],
  catalogEntries: ReadonlySet<string> | undefined,
): ParsedDependency[] => {
  if (!catalogEntries) {
    return [...dependencies];
  }
  return dependencies.filter((dependency) => {
    const catalogName = parsePnpmCatalogRef(dependency.declared);
    return catalogName === null || !catalogEntries.has(`${catalogName}\0${dependency.name}`);
  });
};

const resolveCurrentVersion = (
  detected: DetectedManifest,
  dependency: ParsedDependency,
  lock: LockfileVersions | null,
  fallbackVersions: ReadonlyMap<string, string>,
): string | null => {
  const lockKey =
    detected.format === "pnpm-workspace"
      ? pnpmCatalogLockfileKey(dependency.group, dependency.name)
      : dependency.name;
  return lock?.versions.get(lockKey) ?? fallbackVersions.get(dependency.name) ?? null;
};

/**
 * Detects and parses every manifest of a snapshot. Unchanged files come from the blob cache (by SHA) and unchanged
 * lockfiles from the lockfile cache, so only changed blobs are downloaded; every manifest is re-parsed (cheap),
 * which keeps the results right when only the lockfile, the policy or the registry changed.
 */
export const analyzeProject = async (params: {
  entries: readonly GitTreeEntry[];
  manifestPaths: readonly string[];
  reader: SnapshotReader;
  lockCache?: LockfileCache | null;
  truncated?: boolean;
}): Promise<ProjectAnalysis> => {
  const { reader } = params;
  const tree = params.entries.map((entry) => ({
    path: entry.path,
    type: entry.type,
    sha: entry.sha,
    ...(entry.size === null ? {} : { size: entry.size }),
  }));
  const detection = detectManifests(tree, { manifestPaths: params.manifestPaths });
  const files = await reader.readMany(detection.filesToRead, MAX_MANIFEST_BYTES);
  const resolved = resolveManifestGroups(detection, files);
  const warnings = [...resolved.warnings];
  if (params.truncated === true) {
    warnings.push("The repository tree is too large: only part of it was searched for manifests");
  }
  const manifestPaths = new Set(resolved.manifests.map((manifest) => manifest.path));
  // Include ancestor registry config even for manifest-only projects: both scans and PR jobs must reject
  // private-source packages before looking their names up on public registries.
  const existingPaths = new Set(
    params.entries.filter((entry) => entry.type === "blob").map((entry) => entry.path),
  );
  const configPaths = [
    ...new Set(
      resolved.manifests.flatMap((manifest) =>
        registryConfigPaths(manifest.path, manifest.ecosystem),
      ),
    ),
  ].filter((path) => existingPaths.has(path));
  const configTexts = await reader.readMany(configPaths, MAX_MANIFEST_BYTES);
  const registryFiles = new Map(configPaths.map((path) => [path, configTexts.get(path) ?? null]));

  const parsedCatalogs = new Map<string, ParsedManifestResult>();
  const catalogIndexByPath = new Map<string, Set<string>>();
  for (const detected of resolved.manifests) {
    if (detected.format !== "pnpm-workspace") {
      continue;
    }
    const text = files.get(detected.path) ?? (await reader.read(detected.path));
    const parsedResult = await parseManifestContent(detected, text, manifestPaths, reader);
    parsedCatalogs.set(detected.path, parsedResult);
    catalogIndexByPath.set(detected.path, buildCatalogIndex(parsedResult.parsed));
  }

  const manifests: AnalyzedManifest[] = [];
  const preparedLockfiles = new Map<string, PreparedLockfile>();
  for (const detected of resolved.manifests) {
    const parsedResult =
      parsedCatalogs.get(detected.path) ??
      (await parseManifestContent(
        detected,
        files.get(detected.path) ?? (await reader.read(detected.path)),
        manifestPaths,
        reader,
      ));
    const manifestWarnings = [...detected.warnings, ...parsedResult.warnings];
    const filteredParsed =
      detected.format === "package.json" && detected.workspaceConfigPath !== null
        ? filterResolvedCatalogRefs(
            parsedResult.parsed,
            catalogIndexByPath.get(detected.workspaceConfigPath),
          )
        : parsedResult.parsed;

    // One row per (name, kind, group): the first declaration wins (requirements may repeat a name with markers).
    const unique = new Map<string, ParsedDependency>();
    for (const dependency of filteredParsed) {
      const key = dependencyKey(dependency.name, dependency.kind, dependency.group);
      if (!unique.has(key)) {
        unique.set(key, dependency);
      }
    }
    const list = applyRegistryPolicy({
      path: detected.path,
      ecosystem: detected.ecosystem,
      dependencies: [...unique.values()],
      files: registryFiles,
    });
    const lock = await readCurrentVersions(
      detected,
      list.map((d) => ({ name: d.name, declared: d.declared, group: d.group })),
      reader,
      params.lockCache,
      preparedLockfiles,
    );
    if (lock) {
      manifestWarnings.push(...lock.warnings);
    }

    manifests.push({
      detected,
      dependencies: list.map((dependency) => ({
        dependency,
        ecosystem: dependency.ecosystem ?? detected.ecosystem,
        currentVersion: resolveCurrentVersion(
          detected,
          dependency,
          lock,
          parsedResult.fallbackVersions,
        ),
      })),
      requiresPython: parsedResult.requiresPython,
      requiresPythonSyntax: parsedResult.requiresPythonSyntax,
      lockfileFormatVersion: lock?.formatVersion ?? null,
      warnings: [...new Set(manifestWarnings)],
    });
  }
  const lockfilePackagesByPath = new Map<string, readonly LockfilePackage[]>();
  for (const [lockPath, prepared] of preparedLockfiles) {
    if (prepared.readAll) {
      lockfilePackagesByPath.set(lockPath, prepared.readAll());
    }
  }
  return { manifests, warnings, lockfilePackagesByPath };
};

/** Keeps at most `max` dependencies across the manifests (in manifest order); adds a warning when some were cut. */
export const capDependencies = (analysis: ProjectAnalysis, max: number): ProjectAnalysis => {
  const total = analysis.manifests.reduce((sum, manifest) => sum + manifest.dependencies.length, 0);
  if (total <= max) {
    return analysis;
  }
  let left = max;
  const manifests = analysis.manifests.map((manifest) => {
    const kept = manifest.dependencies.slice(0, Math.max(0, left));
    left -= kept.length;
    return { ...manifest, dependencies: kept };
  });
  return {
    manifests,
    warnings: [
      ...analysis.warnings,
      `${total} dependencies found; only the first ${max} are checked`,
    ],
  };
};

// ─── Registries and policy ─────────────────────────────────────────────────

export type RegistryLookupFn = (
  ecosystem: DependencyEcosystem,
  name: string,
  signal?: AbortSignal,
) => Promise<RegistryLookup>;

const registryKey = (ecosystem: DependencyEcosystem, name: string): string =>
  `${ecosystem}:${name}`;

/**
 * Looks every distinct `(ecosystem, name)` up once, at most {@link REGISTRY_CONCURRENCY} in flight. A
 * `RegistryUnavailableError` propagates (the caller retries the job, keeping the previous results).
 */
export const lookupRegistries = async (
  items: readonly { ecosystem: DependencyEcosystem; name: string }[],
  lookup: RegistryLookupFn,
  signal?: AbortSignal,
): Promise<Map<string, RegistryLookup>> => {
  const unique = new Map<string, { ecosystem: DependencyEcosystem; name: string }>();
  for (const item of items) {
    unique.set(registryKey(item.ecosystem, item.name), item);
  }
  const entries = [...unique.entries()];
  const results = await mapWithConcurrency(
    entries,
    async ([, item]) => await lookup(item.ecosystem, item.name, signal),
    REGISTRY_CONCURRENCY,
  );
  return new Map(
    entries.map(([key], index) => {
      const result = results[index];
      if (result === undefined) {
        throw new Error(`Missing registry lookup result for ${key}`);
      }
      return [key, result] as const;
    }),
  );
};

export interface ProjectPolicySource {
  maxUpdateLevel: DepsPolicy["maxUpdateLevel"];
  includePrereleases: boolean;
  minReleaseAgeDays: number;
  rangeStrategy: DepsPolicy["rangeStrategy"];
  ignoreRules: unknown;
  allowBreakingRules?: unknown;
}

/** Stored ignore rules, validated (invalid JSON → no rules). */
export const parseIgnoreRules = (value: unknown): IgnoreRule[] => {
  const parsed = ignoreRulesSchema.safeParse(value);
  return parsed.success ? parsed.data : [];
};

/** Stored allow-breaking rules, validated (invalid JSON → no rules). */
const parseAllowBreakingRules = (value: unknown): AllowBreakingRule[] => {
  const parsed = allowBreakingRulesSchema.safeParse(value);
  return parsed.success ? parsed.data : [];
};

export interface PlannedDependency extends AnalyzedDependency {
  manifest: AnalyzedManifest;
  selection: TargetSelection;
  lookup: RegistryLookup | null;
  /** Registry entry of the target (PyPI hashes), when OUTDATED. */
  targetRelease: RegistryVersion | null;
  sourceRepoUrl: string | null;
}

/** Runs `selectTarget` for every dependency of the analysis. `dismissed`: rowKey → dismissed target version. */
export const planAnalysis = (
  manifests: readonly AnalyzedManifest[],
  lookups: ReadonlyMap<string, RegistryLookup>,
  project: ProjectPolicySource,
  dismissed: ReadonlyMap<string, string>,
  now: Date,
  filter?: (manifest: AnalyzedManifest, dependency: AnalyzedDependency) => boolean,
): PlannedDependency[] => {
  const ignoreRules = parseIgnoreRules(project.ignoreRules);
  const allowBreakingRules = parseAllowBreakingRules(project.allowBreakingRules);
  const out: PlannedDependency[] = [];
  for (const manifest of manifests) {
    const policy: DepsPolicy = {
      maxUpdateLevel: project.maxUpdateLevel,
      includePrereleases: project.includePrereleases,
      minReleaseAgeDays: project.minReleaseAgeDays,
      rangeStrategy: project.rangeStrategy,
      ignoreRules,
      allowBreakingRules,
      requiresPython: manifest.requiresPython,
      requiresPythonSyntax: manifest.requiresPythonSyntax,
    };
    const items = manifest.dependencies.filter(
      (dependency) => !filter || filter(manifest, dependency),
    );
    const inputs = items.map((item) => {
      const { dependency } = item;
      const lookup = dependency.supported
        ? (lookups.get(registryKey(item.ecosystem, dependency.name)) ?? null)
        : null;
      let candidates: RegistryVersion[] | null = [];
      if (dependency.supported) {
        candidates = lookup?.found === true ? lookup.package.versions : null;
      }
      return {
        item,
        lookup,
        input: {
          dependency: {
            ecosystem: item.ecosystem,
            name: dependency.name,
            kind: dependency.kind,
            declared: dependency.declared,
            rangeSyntax: dependency.rangeSyntax,
            currentVersion: item.currentVersion,
            supported: dependency.supported,
            ...(dependency.unsupportedReason !== undefined &&
            dependency.unsupportedReason.length > 0
              ? { unsupportedReason: dependency.unsupportedReason }
              : {}),
            dismissedVersion:
              dismissed.get(
                rowKey(manifest.detected.path, dependency.name, dependency.kind, dependency.group),
              ) ?? null,
          },
          candidates,
          ...(lookup && !lookup.found ? { notFoundReason: lookup.reason } : {}),
        },
      };
    });
    const selections = applyPolicy(
      inputs.map((entry) => entry.input),
      policy,
      now,
    );
    for (const [index, { item, lookup }] of inputs.entries()) {
      const selection = selections[index];
      if (selection === undefined) {
        continue;
      }
      const pkg = lookup?.found === true ? lookup.package : null;
      const { targetVersion } = selection;
      out.push({
        ...item,
        manifest,
        selection,
        lookup,
        targetRelease:
          targetVersion !== null && targetVersion.length > 0 && pkg !== null
            ? (pkg.versions.find((v) => v.version === targetVersion) ?? null)
            : null,
        sourceRepoUrl: pkg?.sourceRepoUrl ?? null,
      });
    }
  }
  return out;
};
