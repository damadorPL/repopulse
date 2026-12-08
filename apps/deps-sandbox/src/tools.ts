/**
 * Installed tool versions, detected once at startup with `<tool> --version` (reported by `GET /health` and used
 * for the `UNSUPPORTED_TOOL_VERSION` checks).
 */
import { execFile } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";

import { MISSING, TOOL_NAMES } from "./commands.js";
import type { ToolName, ToolVersions } from "./commands.js";
import { log } from "./logger.js";

const VERSION_TIMEOUT_MS = 15_000;
// oxlint-disable-next-line typescript/strict-void-return -- node:child_process execFile returns ChildProcess alongside its callback for node:util promisify
const execFileAsync = promisify(execFile);

const runExecFile = async (
  file: string,
  args: readonly string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeout: number;
    killSignal: "SIGKILL";
    maxBuffer: number;
    windowsHide: boolean;
  },
): Promise<{ stdout: string; stderr: string }> =>
  await execFileAsync(file, args, { ...options, encoding: "utf-8" });

/** First `x.y.z` in a `--version` output (`10.9.2`, `uv 0.13.1 (…)`, `Poetry (version 2.5.1)`). */
export const parseVersionOutput = (output: string): string | null => {
  const match = /\b(?<version>\d+\.\d+\.\d+(?:[-+.][0-9A-Za-z.-]+)?)\b/u.exec(output);
  return match?.groups?.version ?? null;
};

export type VersionRunner = (tool: ToolName) => Promise<string>;

/**
 * `<tool> --version` from an empty dir. Run from the app dir, pnpm would read the monorepo's own `packageManager`
 * field and try to download that pnpm version (and hang on the blocked network), hence `pm_on_fail=ignore`
 * (pnpm 11+) and `manage_package_manager_versions=false` (older pnpm), as in the jobs.
 */
const defaultRunner: VersionRunner = async (tool) => {
  const { stdout, stderr } = await runExecFile(tool, ["--version"], {
    cwd: os.tmpdir(),
    // Same isolation as the jobs: no inherited secrets.
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? os.tmpdir(),
      NO_COLOR: "1",
      CI: "1",
      npm_config_manage_package_manager_versions: "false",
      pnpm_config_manage_package_manager_versions: "false",
      pnpm_config_pm_on_fail: "ignore",
    },
    timeout: VERSION_TIMEOUT_MS,
    killSignal: "SIGKILL",
    maxBuffer: 64 * 1024,
    windowsHide: true,
  });
  return `${stdout}${stderr}`;
};

export const detectToolVersions = async (
  run: VersionRunner = defaultRunner,
): Promise<ToolVersions> => {
  const versions: ToolVersions = {
    npm: MISSING,
    pnpm: MISSING,
    bun: MISSING,
    uv: MISSING,
    poetry: MISSING,
  };
  await Promise.all(
    TOOL_NAMES.map(async (tool) => {
      try {
        versions[tool] = parseVersionOutput(await run(tool)) ?? MISSING;
      } catch (error) {
        log.error({ tool, err: error }, `${tool} --version failed`);
      }
    }),
  );
  return versions;
};
