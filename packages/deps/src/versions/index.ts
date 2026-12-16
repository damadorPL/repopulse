/** Ecosystem-agnostic version helpers used by the planner (npm, PEP 440/Poetry, Docker, GitHub Actions). */
import semver from "semver";

import type { DependencyEcosystem, RangeSyntax } from "../types.js";
import type { BumpResult } from "./bump.js";
import {
  compareDockerTags,
  dockerBumpTag,
  dockerMaxSatisfying,
  dockerSatisfies,
  isCompatibleDockerTag,
  isDockerPrerelease,
  isValidDockerTag,
  parseDockerTag,
} from "./docker.js";
import {
  compareGitHubActionRefs,
  githubActionBumpRef,
  githubActionMaxSatisfying,
  githubActionSatisfies,
  isCompatibleGitHubActionRef,
  isGitHubActionPrerelease,
  isValidGitHubActionRef,
  parseGitHubActionRef,
} from "./github-actions.js";
import {
  compareNpm,
  isNpmPrerelease,
  isSupportedNpmRange,
  npmBumpRange,
  npmLowerBound,
  npmMaxSatisfying,
  npmSatisfies,
} from "./npm.js";
import {
  comparePep440,
  isPep440Prerelease,
  isValidPep440Constraint,
  parsePep440,
  pep440BumpSpecifier,
  pep440LowerBound,
  pep440MaxSatisfying,
  pep440Satisfies,
} from "./pep440.js";

/** Sort comparator; invalid versions sort first. */
export const compareVersions = (ecosystem: DependencyEcosystem, a: string, b: string): number => {
  if (ecosystem === "PYPI") {
    return comparePep440(a, b);
  }
  if (ecosystem === "DOCKER") {
    return compareDockerTags(a, b);
  }
  if (ecosystem === "GITHUB_ACTIONS") {
    return compareGitHubActionRefs(a, b);
  }
  const validA = semver.valid(a) !== null;
  const validB = semver.valid(b) !== null;
  if (!validA || !validB) {
    if (validA === validB) {
      return 0;
    }
    return validA ? 1 : -1;
  }
  return compareNpm(a, b);
};

export const isPrereleaseVersion = (ecosystem: DependencyEcosystem, version: string): boolean => {
  if (ecosystem === "NPM") {
    return isNpmPrerelease(version);
  }
  if (ecosystem === "DOCKER") {
    return isDockerPrerelease(version);
  }
  if (ecosystem === "GITHUB_ACTIONS") {
    return isGitHubActionPrerelease(version);
  }
  return isPep440Prerelease(version);
};

/** `{ major, minor, patch }` of the release part (missing segments = 0), or `null` when invalid. */
export const versionCore = (
  ecosystem: DependencyEcosystem,
  version: string,
): { major: number; minor: number; patch: number; rest: number[] } | null => {
  if (ecosystem === "NPM") {
    const parsed = semver.parse(version);
    return parsed
      ? { major: parsed.major, minor: parsed.minor, patch: parsed.patch, rest: [] }
      : null;
  }
  if (ecosystem === "DOCKER") {
    const parsed = parseDockerTag(version);
    return parsed
      ? {
          major: parsed.core[0],
          minor: parsed.core[1],
          patch: parsed.core[2],
          rest: [],
        }
      : null;
  }
  if (ecosystem === "GITHUB_ACTIONS") {
    const parsed = parseGitHubActionRef(version);
    return parsed
      ? {
          major: parsed.core[0],
          minor: parsed.core[1],
          patch: parsed.core[2],
          rest: [],
        }
      : null;
  }
  const parsed = parsePep440(version);
  if (!parsed) {
    return null;
  }
  const [major = 0, minor = 0, patch = 0, ...rest] = parsed.release;
  return { major, minor, patch, rest };
};

export const isValidRange = (syntax: RangeSyntax, range: string): boolean => {
  if (syntax === "npm") {
    return isSupportedNpmRange(range);
  }
  if (syntax === "docker") {
    return isValidDockerTag(range);
  }
  if (syntax === "github-actions") {
    return isValidGitHubActionRef(range);
  }
  return isValidPep440Constraint(range, syntax);
};

export const satisfiesRange = (syntax: RangeSyntax, version: string, range: string): boolean => {
  if (syntax === "npm") {
    return npmSatisfies(version, range);
  }
  if (syntax === "docker") {
    return dockerSatisfies(version, range);
  }
  if (syntax === "github-actions") {
    return githubActionSatisfies(version, range);
  }
  return pep440Satisfies(version, range, syntax);
};

export const maxSatisfying = (
  syntax: RangeSyntax,
  versions: readonly string[],
  range: string,
): string | null => {
  if (syntax === "npm") {
    return npmMaxSatisfying(versions, range);
  }
  if (syntax === "docker") {
    return dockerMaxSatisfying(versions, range);
  }
  if (syntax === "github-actions") {
    return githubActionMaxSatisfying(versions, range);
  }
  return pep440MaxSatisfying(versions, range, syntax);
};

export const rangeLowerBound = (syntax: RangeSyntax, range: string): string | null => {
  if (syntax === "npm") {
    return npmLowerBound(range);
  }
  if (syntax === "docker") {
    return isValidDockerTag(range) ? range.trim() : null;
  }
  if (syntax === "github-actions") {
    return isValidGitHubActionRef(range) ? range.trim() : null;
  }
  return pep440LowerBound(range, syntax);
};

export const bumpRange = (syntax: RangeSyntax, declared: string, target: string): BumpResult => {
  if (syntax === "npm") {
    return npmBumpRange(declared, target);
  }
  if (syntax === "docker") {
    return dockerBumpTag(declared, target);
  }
  if (syntax === "github-actions") {
    return githubActionBumpRef(declared, target);
  }
  return pep440BumpSpecifier(declared, target, syntax);
};

/** `true` when `candidate` is compatible with `declared` (e.g. same Docker variant or Action tag precision). */
export const isCompatibleCandidate = (
  syntax: RangeSyntax,
  declared: string,
  candidate: string,
): boolean => {
  if (syntax === "docker") {
    return isCompatibleDockerTag(declared, candidate);
  }
  if (syntax === "github-actions") {
    return isCompatibleGitHubActionRef(declared, candidate);
  }
  return true;
};
