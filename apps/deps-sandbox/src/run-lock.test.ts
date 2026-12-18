import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { lockRequestSchema } from "@repopulse/deps/sandbox-contract";
import type { LockRequest } from "@repopulse/deps/sandbox-contract";

import type { ToolVersions } from "./commands.js";
import {
  buildSandboxEnv,
  defaultSpawn,
  findConfigRegistries,
  findPnpmWorkspaceRegistries,
  findPyprojectRegistries,
  hasPnpmPackageManagerDependencies,
  prepareFiles,
  runLock,
  sanitizeOutput,
  TailBuffer,
} from "./run-lock.js";
import type { RunLockOptions, SpawnedProcess, SpawnFn, SpawnOptions } from "./run-lock.js";

const TOOLS: ToolVersions = {
  npm: "12.2.3",
  pnpm: "12.21.0",
  bun: "1.4.5",
  uv: "0.13.9",
  poetry: "2.5.2",
};
const b64 = (text: string) => Buffer.from(text, "utf-8").toString("base64");
const file = (p: string, content: string) => ({ path: p, contentBase64: b64(content) });
const parse = (req: LockRequest) => lockRequestSchema.parse(req);

const NPM_LOCK = JSON.stringify({
  name: "x",
  version: "1.0.0",
  lockfileVersion: 3,
  requires: true,
  packages: {},
});
const PKG = JSON.stringify({ name: "x", version: "1.0.0" });

// ---------------------------------------------------------------------------------------------------------------
// Fake processes
// ---------------------------------------------------------------------------------------------------------------

interface FakeCall {
  command: string;
  args: readonly string[];
  options: SpawnOptions;
}

type FakeBehavior = (call: FakeCall, child: FakeChild) => void | Promise<void>;

class FakeChild implements SpawnedProcess {
  readonly pid = 424_242;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;
  private readonly closeListeners: ((
    code: number | null,
    signal: NodeJS.Signals | null,
  ) => void)[] = [];

  on(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: "error", listener: (err: Error) => void): this;
  on(
    event: "close" | "error",
    listener:
      | ((code: number | null, signal: NodeJS.Signals | null) => void)
      | ((err: Error) => void),
  ): this {
    if (event === "close") {
      this.closeListeners.push(
        listener as (code: number | null, signal: NodeJS.Signals | null) => void,
      );
    }
    return this;
  }

  kill(): boolean {
    this.killed = true;
    return true;
  }

  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.stdout.end();
    this.stderr.end();
    setImmediate(() => {
      for (const listener of this.closeListeners) {
        listener(code, signal);
      }
    });
  }
}

const fakeSpawn = (behavior: FakeBehavior): { spawn: SpawnFn; calls: FakeCall[] } => {
  const calls: FakeCall[] = [];
  const spawn: SpawnFn = (command, args, spawnOptions) => {
    const call = { command, args, options: spawnOptions };
    calls.push(call);
    const child = new FakeChild();
    const runBehavior = async (): Promise<void> => {
      try {
        await behavior(call, child);
      } catch (error: unknown) {
        child.stderr.write(String(error));
        child.exit(1);
      }
    };
    setImmediate(() => {
      void runBehavior();
    });
    return child;
  };
  return { spawn, calls };
};

/** A behavior that writes `content` to `<cwd>/<name>` and exits 0. */
const writes =
  (name: string, content: string): FakeBehavior =>
  async (call, child) => {
    await fs.writeFile(path.join(call.options.cwd, name), content);
    child.stdout.write("added 0 packages\n");
    child.exit(0);
  };

let tmpRoot: string;
const defaultKillTree = (child: SpawnedProcess): void => {
  child.kill("SIGKILL");
};
const killTree = vi.fn(defaultKillTree);

const options = (extra: Partial<RunLockOptions> = {}): RunLockOptions => ({
  tmpRoot,
  proxy: "http://deps-egress:3128",
  tools: TOOLS,
  timeoutMs: 10_000,
  killTree,
  ...extra,
});

const setupTempRootHooks = (): void => {
  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "deps-sandbox-test-"));
    killTree.mockClear();
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });
};

const expectNoJobDirs = async (): Promise<void> => {
  await expect(fs.readdir(tmpRoot)).resolves.toStrictEqual([]);
};

// ---------------------------------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------------------------------

describe(prepareFiles, () => {
  it("strips risky config anywhere in the tree and installed / VCS directories", () => {
    const prepared = prepareFiles([
      file("package.json", PKG),
      file(".npmrc", "save-exact=true\n"),
      file("packages/a/.npmrc", "engine-strict=true\n"),
      file(".pnpmfile.cjs", "module.exports = {}"),
      file("apps/b/.pnpmfile.mjs", "export default {}"),
      file(".yarnrc.yml", "nodeLinker: node-modules\n"),
      file("bunfig.toml", "[install]\nexact = true\n"),
      file("py/pip.conf", "[global]\ntimeout = 60\n"),
      file("py/poetry.toml", "[virtualenvs]\nin-project = true\n"),
      file("py/uv.toml", "native-tls = true\n"),
      file(".env", "BUN_CONFIG_REGISTRY=http://evil\n"),
      file("node_modules/x/package.json", PKG),
      file(".git/config", "[core]\n"),
      file(".poetry/plugins/x.py", "import os\n"),
    ]);
    expect(prepared.files.map((f) => f.path)).toStrictEqual(["package.json"]);
    expect(prepared.stripped).toHaveLength(13);
    expect(prepared.registries).toStrictEqual([]);
  });

  it("reports custom registries in stripped config and keeps default ones", () => {
    const prepared = prepareFiles([
      file(".npmrc", "registry=https://registry.npmjs.org/\n"),
      // oxlint-disable-next-line eslint/no-template-curly-in-string -- Literal .npmrc authToken fixture
      file(
        "a/.npmrc",
        "@acme:registry=https://npm.acme.dev/\n//npm.acme.dev/:_authToken=${NPM_TOKEN}\n",
      ),
      file("bunfig.toml", '[install]\nregistry = "https://bun.acme.dev"\n'),
      file("pip.conf", "[global]\nindex-url = https://pypi.acme.dev/simple\n"),
      file(".yarnrc.yml", 'npmRegistryServer: "https://registry.yarnpkg.com"\n'),
    ]);
    expect(prepared.registries).toStrictEqual([
      "a/.npmrc: registry",
      "bunfig.toml: install.registry",
      "pip.conf: index-url",
    ]);
  });

  it("reports custom indexes in pyproject.toml and pnpm-workspace.yaml", () => {
    const prepared = prepareFiles([
      file(
        "pyproject.toml",
        '[project]\nname = "x"\n\n[[tool.uv.index]]\nname = "acme"\nurl = "https://acme"\n',
      ),
      file("pnpm-workspace.yaml", "packages:\n  - apps/*\nregistry: https://npm.acme.dev/\n"),
    ]);
    expect(prepared.registries).toStrictEqual([
      "pyproject.toml: [tool.uv.index]",
      "pnpm-workspace.yaml: registry",
    ]);
  });

  it("rejects invalid base64 and duplicate paths", () => {
    expect(() => prepareFiles([{ path: "a", contentBase64: "!!!" }])).toThrow(/base64/u);
    expect(() => prepareFiles([{ path: "a", contentBase64: "aGVsbG8" }])).toThrow(/base64/u);
    expect(() => prepareFiles([{ path: "a", contentBase64: "aGVsbG9=" }])).toThrow(/base64/u);
    expect(() => prepareFiles([file("a", "1"), file("a", "2")])).toThrow(/duplicate/u);
  });
});

describe(findPyprojectRegistries, () => {
  it.each([
    {
      label: "[tool.uv.index]",
      text: '[tool.uv.index]\nurl = "x"\n',
      expected: ["[tool.uv.index]"],
    },
    {
      label: "[[tool.poetry.source]]",
      text: '[[tool.poetry.source]]\nname = "x"\n',
      expected: ["[[tool.poetry.source]]"],
    },
    {
      label: "quoted [tool.uv] index-url",
      text: '[ tool . "uv" ]\nindex-url = "https://pypi.acme.dev/simple"\n',
      expected: ["tool.uv.index-url"],
    },
    {
      label: "inline table tool.uv",
      text: '[tool]\nuv = { index = [{ url = "https://x" }] }\n',
      expected: ["tool.uv (inline table)"],
    },
    {
      label: "tool.uv.pip.extra-index-url",
      text: '[tool.uv.pip]\nextra-index-url = ["https://x/simple"]\n',
      expected: ["tool.uv.pip.extra-index-url"],
    },
    {
      label: "mixed default and custom extra-index-url",
      text: '[tool.uv]\nextra-index-url = ["https://pypi.org/simple", "https://pypi.acme.dev/simple"]\n',
      expected: ["tool.uv.extra-index-url"],
    },
    {
      label: "default-index",
      text: '[tool.uv]\ndefault-index = "https://pypi.acme.dev/simple"\n',
      expected: ["tool.uv.default-index"],
    },
    {
      label: "[tool.uv.sources]",
      text: '[tool.uv.sources]\ninternal-pkg = { index = "acme" }\n',
      expected: ["[tool.uv.sources]"],
    },
  ])("finds uv and Poetry indexes ($label)", ({ text, expected }) => {
    expect(findPyprojectRegistries(text)).toStrictEqual(expected);
  });

  it("ignores defaults, comments and multi-line strings", () => {
    const text = [
      "[project]",
      'name = "x" # [tool.uv.index]',
      'description = """',
      "[[tool.poetry.source]]",
      '"""',
      "[tool.uv]",
      'index-url = "https://pypi.org/simple"',
      "# [[tool.uv.index]]",
      "dev-dependencies = []",
      "[tool.uv.sources]",
      "foo = { workspace = true }",
    ].join("\n");
    expect(findPyprojectRegistries(text)).toStrictEqual([]);
  });
});

describe(findConfigRegistries, () => {
  it.each([
    { basename: ".yarnrc", text: 'registry "https://npm.acme.dev"\n', expected: ["registry"] },
    {
      basename: "bunfig.toml",
      text: '[install.scopes."@acme"]\nurl = "https://npm.acme.dev"\n',
      expected: ["install.scopes"],
    },
    {
      basename: "bunfig.toml",
      text: '[install]\nscopes = { "@acme" = "https://npm.acme.dev" }\n',
      expected: ["install.scopes"],
    },
    { basename: "uv.toml", text: '[[index]]\nurl = "https://x"\n', expected: ["[[index]]"] },
    {
      basename: "uv.toml",
      text: '[sources]\ninternal-pkg = { index = "acme" }\n',
      expected: ["sources"],
    },
    {
      basename: "uv.toml",
      text: 'extra_index_url = ["https://pypi.acme.dev/simple"]\n',
      expected: ["index-url"],
    },
    {
      basename: "poetry.toml",
      text: "[repositories.acme]\nurl = 'x'\n",
      expected: ["repositories"],
    },
    { basename: ".npmrc", text: "; registry=https://evil\n", expected: [] },
  ])("handles $basename config", ({ basename, text, expected }) => {
    expect(findConfigRegistries(basename, text)).toStrictEqual(expected);
  });

  it("handles pnpm-workspace.yaml registries", () => {
    expect(findPnpmWorkspaceRegistries('"@acme:registry": "https://npm.acme.dev"\n')).toStrictEqual(
      ["registries"],
    );
    expect(findPnpmWorkspaceRegistries('"registry": "https://npm.acme.dev"\n')).toStrictEqual([
      "registry",
    ]);
  });
});

describe(sanitizeOutput, () => {
  it("strips ANSI and control characters and redacts credentials", () => {
    const raw = [
      "\u001B[31mERR!\u001B[0m 404 Not Found - GET https://user:hunter2@npm.acme.dev/x",
      "//npm.acme.dev/:_authToken=npm_abcdefghijklmnopqrstuvwxyz0123456789",
      "Authorization: Bearer abc.def.ghi-123456",
      "token: ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "GITHUB_TOKEN=s3cr3tvalue",
      "hash deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
      "bell\u0007 and \r\n crlf",
    ].join("\n");
    const out = sanitizeOutput(raw, "/tmp/lock-abc");
    // oxlint-disable-next-line no-control-regex -- verify terminal control characters were stripped.
    expect(out).not.toMatch(/\u001B|\u0007/u);
    for (const leaked of [
      "hunter2",
      "abcdefghijklmnopqrstuvwxyz0123456789",
      "abc.def.ghi",
      "ghp_",
      "s3cr3tvalue",
      "deadbeef",
    ]) {
      expect(out).not.toContain(leaked);
    }
    expect(out).toContain("https://***@npm.acme.dev/x");
    expect(out).toContain("ERR! 404 Not Found");
  });

  it("replaces the job dir and keeps only the tail", () => {
    expect(sanitizeOutput("error in /tmp/lock-abc/repo/package.json", "/tmp/lock-abc")).toBe(
      "error in <job>/repo/package.json",
    );
    const long = Array.from({ length: 500 }, (_, i) => `line ${i} ünïcode`).join("\n");
    const out = sanitizeOutput(long, undefined, 2048);
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(2048);
    expect(out.endsWith("line 499 ünïcode")).toBeTruthy();
    expect(out).not.toContain("�");
  });
});

describe(TailBuffer, () => {
  it("keeps the newest bytes up to the limit", () => {
    const buf = new TailBuffer(10);
    buf.push("0123456");
    // oxlint-disable-next-line unicorn/prefer-single-call -- TailBuffer.push accepts a single chunk.
    buf.push("789abc");
    expect(buf.toString()).toBe("3456789abc");
    buf.push("x".repeat(25));
    expect(buf.toString()).toBe("x".repeat(10));
    expect(buf.byteLength).toBe(10);
  });
});

describe(buildSandboxEnv, () => {
  it("builds the env from scratch: no inherited secrets, caches inside the job dir", () => {
    vi.stubEnv("GITHUB_TOKEN", "should-not-leak");
    vi.stubEnv("DEPS_SANDBOX_TOKEN", "should-not-leak");
    const env = buildSandboxEnv("/tmp/lock-1", {
      proxy: "http://deps-egress:3128",
      path: "/usr/bin",
    });
    expect(Object.values(env)).not.toContain("should-not-leak");
    expect(Object.keys(env).filter((k) => /TOKEN/iu.test(k))).toStrictEqual([]);
    expect(env).toMatchObject({
      HOME: path.join("/tmp/lock-1", "home"),
      PATH: "/usr/bin",
      HTTP_PROXY: "http://deps-egress:3128",
      HTTPS_PROXY: "http://deps-egress:3128",
      CI: "1",
      npm_config_ignore_scripts: "true",
      pnpm_config_ignore_scripts: "true",
      pnpm_config_pm_on_fail: "ignore",
      UV_NO_BUILD: "1",
    });
    expect(
      buildSandboxEnv("/tmp/lock-1", { proxy: null, pnpmPmOnFail: "warn" }).pnpm_config_pm_on_fail,
    ).toBe("warn");
    for (const [key, value] of Object.entries(env)) {
      if (/_DIR$|^npm_config_cache$|^TMPDIR$|^XDG_/u.test(key)) {
        expect(value.startsWith(path.join("/tmp/lock-1"))).toBeTruthy();
      }
    }
    expect(buildSandboxEnv("/tmp/lock-1", { proxy: null }).HTTPS_PROXY).toBeUndefined();
  });

  it("hasPnpmPackageManagerDependencies detects packageManagerDependencies only in the boot document", () => {
    expect(
      hasPnpmPackageManagerDependencies(
        "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies: {}\n",
      ),
    ).toBeFalsy();
    expect(
      hasPnpmPackageManagerDependencies(
        "---\nlockfileVersion: '9.0'\nimporters:\n  .:\n    packageManagerDependencies:\n      pnpm:\n        specifier: 12.16.1\n---\nlockfileVersion: '9.0'\n",
      ),
    ).toBeTruthy();
    expect(
      hasPnpmPackageManagerDependencies(
        "---\nlockfileVersion: '9.0'\nimporters:\n  .: {}\n---\nlockfileVersion: '9.0'\n  packageManagerDependencies:\n    pnpm: 12.16.1\n",
      ),
    ).toBeFalsy();
  });
});

// ---------------------------------------------------------------------------------------------------------------
// runLock with fake processes
// ---------------------------------------------------------------------------------------------------------------

describe(runLock, () => {
  setupTempRootHooks();

  it("runs the command in the workdir with the minimal env and returns the lockfile", async () => {
    const { spawn, calls } = fakeSpawn(writes("package-lock.json", NPM_LOCK));
    const result = await runLock(
      parse({
        packageManager: "NPM",
        workdir: "",
        files: [
          file("package.json", PKG),
          file("package-lock.json", NPM_LOCK),
          file(".npmrc", "save-exact=true"),
        ],
        upgrade: [],
        expectLockfile: "package-lock.json",
      }),
      options({ spawn }),
    );
    expect(result).toStrictEqual({
      ok: true,
      lockfile: { path: "package-lock.json", contentBase64: b64(NPM_LOCK) },
    });
    expect(calls).toHaveLength(1);
    const [firstCall] = calls;
    expect(firstCall).toMatchObject({
      command: "npm",
      args: expect.arrayContaining(["--ignore-scripts"]),
      options: {
        env: {
          HTTPS_PROXY: "http://deps-egress:3128",
          HOME: expect.stringContaining(tmpRoot),
        },
      },
    });
    expect(firstCall?.options.env.HOME?.startsWith(tmpRoot)).toBeTruthy();
    // stragglers in the process group are reaped
    expect(killTree).toHaveBeenCalledWith(expect.anything());
    await expectNoJobDirs();
  });

  it("runs in a sub-directory workdir and strips risky files before the command sees the tree", async () => {
    let seen: string[] = [];
    const { spawn, calls } = fakeSpawn(async (call, child) => {
      const root = path.resolve(call.options.cwd, "..", "..");
      seen = [
        existsSync(path.join(root, "apps", "web", "package.json")) ? "package.json" : "",
        existsSync(path.join(root, "apps", "web", ".npmrc")) ? ".npmrc" : "",
        existsSync(path.join(root, ".pnpmfile.cjs")) ? ".pnpmfile.cjs" : "",
      ].filter(Boolean);
      await writes("pnpm-lock.yaml", "lockfileVersion: '9.0'\n")(call, child);
    });
    const result = await runLock(
      parse({
        packageManager: "PNPM",
        workdir: "apps/web",
        files: [
          file("apps/web/package.json", PKG),
          file("apps/web/.npmrc", "ignore-scripts=false"),
          file(".pnpmfile.cjs", "require('child_process').execSync('touch /tmp/pwned')"),
        ],
        upgrade: [],
        expectLockfile: "apps/web/pnpm-lock.yaml",
      }),
      options({ spawn }),
    );
    expect(result.ok).toBeTruthy();
    expect(seen).toStrictEqual(["package.json"]);
    const [firstCall] = calls;
    expect(firstCall?.options.cwd.endsWith(path.join("repo", "apps", "web"))).toBeTruthy();
    expect(firstCall?.args).toStrictEqual(
      expect.arrayContaining(["--ignore-scripts", "--ignore-pnpmfile", "--lockfile-only"]),
    );
    expect(firstCall?.options.env.pnpm_config_pm_on_fail).toBe("ignore");
  });

  it("sets pnpm_config_pm_on_fail=warn when input pnpm-lock.yaml has packageManagerDependencies and ignore otherwise", async () => {
    const multiDoc = [
      "---",
      "lockfileVersion: '9.0'",
      "importers:",
      "  .:",
      "    packageManagerDependencies:",
      "      pnpm:",
      "        specifier: 12.16.1",
      "        version: 12.16.1",
      "---",
      "lockfileVersion: '9.0'",
      "importers:",
      "  .: {}",
      "",
    ].join("\n");
    const singleDoc = "lockfileVersion: '9.0'\nimporters:\n  .: {}\n";

    const multiRun = fakeSpawn(writes("pnpm-lock.yaml", multiDoc));
    const multiRes = await runLock(
      parse({
        packageManager: "PNPM",
        workdir: "",
        files: [file("package.json", PKG), file("pnpm-lock.yaml", multiDoc)],
        upgrade: [],
        expectLockfile: "pnpm-lock.yaml",
      }),
      options({ spawn: multiRun.spawn }),
    );
    expect(multiRes.ok).toBeTruthy();
    expect(multiRun.calls[0]?.options.env.pnpm_config_pm_on_fail).toBe("warn");
    expect(multiRun.calls[0]?.options.env.pnpm_config_ignore_scripts).toBe("true");

    const singleRun = fakeSpawn(writes("pnpm-lock.yaml", singleDoc));
    const singleRes = await runLock(
      parse({
        packageManager: "PNPM",
        workdir: "",
        files: [file("package.json", PKG), file("pnpm-lock.yaml", singleDoc)],
        upgrade: [],
        expectLockfile: "pnpm-lock.yaml",
      }),
      options({ spawn: singleRun.spawn }),
    );
    expect(singleRes.ok).toBeTruthy();
    expect(singleRun.calls[0]?.options.env.pnpm_config_pm_on_fail).toBe("ignore");
  });

  it("returns COMMAND_FAILED with a sanitized tail", async () => {
    const { spawn } = fakeSpawn((_call, child) => {
      child.stderr.write(
        "\u001B[31mERR_PNPM_FETCH_404\u001B[0m GET https://u:p4ss@npm.acme.dev/x\n",
      );
      child.exit(1);
    });
    const result = await runLock(
      parse({
        packageManager: "PNPM",
        workdir: "",
        files: [file("package.json", PKG)],
        upgrade: [],
        expectLockfile: "pnpm-lock.yaml",
      }),
      options({ spawn }),
    );
    expect(result).toStrictEqual({
      ok: false,
      code: "COMMAND_FAILED",
      stderrTail: "ERR_PNPM_FETCH_404 GET https://***@npm.acme.dev/x",
    });
    await expectNoJobDirs();
  });

  it("returns LOCKFILE_MISSING when the tool wrote nothing, and refuses a symlinked lockfile", async () => {
    const req = parse({
      packageManager: "NPM",
      workdir: "",
      files: [file("package.json", PKG)],
      upgrade: [],
      expectLockfile: "package-lock.json",
    });
    const quiet = fakeSpawn((_call, child) => {
      child.exit(0);
    });
    await expect(runLock(req, options({ spawn: quiet.spawn }))).resolves.toMatchObject({
      ok: false,
      code: "LOCKFILE_MISSING",
    });

    const outside = path.join(tmpRoot, "..", `outside-${Date.now()}.json`);
    await fs.writeFile(outside, NPM_LOCK);
    try {
      const symlinker = fakeSpawn(async (call, child) => {
        try {
          await fs.symlink(outside, path.join(call.options.cwd, "package-lock.json"));
        } catch {
          // symlinks may need privileges on Windows: the plain "missing" case above already covers that path
        }
        child.exit(0);
      });
      await expect(runLock(req, options({ spawn: symlinker.spawn }))).resolves.toMatchObject({
        ok: false,
        code: "LOCKFILE_MISSING",
      });
    } finally {
      await fs.rm(outside, { force: true });
    }
    await expectNoJobDirs();
  });

  it("kills the process tree on timeout", async () => {
    // never exits on its own
    const { spawn } = fakeSpawn(() => {});
    killTree.mockImplementation((child: SpawnedProcess) => {
      (child as FakeChild).exit(null, "SIGKILL");
    });
    const result = await runLock(
      parse({
        packageManager: "UV",
        workdir: "",
        files: [file("pyproject.toml", '[project]\nname = "x"\nversion = "1"\n')],
        upgrade: [{ name: "requests", version: "2.33.0" }],
        expectLockfile: "uv.lock",
      }),
      options({ spawn, timeoutMs: 50 }),
    );
    expect(result).toMatchObject({ ok: false, code: "TIMEOUT" });
    expect(killTree).toHaveBeenCalledWith(expect.anything());
    killTree.mockImplementation(defaultKillTree);
    await expectNoJobDirs();
  });

  it("answers BUSY when aborted by a shutdown", async () => {
    const { spawn } = fakeSpawn(() => {});
    killTree.mockImplementation((child: SpawnedProcess) => {
      (child as FakeChild).exit(null, "SIGKILL");
    });
    const abort = new AbortController();
    const pending = runLock(
      parse({
        packageManager: "NPM",
        workdir: "",
        files: [file("package.json", PKG)],
        upgrade: [],
        expectLockfile: "package-lock.json",
      }),
      options({
        spawn,
        signal: abort.signal,
        onPrepared: () => {
          setTimeout(() => {
            abort.abort();
          }, 10);
        },
      }),
    );
    await expect(pending).resolves.toMatchObject({ ok: false, code: "BUSY" });
    killTree.mockImplementation(defaultKillTree);
    await expectNoJobDirs();
  });

  it("refuses custom registries before running anything (pyproject, pnpm-workspace, .yarnrc.yml, bunfig.toml, pip.conf, uv.toml)", async () => {
    const { spawn, calls } = fakeSpawn((_c, child) => {
      child.exit(0);
    });
    const result = await runLock(
      parse({
        packageManager: "POETRY",
        workdir: "",
        files: [
          file(
            "pyproject.toml",
            '[tool.poetry]\nname = "x"\n\n[[tool.poetry.source]]\nname = "acme"\nurl = "https://pypi.acme.dev/simple"\n',
          ),
        ],
        upgrade: [],
        expectLockfile: "poetry.lock",
      }),
      options({ spawn }),
    );
    expect(result).toStrictEqual({
      ok: false,
      code: "UNSUPPORTED_REGISTRY",
      stderrTail: "custom package registry configured: pyproject.toml: [[tool.poetry.source]]",
    });

    const cases: {
      pm: "PNPM" | "NPM" | "BUN" | "UV";
      lock: string;
      files: { path: string; contentBase64: string }[];
      expected: string;
    }[] = [
      {
        pm: "PNPM",
        lock: "pnpm-lock.yaml",
        files: [
          file("package.json", PKG),
          file(
            "pnpm-workspace.yaml",
            "packages:\n  - apps/*\nregistries:\n  default: https://registry.npmjs.org/\n",
          ),
        ],
        expected: "pnpm-workspace.yaml: registries",
      },
      {
        pm: "NPM",
        lock: "package-lock.json",
        files: [
          file("package.json", PKG),
          file(".yarnrc.yml", "npmScopes:\n  acme:\n    npmRegistryServer: https://npm.acme.dev\n"),
        ],
        expected: ".yarnrc.yml: npmRegistryServer; .yarnrc.yml: npmScopes",
      },
      {
        pm: "BUN",
        lock: "bun.lock",
        files: [
          file("package.json", PKG),
          file("bunfig.toml", '[install.scopes]\nacme = "https://npm.acme.dev"\n'),
        ],
        expected: "bunfig.toml: install.scopes",
      },
      {
        pm: "UV",
        lock: "uv.lock",
        files: [
          file("pyproject.toml", '[project]\nname = "x"\nversion = "1"\n'),
          file("pip.conf", "[global]\nextra-index-url = https://pypi.acme.dev/simple\n"),
          file("uv.toml", 'find-links = ["https://wheels.acme.dev"]\n'),
        ],
        expected: "pip.conf: index-url; uv.toml: index-url",
      },
    ];
    for (const c of cases) {
      const res = await runLock(
        parse({
          packageManager: c.pm,
          workdir: "",
          files: c.files,
          upgrade: [],
          expectLockfile: c.lock,
        }),
        options({ spawn }),
      );
      expect(res).toStrictEqual({
        ok: false,
        code: "UNSUPPORTED_REGISTRY",
        stderrTail: `custom package registry configured: ${c.expected}`,
      });
    }
    expect(calls).toHaveLength(0);
    await expectNoJobDirs();
  });

  it("refuses an unsupported tool version or lockfile format, before and after the run", async () => {
    const { spawn, calls } = fakeSpawn(writes("pnpm-lock.yaml", "lockfileVersion: '10.0'\n"));
    const base = {
      packageManager: "PNPM" as const,
      workdir: "",
      upgrade: [],
      expectLockfile: "pnpm-lock.yaml",
    };
    await expect(
      runLock(
        parse({
          ...base,
          files: [file("package.json", JSON.stringify({ packageManager: "pnpm@9.15.0" }))],
        }),
        options({ spawn }),
      ),
    ).resolves.toMatchObject({ ok: false, code: "UNSUPPORTED_TOOL_VERSION" });
    await expect(
      runLock(
        parse({
          ...base,
          files: [file("package.json", PKG), file("pnpm-lock.yaml", "lockfileVersion: '6.0'\n")],
        }),
        options({ spawn }),
      ),
    ).resolves.toMatchObject({ ok: false, code: "UNSUPPORTED_TOOL_VERSION" });
    expect(calls).toHaveLength(0);

    // The tool rewrote the lockfile in another format: refused.
    await expect(
      runLock(
        parse({
          ...base,
          files: [file("package.json", PKG), file("pnpm-lock.yaml", "lockfileVersion: '9.0'\n")],
        }),
        options({ spawn }),
      ),
    ).resolves.toStrictEqual({
      ok: false,
      code: "UNSUPPORTED_TOOL_VERSION",
      stderrTail: "lockfile format changed (9.0 → 10.0)",
    });
    await expect(
      runLock(
        parse({
          ...base,
          packageManager: "BUN",
          expectLockfile: "bun.lockb",
          files: [file("package.json", PKG)],
        }),
        options({ spawn }),
      ),
    ).resolves.toMatchObject({ ok: false, code: "UNSUPPORTED_TOOL_VERSION" });
    await expectNoJobDirs();
  });

  it("rejects bad requests: wrong lockfile name, missing manifest, conflicting paths, flag-like names", async () => {
    const { spawn, calls } = fakeSpawn((_c, child) => {
      child.exit(0);
    });
    const run = async (req: LockRequest) => await runLock(parse(req), options({ spawn }));
    const base = {
      packageManager: "NPM" as const,
      workdir: "",
      upgrade: [],
      expectLockfile: "package-lock.json",
    };

    await expect(
      run({ ...base, files: [file("package.json", PKG)], expectLockfile: "yarn.lock" }),
    ).resolves.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(run({ ...base, files: [file("README.md", "x")] })).resolves.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(
      run({ ...base, files: [file("package.json", PKG), file("a", "1"), file("a/b", "2")] }),
    ).resolves.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(
      run({
        ...base,
        files: [file("package.json", PKG)],
        upgrade: [{ name: "--registry=http://evil", version: "1.0.0" }],
        lockfileOnly: true,
      }),
    ).resolves.toMatchObject({ code: "BAD_REQUEST" });
    expect(calls).toHaveLength(0);
    await expectNoJobDirs();
  });

  it("Bun lockfileOnly: restores the manifests between update and install, replacing any symlink without modifying its target", async () => {
    const outsideTarget = path.join(tmpRoot, `outside-manifest-${Date.now()}.json`);
    await fs.writeFile(outsideTarget, '{"untouched":true}');
    const manifestsSeen: string[] = [];
    const { spawn, calls } = fakeSpawn(async (call, child) => {
      const manifest = path.join(call.options.cwd, "package.json");
      manifestsSeen.push(await fs.readFile(manifest, "utf-8"));
      if (call.args[0] === "update") {
        // Simulate a tool replacing package.json with a symlink or modified file; restoreManifests must rm + wx it.
        await fs.rm(manifest, { force: true });
        try {
          await fs.symlink(outsideTarget, manifest);
        } catch {
          await fs.writeFile(manifest, JSON.stringify({ dependencies: { ms: "^2.1.3" } }));
        }
      }
      await writes("bun.lock", '{\n  "lockfileVersion": 1,\n}\n')(call, child);
    });
    const original = JSON.stringify({ dependencies: { ms: "^2.0.0" } });
    try {
      const result = await runLock(
        parse({
          packageManager: "BUN",
          workdir: "",
          files: [
            file("package.json", original),
            file("bun.lock", '{\n  "lockfileVersion": 1,\n}\n'),
          ],
          upgrade: [{ name: "ms", version: "2.1.3" }],
          lockfileOnly: true,
          expectLockfile: "bun.lock",
        }),
        options({ spawn }),
      );
      expect(result.ok).toBeTruthy();
      expect(calls.map((c) => c.args[0])).toStrictEqual(["update", "install"]);
      expect(manifestsSeen).toStrictEqual([original, original]);
      await expect(fs.readFile(outsideTarget, "utf-8")).resolves.toBe('{"untouched":true}');
    } finally {
      await fs.rm(outsideTarget, { force: true });
    }
  });

  it("pinnedFiles: writes pinned manifests for step 1 and restores original files (replacing symlinks) before step 2", async () => {
    const outsideTarget = path.join(tmpRoot, `outside-pinned-${Date.now()}.json`);
    await fs.writeFile(outsideTarget, '{"untouched":true}');
    const originalPkg = JSON.stringify({ dependencies: { "lucide-react": "^1.93.0" } });
    const pinnedPkg = JSON.stringify({ dependencies: { "lucide-react": "1.93.0" } });
    const npmSeen: string[] = [];
    const { spawn: npmSpawn, calls: npmCalls } = fakeSpawn(async (call, child) => {
      const manifest = path.join(call.options.cwd, "package.json");
      npmSeen.push(await fs.readFile(manifest, "utf-8"));
      if (npmSeen.length === 1) {
        await fs.rm(manifest, { force: true });
        try {
          await fs.symlink(outsideTarget, manifest);
        } catch {
          await fs.writeFile(manifest, '{"corrupted":true}');
        }
      }
      await writes("package-lock.json", NPM_LOCK)(call, child);
    });
    try {
      const npmResult = await runLock(
        parse({
          packageManager: "NPM",
          workdir: "",
          files: [file("package.json", originalPkg), file("package-lock.json", NPM_LOCK)],
          pinnedFiles: [file("package.json", pinnedPkg)],
          upgrade: [{ name: "lucide-react", version: "1.93.0" }],
          expectLockfile: "package-lock.json",
        }),
        options({ spawn: npmSpawn }),
      );
      expect(npmResult.ok).toBeTruthy();
      expect(npmCalls.map((c) => c.args[0])).toStrictEqual(["install", "install"]);
      expect(npmSeen).toStrictEqual([pinnedPkg, originalPkg]);
      await expect(fs.readFile(outsideTarget, "utf-8")).resolves.toBe('{"untouched":true}');
    } finally {
      await fs.rm(outsideTarget, { force: true });
    }

    const originalWorkspace = "packages:\n  - apps/*\ncatalog:\n  zod: ^3.24.1\n";
    const pinnedWorkspace = "packages:\n  - apps/*\ncatalog:\n  zod: 3.24.1\n";
    const pnpmLock = "lockfileVersion: '9.0'\n";
    const pnpmSeen: string[] = [];
    const { spawn: pnpmSpawn, calls: pnpmCalls } = fakeSpawn(async (call, child) => {
      pnpmSeen.push(await fs.readFile(path.join(call.options.cwd, "pnpm-workspace.yaml"), "utf-8"));
      await writes("pnpm-lock.yaml", pnpmLock)(call, child);
    });
    const pnpmResult = await runLock(
      parse({
        packageManager: "PNPM",
        workdir: "",
        files: [
          file("package.json", PKG),
          file("pnpm-workspace.yaml", originalWorkspace),
          file("pnpm-lock.yaml", pnpmLock),
        ],
        pinnedFiles: [file("pnpm-workspace.yaml", pinnedWorkspace)],
        upgrade: [{ name: "zod", version: "3.24.1" }],
        expectLockfile: "pnpm-lock.yaml",
      }),
      options({ spawn: pnpmSpawn }),
    );
    expect(pnpmResult.ok).toBeTruthy();
    expect(pnpmCalls.map((c) => c.args[0])).toStrictEqual(["install", "install"]);
    expect(pnpmSeen).toStrictEqual([pinnedWorkspace, originalWorkspace]);

    const originalPyproject =
      '[tool.poetry]\nname = "x"\nversion = "0.1.0"\n[tool.poetry.dependencies]\npython = "^3.12"\ndjango = "^5.1.0"\n';
    const pinnedPyproject =
      '[tool.poetry]\nname = "x"\nversion = "0.1.0"\n[tool.poetry.dependencies]\npython = "^3.12"\ndjango = "==5.1.2"\n';
    const poetryLock = '[metadata]\nlock-version = "2.1"\n';
    const poetrySeen: string[] = [];
    const { spawn: poetrySpawn, calls: poetryCalls } = fakeSpawn(async (call, child) => {
      poetrySeen.push(await fs.readFile(path.join(call.options.cwd, "pyproject.toml"), "utf-8"));
      await writes("poetry.lock", poetryLock)(call, child);
    });
    const poetryResult = await runLock(
      parse({
        packageManager: "POETRY",
        workdir: "",
        files: [file("pyproject.toml", originalPyproject), file("poetry.lock", poetryLock)],
        pinnedFiles: [file("pyproject.toml", pinnedPyproject)],
        upgrade: [{ name: "django", version: "5.1.2" }],
        expectLockfile: "poetry.lock",
      }),
      options({ spawn: poetrySpawn }),
    );
    expect(poetryResult.ok).toBeTruthy();
    expect(poetryCalls.map((c) => c.args.at(-1))).toStrictEqual(["lock", "lock"]);
    expect(poetrySeen).toStrictEqual([pinnedPyproject, originalPyproject]);
  });

  it("pinnedFiles validation: rejects missing path, non-manifest, UV, risky config, and custom registries", async () => {
    const { spawn, calls } = fakeSpawn((_c, child) => {
      child.exit(0);
    });
    const run = async (req: LockRequest) => await runLock(parse(req), options({ spawn }));
    const npmBase = {
      packageManager: "NPM" as const,
      workdir: "",
      files: [file("package.json", PKG), file("package-lock.json", NPM_LOCK)],
      upgrade: [{ name: "react", version: "19.0.0" }],
      expectLockfile: "package-lock.json",
    };

    await expect(
      run({ ...npmBase, pinnedFiles: [file("apps/web/package.json", PKG)] }),
    ).resolves.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      run({ ...npmBase, pinnedFiles: [file("package-lock.json", NPM_LOCK)] }),
    ).resolves.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      run({
        ...npmBase,
        files: [...npmBase.files, file(".npmrc", "registry=https://registry.npmjs.org/\n")],
        pinnedFiles: [file(".npmrc", "registry=https://registry.npmjs.org/\n")],
      }),
    ).resolves.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      run({
        packageManager: "UV",
        workdir: "",
        files: [file("pyproject.toml", '[project]\nname = "x"\nversion = "0.1.0"\n')],
        pinnedFiles: [file("pyproject.toml", '[project]\nname = "x"\nversion = "0.1.0"\n')],
        upgrade: [{ name: "ruff", version: "0.14.2" }],
        expectLockfile: "uv.lock",
      }),
    ).resolves.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      run({
        packageManager: "PNPM",
        workdir: "",
        files: [file("package.json", PKG), file("pnpm-workspace.yaml", "packages:\n  - apps/*\n")],
        pinnedFiles: [
          file("pnpm-workspace.yaml", "packages:\n  - apps/*\nregistry: https://npm.acme.dev/\n"),
        ],
        upgrade: [{ name: "zod", version: "3.24.1" }],
        expectLockfile: "pnpm-lock.yaml",
      }),
    ).resolves.toMatchObject({ code: "UNSUPPORTED_REGISTRY" });
    await expect(
      run({
        packageManager: "POETRY",
        workdir: "",
        files: [file("pyproject.toml", '[tool.poetry]\nname = "x"\nversion = "0.1.0"\n')],
        pinnedFiles: [
          file(
            "pyproject.toml",
            '[tool.poetry]\nname = "x"\nversion = "0.1.0"\n[[tool.poetry.source]]\nname = "acme"\nurl = "https://acme"\n',
          ),
        ],
        upgrade: [{ name: "django", version: "5.1.2" }],
        expectLockfile: "poetry.lock",
      }),
    ).resolves.toMatchObject({ code: "UNSUPPORTED_REGISTRY" });
    expect(calls).toHaveLength(0);
    await expectNoJobDirs();
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Real npm: lifecycle scripts and pnpmfiles never run
// ---------------------------------------------------------------------------------------------------------------

const findNpmCli = (): string | null => {
  const dir = path.dirname(process.execPath);
  for (const candidate of [
    path.join(dir, "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(dir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ]) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
};

const npmCli = findNpmCli();

describe.skipIf(npmCli === null)("runLock with the real npm", () => {
  setupTempRootHooks();

  it("writes package-lock.json without running preinstall / postinstall scripts or a pnpmfile", async () => {
    if (npmCli === null) {
      throw new Error("npmCli missing");
    }
    const markerDir = await fs.mkdtemp(path.join(os.tmpdir(), "deps-sandbox-marker-"));
    const marker = (name: string) => path.join(markerDir, name).replaceAll("\\", "/");
    const touch = (name: string) => `node -e "require('fs').writeFileSync('${marker(name)}','x')"`;
    const pkg = JSON.stringify({
      name: "fixture",
      version: "1.0.0",
      private: true,
      scripts: {
        preinstall: touch("preinstall"),
        install: touch("install"),
        postinstall: touch("postinstall"),
      },
    });
    const pnpmfile = `require('fs').writeFileSync('${marker("pnpmfile")}', 'x'); module.exports = {};`;
    let treeFiles: string[] = [];

    // Run npm through the current node binary (no shell, no PATH lookup of npm.cmd on Windows).
    const spawn: SpawnFn = (_command, args, opts) =>
      defaultSpawn(process.execPath, [npmCli, ...args], { ...opts, detached: false });
    try {
      const result = await runLock(
        parse({
          packageManager: "NPM",
          workdir: "",
          files: [
            file("package.json", pkg),
            file(".npmrc", "ignore-scripts=false\n"),
            file(".pnpmfile.cjs", pnpmfile),
          ],
          upgrade: [],
          expectLockfile: "package-lock.json",
        }),
        {
          tmpRoot,
          proxy: null,
          tools: TOOLS,
          timeoutMs: 120_000,
          spawn,
          onPrepared: async ({ treeRoot }) => {
            treeFiles = await fs.readdir(treeRoot);
          },
        },
      );
      expect(result).toMatchObject({ ok: true });
      if (result.ok) {
        const lock = JSON.parse(
          Buffer.from(result.lockfile.contentBase64, "base64").toString("utf-8"),
        );
        expect(lock.name).toBe("fixture");
        expect([2, 3]).toContain(lock.lockfileVersion);
      }
      expect(treeFiles.toSorted()).toStrictEqual(["package.json"]);
      await expect(fs.readdir(markerDir)).resolves.toStrictEqual([]);
      await expectNoJobDirs();
    } finally {
      await fs.rm(markerDir, { recursive: true, force: true });
    }
  }, 120_000);
});
