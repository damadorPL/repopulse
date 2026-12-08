/**
 * PyPI client. Fixed host; PEP 691 Simple JSON gives the versions and, per file, PEP 700 `upload-time`, `yanked`,
 * `requires-python` and `hashes.sha256`. `/pypi/<name>/json` is read only for `project_urls` (→ `sourceRepoUrl`).
 */
import { isRecord, normalizePypiName } from "../util.js";
import { comparePep440, normalizePep440, parsePep440 } from "../versions/pep440.js";
import { cachedGet, isRegistryUnavailableError, registryCacheKey } from "./cache.js";
import type { RegistryFetchOptions } from "./cache.js";
import { toGitHubRepoUrl } from "./github-url.js";
import type { RegistryLookup, RegistryVersion } from "./types.js";

const PYPI_SIMPLE_URL = "https://pypi.org/simple";
const PYPI_JSON_URL = "https://pypi.org/pypi";
const PYPI_SIMPLE_ACCEPT = "application/vnd.pypi.simple.v1+json";

const NORMALIZED_NAME = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u;

const ARCHIVE_EXTENSIONS = [
  ".tar.gz",
  ".tar.bz2",
  ".tar.xz",
  ".tgz",
  ".zip",
  ".tar",
  ".egg",
  ".exe",
  ".msi",
];

/**
 * Version encoded in a distribution file name: wheels `{name}-{ver}(-{build})?-{py}-{abi}-{plat}.whl`, sdists
 * `{name}-{ver}.tar.gz` (the name may contain `-` in old sdists). `null` when it cannot be determined.
 */
export const versionFromFilename = (filename: string, normalizedName: string): string | null => {
  if (filename.endsWith(".whl")) {
    const parts = filename.slice(0, -4).split("-");
    return parts.length >= 5 ? (parts[1] ?? null) : null;
  }
  const extension = ARCHIVE_EXTENSIONS.find((ext) => filename.toLowerCase().endsWith(ext));
  if (extension === undefined || extension === "") {
    return null;
  }
  const stem = filename.slice(0, -extension.length);
  const parts = stem.split("-");
  for (let k = 1; k < parts.length; k += 1) {
    if (normalizePypiName(parts.slice(0, k).join("-")) === normalizedName) {
      // `.egg` / `.exe` carry a python / platform tag after the version.
      const version =
        extension === ".egg" || extension === ".exe" || extension === ".msi"
          ? parts[k]
          : parts.slice(k).join("-");
      return version !== undefined && version !== "" && parsePep440(version) !== null
        ? version
        : null;
    }
  }
  return null;
};

interface CompactFile {
  v: string;
  t: string | null;
  y: boolean;
  rp: string | null;
  h: string | null;
}

interface CompactSimple {
  versions: string[];
  files: CompactFile[];
}

const compactSimple =
  (normalizedName: string): ((body: string) => string) =>
  (body) => {
    const data: unknown = JSON.parse(body);
    if (!isRecord(data)) {
      throw new Error("simple index is not an object");
    }
    const files: CompactFile[] = [];
    for (const file of Array.isArray(data.files) ? data.files : []) {
      if (!isRecord(file) || typeof file.filename !== "string") {
        continue;
      }
      const version = versionFromFilename(file.filename, normalizedName);
      if (version === null || version === "") {
        continue;
      }
      const hashes = isRecord(file.hashes) ? file.hashes : {};
      files.push({
        v: normalizePep440(version),
        t: typeof file["upload-time"] === "string" ? file["upload-time"] : null,
        y: file.yanked === true || (typeof file.yanked === "string" && file.yanked !== ""),
        rp:
          typeof file["requires-python"] === "string" && file["requires-python"].trim() !== ""
            ? file["requires-python"]
            : null,
        h: typeof hashes.sha256 === "string" ? hashes.sha256.toLowerCase() : null,
      });
    }
    const versions = Array.isArray(data.versions)
      ? data.versions.filter((v): v is string => typeof v === "string")
      : [...new Set(files.map((file) => file.v))];
    const compact: CompactSimple = { versions, files };
    return JSON.stringify(compact);
  };

const compactJson = (body: string): string => {
  const data: unknown = JSON.parse(body);
  const info = isRecord(data) && isRecord(data.info) ? data.info : {};
  const urls: unknown[] = [];
  if (isRecord(info.project_urls)) {
    // Prefer the keys that usually point at the repository.
    const entries = Object.entries(info.project_urls);
    const preferred = /^(?:source|source code|repository|code|github|homepage|home)$/iu;
    urls.push(
      ...entries.filter(([key]) => preferred.test(key.trim())).map(([, url]) => url),
      ...entries.map(([, url]) => url),
    );
  }
  urls.push(info.home_page);
  const sourceRepoUrl =
    urls.map(toGitHubRepoUrl).find((url): url is string => url !== null) ?? null;
  return JSON.stringify({ sourceRepoUrl });
};

export interface PypiFetchOptions extends RegistryFetchOptions {
  /** Read `/pypi/<name>/json` for `project_urls`; default `true`. Failures there are ignored. */
  includeProjectUrls?: boolean;
}

const parseCompactSourceRepoUrl = (body: string): string | null => {
  const data: unknown = JSON.parse(body);
  return isRecord(data) && typeof data.sourceRepoUrl === "string" ? data.sourceRepoUrl : null;
};

const parseCompactSimple = (body: string): CompactSimple => {
  const data: unknown = JSON.parse(body);
  if (!isRecord(data)) {
    throw new Error("cached simple index is invalid");
  }
  const versions = Array.isArray(data.versions)
    ? data.versions.filter((v): v is string => typeof v === "string")
    : [];
  const files: CompactFile[] = [];
  if (Array.isArray(data.files)) {
    for (const item of data.files) {
      if (!isRecord(item) || typeof item.v !== "string") {
        continue;
      }
      files.push({
        v: item.v,
        t: typeof item.t === "string" ? item.t : null,
        y: item.y === true,
        rp: typeof item.rp === "string" ? item.rp : null,
        h: typeof item.h === "string" ? item.h : null,
      });
    }
  }
  return { versions, files };
};

const fetchPypiSourceRepoUrl = async (
  normalized: string,
  options: PypiFetchOptions,
): Promise<string | null> => {
  if (options.includeProjectUrls === false) {
    return null;
  }
  try {
    const meta = await cachedGet({
      registry: "pypi",
      url: `${PYPI_JSON_URL}/${normalized}/json`,
      accept: "application/json",
      key: registryCacheKey("pypi-meta", normalized),
      options,
      derive: compactJson,
    });
    return meta.found ? parseCompactSourceRepoUrl(meta.body) : null;
  } catch (error) {
    if (!isRegistryUnavailableError(error)) {
      throw error;
    }
    // The changelog link is optional: keep the versions.
    return null;
  }
};

/**
 * Looks up a PyPI project (any spelling; normalized per PEP 503). Throws `RegistryUnavailableError` on 429 / 5xx /
 * network errors; `{ found: false }` for 404 and invalid names. A version's release date is its earliest file
 * upload; it is yanked when every file is.
 */
export const fetchPypiPackage = async (
  name: string,
  options: PypiFetchOptions,
): Promise<RegistryLookup> => {
  const normalized = normalizePypiName(name);
  if (!NORMALIZED_NAME.test(normalized)) {
    return { found: false, reason: "Invalid PyPI project name" };
  }
  const simplePromise = cachedGet({
    registry: "pypi",
    url: `${PYPI_SIMPLE_URL}/${normalized}/`,
    accept: PYPI_SIMPLE_ACCEPT,
    key: registryCacheKey("pypi", normalized),
    options,
    derive: compactSimple(normalized),
  });
  const metaPromise = fetchPypiSourceRepoUrl(normalized, options);

  const [simple, sourceRepoUrl] = await Promise.all([simplePromise, metaPromise]);
  if (!simple.found) {
    return { found: false, reason: "Not on the public PyPI" };
  }
  const index = parseCompactSimple(simple.body);

  const filesByVersion = Map.groupBy(index.files, (file) => file.v);
  const versions: RegistryVersion[] = [];
  for (const raw of new Set(index.versions.map(normalizePep440))) {
    if (!parsePep440(raw)) {
      continue;
    }
    const files = filesByVersion.get(raw);
    if (!files || files.length === 0) {
      continue;
    }
    const live = files.filter((file) => !file.y);
    const considered = live.length > 0 ? live : files;
    const times = files
      .map((file) => (file.t !== null && file.t !== "" ? Date.parse(file.t) : Number.NaN))
      .filter((t) => !Number.isNaN(t));
    const requiresPythonValues = considered
      .map((file) => file.rp)
      .filter((rp): rp is string => rp !== null);
    const requiresPython =
      requiresPythonValues.length === considered.length
        ? [...new Set(requiresPythonValues)].toSorted()
        : null;
    versions.push({
      version: raw,
      publishedAt: times.length > 0 ? new Date(Math.min(...times)) : null,
      deprecated: false,
      yanked: live.length === 0,
      requiresPython,
      sha256: [
        ...new Set(considered.map((file) => file.h).filter((h): h is string => h !== null)),
      ].toSorted(),
    });
  }
  const sortedVersions = versions.toSorted((a, b) => comparePep440(a.version, b.version));

  return {
    found: true,
    package: {
      ecosystem: "PYPI",
      name: normalized,
      versions: sortedVersions,
      latestTag: null,
      sourceRepoUrl,
    },
  };
};
