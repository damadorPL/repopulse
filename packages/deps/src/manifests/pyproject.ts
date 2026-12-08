/**
 * `pyproject.toml` parser: PEP 621 `[project]` dependencies and extras, PEP 735 `[dependency-groups]`, uv
 * `dev-dependencies` and Poetry `[tool.poetry.*]` tables. Values come from `smol-toml`; spans from
 * {@link locateTomlStrings}.
 */
import { parse as parseToml } from "smol-toml";

import type { DependencyKind, ParsedDependency, RangeSyntax } from "../types.js";
import { isRecord, normalizePypiName } from "../util.js";
import { isValidPep440Constraint } from "../versions/pep440.js";
import { ManifestParseError } from "./errors.js";
import { parsePep508 } from "./pep508.js";
import { locateTomlStrings, tomlPathKey } from "./toml-locate.js";
import type { TomlLocatedString } from "./toml-locate.js";

export interface PyprojectDependency extends ParsedDependency {
  /** Key path of the TOML string that holds `declared` (for the structural re-parse check). */
  valuePath: (string | number)[];
  /** Offsets of `declared` inside that string's decoded value (`0..length` for Poetry version strings). */
  valueOffset: { start: number; end: number };
  extras: string[];
  marker: string | null;
}

export interface PyprojectManifest {
  projectName: string | null;
  /** `[project] requires-python`, else the Poetry `python` constraint (Poetry syntax), else `null`. */
  requiresPython: string | null;
  requiresPythonSyntax: "pep440" | "poetry";
  hasToolPoetry: boolean;
  hasToolUv: boolean;
  /** `[tool.uv.workspace]` members / exclude globs, or `null`. */
  uvWorkspace: { members: string[]; exclude: string[] } | null;
  dependencies: PyprojectDependency[];
  warnings: string[];
}

const stringArray = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

const resolveProjectName = (
  project: Record<string, unknown> | null,
  poetry: Record<string, unknown> | null,
): string | null => {
  if (project && typeof project.name === "string") {
    return project.name;
  }
  if (poetry && typeof poetry.name === "string") {
    return poetry.name;
  }
  return null;
};

const POETRY_SOURCE_KEYS: readonly { key: string; reason: string }[] = [
  { key: "git", reason: "Git dependency" },
  { key: "path", reason: "Local path dependency" },
  { key: "url", reason: "URL dependency" },
  { key: "file", reason: "Local file dependency" },
  { key: "source", reason: "Private source (not the public PyPI)" },
];

const parsePoetryTableValue = (
  value: unknown,
  basePath: string[],
  rawName: string,
): {
  valuePath: (string | number)[];
  declared: string | null;
  reason: string | null;
  extras: string[];
} => {
  const baseValuePath: (string | number)[] = [...basePath, rawName];
  if (typeof value === "string") {
    return { valuePath: baseValuePath, declared: value, reason: null, extras: [] };
  }
  if (!isRecord(value)) {
    return {
      valuePath: baseValuePath,
      declared: null,
      reason: Array.isArray(value) ? "Multiple-constraint dependency" : "Not a version constraint",
      extras: [],
    };
  }
  let reason: string | null =
    POETRY_SOURCE_KEYS.find(({ key }) => typeof value[key] === "string")?.reason ?? null;
  let declared: string | null = null;
  let valuePath = baseValuePath;
  if (typeof value.version === "string") {
    declared = value.version;
    valuePath = [...baseValuePath, "version"];
  } else {
    reason ??= "No version constraint";
  }
  const extras = Array.isArray(value.extras)
    ? value.extras.filter((e): e is string => typeof e === "string")
    : [];
  return { valuePath, declared, reason, extras };
};

const parsePoetryEntry = (
  rawName: string,
  value: unknown,
  basePath: string[],
  kind: DependencyKind,
  group: string,
  path: string,
  located: Map<string, TomlLocatedString>,
): PyprojectDependency => {
  const parsed = parsePoetryTableValue(value, basePath, rawName);
  let { reason } = parsed;
  const { valuePath, declared, extras } = parsed;

  if (declared !== null && reason === null && !isValidPep440Constraint(declared, "poetry")) {
    reason = "Invalid version constraint";
  }
  const location = located.get(tomlPathKey(valuePath));
  return {
    name: normalizePypiName(rawName),
    rawName,
    kind,
    group,
    rangeSyntax: "poetry",
    file: path,
    marker: null,
    extras,
    declared: declared ?? "",
    span:
      declared !== null && location?.plain === true
        ? { start: location.span.start, end: location.span.end }
        : null,
    valuePath,
    valueOffset: { start: 0, end: (declared ?? "").length },
    supported: reason === null,
    ...(reason === null ? {} : { unsupportedReason: reason }),
  };
};

const buildPep508Dependency = (
  value: unknown,
  valuePath: (string | number)[],
  kind: DependencyKind,
  group: string,
  path: string,
  located: Map<string, TomlLocatedString>,
  warnings: string[],
): PyprojectDependency | null => {
  if (typeof value !== "string") {
    return null;
  }
  const requirement = parsePep508(value);
  if (!requirement) {
    warnings.push(`${path}: unrecognized requirement "${value}" skipped`);
    return null;
  }
  const location = located.get(tomlPathKey(valuePath));
  const hasUrl = requirement.url !== null && requirement.url !== "";
  const span =
    location?.plain === true
      ? {
          start: location.span.start + requirement.specStart,
          end: location.span.start + requirement.specEnd,
        }
      : null;
  const base = {
    name: normalizePypiName(requirement.name),
    rawName: requirement.name,
    kind,
    group,
    declared: hasUrl ? `@ ${requirement.url}` : requirement.specifier,
    rangeSyntax: "pep440" as RangeSyntax,
    span: hasUrl ? null : span,
    file: path,
    valuePath,
    valueOffset: { start: requirement.specStart, end: requirement.specEnd },
    extras: requirement.extras,
    marker: requirement.marker,
  };
  if (hasUrl) {
    return { ...base, supported: false, unsupportedReason: "Direct URL reference" };
  }
  if (requirement.valid) {
    return { ...base, supported: true };
  }
  return { ...base, supported: false, unsupportedReason: "Invalid version specifier" };
};

const collectPep621AndUvDependencies = (
  data: Record<string, unknown>,
  project: Record<string, unknown> | null,
  uv: Record<string, unknown> | null,
  path: string,
  located: Map<string, TomlLocatedString>,
  dependencies: PyprojectDependency[],
  warnings: string[],
): void => {
  const addPep508List = (
    list: unknown,
    basePath: (string | number)[],
    kind: DependencyKind,
    group: string,
  ): void => {
    if (!Array.isArray(list)) {
      return;
    }
    for (const [index, value] of list.entries()) {
      const dep = buildPep508Dependency(
        value,
        [...basePath, index],
        kind,
        group,
        path,
        located,
        warnings,
      );
      if (dep) {
        dependencies.push(dep);
      }
    }
  };

  if (project) {
    addPep508List(project.dependencies, ["project", "dependencies"], "PROD", "");
    if (isRecord(project["optional-dependencies"])) {
      for (const [extra, list] of Object.entries(project["optional-dependencies"])) {
        addPep508List(list, ["project", "optional-dependencies", extra], "GROUP", extra);
      }
    }
  }
  if (isRecord(data["dependency-groups"])) {
    for (const [group, list] of Object.entries(data["dependency-groups"])) {
      // `{ include-group = "…" }` entries are not dependencies.
      addPep508List(list, ["dependency-groups", group], "GROUP", group);
    }
  }
  if (uv) {
    addPep508List(uv["dev-dependencies"], ["tool", "uv", "dev-dependencies"], "DEV", "");
  }
};

const collectPoetryDependencies = (
  poetry: Record<string, unknown> | null,
  path: string,
  located: Map<string, TomlLocatedString>,
  dependencies: PyprojectDependency[],
): string | null => {
  if (!poetry) {
    return null;
  }
  const addPoetryTable = (
    table: unknown,
    basePath: string[],
    kind: DependencyKind,
    group: string,
  ): string | null => {
    if (!isRecord(table)) {
      return null;
    }
    let foundPython: string | null = null;
    for (const [rawName, value] of Object.entries(table)) {
      if (rawName.toLowerCase() === "python") {
        if (typeof value === "string" && kind === "PROD") {
          foundPython = value;
        }
        continue;
      }
      dependencies.push(parsePoetryEntry(rawName, value, basePath, kind, group, path, located));
    }
    return foundPython;
  };

  const poetryPython = addPoetryTable(
    poetry.dependencies,
    ["tool", "poetry", "dependencies"],
    "PROD",
    "",
  );
  addPoetryTable(poetry["dev-dependencies"], ["tool", "poetry", "dev-dependencies"], "DEV", "");
  if (isRecord(poetry.group)) {
    for (const [group, definition] of Object.entries(poetry.group)) {
      if (isRecord(definition)) {
        addPoetryTable(
          definition.dependencies,
          ["tool", "poetry", "group", group, "dependencies"],
          "GROUP",
          group,
        );
      }
    }
  }
  return poetryPython;
};

/** Parses `pyproject.toml` text. Throws {@link ManifestParseError} on invalid TOML. */
export const parsePyproject = (text: string, path = "pyproject.toml"): PyprojectManifest => {
  let data: Record<string, unknown>;
  let located: Map<string, TomlLocatedString>;
  try {
    data = parseToml(text.codePointAt(0) === 0xfe_ff ? text.slice(1) : text);
  } catch (error) {
    throw new ManifestParseError(
      path,
      `invalid TOML (${error instanceof Error ? error.message.split("\n")[0] : String(error)})`,
    );
  }
  const warnings: string[] = [];
  try {
    located = locateTomlStrings(text);
  } catch {
    // Valid TOML our tokenizer does not follow: values are still reported, but nothing is rewritable.
    located = new Map();
    warnings.push(
      `${path}: layout not understood, dependencies are reported but cannot be updated`,
    );
  }

  const dependencies: PyprojectDependency[] = [];
  const project = isRecord(data.project) ? data.project : null;
  const tool = isRecord(data.tool) ? data.tool : null;
  const poetry = tool && isRecord(tool.poetry) ? tool.poetry : null;
  const uv = tool && isRecord(tool.uv) ? tool.uv : null;

  collectPep621AndUvDependencies(data, project, uv, path, located, dependencies, warnings);
  const poetryPython = collectPoetryDependencies(poetry, path, located, dependencies);

  const uvWorkspaceTable = uv && isRecord(uv.workspace) ? uv.workspace : null;
  const projectRequiresPython =
    project && typeof project["requires-python"] === "string" ? project["requires-python"] : null;
  return {
    projectName: resolveProjectName(project, poetry),
    requiresPython: projectRequiresPython ?? poetryPython,
    requiresPythonSyntax:
      projectRequiresPython !== null || poetryPython === null ? "pep440" : "poetry",
    hasToolPoetry: poetry !== null,
    hasToolUv: uv !== null,
    uvWorkspace: uvWorkspaceTable
      ? {
          members: stringArray(uvWorkspaceTable.members),
          exclude: stringArray(uvWorkspaceTable.exclude),
        }
      : null,
    dependencies,
    warnings,
  };
};
