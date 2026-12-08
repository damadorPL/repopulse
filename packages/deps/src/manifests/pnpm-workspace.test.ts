import { describe, expect, it } from "vitest";

import { ManifestParseError } from "./errors.js";
import {
  hasPnpmCatalogs,
  parsePnpmCatalogRef,
  parsePnpmWorkspace,
  pnpmCatalogLockfileKey,
  pnpmCatalogNameFromGroup,
} from "./pnpm-workspace.js";

const WORKSPACE_YAML = `packages:
  - "apps/*"
  - "packages/*"
catalog:
  "@types/node": 26.6.11 # inline comment
  zod: "^3.23.0"
  react: '~18.2.0'
  localPkg: "workspace:*"
  gitPkg: "github:user/repo"
  badNum: 123
catalogs:
  react19:
    react: "^19.0.0"
    "react-dom": '^19.0.0'
  tools:
    eslint: "*"
`;

describe("catalog ref helpers", () => {
  it("parses catalog: specifiers", () => {
    expect([
      parsePnpmCatalogRef("catalog:"),
      parsePnpmCatalogRef("catalog:default"),
      parsePnpmCatalogRef("  CATALOG:react19  "),
      parsePnpmCatalogRef("^1.0.0"),
    ]).toStrictEqual(["default", "default", "react19", null]);
  });

  it("maps group names and composite lockfile keys", () => {
    expect([
      pnpmCatalogNameFromGroup("catalog"),
      pnpmCatalogNameFromGroup("catalog:default"),
      pnpmCatalogNameFromGroup("catalog:react19"),
      pnpmCatalogNameFromGroup(""),
      pnpmCatalogLockfileKey("catalog", "react"),
      pnpmCatalogLockfileKey("catalog:react19", "react"),
    ]).toStrictEqual(["default", "default", "react19", null, "default\0react", "react19\0react"]);
  });
});

describe(parsePnpmWorkspace, () => {
  it("parses packages, default catalog, and named catalogs with exact spans", () => {
    const manifest = parsePnpmWorkspace(WORKSPACE_YAML, "pnpm-workspace.yaml");
    expect(manifest.packages).toStrictEqual(["apps/*", "packages/*"]);

    const typesNode = manifest.dependencies.find((dep) => dep.name === "@types/node");
    const zod = manifest.dependencies.find((dep) => dep.name === "zod");
    const reactDefault = manifest.dependencies.find(
      (dep) => dep.name === "react" && dep.group === "catalog",
    );
    const react19 = manifest.dependencies.find(
      (dep) => dep.name === "react" && dep.group === "catalog:react19",
    );
    const reactDom = manifest.dependencies.find(
      (dep) => dep.name === "react-dom" && dep.group === "catalog:react19",
    );

    expect(typesNode).toMatchObject({
      kind: "GROUP",
      group: "catalog",
      declared: "26.6.11",
      supported: true,
      scalarStyle: "PLAIN",
      yamlPath: ["catalog", "@types/node"],
      file: "pnpm-workspace.yaml",
    });
    expect({
      typesNodeSpan: typesNode?.span
        ? WORKSPACE_YAML.slice(typesNode.span.start, typesNode.span.end)
        : null,
      zodStyle: zod?.scalarStyle,
      zodSpan: zod?.span ? WORKSPACE_YAML.slice(zod.span.start, zod.span.end) : null,
      reactDefaultStyle: reactDefault?.scalarStyle,
      reactDefaultSpan: reactDefault?.span
        ? WORKSPACE_YAML.slice(reactDefault.span.start, reactDefault.span.end)
        : null,
      react19Group: react19?.group,
      reactDomGroup: reactDom?.group,
    }).toStrictEqual({
      typesNodeSpan: "26.6.11",
      zodStyle: "QUOTE_DOUBLE",
      zodSpan: "^3.23.0",
      reactDefaultStyle: "QUOTE_SINGLE",
      reactDefaultSpan: "~18.2.0",
      react19Group: "catalog:react19",
      reactDomGroup: "catalog:react19",
    });

    expect(
      manifest.dependencies
        .filter((dep) => !dep.supported)
        .map((dep) => [dep.name, dep.group, Boolean(dep.unsupportedReason)]),
    ).toStrictEqual([
      ["localPkg", "catalog", true],
      ["gitPkg", "catalog", true],
      ["badNum", "catalog", true],
      ["eslint", "catalog:tools", true],
    ]);
  });

  it("handles BOM, CRLF, flow mappings, aliases, anchors, and block scalars", () => {
    const text = `\uFEFFpackages:\r\n  - "apps/*"\r\ncatalog:\r\n  a: &v "^1.0.0"\r\n  b: *v\r\n  c: >-\r\n    ^2.0.0\r\n  d: { foo: "^3.0.0" }\r\n`;
    const manifest = parsePnpmWorkspace(text);
    const depA = manifest.dependencies.find((dep) => dep.name === "a");
    const depB = manifest.dependencies.find((dep) => dep.name === "b");
    const depC = manifest.dependencies.find((dep) => dep.name === "c");
    const depD = manifest.dependencies.find((dep) => dep.name === "d");

    expect(depA).toMatchObject({
      declared: "^1.0.0",
      supported: true,
      span: null,
      scalarStyle: null,
    });
    expect(depB).toMatchObject({
      declared: "^1.0.0",
      supported: true,
      span: null,
      scalarStyle: null,
    });
    expect(depC).toMatchObject({
      declared: "^2.0.0",
      supported: true,
      span: null,
      scalarStyle: null,
    });
    expect(depD).toMatchObject({ declared: "", supported: false, span: null, scalarStyle: null });

    const flow = `catalog: { zod: "^3.23.0", react: '^18.2.0' }\n`;
    const flowManifest = parsePnpmWorkspace(flow);
    const zod = flowManifest.dependencies.find((dep) => dep.name === "zod");
    expect(zod?.span ? flow.slice(zod.span.start, zod.span.end) : null).toBe("^3.23.0");
  });

  it("handles empty YAML and throws ManifestParseError on invalid YAML or non-mapping roots", () => {
    expect(parsePnpmWorkspace("")).toStrictEqual({ packages: [], dependencies: [] });
    expect(parsePnpmWorkspace("# comment only\n")).toStrictEqual({
      packages: [],
      dependencies: [],
    });
    expect(() => parsePnpmWorkspace("[unclosed", "pnpm-workspace.yaml")).toThrow(
      ManifestParseError,
    );
    expect(() => parsePnpmWorkspace("- apps/*\n", "pnpm-workspace.yaml")).toThrow(
      ManifestParseError,
    );
  });

  it("hasPnpmCatalogs detects whether any catalog entry is present", () => {
    expect([
      hasPnpmCatalogs(null),
      hasPnpmCatalogs("packages:\n  - 'apps/*'\n"),
      hasPnpmCatalogs("catalog:\n  zod: ^3.23.0\n"),
      hasPnpmCatalogs("catalogs:\n  react19:\n    react: ^19.0.0\n"),
      hasPnpmCatalogs("[invalid"),
    ]).toStrictEqual([false, false, true, true, false]);
  });
});
