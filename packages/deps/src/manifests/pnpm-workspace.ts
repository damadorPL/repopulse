/** `pnpm-workspace.yaml` parser: extracts `packages` globs plus `catalog` / `catalogs` dependency specs with spans. */
import { isAlias, isMap, isScalar, isSeq, parseDocument, Scalar } from "yaml";
import type { YAMLMap } from "yaml";

import type { DependencyKind, ParsedDependency, TextSpan } from "../types.js";
import { isRecord } from "../util.js";
import { npmUnsupportedReason } from "../versions/npm.js";
import { ManifestParseError } from "./errors.js";

/** Sentinel `lockfileImporter` used when reading catalog entries from `pnpm-lock.yaml`. */
export const PNPM_CATALOG_IMPORTER = "pnpm-workspace.yaml";
/** `DependencyUpdate.group` for the top-level `catalog:` section in `pnpm-workspace.yaml`. */
export const PNPM_DEFAULT_CATALOG_GROUP = "catalog";

const MAX_YAML_ALIASES = 50;

export type YamlScalarQuote = "PLAIN" | "QUOTE_SINGLE" | "QUOTE_DOUBLE";

export interface PnpmWorkspaceDependency extends ParsedDependency {
  kind: Extract<DependencyKind, "GROUP">;
  /** Path inside the parsed YAML mapping (`["catalog", name]` or `["catalogs", catalogName, name]`). */
  yamlPath: string[];
  /** Scalar quoting style for span-preserving rewrites, or `null` when not safely rewritable. */
  scalarStyle: YamlScalarQuote | null;
}

export interface PnpmWorkspaceManifest {
  packages: string[];
  dependencies: PnpmWorkspaceDependency[];
}

/**
 * Parses a `"catalog:"` or `"catalog:<name>"` dependency spec into its pnpm lockfile catalog key
 * (`"default"` or `<name>`), or `null` when `spec` is not a catalog reference.
 */
export const parsePnpmCatalogRef = (spec: string): string | null => {
  const value = spec.trim();
  if (!value.toLowerCase().startsWith("catalog:")) {
    return null;
  }
  const rest = value.slice("catalog:".length).trim();
  return rest === "" || rest === "default" ? "default" : rest;
};

/** Maps a catalog `DependencyUpdate.group` (`"catalog"` or `"catalog:<name>"`) to its `pnpm-lock.yaml` catalog key. */
export const pnpmCatalogNameFromGroup = (group: string): string | null => {
  if (group === PNPM_DEFAULT_CATALOG_GROUP || group === "catalog:" || group === "catalog:default") {
    return "default";
  }
  if (group.startsWith("catalog:")) {
    const name = group.slice("catalog:".length);
    return name === "" ? "default" : name;
  }
  return null;
};

/** Composite key used in `LockfileVersions.versions` for catalog entries so named catalogs never collide. */
export const pnpmCatalogLockfileKey = (group: string, name: string): string =>
  `${pnpmCatalogNameFromGroup(group) ?? "default"}\0${name}`;

const extractScalarSpan = (
  node: Scalar,
  declared: string,
  text: string,
  bomOffset: number,
): { span: TextSpan; scalarStyle: YamlScalarQuote } | { span: null; scalarStyle: null } => {
  if (
    (node.anchor !== undefined && node.anchor !== "") ||
    (node.tag !== undefined && node.tag !== "") ||
    !node.range
  ) {
    return { span: null, scalarStyle: null };
  }
  const rawStart = node.range[0] + bomOffset;
  const rawEnd = node.range[1] + bomOffset;
  const raw = text.slice(rawStart, rawEnd);
  if (raw.includes("\n") || raw.includes("\r")) {
    return { span: null, scalarStyle: null };
  }
  if (node.type === Scalar.PLAIN && raw === declared) {
    return { span: { start: rawStart, end: rawEnd }, scalarStyle: "PLAIN" };
  }
  if (
    node.type === Scalar.QUOTE_DOUBLE &&
    raw.length >= 2 &&
    raw.startsWith('"') &&
    raw.endsWith('"') &&
    raw.slice(1, -1) === declared
  ) {
    return { span: { start: rawStart + 1, end: rawEnd - 1 }, scalarStyle: "QUOTE_DOUBLE" };
  }
  if (
    node.type === Scalar.QUOTE_SINGLE &&
    raw.length >= 2 &&
    raw.startsWith("'") &&
    raw.endsWith("'") &&
    raw.slice(1, -1) === declared
  ) {
    return { span: { start: rawStart + 1, end: rawEnd - 1 }, scalarStyle: "QUOTE_SINGLE" };
  }
  return { span: null, scalarStyle: null };
};

const lookupJsString = (root: unknown, path: readonly string[]): string | null => {
  let current: unknown = root;
  for (const segment of path) {
    if (!isRecord(current)) {
      return null;
    }
    current = current[segment];
  }
  return typeof current === "string" ? current : null;
};

const collectCatalogMap = (params: {
  map: YAMLMap;
  group: string;
  basePath: readonly string[];
  file: string;
  text: string;
  bomOffset: number;
  jsData: unknown;
  out: PnpmWorkspaceDependency[];
}): void => {
  const { map, group, basePath, file, text, bomOffset, jsData, out } = params;
  for (const pair of map.items) {
    if (!isScalar(pair.key) || typeof pair.key.value !== "string") {
      continue;
    }
    const name = pair.key.value;
    if (name === "<<") {
      continue;
    }
    const yamlPath = [...basePath, name];
    let declared = "";
    let span: TextSpan | null = null;
    let scalarStyle: YamlScalarQuote | null = null;
    let reason: string | null = "Not a version string";

    if (isScalar(pair.value) && typeof pair.value.value === "string") {
      declared = pair.value.value;
      reason = npmUnsupportedReason(declared);
      ({ span, scalarStyle } = extractScalarSpan(pair.value, declared, text, bomOffset));
    } else if (isAlias(pair.value)) {
      const resolved = lookupJsString(jsData, yamlPath);
      if (resolved !== null) {
        declared = resolved;
        reason = npmUnsupportedReason(declared);
      }
    }

    out.push({
      name,
      rawName: name,
      kind: "GROUP",
      group,
      declared,
      rangeSyntax: "npm",
      span,
      supported: reason === null,
      ...(reason === null ? {} : { unsupportedReason: reason }),
      file,
      yamlPath,
      scalarStyle,
    });
  }
};

const extractPackages = (root: YAMLMap): string[] => {
  const packagesNode = root.get("packages", true);
  if (!isSeq(packagesNode)) {
    return [];
  }
  const globs: string[] = [];
  for (const item of packagesNode.items) {
    if (isScalar(item) && typeof item.value === "string") {
      globs.push(item.value);
    }
  }
  return globs;
};

/**
 * Parses a `pnpm-workspace.yaml` file for `packages` globs and `catalog` / `catalogs` dependency entries.
 * Unsupported specs inside catalogs are kept with `supported: false`. Throws {@link ManifestParseError} on
 * invalid YAML or when the document root is not a YAML mapping.
 */
export const parsePnpmWorkspace = (
  text: string,
  path = "pnpm-workspace.yaml",
): PnpmWorkspaceManifest => {
  const bomOffset = text.codePointAt(0) === 0xfe_ff ? 1 : 0;
  const body = bomOffset === 0 ? text : text.slice(bomOffset);
  const doc = parseDocument(body, { uniqueKeys: true });
  const [firstError] = doc.errors;
  if (firstError) {
    throw new ManifestParseError(path, `invalid YAML (${firstError.message.split("\n")[0]})`);
  }
  let jsData: unknown;
  try {
    jsData = doc.toJS({ maxAliasCount: MAX_YAML_ALIASES });
  } catch (error) {
    throw new ManifestParseError(
      path,
      `invalid YAML (${error instanceof Error ? error.message.split("\n")[0] : String(error)})`,
    );
  }
  if (doc.contents === null || (isScalar(doc.contents) && doc.contents.value === null)) {
    return { packages: [], dependencies: [] };
  }
  if (!isMap(doc.contents)) {
    throw new ManifestParseError(path, "not a YAML mapping");
  }

  const packages = extractPackages(doc.contents);
  const dependencies: PnpmWorkspaceDependency[] = [];

  const defaultCatalog = doc.contents.get(PNPM_DEFAULT_CATALOG_GROUP, true);
  if (isMap(defaultCatalog)) {
    collectCatalogMap({
      map: defaultCatalog,
      group: PNPM_DEFAULT_CATALOG_GROUP,
      basePath: [PNPM_DEFAULT_CATALOG_GROUP],
      file: path,
      text,
      bomOffset,
      jsData,
      out: dependencies,
    });
  }

  const namedCatalogs = doc.contents.get("catalogs", true);
  if (isMap(namedCatalogs)) {
    for (const entry of namedCatalogs.items) {
      if (!isScalar(entry.key) || typeof entry.key.value !== "string" || entry.key.value === "<<") {
        continue;
      }
      if (!isMap(entry.value)) {
        continue;
      }
      const catalogName = entry.key.value;
      collectCatalogMap({
        map: entry.value,
        group: `catalog:${catalogName}`,
        basePath: ["catalogs", catalogName],
        file: path,
        text,
        bomOffset,
        jsData,
        out: dependencies,
      });
    }
  }

  return { packages, dependencies };
};

/** `true` when `text` is a valid `pnpm-workspace.yaml` containing at least one `catalog` or `catalogs` entry. */
export const hasPnpmCatalogs = (text: string | null): boolean => {
  if (text === null) {
    return false;
  }
  try {
    return parsePnpmWorkspace(text).dependencies.length > 0;
  } catch {
    return false;
  }
};
