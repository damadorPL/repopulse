import { describe, expect, it, vi } from "vitest";

import {
  buildCommands,
  checkToolVersions,
  declaredPackageManagers,
  isValidNpmName,
  isValidPythonName,
  isValidVersion,
  lockfileFormat,
  LockJobError,
  rangeAllowsMajor,
  validateUpgrades,
} from "./commands.js";
import type { ToolVersions } from "./commands.js";

const TOOLS: ToolVersions = {
  npm: "12.2.3",
  pnpm: "12.30.1",
  bun: "1.5.0",
  uv: "0.14.0",
  poetry: "2.5.3",
};

const codeOf = (fn: () => unknown): string | null => {
  try {
    fn();
    return null;
  } catch (error) {
    if (error instanceof LockJobError) {
      return error.code;
    }
    throw error;
  }
};

describe("package name validation", () => {
  it("accepts npm names, scoped names and legacy uppercase names", () => {
    for (const name of [
      "react",
      "@types/node",
      "lodash.merge",
      "JSONStream",
      "@scope/a-b_c~d",
      "7zip-bin",
    ]) {
      expect(isValidNpmName(name)).toBeTruthy();
    }
  });

  it("rejects anything that could be parsed as a flag or a path", () => {
    for (const name of [
      "-g",
      "--registry=http://evil",
      "@scope/-x",
      ".hidden",
      "_private",
      "a b",
      "../x",
      "a/b",
      "@/x",
      "x@1.0.0",
      "",
      "a".repeat(215),
      "file:../x",
    ]) {
      expect(isValidNpmName(name)).toBeFalsy();
    }
  });

  it("validates PEP 508 names", () => {
    for (const name of ["requests", "Django", "zope.interface", "typing_extensions", "a", "a-1"]) {
      expect(isValidPythonName(name)).toBeTruthy();
    }
    for (const name of ["-r", "--index-url", "a-", "_a", "a b", "a==1", "a;b", "x[extra]"]) {
      expect(isValidPythonName(name)).toBeFalsy();
    }
  });

  it("validates versions", () => {
    for (const v of ["1.2.3", "1.0.0-beta.1", "2.0.0rc1", "1!2.0", "1.0+local.1", "v1.2.3"]) {
      expect(isValidVersion(v)).toBeTruthy();
    }
    for (const v of ["-1", "--x", "1 2", "", ">=1", "1.0;rm"]) {
      expect(isValidVersion(v)).toBeFalsy();
    }
  });

  it("dedupes upgrades (PEP 503 normalization for Python) and rejects bad entries", () => {
    expect(
      validateUpgrades("UV", [
        { name: "Typing_Extensions", version: "4.12.0" },
        { name: "typing-extensions", version: "4.13.0" },
        { name: "typing.extensions", version: "4.14.0" },
        { name: "typing--extensions", version: "4.15.0" },
      ]),
    ).toStrictEqual([{ name: "Typing_Extensions", version: "4.12.0" }]);
    expect(codeOf(() => validateUpgrades("NPM", [{ name: "--global", version: "1.0.0" }]))).toBe(
      "BAD_REQUEST",
    );
    expect(codeOf(() => validateUpgrades("UV", [{ name: "ok", version: "--x" }]))).toBe(
      "BAD_REQUEST",
    );
  });
});

describe(buildCommands, () => {
  const plain = { workspace: false };

  it("npm install / update", () => {
    expect(
      buildCommands({ packageManager: "NPM", upgrade: [], lockfileOnly: false }, plain),
    ).toStrictEqual([
      {
        command: "npm",
        args: ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"],
      },
    ]);
    expect(
      buildCommands(
        {
          packageManager: "NPM",
          upgrade: [{ name: "@types/node", version: "26.6.12" }],
          lockfileOnly: false,
        },
        plain,
      ),
    ).toStrictEqual([
      {
        command: "npm",
        args: [
          "update",
          "--package-lock-only",
          "--ignore-scripts",
          "--no-audit",
          "--no-fund",
          "@types/node",
        ],
      },
    ]);
    expect(
      buildCommands(
        {
          packageManager: "NPM",
          upgrade: [{ name: "@types/node", version: "26.1.0" }],
          lockfileOnly: true,
        },
        plain,
      ),
    ).toStrictEqual([
      {
        command: "npm",
        args: [
          "update",
          "--package-lock-only",
          "--ignore-scripts",
          "--no-audit",
          "--no-fund",
          "@types/node",
        ],
      },
    ]);
  });

  it("pnpm install / update (recursive in a workspace, never saving ranges)", () => {
    expect(
      buildCommands({ packageManager: "PNPM", upgrade: [], lockfileOnly: false }, plain),
    ).toStrictEqual([
      {
        command: "pnpm",
        args: [
          "install",
          "--no-frozen-lockfile",
          "--lockfile-only",
          "--ignore-scripts",
          "--ignore-pnpmfile",
        ],
      },
    ]);
    const [bumpStep] = buildCommands(
      {
        packageManager: "PNPM",
        upgrade: [{ name: "@types/node", version: "26.6.12" }],
        lockfileOnly: false,
      },
      { workspace: true },
    );
    expect(bumpStep?.args).toStrictEqual([
      "update",
      "--recursive",
      "--no-save",
      "--lockfile-only",
      "--ignore-scripts",
      "--ignore-pnpmfile",
      "@types/node",
    ]);
    const [step] = buildCommands(
      { packageManager: "PNPM", upgrade: [{ name: "zod", version: "4.6.7" }], lockfileOnly: true },
      { workspace: true },
    );
    expect(step?.args).toStrictEqual([
      "update",
      "--recursive",
      "--no-save",
      "--lockfile-only",
      "--ignore-scripts",
      "--ignore-pnpmfile",
      "zod",
    ]);
  });

  it("bun install, and update + manifest restore + install for lockfileOnly (with --recursive in workspaces)", () => {
    expect(
      buildCommands({ packageManager: "BUN", upgrade: [], lockfileOnly: false }, plain),
    ).toStrictEqual([
      { command: "bun", args: ["install", "--lockfile-only", "--ignore-scripts", "--no-env-file"] },
    ]);
    const steps = buildCommands(
      { packageManager: "BUN", upgrade: [{ name: "ms", version: "2.1.3" }], lockfileOnly: true },
      plain,
    );
    expect(steps).toStrictEqual([
      {
        command: "bun",
        args: ["update", "--lockfile-only", "--ignore-scripts", "--no-env-file", "ms"],
      },
      {
        command: "bun",
        args: ["install", "--lockfile-only", "--ignore-scripts", "--no-env-file"],
        restoreManifests: true,
      },
    ]);
    const wsSteps = buildCommands(
      { packageManager: "BUN", upgrade: [{ name: "ms", version: "2.1.3" }], lockfileOnly: true },
      { workspace: true },
    );
    expect(wsSteps[0]?.args).toStrictEqual([
      "update",
      "--recursive",
      "--lockfile-only",
      "--ignore-scripts",
      "--no-env-file",
      "ms",
    ]);
    expect(wsSteps[1]).toMatchObject({ restoreManifests: true });
  });

  it("uv: one --upgrade-package name==version per upgrade", () => {
    expect(
      buildCommands(
        {
          packageManager: "UV",
          upgrade: [
            { name: "requests", version: "2.33.0" },
            { name: "ruff", version: "0.14.2" },
          ],
          lockfileOnly: true,
        },
        plain,
      ),
    ).toStrictEqual([
      {
        command: "uv",
        args: [
          "lock",
          "--upgrade-package",
          "requests==2.33.0",
          "--upgrade-package",
          "ruff==0.14.2",
        ],
      },
    ]);
    expect(
      buildCommands({ packageManager: "UV", upgrade: [], lockfileOnly: false }, plain),
    ).toStrictEqual([{ command: "uv", args: ["lock"] }]);
  });

  it("poetry lock / update --lock, plugins disabled", () => {
    expect(
      buildCommands({ packageManager: "POETRY", upgrade: [], lockfileOnly: false }, plain),
    ).toStrictEqual([
      { command: "poetry", args: ["--no-plugins", "--no-interaction", "--no-ansi", "lock"] },
    ]);
    expect(
      buildCommands(
        {
          packageManager: "POETRY",
          upgrade: [{ name: "django", version: "5.3.0" }],
          lockfileOnly: true,
        },
        plain,
      )[0]?.args,
    ).toStrictEqual([
      "--no-plugins",
      "--no-interaction",
      "--no-ansi",
      "update",
      "--lock",
      "django",
    ]);
  });

  it("pinned: runs install/lock twice and restores manifests before step 2 for NPM/PNPM/BUN/POETRY", () => {
    for (const lockfileOnly of [false, true]) {
      expect(
        buildCommands(
          {
            packageManager: "NPM",
            upgrade: [{ name: "lucide-react", version: "1.93.0" }],
            lockfileOnly,
            pinned: true,
          },
          plain,
        ),
      ).toStrictEqual([
        {
          command: "npm",
          args: ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"],
        },
        {
          command: "npm",
          args: ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"],
          restoreManifests: true,
        },
      ]);

      expect(
        buildCommands(
          {
            packageManager: "PNPM",
            upgrade: [{ name: "zod", version: "4.6.7" }],
            lockfileOnly,
            pinned: true,
          },
          { workspace: true },
        ),
      ).toStrictEqual([
        {
          command: "pnpm",
          args: [
            "install",
            "--no-frozen-lockfile",
            "--lockfile-only",
            "--ignore-scripts",
            "--ignore-pnpmfile",
          ],
        },
        {
          command: "pnpm",
          args: [
            "install",
            "--no-frozen-lockfile",
            "--lockfile-only",
            "--ignore-scripts",
            "--ignore-pnpmfile",
          ],
          restoreManifests: true,
        },
      ]);

      expect(
        buildCommands(
          {
            packageManager: "BUN",
            upgrade: [{ name: "ms", version: "2.1.3" }],
            lockfileOnly,
            pinned: true,
          },
          plain,
        ),
      ).toStrictEqual([
        {
          command: "bun",
          args: ["install", "--lockfile-only", "--ignore-scripts", "--no-env-file"],
        },
        {
          command: "bun",
          args: ["install", "--lockfile-only", "--ignore-scripts", "--no-env-file"],
          restoreManifests: true,
        },
      ]);

      expect(
        buildCommands(
          {
            packageManager: "POETRY",
            upgrade: [{ name: "django", version: "5.3.0" }],
            lockfileOnly,
            pinned: true,
          },
          plain,
        ),
      ).toStrictEqual([
        { command: "poetry", args: ["--no-plugins", "--no-interaction", "--no-ansi", "lock"] },
        {
          command: "poetry",
          args: ["--no-plugins", "--no-interaction", "--no-ansi", "lock"],
          restoreManifests: true,
        },
      ]);
    }
  });

  it("refuses lockfileOnly without names for NPM/PNPM/BUN/POETRY, allows it for UV, and refuses names that look like flags", () => {
    expect(
      codeOf(() =>
        buildCommands({ packageManager: "NPM", upgrade: [], lockfileOnly: true }, plain),
      ),
    ).toBe("BAD_REQUEST");
    expect(
      codeOf(() =>
        buildCommands({ packageManager: "POETRY", upgrade: [], lockfileOnly: true }, plain),
      ),
    ).toBe("BAD_REQUEST");
    expect(
      buildCommands({ packageManager: "UV", upgrade: [], lockfileOnly: true }, plain),
    ).toStrictEqual([{ command: "uv", args: ["lock"] }]);
    expect(
      codeOf(() =>
        buildCommands(
          {
            packageManager: "PNPM",
            upgrade: [{ name: "-r", version: "1.0.0" }],
            lockfileOnly: true,
          },
          plain,
        ),
      ),
    ).toBe("BAD_REQUEST");
  });

  it("only ever produces argument arrays of plain strings", () => {
    for (const pm of ["NPM", "PNPM", "BUN", "UV", "POETRY"] as const) {
      const upgrade = [
        { name: pm === "UV" || pm === "POETRY" ? "requests" : "react", version: "1.0.0" },
      ];
      for (const step of buildCommands(
        { packageManager: pm, upgrade, lockfileOnly: true },
        plain,
      )) {
        expect(
          step.args.every((arg) => typeof arg === "string" && !/[;&|`$]/u.test(arg)),
        ).toBeTruthy();
      }
    }
  });
});

describe("tool version checks", () => {
  it.each([
    { range: "12.16.1", allowed: true },
    { range: "10.12.1", allowed: false },
    { range: "^12", allowed: true },
    { range: "~11.2.0", allowed: false },
    { range: ">=10", allowed: true },
    { range: ">=13.0.0", allowed: false },
    { range: ">=10 <12", allowed: false },
    { range: ">=10 <12.1", allowed: true },
    { range: "^10 || ^12", allowed: true },
    { range: "*", allowed: true },
    { range: "12.x", allowed: true },
  ])("rangeAllowsMajor($range, 12) === $allowed", ({ range, allowed }) => {
    expect(rangeAllowsMajor(range, 12)).toBe(allowed);
  });

  it("reads packageManager and devEngines.packageManager (array, missing version, unknown manager)", () => {
    expect(
      declaredPackageManagers(
        JSON.stringify({
          packageManager: "pnpm@10.12.1+sha512.abc",
          devEngines: {
            packageManager: [
              { name: "pnpm", version: "^10" },
              { name: "npm" },
              { name: "custom-pm", version: "1.0.0" },
            ],
          },
        }),
      ),
    ).toStrictEqual([
      { name: "pnpm", version: "10.12.1" },
      { name: "pnpm", version: "^10" },
      { name: "npm", version: "*" },
      { name: "custom-pm", version: "1.0.0" },
    ]);
    // Unknown manager in devEngines is ignored, missing version defaults to "*" which allows any installed major
    const unknownAndWildcard = JSON.stringify({
      devEngines: { packageManager: [{ name: "custom-pm", version: "99.0.0" }, { name: "npm" }] },
    });
    expect(
      codeOf(() => {
        checkToolVersions({ packageManager: "NPM", packageJson: unknownAndWildcard }, TOOLS);
      }),
    ).toBeNull();
  });

  it.each([
    {
      pm: "PNPM" as const,
      packageJson: JSON.stringify({ name: "x", packageManager: "pnpm@10.12.1" }),
      expected: "UNSUPPORTED_TOOL_VERSION",
    },
    {
      pm: "PNPM" as const,
      packageJson: JSON.stringify({ name: "x", packageManager: "pnpm@12.16.1" }),
      expected: null,
    },
    {
      pm: "NPM" as const,
      packageJson: JSON.stringify({ name: "x", packageManager: "npm@11.6.0" }),
      expected: "UNSUPPORTED_TOOL_VERSION",
    },
    {
      pm: "NPM" as const,
      packageJson: JSON.stringify({ name: "x", packageManager: "yarn@4.5.0" }),
      expected: "UNSUPPORTED_TOOL_VERSION",
    },
    {
      pm: "BUN" as const,
      packageJson: JSON.stringify({ name: "x", packageManager: "bun@1.2.0" }),
      expected: null,
    },
    {
      pm: "NPM" as const,
      packageJson: JSON.stringify({
        devEngines: { packageManager: { name: "npm", version: ">=13" } },
      }),
      expected: "UNSUPPORTED_TOOL_VERSION",
    },
  ])(
    "refuses a packageManager major different from the installed tool ($pm)",
    ({ pm, packageJson, expected }) => {
      expect(
        codeOf(() => {
          checkToolVersions({ packageManager: pm, packageJson }, TOOLS);
        }),
      ).toBe(expected);
    },
  );

  it("refuses a missing tool and invalid package.json", () => {
    expect(
      codeOf(() => {
        checkToolVersions({ packageManager: "UV" }, { ...TOOLS, uv: "missing" });
      }),
    ).toBe("UNSUPPORTED_TOOL_VERSION");
    expect(
      codeOf(() => {
        checkToolVersions({ packageManager: "NPM", packageJson: "{" }, TOOLS);
      }),
    ).toBe("BAD_REQUEST");
  });

  it.each([
    {
      pm: "NPM" as const,
      lockfile: '{\n  "name": "x",\n  "lockfileVersion": 1,\n}',
      expected: "UNSUPPORTED_TOOL_VERSION",
    },
    {
      pm: "NPM" as const,
      lockfile: '{\n  "name": "x",\n  "lockfileVersion": 3,\n}',
      expected: null,
    },
    {
      pm: "PNPM" as const,
      lockfile: "lockfileVersion: '6.0'\n",
      expected: "UNSUPPORTED_TOOL_VERSION",
    },
    {
      pm: "PNPM" as const,
      lockfile: "---\nlockfileVersion: '9.0'\n\nimporters: {}\n",
      expected: null,
    },
    {
      pm: "PNPM" as const,
      lockfile: "---\nlockfileVersion: '9.0'\n---\nlockfileVersion: '9.0'\n",
      expected: null,
    },
    {
      pm: "PNPM" as const,
      lockfile: "---\nlockfileVersion: '9.0'\n---\nlockfileVersion: '6.0'\n",
      expected: "UNSUPPORTED_TOOL_VERSION",
    },
    {
      pm: "BUN" as const,
      lockfile: '{\n  "lockfileVersion": 1,\n  "workspaces": {}\n}',
      expected: null,
    },
    {
      pm: "BUN" as const,
      lockfile: '{\n  "lockfileVersion": 2,\n  "workspaces": {}\n}',
      expected: null,
    },
    {
      pm: "BUN" as const,
      lockfile: '{\n  "lockfileVersion": 3,\n  "workspaces": {}\n}',
      expected: null,
    },
    {
      pm: "BUN" as const,
      lockfile: '{\n  "lockfileVersion": 4,\n  "workspaces": {}\n}',
      expected: "UNSUPPORTED_TOOL_VERSION",
    },
    {
      pm: "BUN" as const,
      lockfile: '{\n  "lockfileVersion": 0,\n}',
      expected: "UNSUPPORTED_TOOL_VERSION",
    },
    {
      pm: "UV" as const,
      lockfile: 'version = 1\nrevision = 3\nrequires-python = ">=3.12"\n',
      expected: null,
    },
    { pm: "UV" as const, lockfile: "version = 2\n", expected: "UNSUPPORTED_TOOL_VERSION" },
    {
      pm: "POETRY" as const,
      lockfile: '[[package]]\nname = "a"\n\n[metadata]\nlock-version = "2.1"\n',
      expected: null,
    },
    {
      pm: "POETRY" as const,
      lockfile: '[metadata]\nlock-version = "1.1"\n',
      expected: "UNSUPPORTED_TOOL_VERSION",
    },
    { pm: "POETRY" as const, lockfile: "garbage", expected: "UNSUPPORTED_TOOL_VERSION" },
  ])(
    "refuses lockfile formats the pinned tools would rewrite ($pm)",
    ({ pm, lockfile, expected }) => {
      expect(
        codeOf(() => {
          checkToolVersions({ packageManager: pm, lockfile }, TOOLS);
        }),
      ).toBe(expected);
    },
  );

  it("lockfileFormat reads each format", () => {
    expect(lockfileFormat("PNPM", "---\nlockfileVersion: '9.0'\n")).toBe("9.0");
    expect(
      lockfileFormat(
        "PNPM",
        "---\nlockfileVersion: '9.0'\nimporters:\n  .:\n    packageManagerDependencies: {}\n---\nlockfileVersion: '9.0'\nimporters:\n  .: {}\n",
      ),
    ).toBe("9.0");
    expect(
      lockfileFormat("PNPM", "---\nlockfileVersion: '9.0'\n---\nlockfileVersion: '6.0'\n"),
    ).toBeNull();
    expect(lockfileFormat("NPM", '{"lockfileVersion": 2}')).toBe("2");
    expect(lockfileFormat("POETRY", 'x\n[metadata]\nlock-version = "2.1"\n')).toBe("2.1");
  });
});

describe("tool detection", () => {
  it("parses --version outputs and marks failures as missing", async () => {
    const { detectToolVersions, parseVersionOutput } = await import("./tools.js");
    expect(parseVersionOutput("uv 0.13.9 (316c827e0 2026-11-03 x86_64-unknown-linux-gnu)")).toBe(
      "0.13.9",
    );
    expect(parseVersionOutput("Poetry (version 2.5.2)")).toBe("2.5.2");
    expect(parseVersionOutput("12.21.0\n")).toBe("12.21.0");
    expect(parseVersionOutput("nothing")).toBeNull();
    const errors = vi.spyOn(console, "error").mockReturnValue(undefined);
    const tools = await detectToolVersions(async (tool) => {
      if (tool === "poetry") {
        throw new Error("ENOENT");
      }
      return tool === "uv" ? "uv 0.13.9" : "1.2.3\n";
    });
    expect(tools).toStrictEqual({
      npm: "1.2.3",
      pnpm: "1.2.3",
      bun: "1.2.3",
      uv: "0.13.9",
      poetry: "missing",
    });
    errors.mockRestore();
  });
});
