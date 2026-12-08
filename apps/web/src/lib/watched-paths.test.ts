import { describe, expect, it } from "vitest";

import { commitMatchesAnyPath, validateWatchedPaths } from "./watched-paths";

describe(validateWatchedPaths, () => {
  it("returns normalized, deduplicated paths", () => {
    expect(validateWatchedPaths(" CHANGELOG.md, ./packages/cli/\npackages/cli ")).toStrictEqual({
      ok: true,
      paths: ["CHANGELOG.md", "packages/cli"],
    });
    expect(validateWatchedPaths(["/docs/", "src"])).toStrictEqual({
      ok: true,
      paths: ["docs", "src"],
    });
  });

  it("names the first invalid entry", () => {
    expect(validateWatchedPaths("docs, ../secrets")).toStrictEqual({
      ok: false,
      message:
        '"../secrets" is not a valid path. Use a path relative to the repository root, like packages/cli.',
    });
  });

  it("requires at least one and at most 10 paths", () => {
    expect(validateWatchedPaths(" , \n ")).toStrictEqual({
      ok: false,
      message: "Enter at least one file or folder path.",
    });
    expect(validateWatchedPaths(Array.from({ length: 11 }, (_, i) => `p${i}`))).toStrictEqual({
      ok: false,
      message: "Watch at most 10 paths.",
    });
  });
});

describe(commitMatchesAnyPath, () => {
  it("matches files and folder contents", () => {
    expect(commitMatchesAnyPath(["packages/db/schema.prisma"], ["packages/db"])).toBeTruthy();
    expect(commitMatchesAnyPath(["packages/dbx/a.ts"], ["packages/db"])).toBeFalsy();
  });
});
