import { describe, expect, it } from "vitest";

import {
  basename,
  deepEqual,
  dirname,
  isRecord,
  joinPath,
  matchesWorkspaceGlobs,
  normalizePypiName,
  relativeTo,
  resolveRelativePath,
  utf8ByteLength,
  workspaceGlobToRegExp,
} from "./util.js";

describe(resolveRelativePath, () => {
  it("rejects leading slashes, Windows drives, backslashes and NUL bytes", () => {
    expect([
      resolveRelativePath("dir", "/abs/path.txt"),
      resolveRelativePath("", "/root.txt"),
      resolveRelativePath("dir", "C:foo.txt"),
      resolveRelativePath("dir", "c:/foo/bar.txt"),
      resolveRelativePath("dir", "a\\b.txt"),
      resolveRelativePath("dir", "a\0b.txt"),
    ]).toStrictEqual([null, null, null, null, null, null]);
  });

  it("rejects '..' escaping the repository root or landing on the empty root", () => {
    expect([
      resolveRelativePath("", ".."),
      resolveRelativePath("a", "../.."),
      resolveRelativePath("a/b", "../../../c.txt"),
      resolveRelativePath("a", ".."),
      resolveRelativePath("a/b", "../.."),
      resolveRelativePath("", ""),
      resolveRelativePath("", "."),
      resolveRelativePath("", "././."),
    ]).toStrictEqual([null, null, null, null, null, null, null, null]);
  });

  it("normalizes './', '//' and in-bounds '..' segments", () => {
    expect(resolveRelativePath("", "./a//b/./c.txt")).toBe("a/b/c.txt");
    expect(resolveRelativePath("apps/web", "./reqs//base.txt")).toBe("apps/web/reqs/base.txt");
    expect(resolveRelativePath("apps/web", "../shared/./common.txt")).toBe(
      "apps/shared/common.txt",
    );
    expect(resolveRelativePath("a/b/c", "../../d/e/../f.txt")).toBe("a/d/f.txt");
  });
});

describe(utf8ByteLength, () => {
  it("counts 1-byte, 2-byte, 3-byte and 4-byte surrogate-pair characters", () => {
    expect([
      utf8ByteLength(""),
      utf8ByteLength("ascii"),
      // 2-byte characters (U+0080..U+07FF)
      utf8ByteLength("éü"),
      utf8ByteLength("\u0080\u07FF"),
      // 3-byte characters (U+0800..U+FFFF excluding surrogates)
      utf8ByteLength("€漢"),
      utf8ByteLength("\u0800\uFFFF"),
      // 4-byte surrogate pairs (U+10000..U+10FFFF)
      utf8ByteLength("🚀🎉"),
      utf8ByteLength("aé€🚀"),
    ]).toStrictEqual([0, 5, 4, 4, 6, 6, 8, 1 + 2 + 3 + 4]);
  });

  it("handles unpaired surrogates without throwing", () => {
    // High surrogate (0xD800..0xDBFF) advances i and counts 4 bytes
    expect(utf8ByteLength("\uD800")).toBe(4);
    expect(utf8ByteLength("\uDBFF")).toBe(4);
    // Unpaired low surrogate (0xDC00..0xDFFF) falls into the 3-byte branch
    expect(utf8ByteLength("\uDC00")).toBe(3);
  });
});

describe("workspaceGlobToRegExp and matchesWorkspaceGlobs", () => {
  it("matches '**/' across zero or multiple directories and trailing '/**'", () => {
    const deep = workspaceGlobToRegExp("**/pkg");
    expect([
      deep.test("pkg"),
      deep.test("a/pkg"),
      deep.test("a/b/c/pkg"),
      deep.test("a/pkg/extra"),
    ]).toStrictEqual([true, true, true, false]);

    const mid = workspaceGlobToRegExp("packages/**/app");
    expect([
      mid.test("packages/app"),
      mid.test("packages/a/app"),
      mid.test("packages/a/b/app"),
      mid.test("other/a/app"),
    ]).toStrictEqual([true, true, true, false]);

    const trailing = workspaceGlobToRegExp("packages/**");
    expect([
      trailing.test("packages/a"),
      trailing.test("packages/a/b/c"),
      trailing.test("packages"),
    ]).toStrictEqual([true, true, false]);
  });

  it("matches '?' against a single non-slash character and escapes regex metacharacters", () => {
    const single = workspaceGlobToRegExp("pkg-?");
    expect([
      single.test("pkg-a"),
      single.test("pkg-1"),
      single.test("pkg-"),
      single.test("pkg-ab"),
      single.test("pkg-/"),
    ]).toStrictEqual([true, true, false, false, false]);

    const meta = workspaceGlobToRegExp("./packages/a.b+c(d)[e]{f}^$/");
    expect(meta.test("packages/a.b+c(d)[e]{f}^$")).toBeTruthy();
    expect(meta.test("packages/axb+c(d)[e]{f}^$")).toBeFalsy();

    expect(workspaceGlobToRegExp(".").test("")).toBeTruthy();
    expect(workspaceGlobToRegExp(".").test("a")).toBeFalsy();
  });

  it("evaluates '!' negations and later re-inclusions in order", () => {
    const globs = ["packages/*", "!packages/internal-*", "packages/internal-public"];
    expect(matchesWorkspaceGlobs("packages/ui", globs)).toBeTruthy();
    expect(matchesWorkspaceGlobs("packages/internal-secret", globs)).toBeFalsy();
    expect(matchesWorkspaceGlobs("packages/internal-public", globs)).toBeTruthy();
    expect(matchesWorkspaceGlobs("apps/web", globs)).toBeFalsy();
  });

  it("evaluates deeply repeated wildcard globs in linear time without regex backtracking", () => {
    const start = Date.now();
    const deepDir = `${"a/".repeat(24)}a`;
    const deepGlob = `${"**/".repeat(15)}z`;
    expect(matchesWorkspaceGlobs(deepDir, [deepGlob])).toBeFalsy();
    expect(workspaceGlobToRegExp(deepGlob).test(deepDir)).toBeFalsy();

    const starDir = "a".repeat(30);
    const starGlob = `${"*a".repeat(15)}*z`;
    expect(matchesWorkspaceGlobs(starDir, [starGlob])).toBeFalsy();
    expect(workspaceGlobToRegExp(starGlob).test(starDir)).toBeFalsy();
    expect(Date.now() - start).toBeLessThan(200);
  });
});

describe("other util helpers", () => {
  it("normalizes PyPI names and manipulates paths", () => {
    expect([
      normalizePypiName("  Zope.Interface__Foo--Bar "),
      dirname("a/b/c.json"),
      dirname("c.json"),
      basename("a/b/c.json"),
      basename("c.json"),
      joinPath("", "a", "", "b"),
      relativeTo("a/b", ""),
      relativeTo("a", "a"),
      relativeTo("a/b/c", "a"),
    ]).toStrictEqual([
      "zope-interface-foo-bar",
      "a/b",
      "",
      "c.json",
      "c.json",
      "a/b",
      "a/b",
      "",
      "b/c",
    ]);
  });

  it("compares values deeply", () => {
    expect([
      isRecord({ a: 1 }),
      isRecord([1]),
      isRecord(null),
      deepEqual(
        { a: [1, Number.NaN, new Date("2026-01-01T00:00:00Z")] },
        { a: [1, Number.NaN, new Date("2026-01-01T00:00:00Z")] },
      ),
      deepEqual({ a: 1 }, { a: 1, b: 2 }),
      deepEqual([1], { 0: 1 }),
    ]).toStrictEqual([true, false, false, true, false, false]);
  });
});
