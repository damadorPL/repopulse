import { describe, expect, it } from "vitest";

import { buildVerifyPlan, formatVerifySummary, parseVerifyArgs, runVerify } from "../verify.ts";

describe("verify script", () => {
  it("parses valid CLI flags and step IDs", () => {
    expect(parseVerifyArgs([])).toStrictEqual({
      fix: false,
      skipBuild: false,
      failFast: false,
      only: null,
      help: false,
    });

    expect(
      parseVerifyArgs(["--fix", "--skip-build", "--fail-fast", "--only", "lint,test"]),
    ).toStrictEqual({
      fix: true,
      skipBuild: true,
      failFast: true,
      only: ["lint", "test"],
      help: false,
    });

    expect(parseVerifyArgs(["--only=typecheck,format,web-build"]).only).toStrictEqual([
      "typecheck",
      "format",
      "web-build",
    ]);
    expect(parseVerifyArgs(["-h"]).help).toBeTruthy();
  });

  it("rejects invalid --only values and unknown flags", () => {
    expect(() => parseVerifyArgs(["--only"])).toThrow(/--only requires/u);
    expect(() => parseVerifyArgs(["--only", "unknown-step"])).toThrow(/Unknown verify step/u);
    expect(() => parseVerifyArgs(["--bogus"])).toThrow(/Unknown flag/u);
  });

  it("builds verify plan with --fix and --skip-build", () => {
    const defaultPlan = buildVerifyPlan({
      fix: false,
      skipBuild: false,
      failFast: false,
      only: null,
      help: false,
    });
    expect(defaultPlan.map((s) => s.id)).toStrictEqual([
      "guardrails",
      "packages-build",
      "typecheck",
      "lint",
      "format",
      "test",
      "docs",
      "web-build",
    ]);

    const fixPlan = buildVerifyPlan({
      fix: true,
      skipBuild: false,
      failFast: false,
      only: null,
      help: false,
    });
    expect(fixPlan[0]?.id).toBe("format-fix");
    expect(fixPlan.map((s) => s.id)).toContain("packages-build");
    expect(fixPlan.map((s) => s.id)).toContain("web-build");

    const skipBuildPlan = buildVerifyPlan({
      fix: true,
      skipBuild: true,
      failFast: false,
      only: ["packages-build", "lint", "docs", "web-build"],
      help: false,
    });
    expect(skipBuildPlan.map((s) => s.id)).toStrictEqual(["format-fix", "lint", "docs"]);
  });

  it("aborts immediately when required packages-build fails", () => {
    const logs: string[] = [];
    const buildFailRun = runVerify(
      { fix: false, skipBuild: false, failFast: false, only: null, help: false },
      {
        log: (m) => {
          logs.push(m);
        },
        runner: (args) => (args.includes("build") && args.includes("turbo") ? 1 : 0),
      },
    );
    expect(buildFailRun.exitCode).toBe(1);
    expect(buildFailRun.results.find((r) => r.id === "guardrails")?.status).toBe("PASS");
    expect(buildFailRun.results.find((r) => r.id === "packages-build")?.status).toBe("FAIL");
    expect(buildFailRun.results.find((r) => r.id === "typecheck")?.status).toBe("SKIP");
    expect(buildFailRun.results.find((r) => r.id === "web-build")?.status).toBe("SKIP");
  });

  it("collects post-build failures by default", () => {
    const postBuildRun = runVerify(
      { fix: false, skipBuild: true, failFast: false, only: null, help: false },
      {
        log: () => {},
        runner: (args) => (args[0] === "lint" || args[0] === "format:check" ? 1 : 0),
      },
    );
    expect(postBuildRun.exitCode).toBe(1);
    expect(postBuildRun.results.filter((r) => r.status === "FAIL").map((r) => r.id)).toStrictEqual([
      "lint",
      "format",
    ]);
    expect(postBuildRun.results.filter((r) => r.status === "SKIP")).toHaveLength(0);
  });

  it("honors --fail-fast", () => {
    const failFastRun = runVerify(
      { fix: false, skipBuild: true, failFast: true, only: null, help: false },
      {
        log: () => {},
        runner: (args) => (args[0] === "typecheck" ? 1 : 0),
      },
    );
    expect(failFastRun.exitCode).toBe(1);
    expect(failFastRun.results.find((r) => r.id === "typecheck")?.status).toBe("FAIL");
    expect(failFastRun.results.find((r) => r.id === "lint")?.status).toBe("SKIP");
  });

  it("formats verification summary cleanly", () => {
    const summary = formatVerifySummary([
      {
        id: "guardrails",
        label: "check:guardrails",
        status: "PASS",
        durationMs: 1200,
        exitCode: 0,
      },
      { id: "lint", label: "lint", status: "FAIL", durationMs: 500, exitCode: 1 },
      { id: "test", label: "test", status: "SKIP", durationMs: 0, exitCode: 0 },
    ]);
    expect(summary).toContain("[PASS] check:guardrails");
    expect(summary).toContain("[FAIL] lint");
    expect(summary).toContain("[SKIP] test");
    expect(summary).toContain("2 ran, 1 failed, 1 skipped");
  });
});
