import { describe, expect, it } from "vitest";

import { classifySemver, InvalidRepositoryInputError, parseRepoInput } from "./parser.js";

describe(parseRepoInput, () => {
  const react = { owner: "facebook", name: "react" };

  it.each([
    "facebook/react",
    "  facebook/react  ",
    "facebook/react/",
    "facebook/react.git",
    "https://github.com/facebook/react",
    "https://github.com/facebook/react/",
    "https://github.com/facebook/react.git",
    "http://www.github.com/facebook/react",
    "github.com/facebook/react.git",
    "github.com/facebook/react///",
    "https://github.com/facebook/react/releases/tag/v19.0.0",
    "https://github.com/facebook/react?tab=readme#top",
    "git@github.com:facebook/react.git",
  ])("parses %j", (input) => {
    expect(parseRepoInput(input)).toStrictEqual(react);
  });

  it("keeps dots, dashes and underscores in names", () => {
    expect(parseRepoInput("vercel/next.js")).toStrictEqual({ owner: "vercel", name: "next.js" });
    expect(parseRepoInput("coollabsio/coolify")).toStrictEqual({
      owner: "coollabsio",
      name: "coolify",
    });
    expect(parseRepoInput("my_org/my-repo_v2")).toStrictEqual({
      owner: "my_org",
      name: "my-repo_v2",
    });
  });

  it.each([
    "",
    "   ",
    "react",
    "facebook/react/extra",
    "facebook/re act",
    "https://gitlab.com/facebook/react",
    "https://evilgithub.com/a/b",
    "https://[invalid",
    "https://github.com/facebook",
    "https://github.com/",
    "https://github.com/facebook/..",
    "../react",
    "./react",
    "facebook/..",
    "facebook/.",
    "git@github.com:onlyowner",
    "git@github.com:a/b/c",
  ])("rejects %j", (input) => {
    expect(() => parseRepoInput(input)).toThrow(InvalidRepositoryInputError);
  });
});

describe(classifySemver, () => {
  it.each([
    ["v2.0.0", false, "MAJOR"],
    ["v2.1.0", false, "MINOR"],
    ["v2.1.3", false, "PATCH"],
    ["v0.1.0", false, "MINOR"],
    ["v0.0.1", false, "PATCH"],
    ["v0.0.0", false, "OTHER"],
    ["v1.0.0+20130313", false, "MAJOR"],
    ["v1.2.0-alpha.1+build.1", false, "PRERELEASE"],
    ["release-1.0.0-alpha.1", false, "PRERELEASE"],
    ["v2.0.0-rc.1", false, "PRERELEASE"],
    ["2.0.0", false, "MAJOR"],
    ["v4.0.0-beta.380", false, "PRERELEASE"],
    ["release-1.4.0", false, "MINOR"],
    ["coolify@4.2.7", false, "PATCH"],
    ["v3", false, "MAJOR"],
    ["v3.1", false, "MINOR"],
    ["nightly", false, "OTHER"],
    ["0.0.0", false, "OTHER"],
  ] as const)("%s (prerelease flag %s) -> %s", (tag, flag, expected) => {
    expect(classifySemver(tag, flag)).toBe(expected);
  });

  it("honors the GitHub prerelease flag over the tag", () => {
    expect(classifySemver("v2.0.0", true)).toBe("PRERELEASE");
    expect(classifySemver("nightly", true)).toBe("PRERELEASE");
  });
});
