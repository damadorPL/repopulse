import type { DependencyEcosystem } from "../types.js";
import { fetchNpmPackage } from "./npm.js";
import type { NpmFetchOptions } from "./npm.js";
import { fetchPypiPackage } from "./pypi.js";
import type { PypiFetchOptions } from "./pypi.js";
import type { RegistryLookup } from "./types.js";

/** Looks a dependency up on its ecosystem's public registry. */
export const fetchRegistryPackage = async (
  ecosystem: DependencyEcosystem,
  name: string,
  options: NpmFetchOptions & PypiFetchOptions,
): Promise<RegistryLookup> =>
  ecosystem === "NPM"
    ? await fetchNpmPackage(name, options)
    : await fetchPypiPackage(name, options);

export * from "./cache.js";
export * from "./github-url.js";
export * from "./npm.js";
export * from "./pypi.js";
export type * from "./types.js";
