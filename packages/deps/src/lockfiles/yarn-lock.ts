/** `yarn.lock` reader: classic (v1, custom format) and Berry (YAML with `resolution`). Check only. */
import { parse as parseYaml } from "yaml";

import { isRecord } from "../util.js";
import { formatLockfileVersion, guardPrepareLockfile } from "./common.js";
import type { LockfileVersions, PreparedLockfile } from "./common.js";

/** Splits a lock key `"name@range"` / `"name@npm:range"` into name and range. */
const splitDescriptor = (descriptor: string): { name: string; range: string } | null => {
  const value = descriptor.trim().replaceAll(/^"|"$/gu, "");
  const at = value.indexOf("@", 1);
  if (at === -1) {
    return null;
  }
  return { name: value.slice(0, at), range: value.slice(at + 1) };
};

/** Reads classic `yarn.lock` blocks into `descriptor → version`. */
const parseClassic = (text: string): Map<string, string> => {
  const resolved = new Map<string, string>();
  let descriptors: string[] = [];
  for (const rawLine of text.split(/\r?\n/u)) {
    if (rawLine.trim() === "" || rawLine.trimStart().startsWith("#")) {
      continue;
    }
    if (!/^\s/u.test(rawLine)) {
      // `"a@^1.0.0", a@^1.1.0:` header.
      descriptors = rawLine
        .replace(/:\s*$/u, "")
        .split(/,\s*/u)
        .map((d) => d.trim().replaceAll(/^"|"$/gu, ""));
      continue;
    }
    const match = /^\s+version:?\s+"?(?<version>[^"\s]+)"?/u.exec(rawLine);
    const version = match?.groups?.version;
    if (version !== undefined && version !== "" && /^\s{2}\S/u.test(rawLine)) {
      for (const descriptor of descriptors) {
        resolved.set(descriptor, version);
      }
    }
  }
  return resolved;
};

/** Parses `yarn.lock` once and indexes descriptors by name for O(1) lookup across workspace manifests. */
export const prepareYarnLock = (text: string, path = "yarn.lock"): PreparedLockfile =>
  guardPrepareLockfile(text, path, () => {
    const isBerry = /^__metadata:/mu.test(text);
    const byDescriptor = new Map<string, string>();
    let formatVersion: string;
    if (isBerry) {
      const data: unknown = parseYaml(text, { maxAliasCount: 100, uniqueKeys: false });
      if (!isRecord(data)) {
        throw new Error("not a YAML mapping");
      }
      const metadata = isRecord(data.__metadata) ? data.__metadata : {};
      formatVersion = `berry/${formatLockfileVersion(metadata.version) ?? "unknown"}`;
      for (const [key, entry] of Object.entries(data)) {
        if (key === "__metadata" || !isRecord(entry)) {
          continue;
        }
        if (typeof entry.version !== "string" && typeof entry.version !== "number") {
          continue;
        }
        const version = String(entry.version);
        for (const descriptor of key.split(/,\s*/u)) {
          byDescriptor.set(descriptor.trim(), version);
        }
      }
    } else {
      if (!/#\s*yarn lockfile v1/iu.test(text.slice(0, 500))) {
        throw new Error("unknown yarn.lock format");
      }
      formatVersion = "classic";
      for (const [descriptor, version] of parseClassic(text)) {
        byDescriptor.set(descriptor, version);
      }
    }

    // Pre-index registry versions by package name for O(1) fallback lookup.
    const byName = new Map<string, Set<string>>();
    for (const [descriptor, version] of byDescriptor) {
      const parts = splitDescriptor(descriptor);
      if (!parts || /^(?:workspace|patch|portal|link|file|git|https?):/u.test(parts.range)) {
        continue;
      }
      byName.getOrInsertComputed(parts.name, () => new Set<string>()).add(version);
    }

    return {
      readFor(_importer, dependencies) {
        const versions = new Map<string, string>();
        for (const { name, declared } of dependencies) {
          const version =
            byDescriptor.get(`${name}@${declared}`) ?? byDescriptor.get(`${name}@npm:${declared}`);
          if (version !== undefined && version !== "") {
            versions.set(name, version);
          }
        }
        // Fallback: a single entry for the name (range spelled differently, e.g. normalized by Berry).
        for (const { name } of dependencies) {
          if (versions.has(name)) {
            continue;
          }
          const found = byName.get(name);
          if (found?.size === 1) {
            const [onlyVersion] = found;
            if (onlyVersion !== undefined) {
              versions.set(name, onlyVersion);
            }
          }
        }
        return { versions, formatVersion, warnings: [] };
      },
      readAll() {
        const result: { name: string; version: string }[] = [];
        for (const [name, versions] of byName) {
          for (const version of versions) {
            if (version !== "") {
              result.push({ name, version });
            }
          }
        }
        return result;
      },
    };
  });

/**
 * Resolved versions of the given direct dependencies. Yarn keys entries by `name@range`, so the declared ranges
 * of the manifest are needed (`declared` = `[{ name, range }]`).
 *
 * Exported for unit tests.
 *
 * @internal
 */
export const readYarnLock = (
  text: string,
  declared: readonly { name: string; range: string }[],
  path = "yarn.lock",
): LockfileVersions =>
  prepareYarnLock(text, path).readFor(
    "",
    declared.map((d) => ({ name: d.name, declared: d.range })),
  );
