import { describe, expect, it } from "vitest";

import {
  changelogUrl,
  formatOutdatedCounts,
  githubRepoFromUrl,
  readIgnoreRules,
  registryUrl,
  sameIgnoreRule,
  statusExplanation,
} from "./dependency-settings";

describe("ignore rules helpers", () => {
  it("reads stored JSON defensively", () => {
    expect(
      readIgnoreRules([
        { name: "react" },
        { name: "vue", versions: ">=3" },
        { name: "" },
        3,
        null,
        { versions: "1" },
      ]),
    ).toStrictEqual([{ name: "react" }, { name: "vue", versions: ">=3" }]);
    expect(readIgnoreRules("nope")).toStrictEqual([]);
  });

  it("compares rules by name (case-insensitive) and range", () => {
    expect(sameIgnoreRule({ name: "React" }, { name: "react" })).toBeTruthy();
    expect(sameIgnoreRule({ name: "react", versions: "18" }, { name: "react" })).toBeFalsy();
    expect(sameIgnoreRule({ name: "react", versions: "" }, { name: "react" })).toBeTruthy();
  });
});

describe("display helpers", () => {
  it("formats outdated counts", () => {
    expect(formatOutdatedCounts({ major: 3, minor: 5, patch: 2, other: 0 })).toBe(
      "3 major · 5 minor · 2 patch",
    );
    expect(formatOutdatedCounts({ major: 0, minor: 0, patch: 0, other: 0 })).toBe("");
  });

  it("explains statuses", () => {
    const base = { wantedVersion: null };
    expect(
      statusExplanation(
        { ...base, status: "OUTDATED", targetVersion: "1.4.0", latestVersion: "2.0.0" },
        3,
      ),
    ).toBe("2.0.0 available, outside your policy");
    expect(
      statusExplanation(
        { ...base, status: "OUTDATED", targetVersion: "2.0.0", latestVersion: "2.0.0" },
        3,
      ),
    ).toBeNull();
    expect(
      statusExplanation(
        { ...base, status: "TOO_NEW", targetVersion: null, latestVersion: "1.1.0" },
        1,
      ),
    ).toBe("1.1.0 is younger than 1 day");
  });

  it("builds registry links and extracts GitHub repos from URLs", () => {
    expect(registryUrl("NPM", "@types/node")).toBe("https://www.npmjs.com/package/%40types/node");
    expect(registryUrl("PYPI", "django")).toBe("https://pypi.org/project/django/");
    expect(githubRepoFromUrl("https://github.com/facebook/react.git")).toStrictEqual({
      owner: "facebook",
      name: "react",
      fullName: "facebook/react",
    });
    expect(githubRepoFromUrl("https://gitlab.com/a/b")).toBeNull();
    expect(githubRepoFromUrl("javascript:alert(1)")).toBeNull();
  });

  it("builds changelog links from GitHub URLs", () => {
    expect(changelogUrl("https://github.com/vercel/next.js")).toBe(
      "https://github.com/vercel/next.js/releases",
    );
    expect(changelogUrl(null)).toBeNull();
  });
});
