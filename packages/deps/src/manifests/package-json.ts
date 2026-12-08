/** `package.json` parser: direct dependencies by type, with the location of each value for span edits. */
import type { DependencyKind, ParsedDependency } from "../types.js";
import { isRecord } from "../util.js";
import { npmUnsupportedReason } from "../versions/npm.js";
import { ManifestParseError } from "./errors.js";
import { jsonPathKey, locateJsonStrings } from "./json-locate.js";
import type { JsonLocations } from "./json-locate.js";

/** `package.json` dependency sections and their kinds. */
const PACKAGE_JSON_SECTIONS: readonly { key: string; kind: DependencyKind }[] = [
  { key: "dependencies", kind: "PROD" },
  { key: "devDependencies", kind: "DEV" },
  { key: "peerDependencies", kind: "PEER" },
  { key: "optionalDependencies", kind: "OPTIONAL" },
];

/** Override tables: listed as `UNSUPPORTED_SOURCE` (kind `PROD`, `group` = the table name), never updated. */
const OVERRIDE_TABLES: readonly { path: string[]; group: string; reason: string }[] = [
  { path: ["overrides"], group: "overrides", reason: "npm override (not updated)" },
  { path: ["pnpm", "overrides"], group: "pnpm.overrides", reason: "pnpm override (not updated)" },
  { path: ["resolutions"], group: "resolutions", reason: "Yarn resolution (not updated)" },
];

export interface PackageJsonManifest {
  name: string | null;
  version: string | null;
  /** The `packageManager` field (`"pnpm@9.12.0"`), or `null`. */
  packageManager: string | null;
  /** `workspaces` globs (array form or `{ packages }`), or `null` when absent. */
  workspaces: string[] | null;
  dependencies: ParsedDependency[];
}

/** Section key of a dependency kind (`PROD` → `dependencies`). */
export const packageJsonSectionOf = (kind: DependencyKind): string | null =>
  PACKAGE_JSON_SECTIONS.find((section) => section.kind === kind)?.key ?? null;

const parsePackageJsonObject = (
  text: string,
  path: string,
): { data: Record<string, unknown>; locations: JsonLocations } => {
  let data: unknown;
  let locations: JsonLocations;
  try {
    ({ locations } = locateJsonStrings(text, { maxDepth: 3 }));
    data = JSON.parse(text.codePointAt(0) === 0xfe_ff ? text.slice(1) : text);
  } catch (error) {
    throw new ManifestParseError(
      path,
      `invalid JSON (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (!isRecord(data)) {
    throw new ManifestParseError(path, "not a JSON object");
  }
  return { data, locations };
};

const collectSectionDependencies = (
  data: Record<string, unknown>,
  locations: JsonLocations,
  path: string,
): ParsedDependency[] => {
  const dependencies: ParsedDependency[] = [];
  for (const { key, kind } of PACKAGE_JSON_SECTIONS) {
    const section = data[key];
    if (!isRecord(section)) {
      continue;
    }
    for (const [name, value] of Object.entries(section)) {
      const located = locations.get(jsonPathKey([key, name]));
      const declared = typeof value === "string" ? value : "";
      const reason =
        typeof value === "string" ? npmUnsupportedReason(value) : "Not a version string";
      dependencies.push({
        name,
        rawName: name,
        kind,
        group: "",
        declared,
        rangeSyntax: "npm",
        span: located?.plain === true ? located.span : null,
        supported: reason === null,
        ...(reason === null ? {} : { unsupportedReason: reason }),
        file: path,
      });
    }
  }
  return dependencies;
};

const collectOverrideDependencies = (
  data: Record<string, unknown>,
  path: string,
): ParsedDependency[] => {
  const dependencies: ParsedDependency[] = [];
  for (const table of OVERRIDE_TABLES) {
    let section: unknown = data;
    for (const segment of table.path) {
      section = isRecord(section) ? section[segment] : undefined;
    }
    if (!isRecord(section)) {
      continue;
    }
    for (const [name, value] of Object.entries(section)) {
      if (typeof value !== "string") {
        continue;
      }
      dependencies.push({
        name,
        rawName: name,
        kind: "PROD",
        group: table.group,
        declared: value,
        rangeSyntax: "npm",
        span: null,
        supported: false,
        unsupportedReason: table.reason,
        file: path,
      });
    }
  }
  return dependencies;
};

const extractWorkspaces = (workspacesField: unknown): string[] | null => {
  if (Array.isArray(workspacesField)) {
    return workspacesField.filter((g): g is string => typeof g === "string");
  }
  if (isRecord(workspacesField) && Array.isArray(workspacesField.packages)) {
    return workspacesField.packages.filter((g): g is string => typeof g === "string");
  }
  return null;
};

/**
 * Parses a `package.json`. Unsupported specs (git, file, workspace, catalog, alias, URL, `*`, dist-tags) are kept
 * with `supported: false`. Throws {@link ManifestParseError} when the file is not a JSON object.
 */
export const parsePackageJson = (text: string, path = "package.json"): PackageJsonManifest => {
  const { data, locations } = parsePackageJsonObject(text, path);
  const dependencies = [
    ...collectSectionDependencies(data, locations, path),
    ...collectOverrideDependencies(data, path),
  ];

  return {
    name: typeof data.name === "string" ? data.name : null,
    version: typeof data.version === "string" ? data.version : null,
    packageManager: typeof data.packageManager === "string" ? data.packageManager : null,
    workspaces: extractWorkspaces(data.workspaces),
    dependencies,
  };
};
