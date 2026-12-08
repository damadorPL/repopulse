import { describe, expect, it } from "vitest";

import { ManifestParseError } from "./errors.js";
import { parsePyproject } from "./pyproject.js";
import { locateTomlStrings, tomlPathKey } from "./toml-locate.js";

const PEP621 = `[project]
name = "demo"
requires-python = ">=3.10"
dependencies = [
  "httpx>=0.27,<1",  # comment, with ] and "quotes"
  'rich[jupyter]==13.7.1 ; python_version >= "3.10"',
  "pkg @ https://example.com/pkg.whl",
  "esc\\u0061ped>=1",
]

[project.optional-dependencies]
docs = ["mkdocs~=1.5"]

[dependency-groups]
dev = ["pytest>=8", { include-group = "docs" }]

[tool.uv]
dev-dependencies = ["ruff==0.6.0"]

[tool.uv.workspace]
members = ["packages/*"]
`;

const POETRY = `[tool.poetry]
name = "demo"

[tool.poetry.dependencies]
python = "^3.11"
Django = "^5.0"
requests = { version = "^2.31", extras = ["socks"] }
mylib = { git = "https://github.com/a/b.git" }
private = { version = "^1", source = "internal" }
multi = [{ version = "^1", python = "<3.12" }, { version = "^2", python = ">=3.12" }]
"quoted.name" = '1.0.0'

[tool.poetry.group.dev.dependencies]
pytest = "^8.0"

[tool.poetry.dev-dependencies]
black = "*"
`;

describe("parsePyproject (PEP 621 / PEP 735 / uv)", () => {
  const manifest = parsePyproject(PEP621);

  it("reads metadata", () => {
    expect(manifest.projectName).toBe("demo");
    expect(manifest.requiresPython).toBe(">=3.10");
    expect(manifest.hasToolUv).toBeTruthy();
    expect(manifest.hasToolPoetry).toBeFalsy();
    expect(manifest.uvWorkspace).toStrictEqual({ members: ["packages/*"], exclude: [] });
  });

  it("reads every table with spans inside the strings", () => {
    const summary = manifest.dependencies.map((d) => [
      d.name,
      d.kind,
      d.group,
      d.declared,
      d.supported,
    ]);
    expect(summary).toStrictEqual([
      ["httpx", "PROD", "", ">=0.27,<1", true],
      ["rich", "PROD", "", "==13.7.1", true],
      ["pkg", "PROD", "", "@ https://example.com/pkg.whl", false],
      ["escaped", "PROD", "", ">=1", true],
      ["mkdocs", "GROUP", "docs", "~=1.5", true],
      ["pytest", "GROUP", "dev", ">=8", true],
      ["ruff", "DEV", "", "==0.6.0", true],
    ]);
    for (const dependency of manifest.dependencies) {
      if (dependency.span) {
        expect(PEP621.slice(dependency.span.start, dependency.span.end)).toBe(dependency.declared);
      }
    }
    const rich = manifest.dependencies.find((d) => d.name === "rich");
    expect([
      manifest.dependencies.find((d) => d.name === "escaped")?.span,
      rich?.marker,
      rich?.rangeSyntax,
    ]).toStrictEqual([null, 'python_version >= "3.10"', "pep440"]);
  });
});

describe("parsePyproject (Poetry)", () => {
  const manifest = parsePyproject(POETRY);

  it("reads Poetry tables, skipping python", () => {
    expect([
      manifest.hasToolPoetry,
      manifest.requiresPython,
      manifest.requiresPythonSyntax,
    ]).toStrictEqual([true, "^3.11", "poetry"]);
    const summary = manifest.dependencies.map((d) => [
      d.name,
      d.kind,
      d.group,
      d.declared,
      d.supported,
    ]);
    expect(summary).toStrictEqual([
      ["django", "PROD", "", "^5.0", true],
      ["requests", "PROD", "", "^2.31", true],
      ["mylib", "PROD", "", "", false],
      ["private", "PROD", "", "^1", false],
      ["multi", "PROD", "", "", false],
      ["quoted-name", "PROD", "", "1.0.0", true],
      ["black", "DEV", "", "*", true],
      ["pytest", "GROUP", "dev", "^8.0", true],
    ]);
    for (const dependency of manifest.dependencies) {
      if (dependency.span) {
        expect(POETRY.slice(dependency.span.start, dependency.span.end)).toBe(dependency.declared);
      }
    }
    const [django, requests] = manifest.dependencies;
    expect(requests?.valuePath).toStrictEqual([
      "tool",
      "poetry",
      "dependencies",
      "requests",
      "version",
    ]);
    expect(django?.rangeSyntax).toBe("poetry");
  });

  it("throws ManifestParseError on invalid TOML", () => {
    expect(() => parsePyproject("[project\nname=", "pyproject.toml")).toThrow(ManifestParseError);
  });

  it("records warnings and unsupported reasons for Poetry path/url/missing/invalid version and unrecognized PEP 508", () => {
    const edgeToml = `[project]
name = "demo"
dependencies = ["not a valid == requirement ???", "---invalid---"]

[tool.poetry.dependencies]
local_path = { path = "../local" }
remote_url = { url = "https://example.com/pkg.whl" }
local_file = { file = "dist/pkg.whl" }
no_version = { extras = ["a"] }
bad_version = { version = "invalid!" }
bad_scalar = 123
`;
    const parsed = parsePyproject(edgeToml, "pyproject.toml");
    const byName = new Map(parsed.dependencies.map((d) => [d.name, d]));
    expect([
      byName.get("local-path")?.unsupportedReason,
      byName.get("remote-url")?.unsupportedReason,
      byName.get("local-file")?.unsupportedReason,
      byName.get("no-version")?.unsupportedReason,
      byName.get("bad-version")?.unsupportedReason,
      byName.get("bad-scalar")?.unsupportedReason,
    ]).toStrictEqual([
      "Local path dependency",
      "URL dependency",
      "Local file dependency",
      "No version constraint",
      "Invalid version constraint",
      "Not a version constraint",
    ]);
    expect(parsed.warnings.some((w) => w.includes("unrecognized requirement"))).toBeTruthy();
  });
});

describe(locateTomlStrings, () => {
  it("handles multi-line strings, array tables, dotted keys, dates and inline tables", () => {
    const text = `title = """multi
line with \\""" and "quotes""""
literal_single = 'raw\\nstring'
literal_multi = '''multi
literal'''
date = 1979-05-27 07:32:00Z
a.b."c.d" = 'x'
[[bin]]
name = "first"
[[bin]]
name = "second"
[t]
inline = { k = { deep = "v" }, arr = [1, "two"] }
`;
    const located = locateTomlStrings(text);
    const at = (path: (string | number)[]): string | null => {
      const loc = located.get(tomlPathKey(path));
      return loc ? text.slice(loc.span.start, loc.span.end) : null;
    };
    expect([
      at(["a", "b", "c.d"]),
      at(["bin", 1, "name"]),
      at(["t", "inline", "k", "deep"]),
      at(["t", "inline", "arr", 1]),
      at(["literal_single"]),
    ]).toStrictEqual(["x", "second", "v", "two", "raw\\nstring"]);
    expect([
      located.get(tomlPathKey(["literal_single"]))?.plain,
      located.get(tomlPathKey(["literal_multi"]))?.plain,
      located.get(tomlPathKey(["title"]))?.plain,
    ]).toStrictEqual([true, false, false]);
  });
});
