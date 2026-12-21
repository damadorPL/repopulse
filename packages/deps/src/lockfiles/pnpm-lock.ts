/** `pnpm-lock.yaml` reader (v6 – v9 importer layout, plus the older `specifiers` layout and pnpm 11+ multi-document streams). */
import { parseAllDocuments } from "yaml";

import { parsePnpmCatalogRef, PNPM_CATALOG_IMPORTER } from "../manifests/pnpm-workspace.js";
import { isRecord } from "../util.js";
import { formatLockfileVersion, guardPrepareLockfile } from "./common.js";
import type { LockfileVersions, PreparedLockfile } from "./common.js";

const DEPENDENCY_KEYS = ["dependencies", "devDependencies", "optionalDependencies"] as const;
const MAX_PNPM_LOCK_DOCUMENTS = 10;
const MAX_ALIAS_COUNT = 100;

/** `1.2.3(react@18.2.0)` / `1.2.3_react@18.2.0` → `1.2.3`; `link:` / `file:` → `null`. */
export const stripPnpmVersionSuffix = (version: string): string | null => {
  if (/^(?:link|file|workspace|git|https?):/u.test(version)) {
    return null;
  }
  const paren = version.indexOf("(");
  const withoutPeers = paren === -1 ? version : version.slice(0, paren);
  const underscore = withoutPeers.indexOf("_");
  return underscore === -1 ? withoutPeers : withoutPeers.slice(0, underscore);
};

const extractPnpmRawVersion = (value: unknown): string | null => {
  if (typeof value === "string") {
    return value;
  }
  if (isRecord(value) && typeof value.version === "string") {
    return value.version;
  }
  return null;
};

const readDependencySection = (
  section: unknown,
  onEntry: (name: string, value: unknown, version: string) => void,
): void => {
  if (!isRecord(section)) {
    return;
  }
  for (const [name, value] of Object.entries(section)) {
    const raw = extractPnpmRawVersion(value);
    const version = raw === null ? null : stripPnpmVersionSuffix(raw);
    if (version !== null && version !== "") {
      onEntry(name, value, version);
    }
  }
};

const readCatalogVersions = (
  catalogs: Record<string, unknown> | null,
  importers: Record<string, unknown> | null,
): Map<string, string> => {
  const versions = new Map<string, string>();
  if (catalogs) {
    for (const [catalogName, entries] of Object.entries(catalogs)) {
      readDependencySection(entries, (name, _value, version) => {
        versions.set(`${catalogName}\0${name}`, version);
      });
    }
  }
  if (importers) {
    for (const entry of Object.values(importers)) {
      if (!isRecord(entry)) {
        continue;
      }
      for (const key of DEPENDENCY_KEYS) {
        readDependencySection(entry[key], (name, value, version) => {
          if (!isRecord(value) || typeof value.specifier !== "string") {
            return;
          }
          const catalogName = parsePnpmCatalogRef(value.specifier);
          if (catalogName === null) {
            return;
          }
          const compositeKey = `${catalogName}\0${name}`;
          if (!versions.has(compositeKey)) {
            versions.set(compositeKey, version);
          }
        });
      }
    }
  }
  return versions;
};

/** Parses `pnpm-lock.yaml` once and allows reading any importer without re-parsing YAML. */
export const preparePnpmLock = (text: string, path = "pnpm-lock.yaml"): PreparedLockfile =>
  guardPrepareLockfile(text, path, () => {
    const docs = parseAllDocuments(text, { uniqueKeys: false });
    if (docs.length === 0) {
      throw new Error("not a YAML mapping");
    }
    if (docs.length > MAX_PNPM_LOCK_DOCUMENTS) {
      throw new Error("too many YAML documents");
    }
    const parsedDocs: Record<string, unknown>[] = [];
    for (const doc of docs) {
      const [firstError] = doc.errors;
      if (firstError) {
        throw firstError;
      }
      const parsed: unknown = doc.toJS({ maxAliasCount: MAX_ALIAS_COUNT });
      if (!isRecord(parsed)) {
        throw new Error("not a YAML mapping");
      }
      parsedDocs.push(parsed);
    }
    const data = parsedDocs.at(-1);
    if (!data) {
      throw new Error("not a YAML mapping");
    }
    const formatVersion = formatLockfileVersion(data.lockfileVersion);
    const importers = isRecord(data.importers) ? data.importers : null;
    const catalogs = isRecord(data.catalogs) ? data.catalogs : null;

    return {
      readFor(importer) {
        if (importer === PNPM_CATALOG_IMPORTER) {
          return {
            versions: readCatalogVersions(catalogs, importers),
            formatVersion,
            warnings: [],
          };
        }

        const importerKey = importer === "" ? "." : importer;
        let entry: unknown;
        if (importers) {
          entry = importers[importerKey];
        } else if (importerKey === ".") {
          entry = data;
        }
        const versions = new Map<string, string>();
        if (isRecord(entry)) {
          for (const key of DEPENDENCY_KEYS) {
            readDependencySection(entry[key], (name, _value, version) => {
              versions.set(name, version);
            });
          }
        }
        return { versions, formatVersion, warnings: [] };
      },
      readAll() {
        const result: { name: string; version: string }[] = [];
        const pkgs = isRecord(data.packages) ? data.packages : null;
        if (!pkgs) {
          return result;
        }
        for (const key of Object.keys(pkgs)) {
          const normalized = key.startsWith("/") ? key.slice(1) : key;
          const at = normalized.indexOf("@", 1);
          if (at <= 0) {
            continue;
          }
          const name = normalized.slice(0, at);
          const version = stripPnpmVersionSuffix(normalized.slice(at + 1));
          if (name !== "" && version !== null && version !== "") {
            result.push({ name, version });
          }
        }
        return result;
      },
    };
  });

/**
 * Resolved versions of the direct dependencies of `importer` (path relative to the lockfile directory; `"."` or
 * `""` = root). Lockfiles without `importers` (single project, pnpm < 7) are read from the top level.
 * Multi-document lockfiles (pnpm 11+ boot/env doc followed by the project lockfile) read the final document.
 *
 * Exported for unit tests.
 *
 * @internal
 */
export const readPnpmLock = (
  text: string,
  importer = ".",
  path = "pnpm-lock.yaml",
): LockfileVersions => preparePnpmLock(text, path).readFor(importer, []);
