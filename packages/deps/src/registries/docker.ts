/**
 * Docker Hub & GHCR tag lookup. Uses Docker Hub v2 API (`hub.docker.com`) and GHCR OCI v2 API (`ghcr.io`).
 */
import { isRecord } from "../util.js";
import { compareDockerTags, isValidDockerTag } from "../versions/docker.js";
import {
  cachedGet,
  registryCacheKey,
  RegistryUnavailableError,
  type RegistryFetchOptions,
} from "./cache.js";
import type { RegistryLookup, RegistryVersion } from "./types.js";

const DOCKER_HUB_API_URL = "https://hub.docker.com/v2/repositories";
const GHCR_TOKEN_URL = "https://ghcr.io/token";
const GHCR_V2_URL = "https://ghcr.io/v2";

export type DockerFetchOptions = RegistryFetchOptions;

const parseDockerImageRef = (
  name: string,
): { registry: "dockerhub"; repo: string } | { registry: "ghcr"; repo: string } | null => {
  const lower = name.trim().toLowerCase();
  if (!lower || !/^[a-z0-9._-]+(?:\/[a-z0-9._-]+)*$/u.test(lower)) {
    return null;
  }
  const parts = lower.split("/");
  if (parts.some((part) => part === "." || part === "..")) {
    return null;
  }
  if (parts.length === 1) {
    return { registry: "dockerhub", repo: `library/${lower}` };
  }
  const first = parts[0] ?? "";
  if (first === "docker.io" || first === "registry-1.docker.io") {
    const rest = parts.slice(1);
    return {
      registry: "dockerhub",
      repo: rest.length === 1 ? `library/${rest[0]}` : rest.join("/"),
    };
  }
  if (first === "ghcr.io") {
    const rest = parts.slice(1).join("/");
    return rest.includes("/") ? { registry: "ghcr", repo: rest } : null;
  }
  if (first.includes(".") || first.includes(":")) {
    return null;
  }
  return { registry: "dockerhub", repo: lower };
};

const toVersion = (version: string, publishedAt: Date | null): RegistryVersion => ({
  version,
  publishedAt,
  deprecated: false,
  yanked: false,
  requiresPython: null,
  sha256: [],
});

const parseDockerHubTags = (body: string): RegistryVersion[] => {
  const parsed: unknown = JSON.parse(body);
  if (!isRecord(parsed) || !Array.isArray(parsed.results)) {
    return [];
  }
  const out: RegistryVersion[] = [];
  for (const item of parsed.results) {
    if (!isRecord(item) || typeof item.name !== "string" || !isValidDockerTag(item.name)) {
      continue;
    }
    const rawDate = typeof item.last_updated === "string" ? item.last_updated : null;
    const date = rawDate ? new Date(rawDate) : null;
    out.push(toVersion(item.name, date && !Number.isNaN(date.getTime()) ? date : null));
  }
  return out;
};

const fetchGhcrImage = async (
  normalized: string,
  repo: string,
  options: DockerFetchOptions,
): Promise<RegistryLookup> => {
  let tokenRes: Response;
  try {
    tokenRes = await options.fetch(
      `${GHCR_TOKEN_URL}?scope=${encodeURIComponent(`repository:${repo}:pull`)}`,
      {
        headers: { Accept: "application/json" },
        signal: options.signal ?? AbortSignal.timeout(15_000),
      },
    );
  } catch (error) {
    throw new RegistryUnavailableError(
      "docker",
      null,
      `ghcr.io token error for ${repo}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (tokenRes.status === 404) {
    return { found: false, reason: "Image not found on ghcr.io" };
  }
  if (!tokenRes.ok) {
    throw new RegistryUnavailableError(
      "docker",
      tokenRes.status,
      `ghcr.io token HTTP ${tokenRes.status}`,
    );
  }
  const tokenJson: unknown = await tokenRes.json();
  const token = isRecord(tokenJson) && typeof tokenJson.token === "string" ? tokenJson.token : null;
  if (!token) {
    return { found: false, reason: "Missing ghcr.io pull token" };
  }

  let tagsRes: Response;
  try {
    tagsRes = await options.fetch(`${GHCR_V2_URL}/${repo}/tags/list?n=100`, {
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
      },
      signal: options.signal ?? AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new RegistryUnavailableError(
      "docker",
      null,
      `ghcr.io tags error for ${repo}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (tagsRes.status === 404) {
    return { found: false, reason: "Image not found on ghcr.io" };
  }
  if (!tagsRes.ok) {
    throw new RegistryUnavailableError(
      "docker",
      tagsRes.status,
      `ghcr.io tags HTTP ${tagsRes.status}`,
    );
  }
  const tagsJson: unknown = await tagsRes.json();
  const rawTags = isRecord(tagsJson) && Array.isArray(tagsJson.tags) ? tagsJson.tags : [];
  const versions = rawTags
    .filter((t): t is string => typeof t === "string" && isValidDockerTag(t))
    .map((t) => toVersion(t, null))
    .toSorted((a, b) => compareDockerTags(a.version, b.version));

  return {
    found: true,
    package: {
      ecosystem: "DOCKER",
      name: normalized,
      versions,
      latestTag: null,
      sourceRepoUrl: null,
    },
  };
};

/** Looks up tags for a Docker Hub or GHCR container image. */
export const fetchDockerImage = async (
  name: string,
  options: DockerFetchOptions,
): Promise<RegistryLookup> => {
  const parsed = parseDockerImageRef(name);
  if (!parsed) {
    return { found: false, reason: "Unsupported Docker registry or image name" };
  }
  const normalized = name.trim().toLowerCase();
  if (parsed.registry === "ghcr") {
    return await fetchGhcrImage(normalized, parsed.repo, options);
  }

  const res = await cachedGet({
    registry: "docker",
    url: `${DOCKER_HUB_API_URL}/${parsed.repo}/tags?page_size=100`,
    accept: "application/json",
    key: registryCacheKey("docker", parsed.repo),
    options,
  });
  if (!res.found) {
    return { found: false, reason: "Image not found on Docker Hub" };
  }
  const versions = parseDockerHubTags(res.body).toSorted((a, b) =>
    compareDockerTags(a.version, b.version),
  );
  return {
    found: true,
    package: {
      ecosystem: "DOCKER",
      name: normalized,
      versions,
      latestTag: null,
      sourceRepoUrl: null,
    },
  };
};
