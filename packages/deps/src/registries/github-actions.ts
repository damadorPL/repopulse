/** GitHub Actions tag lookup via the public GitHub REST tags API (`api.github.com`). */
import { isRecord } from "../util.js";
import { compareGitHubActionRefs, isValidGitHubActionRef } from "../versions/github-actions.js";
import { cachedGet, registryCacheKey, type RegistryFetchOptions } from "./cache.js";
import type { RegistryLookup, RegistryVersion } from "./types.js";

const GITHUB_API_URL = "https://api.github.com/repos";
const REPO_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;

export type GitHubActionsFetchOptions = RegistryFetchOptions;

const parseTagsJson = (body: string): RegistryVersion[] => {
  const parsed: unknown = JSON.parse(body);
  if (!Array.isArray(parsed)) {
    return [];
  }
  const versions: RegistryVersion[] = [];
  for (const item of parsed) {
    if (!isRecord(item) || typeof item.name !== "string" || !isValidGitHubActionRef(item.name)) {
      continue;
    }
    versions.push({
      version: item.name,
      publishedAt: null,
      deprecated: false,
      yanked: false,
      requiresPython: null,
      sha256: [],
    });
  }
  return versions;
};

/** Looks up version tags for a GitHub Action (`owner/repo`). */
export const fetchGitHubAction = async (
  name: string,
  options: GitHubActionsFetchOptions,
): Promise<RegistryLookup> => {
  const normalized = name.trim().toLowerCase();
  if (
    !REPO_NAME_RE.test(normalized) ||
    normalized.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    return { found: false, reason: "Invalid GitHub Action repository name" };
  }
  const res = await cachedGet({
    registry: "github-actions",
    url: `${GITHUB_API_URL}/${normalized}/tags?per_page=100`,
    accept: "application/vnd.github+json",
    key: registryCacheKey("github-actions", normalized),
    options,
  });
  if (!res.found) {
    return { found: false, reason: "Action repository not found on GitHub" };
  }
  const versions = parseTagsJson(res.body).toSorted((a, b) =>
    compareGitHubActionRefs(a.version, b.version),
  );
  return {
    found: true,
    package: {
      ecosystem: "GITHUB_ACTIONS",
      name: normalized,
      versions,
      latestTag: null,
      sourceRepoUrl: `https://github.com/${normalized}`,
    },
  };
};
