/** `pnpm-workspace.yaml` rewrite: span edits of `catalog` / `catalogs` scalar values + structural YAML check. */
import { parse as parseYaml } from "yaml";

import { parsePnpmWorkspace } from "../manifests/pnpm-workspace.js";
import type { YamlScalarQuote } from "../manifests/pnpm-workspace.js";
import { deepEqual, isRecord } from "../util.js";
import { applyReplacements, assertSafeSpec, ManifestRewriteError } from "./common.js";
import type { ManifestEdit, SpanReplacement } from "./common.js";

const stripBom = (value: string): string =>
  value.codePointAt(0) === 0xfe_ff ? value.slice(1) : value;

const MAX_YAML_ALIASES = 50;

const assertSafeYamlScalar = (value: string, style: YamlScalarQuote, path: string): void => {
  switch (style) {
    case "QUOTE_DOUBLE": {
      assertSafeSpec(value, path, /["\\\r\n]/u);
      return;
    }
    case "QUOTE_SINGLE": {
      assertSafeSpec(value, path, /['\r\n]/u);
      return;
    }
    case "PLAIN": {
      assertSafeSpec(value, path, /["'\\#,[\]{}\r\n]/u);
      if (/^(?:[\s>|!&*%@`?]|-\s)|\s$|:\s|:$/u.test(value)) {
        throw new ManifestRewriteError(
          "INVALID_VALUE",
          path,
          `unsafe plain YAML spec ${JSON.stringify(value)}`,
        );
      }
      return;
    }
    default: {
      const exhaustive: never = style;
      throw new Error(`Unsupported YAML scalar style: ${String(exhaustive)}`);
    }
  }
};

const setYamlStringAtPath = (
  root: unknown,
  yamlPath: readonly string[],
  value: string,
  filePath: string,
): void => {
  let node: unknown = root;
  for (let i = 0; i < yamlPath.length - 1; i += 1) {
    const key = yamlPath[i];
    if (key === undefined || !isRecord(node) || !Object.hasOwn(node, key)) {
      throw new ManifestRewriteError(
        "VERIFY_FAILED",
        filePath,
        `value at ${yamlPath.join(".")} not found`,
      );
    }
    node = node[key];
  }
  const last = yamlPath.at(-1);
  if (
    last === undefined ||
    !isRecord(node) ||
    !Object.hasOwn(node, last) ||
    typeof node[last] !== "string"
  ) {
    throw new ManifestRewriteError(
      "VERIFY_FAILED",
      filePath,
      `value at ${yamlPath.join(".")} not found`,
    );
  }
  node[last] = value;
};

/**
 * Applies `edits` to `pnpm-workspace.yaml` catalog entries. Only the scalar values change, preserving comments,
 * formatting, key order, `packages`, `overrides`, `allowBuilds`, line endings, and trailing newline.
 */
export const rewritePnpmWorkspace = (
  text: string,
  edits: readonly ManifestEdit[],
  path = "pnpm-workspace.yaml",
): string => {
  const manifest = parsePnpmWorkspace(text, path);
  const replacements: SpanReplacement[] = [];
  const planned: { yamlPath: string[]; to: string }[] = [];

  for (const edit of edits) {
    const dependency = manifest.dependencies.find(
      (candidate) =>
        candidate.name === edit.name &&
        candidate.kind === edit.kind &&
        candidate.group === edit.group,
    );
    if (!dependency) {
      throw new ManifestRewriteError(
        "NOT_FOUND",
        path,
        `${edit.name} (${edit.kind}${edit.group ? `/${edit.group}` : ""}) not found`,
      );
    }
    if (dependency.declared !== edit.from) {
      throw new ManifestRewriteError(
        "STALE",
        path,
        `${edit.name} is "${dependency.declared}", expected "${edit.from}"`,
      );
    }
    if (!dependency.span || !dependency.scalarStyle) {
      throw new ManifestRewriteError("NOT_REWRITABLE", path, `${edit.name} cannot be rewritten`);
    }
    assertSafeYamlScalar(edit.to, dependency.scalarStyle, path);
    replacements.push({ span: dependency.span, text: edit.to });
    planned.push({ yamlPath: dependency.yamlPath, to: edit.to });
  }

  const next = applyReplacements(text, replacements, path);

  const expected: unknown = parseYaml(stripBom(text), {
    maxAliasCount: MAX_YAML_ALIASES,
    uniqueKeys: true,
  });
  let actual: unknown;
  try {
    actual = parseYaml(stripBom(next), { maxAliasCount: MAX_YAML_ALIASES, uniqueKeys: true });
  } catch {
    throw new ManifestRewriteError("VERIFY_FAILED", path, "the rewritten file is not valid YAML");
  }
  for (const change of planned) {
    setYamlStringAtPath(expected, change.yamlPath, change.to, path);
  }
  if (!deepEqual(expected, actual)) {
    throw new ManifestRewriteError(
      "VERIFY_FAILED",
      path,
      "the rewritten file differs from the plan",
    );
  }
  return next;
};
