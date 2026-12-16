import type { DependencyEcosystem } from "../types.js";
import { fetchDockerImage } from "./docker.js";
import type { DockerFetchOptions } from "./docker.js";
import { fetchGitHubAction } from "./github-actions.js";
import { fetchNpmPackage } from "./npm.js";
import type { NpmFetchOptions } from "./npm.js";
import { fetchPypiPackage } from "./pypi.js";
import type { PypiFetchOptions } from "./pypi.js";
import type { RegistryLookup } from "./types.js";

/** Looks a dependency up on its ecosystem's public registry. */
export const fetchRegistryPackage = async (
  ecosystem: DependencyEcosystem,
  name: string,
  options: NpmFetchOptions & PypiFetchOptions & DockerFetchOptions,
): Promise<RegistryLookup> => {
  switch (ecosystem) {
    case "NPM": {
      return await fetchNpmPackage(name, options);
    }
    case "PYPI": {
      return await fetchPypiPackage(name, options);
    }
    case "DOCKER": {
      return await fetchDockerImage(name, options);
    }
    case "GITHUB_ACTIONS": {
      return await fetchGitHubAction(name, options);
    }
    default: {
      const exhaustive: never = ecosystem;
      throw new Error(`Unsupported ecosystem: ${String(exhaustive)}`);
    }
  }
};

export * from "./cache.js";
export * from "./docker.js";
export * from "./github-actions.js";
export * from "./github-url.js";
export * from "./npm.js";
export * from "./pypi.js";
export type * from "./types.js";
