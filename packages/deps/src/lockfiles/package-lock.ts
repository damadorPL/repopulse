/** `package-lock.json` / `npm-shrinkwrap.json` (v1, v2, v3) reader. */
import { isRecord } from "../util.js";
import { formatLockfileVersion, guardPrepareLockfile } from "./common.js";
import type { LockfileVersions, PreparedLockfile } from "./common.js";

const DEPENDENCY_KEYS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

/** Parses `package-lock.json` / `npm-shrinkwrap.json` once and allows reading any importer without re-parsing JSON. */
export const preparePackageLock = (text: string, path = "package-lock.json"): PreparedLockfile =>
  guardPrepareLockfile(text, path, () => {
    const data: unknown = JSON.parse(text.codePointAt(0) === 0xfe_ff ? text.slice(1) : text);
    if (!isRecord(data)) {
      throw new Error("not a JSON object");
    }
    const formatVersion = formatLockfileVersion(data.lockfileVersion);
    const packages = isRecord(data.packages) ? data.packages : null;
    const v1Dependencies = !packages && isRecord(data.dependencies) ? data.dependencies : null;

    return {
      readFor(importer) {
        const versions = new Map<string, string>();
        if (packages) {
          const importerEntry = packages[importer];
          const names = new Set<string>();
          if (isRecord(importerEntry)) {
            for (const key of DEPENDENCY_KEYS) {
              const section = importerEntry[key];
              if (isRecord(section)) {
                for (const name of Object.keys(section)) {
                  names.add(name);
                }
              }
            }
          }
          for (const name of names) {
            const candidates =
              importer === ""
                ? [`node_modules/${name}`]
                : [`${importer}/node_modules/${name}`, `node_modules/${name}`];
            for (const key of candidates) {
              const entry = packages[key];
              if (!isRecord(entry)) {
                continue;
              }
              if (entry.link === true) {
                break;
              }
              if (typeof entry.version === "string") {
                versions.set(name, entry.version);
                break;
              }
            }
          }
        } else if (importer === "" && v1Dependencies) {
          // lockfileVersion 1: no importer list; every top-level entry is reported (callers look up direct names).
          for (const [name, entry] of Object.entries(v1Dependencies)) {
            if (
              isRecord(entry) &&
              typeof entry.version === "string" &&
              !entry.version.startsWith("file:")
            ) {
              versions.set(name, entry.version);
            }
          }
        }
        return { versions, formatVersion, warnings: [] };
      },
      readAll() {
        const result: { name: string; version: string }[] = [];
        if (packages) {
          for (const [key, entry] of Object.entries(packages)) {
            if (!isRecord(entry) || entry.link === true || typeof entry.version !== "string") {
              continue;
            }
            const nmIdx = key.lastIndexOf("node_modules/");
            if (nmIdx === -1) {
              continue;
            }
            const name = key.slice(nmIdx + "node_modules/".length);
            if (name !== "" && entry.version !== "") {
              result.push({ name, version: entry.version });
            }
          }
        } else if (v1Dependencies) {
          const visit = (deps: Record<string, unknown>): void => {
            for (const [name, entry] of Object.entries(deps)) {
              if (!isRecord(entry)) {
                continue;
              }
              if (typeof entry.version === "string" && !entry.version.startsWith("file:")) {
                result.push({ name, version: entry.version });
              }
              if (isRecord(entry.dependencies)) {
                visit(entry.dependencies);
              }
            }
          };
          visit(v1Dependencies);
        }
        return result;
      },
    };
  });

/**
 * Resolved versions of the direct dependencies of `importer` (the manifest's directory relative to the lockfile's,
 * `""` = root). Workspace members resolve `<importer>/node_modules/<name>` first, then the hoisted
 * `node_modules/<name>`. Linked (workspace) packages are skipped.
 *
 * Exported for unit tests.
 *
 * @internal
 */
export const readPackageLock = (
  text: string,
  importer = "",
  path = "package-lock.json",
): LockfileVersions => preparePackageLock(text, path).readFor(importer, []);
