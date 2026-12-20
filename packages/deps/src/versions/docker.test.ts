import { describe, expect, it } from "vitest";

import {
  compareDockerTags,
  dockerBumpTag,
  dockerMaxSatisfying,
  dockerSatisfies,
  isCompatibleDockerTag,
  isDockerPrerelease,
  isValidDockerTag,
  parseDockerTag,
} from "./docker.js";

describe(parseDockerTag, () => {
  it("parses valid tags across precisions, prefixes, prereleases, and variants", () => {
    expect(parseDockerTag("0.13.17")).toStrictEqual({
      raw: "0.13.17",
      prefixV: false,
      core: [0, 13, 17],
      precision: 3,
      prerelease: null,
      variant: "",
    });
    expect(parseDockerTag("19-alpine")).toStrictEqual({
      raw: "19-alpine",
      prefixV: false,
      core: [19, 0, 0],
      precision: 1,
      prerelease: null,
      variant: "-alpine",
    });
    expect(parseDockerTag("26-trixie-slim")).toStrictEqual({
      raw: "26-trixie-slim",
      prefixV: false,
      core: [26, 0, 0],
      precision: 1,
      prerelease: null,
      variant: "-trixie-slim",
    });
    expect(parseDockerTag("v1.2.3-rc.1-alpine")).toStrictEqual({
      raw: "v1.2.3-rc.1-alpine",
      prefixV: true,
      core: [1, 2, 3],
      precision: 3,
      prerelease: "-rc.1",
      variant: "-alpine",
    });
    expect(parseDockerTag("1.2.3-rc1-alpine")).toStrictEqual({
      raw: "1.2.3-rc1-alpine",
      prefixV: false,
      core: [1, 2, 3],
      precision: 3,
      prerelease: "-rc1",
      variant: "-alpine",
    });
    expect(parseDockerTag("1.2.3-rc-1-alpine")).toStrictEqual({
      raw: "1.2.3-rc-1-alpine",
      prefixV: false,
      core: [1, 2, 3],
      precision: 3,
      prerelease: "-rc-1",
      variant: "-alpine",
    });
    expect(parseDockerTag("1.2.3-beta.2.3-trixie-slim")).toStrictEqual({
      raw: "1.2.3-beta.2.3-trixie-slim",
      prefixV: false,
      core: [1, 2, 3],
      precision: 3,
      prerelease: "-beta.2.3",
      variant: "-trixie-slim",
    });
    expect(parseDockerTag("1.2.3-alpha")).toStrictEqual({
      raw: "1.2.3-alpha",
      prefixV: false,
      core: [1, 2, 3],
      precision: 3,
      prerelease: "-alpha",
      variant: "",
    });
    expect(parseDockerTag("1.2.3-dev2026")).toStrictEqual({
      raw: "1.2.3-dev2026",
      prefixV: false,
      core: [1, 2, 3],
      precision: 3,
      prerelease: "-dev2026",
      variant: "",
    });
    expect(parseDockerTag("V1.2-RC.1-Alpine")).toStrictEqual({
      raw: "V1.2-RC.1-Alpine",
      prefixV: true,
      core: [1, 2, 0],
      precision: 2,
      prerelease: "-rc.1",
      variant: "-alpine",
    });
    expect(parseDockerTag("  1.2.3-preview.0  ")).toStrictEqual({
      raw: "1.2.3-preview.0",
      prefixV: false,
      core: [1, 2, 3],
      precision: 3,
      prerelease: "-preview.0",
      variant: "",
    });
  });

  it("rejects invalid and unsafe-integer tags", () => {
    for (const tag of ["", "   ", "latest", "alpine", "1.2.3!", "99999999999999999999"]) {
      expect([tag, parseDockerTag(tag)]).toStrictEqual([tag, null]);
    }
  });

  it("handles CodeQL ReDoS witness inputs in linear time", () => {
    const zeros = "0".repeat(10_000);
    const dashZeros = "-0".repeat(10_000);
    const invalidInputs = [`0-rc${zeros}!`, `0-${dashZeros}!`, `-rc${zeros}!`];

    for (const input of invalidInputs) {
      const start = performance.now();
      expect(parseDockerTag(input)).toBeNull();
      expect(performance.now() - start).toBeLessThan(500);
    }

    const start1 = performance.now();
    expect(parseDockerTag(`1.0.0-rc${zeros}-alpine`)).toStrictEqual({
      raw: `1.0.0-rc${zeros}-alpine`,
      prefixV: false,
      core: [1, 0, 0],
      precision: 3,
      prerelease: `-rc${zeros}`,
      variant: "-alpine",
    });
    expect(performance.now() - start1).toBeLessThan(500);

    const start2 = performance.now();
    expect(parseDockerTag(`1.0.0-rc${dashZeros}-alpine`)).toStrictEqual({
      raw: `1.0.0-rc${dashZeros}-alpine`,
      prefixV: false,
      core: [1, 0, 0],
      precision: 3,
      prerelease: `-rc${dashZeros}`,
      variant: "-alpine",
    });
    expect(performance.now() - start2).toBeLessThan(500);
  });
});

describe("docker tag helpers", () => {
  it("validates tags and detects prereleases", () => {
    expect(isValidDockerTag("20-alpine")).toBeTruthy();
    expect(isValidDockerTag("latest")).toBeFalsy();
    expect(isDockerPrerelease("1.2.3-rc.1-alpine")).toBeTruthy();
    expect(isDockerPrerelease("1.2.3-alpine")).toBeFalsy();
  });

  it("checks compatibility across prefixV, precision, and variant", () => {
    expect(isCompatibleDockerTag("19-alpine", "20-alpine")).toBeTruthy();
    expect(isCompatibleDockerTag("v1.2.3-rc.1-alpine", "v1.2.3-alpine")).toBeTruthy();
    expect(isCompatibleDockerTag("v1.2.3", "1.2.4")).toBeFalsy();
    expect(isCompatibleDockerTag("1.2", "1.2.3")).toBeFalsy();
    expect(isCompatibleDockerTag("20-alpine", "20-slim")).toBeFalsy();
    expect(isCompatibleDockerTag("latest", "20-alpine")).toBeFalsy();
  });

  it("compares Docker tags numerically with prerelease ordering", () => {
    expect(compareDockerTags("1.2.10", "1.2.2")).toBe(1);
    expect(compareDockerTags("1.2.3-rc.1", "1.2.3")).toBe(-1);
    expect(compareDockerTags("1.2.3", "1.2.3-rc.1")).toBe(1);
    expect(compareDockerTags("1.2.3-alpha.1", "1.2.3-beta.1")).toBe(-1);
    expect(compareDockerTags("1.2.3", "1.2.3")).toBe(0);
    expect(compareDockerTags("latest", "latest")).toBe(0);
    expect(compareDockerTags("1.0.0", "latest")).toBe(1);
    expect(compareDockerTags("latest", "1.0.0")).toBe(-1);
  });

  it("evaluates dockerSatisfies, dockerMaxSatisfying, and dockerBumpTag", () => {
    expect(dockerSatisfies(" 20-alpine ", "20-alpine")).toBeTruthy();
    expect(dockerSatisfies("20-alpine", "21-alpine")).toBeFalsy();
    expect(dockerMaxSatisfying(["19-alpine", "20-alpine"], " 20-alpine ")).toBe("20-alpine");
    expect(dockerMaxSatisfying(["19-alpine", "20-alpine"], "21-alpine")).toBeNull();

    expect(dockerBumpTag("19-alpine", "20-alpine")).toStrictEqual({
      outcome: "bumped",
      declared: "20-alpine",
    });
    expect(dockerBumpTag("20-alpine", "20-alpine")).toStrictEqual({ outcome: "unchanged" });
    expect(dockerBumpTag("20-alpine", "19-alpine")).toStrictEqual({ outcome: "unchanged" });
    expect(dockerBumpTag("20-alpine", "21-slim")).toStrictEqual({ outcome: "blocked" });
  });
});
