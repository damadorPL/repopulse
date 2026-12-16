/** GitHub Actions tag ref parsing, comparison, compatibility, and bumping (`v4`, `v4.1.2`, etc.). */
import type { BumpResult } from "./bump.js";

export interface ParsedGitHubActionRef {
  raw: string;
  prefixV: boolean;
  core: [number, number, number];
  precision: 1 | 2 | 3;
  prerelease: string | null;
}

const ACTION_TAG_RE =
  /^(?<v>v)?(?<major>\d+)(?:\.(?<minor>\d+)(?:\.(?<patch>\d+))?)?(?<pre>-(?:alpha|beta|rc|dev|preview)[0-9a-z.-]*)?$/iu;

export const parseGitHubActionRef = (ref: string): ParsedGitHubActionRef | null => {
  const trimmed = ref.trim();
  const match = ACTION_TAG_RE.exec(trimmed);
  if (!match?.groups || match.groups.major === undefined) {
    return null;
  }
  const major = Number.parseInt(match.groups.major, 10);
  const minorStr = match.groups.minor;
  const patchStr = match.groups.patch;
  const minor = minorStr === undefined ? 0 : Number.parseInt(minorStr, 10);
  const patch = patchStr === undefined ? 0 : Number.parseInt(patchStr, 10);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }
  const precision: 1 | 2 | 3 = patchStr !== undefined ? 3 : minorStr !== undefined ? 2 : 1;
  return {
    raw: trimmed,
    prefixV: Boolean(match.groups.v),
    core: [major, minor, patch],
    precision,
    prerelease: match.groups.pre ? match.groups.pre.toLowerCase() : null,
  };
};

export const isValidGitHubActionRef = (ref: string): boolean => parseGitHubActionRef(ref) !== null;

export const isGitHubActionPrerelease = (ref: string): boolean =>
  parseGitHubActionRef(ref)?.prerelease !== null;

export const isCompatibleGitHubActionRef = (declared: string, candidate: string): boolean => {
  const a = parseGitHubActionRef(declared);
  const b = parseGitHubActionRef(candidate);
  if (!a || !b) {
    return false;
  }
  return a.prefixV === b.prefixV && a.precision === b.precision;
};

export const compareGitHubActionRefs = (a: string, b: string): number => {
  const pa = parseGitHubActionRef(a);
  const pb = parseGitHubActionRef(b);
  if (!pa || !pb) {
    if (pa === pb) {
      return 0;
    }
    return pa ? 1 : -1;
  }
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa.core[i] ?? 0) - (pb.core[i] ?? 0);
    if (diff !== 0) {
      return diff > 0 ? 1 : -1;
    }
  }
  if (pa.prerelease === pb.prerelease) {
    return 0;
  }
  if (pa.prerelease === null) {
    return 1;
  }
  if (pb.prerelease === null) {
    return -1;
  }
  return pa.prerelease < pb.prerelease ? -1 : 1;
};

export const githubActionSatisfies = (version: string, range: string): boolean =>
  version.trim() === range.trim();

export const githubActionMaxSatisfying = (
  versions: readonly string[],
  range: string,
): string | null => {
  const trimmed = range.trim();
  return versions.includes(trimmed) ? trimmed : null;
};

export const githubActionBumpRef = (declared: string, target: string): BumpResult => {
  if (!isCompatibleGitHubActionRef(declared, target)) {
    return { outcome: "blocked" };
  }
  if (compareGitHubActionRefs(target, declared) <= 0) {
    return { outcome: "unchanged" };
  }
  return { outcome: "bumped", declared: target };
};
