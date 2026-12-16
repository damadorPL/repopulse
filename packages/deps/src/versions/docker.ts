/** Docker image tag parsing, comparison, compatibility, and bumping. */
import type { BumpResult } from "./bump.js";

export interface ParsedDockerTag {
  raw: string;
  prefixV: boolean;
  core: [number, number, number];
  precision: 1 | 2 | 3;
  prerelease: string | null;
  variant: string;
}

const DOCKER_TAG_RE =
  /^(?<v>v)?(?<major>\d+)(?:\.(?<minor>\d+)(?:\.(?<patch>\d+))?)?(?<pre>-(?:alpha|beta|rc|dev|preview)(?:[.-]?\d+)*)?(?<variant>-[a-z0-9._-]+)?$/iu;

const PRERELEASE_PREFIX_RE = /^(?<pre>-(?:alpha|beta|rc|dev|preview)(?:[.-]?\d+)*)(?<rest>.*)$/iu;

/** Parses a versioned Docker tag (e.g. `0.13.17`, `19-alpine`, `26-trixie-slim`, `v1.2.3-rc.1-alpine`). */
export const parseDockerTag = (tag: string): ParsedDockerTag | null => {
  const trimmed = tag.trim();
  if (!trimmed) {
    return null;
  }
  const match = DOCKER_TAG_RE.exec(trimmed);
  if (!match?.groups) {
    return null;
  }
  const majorStr = match.groups.major;
  if (majorStr === undefined) {
    return null;
  }
  const major = Number.parseInt(majorStr, 10);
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
  // Reject huge numeric strings like YYYYMMDD dates? Actually dates like 20261216 are valid integers,
  // but single-segment tags > 10000 without variant are usually dates/SHAs. Keep <= 99999.
  const precision: 1 | 2 | 3 = patchStr !== undefined ? 3 : minorStr !== undefined ? 2 : 1;
  let prerelease = match.groups.pre ?? null;
  let variant = match.groups.variant ?? "";
  if (prerelease === null && variant !== "") {
    const preMatch = PRERELEASE_PREFIX_RE.exec(variant);
    if (preMatch?.groups) {
      prerelease = preMatch.groups.pre ?? null;
      variant = preMatch.groups.rest ?? "";
    }
  }
  return {
    raw: trimmed,
    prefixV: Boolean(match.groups.v),
    core: [major, minor, patch],
    precision,
    prerelease: prerelease ? prerelease.toLowerCase() : null,
    variant: variant.toLowerCase(),
  };
};

export const isValidDockerTag = (tag: string): boolean => parseDockerTag(tag) !== null;

export const isDockerPrerelease = (tag: string): boolean =>
  parseDockerTag(tag)?.prerelease !== null;

/** `true` when `candidate` shares the same `v` prefix, precision, and OS/distro variant as `declared`. */
export const isCompatibleDockerTag = (declared: string, candidate: string): boolean => {
  const a = parseDockerTag(declared);
  const b = parseDockerTag(candidate);
  if (!a || !b) {
    return false;
  }
  return a.prefixV === b.prefixV && a.precision === b.precision && a.variant === b.variant;
};

export const compareDockerTags = (a: string, b: string): number => {
  const pa = parseDockerTag(a);
  const pb = parseDockerTag(b);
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

export const dockerSatisfies = (version: string, range: string): boolean =>
  version.trim() === range.trim();

export const dockerMaxSatisfying = (versions: readonly string[], range: string): string | null => {
  const trimmed = range.trim();
  return versions.includes(trimmed) ? trimmed : null;
};

export const dockerBumpTag = (declared: string, target: string): BumpResult => {
  if (!isCompatibleDockerTag(declared, target)) {
    return { outcome: "blocked" };
  }
  if (compareDockerTags(target, declared) <= 0) {
    return { outcome: "unchanged" };
  }
  return { outcome: "bumped", declared: target };
};
