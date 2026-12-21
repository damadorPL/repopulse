import { OSV_QUERY_CACHE_TTL_MS, OSV_VULN_CACHE_TTL_MS, REGISTRY_CONCURRENCY } from "../limits.js";
import { mapWithConcurrency } from "../registries/cache.js";
import type { RegistryCache } from "../registries/cache.js";
import type { AdvisorySeverity, DependencyEcosystem } from "../types.js";
import { isRecord } from "../util.js";
import { compareVersions, isPrereleaseVersion } from "../versions/index.js";

const OSV_API_BASE = "https://api.osv.dev/v1";
const OSV_BATCH_LIMIT = 1000;
const OSV_TIMEOUT_MS = 20_000;

export interface OsvPackageQuery {
  ecosystem: DependencyEcosystem;
  name: string;
  version: string;
}

export interface OsvAdvisory {
  advisoryId: string;
  aliases: string[];
  severity: AdvisorySeverity;
  cvssScore: number | null;
  summary: string;
  advisoryUrl: string | null;
  fixedVersion: string | null;
}

export interface OsvAuditResult {
  /** Keyed by `osvPackageKey(ecosystem, name, version)`. */
  byPackage: Map<string, OsvAdvisory[]>;
  warnings: string[];
}

export interface QueryOsvOptions {
  fetch?: typeof globalThis.fetch;
  cache?: RegistryCache | null;
  now?: () => number;
  concurrency?: number;
}

export const osvPackageKey = (
  ecosystem: DependencyEcosystem,
  name: string,
  version: string,
): string => `${ecosystem}\0${name}\0${version}`;

const toOsvEcosystem = (ecosystem: DependencyEcosystem): string | null => {
  switch (ecosystem) {
    case "NPM": {
      return "npm";
    }
    case "PYPI": {
      return "PyPI";
    }
    case "GITHUB_ACTIONS": {
      return "GitHub Actions";
    }
    case "DOCKER": {
      return null;
    }
    default: {
      return null;
    }
  }
};

const queryCacheKey = (ecosystem: DependencyEcosystem, name: string, version: string): string =>
  `deps:osv:q:${ecosystem}:${name}:${version}`;

const vulnCacheKey = (id: string): string => `deps:osv:v:${id}`;

const normalizeSeverityLabel = (raw: unknown): AdvisorySeverity | null => {
  if (typeof raw !== "string") {
    return null;
  }
  switch (raw.trim().toUpperCase()) {
    case "CRITICAL": {
      return "CRITICAL";
    }
    case "HIGH": {
      return "HIGH";
    }
    case "MODERATE":
    case "MEDIUM": {
      return "MEDIUM";
    }
    case "LOW": {
      return "LOW";
    }
    default: {
      return null;
    }
  }
};

const severityFromScore = (score: number): AdvisorySeverity => {
  if (score >= 9.0) {
    return "CRITICAL";
  }
  if (score >= 7.0) {
    return "HIGH";
  }
  if (score >= 4.0) {
    return "MEDIUM";
  }
  if (score > 0) {
    return "LOW";
  }
  return "UNKNOWN";
};

const extractSeverity = (
  vuln: Record<string, unknown>,
): { severity: AdvisorySeverity; cvssScore: number | null } => {
  let cvssScore: number | null = null;
  if (Array.isArray(vuln.severity)) {
    for (const item of vuln.severity) {
      if (!isRecord(item) || typeof item.score !== "string") {
        continue;
      }
      const numeric = Number(item.score);
      if (Number.isFinite(numeric) && numeric >= 0 && numeric <= 10) {
        cvssScore = numeric;
        break;
      }
    }
  }

  const dbSpecific = isRecord(vuln.database_specific) ? vuln.database_specific : null;
  const labelSeverity = normalizeSeverityLabel(dbSpecific?.severity);
  if (labelSeverity !== null) {
    return { severity: labelSeverity, cvssScore };
  }

  if (cvssScore !== null) {
    return { severity: severityFromScore(cvssScore), cvssScore };
  }

  return { severity: "UNKNOWN", cvssScore: null };
};

const extractAdvisoryUrl = (id: string, vuln: Record<string, unknown>): string => {
  if (Array.isArray(vuln.references)) {
    const advisoryRef = vuln.references.find(
      (ref): ref is Record<string, unknown> =>
        isRecord(ref) && ref.type === "ADVISORY" && typeof ref.url === "string",
    );
    if (advisoryRef && typeof advisoryRef.url === "string") {
      return advisoryRef.url;
    }
    const webRef = vuln.references.find(
      (ref): ref is Record<string, unknown> => isRecord(ref) && typeof ref.url === "string",
    );
    if (webRef && typeof webRef.url === "string") {
      return webRef.url;
    }
  }
  return `https://osv.dev/vulnerability/${encodeURIComponent(id)}`;
};

const extractFixedVersion = (
  vuln: Record<string, unknown>,
  ecosystem: DependencyEcosystem,
  osvEco: string,
  packageName: string,
  installedVersion: string,
): string | null => {
  if (!Array.isArray(vuln.affected)) {
    return null;
  }
  const candidates: string[] = [];
  const normalizedTarget = packageName.toLowerCase();

  for (const affected of vuln.affected) {
    if (!isRecord(affected) || !isRecord(affected.package)) {
      continue;
    }
    const pkgEco = affected.package.ecosystem;
    const pkgName = affected.package.name;
    if (
      typeof pkgEco !== "string" ||
      typeof pkgName !== "string" ||
      pkgEco.toLowerCase() !== osvEco.toLowerCase() ||
      pkgName.toLowerCase() !== normalizedTarget
    ) {
      continue;
    }
    if (!Array.isArray(affected.ranges)) {
      continue;
    }
    for (const range of affected.ranges) {
      if (!isRecord(range) || !Array.isArray(range.events)) {
        continue;
      }
      for (const event of range.events) {
        if (!isRecord(event) || typeof event.fixed !== "string" || event.fixed === "") {
          continue;
        }
        if (compareVersions(ecosystem, event.fixed, installedVersion) > 0) {
          candidates.push(event.fixed);
        }
      }
    }
  }

  if (candidates.length === 0) {
    return null;
  }

  const stable = candidates.filter((v) => !isPrereleaseVersion(ecosystem, v));
  const pool = stable.length > 0 ? stable : candidates;
  pool.sort((a, b) => compareVersions(ecosystem, a, b));
  return pool[0] ?? null;
};

const parseOsvVulnerability = (
  vuln: Record<string, unknown>,
  ecosystem: DependencyEcosystem,
  osvEco: string,
  packageName: string,
  installedVersion: string,
): OsvAdvisory | null => {
  if (typeof vuln.id !== "string" || vuln.id === "") {
    return null;
  }
  const aliases = Array.isArray(vuln.aliases)
    ? vuln.aliases.filter((a): a is string => typeof a === "string" && a !== "")
    : [];
  const { severity, cvssScore } = extractSeverity(vuln);
  const rawSummary =
    typeof vuln.summary === "string" && vuln.summary.trim() !== ""
      ? vuln.summary.trim()
      : typeof vuln.details === "string" && vuln.details.trim() !== ""
        ? (vuln.details.trim().split(/\r?\n/u)[0] ?? vuln.id)
        : vuln.id;

  return {
    advisoryId: vuln.id,
    aliases,
    severity,
    cvssScore,
    summary: rawSummary.slice(0, 500),
    advisoryUrl: extractAdvisoryUrl(vuln.id, vuln),
    fixedVersion: extractFixedVersion(vuln, ecosystem, osvEco, packageName, installedVersion),
  };
};

/**
 * Queries OSV.dev (`/v1/querybatch` + `/v1/vulns/<id>`) for a list of `(ecosystem, name, version)` packages.
 * Uses `cache` when provided and soft-fails with warnings on network/API errors.
 */
export const queryOsvAdvisories = async (
  packages: readonly OsvPackageQuery[],
  options: QueryOsvOptions = {},
): Promise<OsvAuditResult> => {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const cache = options.cache ?? null;
  const now = options.now ?? Date.now;
  const concurrency = options.concurrency ?? REGISTRY_CONCURRENCY;

  const byPackage = new Map<string, OsvAdvisory[]>();
  const warnings: string[] = [];

  // Deduplicate supported queries.
  const unique = new Map<string, OsvPackageQuery & { osvEco: string }>();
  for (const pkg of packages) {
    const osvEco = toOsvEcosystem(pkg.ecosystem);
    if (osvEco === null || pkg.name === "" || pkg.version === "") {
      continue;
    }
    const key = osvPackageKey(pkg.ecosystem, pkg.name, pkg.version);
    if (!unique.has(key)) {
      unique.set(key, { ...pkg, osvEco });
    }
  }

  if (unique.size === 0) {
    return { byPackage, warnings };
  }

  // 1. Check query cache (package -> list of OSV vuln IDs).
  const vulnIdsByPackage = new Map<string, string[]>();
  const uncached: (OsvPackageQuery & { osvEco: string; key: string })[] = [];

  for (const [key, pkg] of unique) {
    if (cache) {
      const cached = await cache.get(queryCacheKey(pkg.ecosystem, pkg.name, pkg.version));
      if (cached && now() - cached.storedAt < OSV_QUERY_CACHE_TTL_MS) {
        try {
          const ids: unknown = JSON.parse(cached.body);
          if (Array.isArray(ids) && ids.every((id) => typeof id === "string")) {
            vulnIdsByPackage.set(key, ids);
            continue;
          }
        } catch {
          // Ignore malformed cache entry and re-query.
        }
      }
    }
    uncached.push({ ...pkg, key });
  }

  // 2. Batch-query OSV.dev for uncached packages.
  for (let i = 0; i < uncached.length; i += OSV_BATCH_LIMIT) {
    const chunk = uncached.slice(i, i + OSV_BATCH_LIMIT);
    try {
      const res = await fetchFn(`${OSV_API_BASE}/querybatch`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          queries: chunk.map((q) => ({
            package: { ecosystem: q.osvEco, name: q.name },
            version: q.version,
          })),
        }),
        signal: AbortSignal.timeout(OSV_TIMEOUT_MS),
      });
      if (!res.ok) {
        warnings.push(`OSV.dev batch query failed (HTTP ${res.status})`);
        continue;
      }
      const data: unknown = await res.json();
      if (!isRecord(data) || !Array.isArray(data.results)) {
        warnings.push("OSV.dev batch query returned an unexpected payload");
        continue;
      }
      for (let j = 0; j < chunk.length; j += 1) {
        const pkg = chunk[j];
        const entry = data.results[j];
        if (!pkg) {
          continue;
        }
        const ids: string[] = [];
        if (isRecord(entry) && Array.isArray(entry.vulns)) {
          for (const v of entry.vulns) {
            if (isRecord(v) && typeof v.id === "string" && v.id !== "") {
              ids.push(v.id);
            }
          }
        }
        vulnIdsByPackage.set(pkg.key, ids);
        if (cache) {
          await cache.set(
            queryCacheKey(pkg.ecosystem, pkg.name, pkg.version),
            { body: JSON.stringify(ids), storedAt: now() },
            OSV_QUERY_CACHE_TTL_MS,
          );
        }
      }
    } catch (error) {
      warnings.push(
        `OSV.dev batch query failed: ${Error.isError(error) ? error.message : String(error)}`,
      );
    }
  }

  // 3. Collect unique vuln IDs and fetch full details (with cache).
  const allVulnIds = new Set<string>();
  for (const ids of vulnIdsByPackage.values()) {
    for (const id of ids) {
      allVulnIds.add(id);
    }
  }

  const vulnDocs = new Map<string, Record<string, unknown>>();
  const missingIds: string[] = [];
  for (const id of allVulnIds) {
    if (cache) {
      const cached = await cache.get(vulnCacheKey(id));
      if (cached && now() - cached.storedAt < OSV_VULN_CACHE_TTL_MS) {
        try {
          const parsed: unknown = JSON.parse(cached.body);
          if (isRecord(parsed)) {
            vulnDocs.set(id, parsed);
            continue;
          }
        } catch {
          // Ignore malformed cache entry.
        }
      }
    }
    missingIds.push(id);
  }

  if (missingIds.length > 0) {
    await mapWithConcurrency(
      missingIds,
      async (id) => {
        try {
          const res = await fetchFn(`${OSV_API_BASE}/vulns/${encodeURIComponent(id)}`, {
            headers: { Accept: "application/json" },
            signal: AbortSignal.timeout(OSV_TIMEOUT_MS),
          });
          if (!res.ok) {
            warnings.push(`OSV.dev vulnerability ${id} lookup failed (HTTP ${res.status})`);
            return;
          }
          const doc: unknown = await res.json();
          if (!isRecord(doc)) {
            return;
          }
          vulnDocs.set(id, doc);
          if (cache) {
            await cache.set(
              vulnCacheKey(id),
              { body: JSON.stringify(doc), storedAt: now() },
              OSV_VULN_CACHE_TTL_MS,
            );
          }
        } catch (error) {
          warnings.push(
            `OSV.dev vulnerability ${id} lookup failed: ${Error.isError(error) ? error.message : String(error)}`,
          );
        }
      },
      concurrency,
    );
  }

  // 4. Assemble per-package advisories.
  for (const [key, pkg] of unique) {
    const ids = vulnIdsByPackage.get(key);
    if (!ids || ids.length === 0) {
      continue;
    }
    const advisories: OsvAdvisory[] = [];
    for (const id of ids) {
      const doc = vulnDocs.get(id);
      if (!doc) {
        continue;
      }
      const parsed = parseOsvVulnerability(doc, pkg.ecosystem, pkg.osvEco, pkg.name, pkg.version);
      if (parsed) {
        advisories.push(parsed);
      }
    }
    if (advisories.length > 0) {
      byPackage.set(key, advisories);
    }
  }

  return { byPackage, warnings };
};
