/**
 * One lockfile job: a fresh temp dir, the uploaded files minus risky config, the package manager
 * with a minimal environment, a hard timeout that kills the whole process group, and the expected lockfile back.
 * The temp dir is always removed.
 *
 * Nothing here holds a secret: the child environment is built from scratch (no inherited variables), so
 * `DEPS_SANDBOX_TOKEN` and any `*_TOKEN` never reach a package manager.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";

import { MAX_LOCKFILE_BYTES, MAX_SANDBOX_STDERR_TAIL_BYTES } from "@repopulse/deps/limits";
import type {
  LockErrorCode,
  ParsedLockRequest,
  ParsedLockResponse,
  SandboxPackageManager,
} from "@repopulse/deps/sandbox-contract";

import {
  buildCommands,
  checkToolVersions,
  LOCKFILE_NAMES,
  LockJobError,
  lockfileFormat,
} from "./commands.js";
import type { CommandStep, ToolVersions } from "./commands.js";
import { log } from "./logger.js";

export const DEFAULT_TIMEOUT_MS = 300_000;
export const DEFAULT_EGRESS_PROXY = "http://deps-egress:3128";
/** Combined stdout + stderr kept per job (rolling: the newest output wins). */
const MAX_CAPTURED_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

// ---------------------------------------------------------------------------------------------------------------
// Risky repository content
// ---------------------------------------------------------------------------------------------------------------

/** Config files that can redirect registries or run code. Deleted wherever they appear in the tree. */
const RISKY_CONFIG_FILES = new Set([
  ".npmrc",
  ".pnpmfile.cjs",
  ".pnpmfile.mjs",
  "bunfig.toml",
  ".bunfig.toml",
  "pip.conf",
  "pip.ini",
  "poetry.toml",
  "uv.toml",
]);

/** Directories that never belong in a lockfile job (installed code, VCS data, tool plugins). */
const STRIPPED_SEGMENTS = new Set(["node_modules", ".git", ".yarn", ".poetry", ".venv"]);

const isRiskyConfig = (basename: string): boolean =>
  RISKY_CONFIG_FILES.has(basename) ||
  basename.startsWith(".yarnrc") ||
  // Bun loads `.env*` files on its own (also passed `--no-env-file`).
  basename === ".env" ||
  basename.startsWith(".env.");

const DEFAULT_REGISTRY_HOSTS = new Set([
  "registry.npmjs.org",
  "registry.npmjs.com",
  "registry.yarnpkg.com",
  "pypi.org",
  "files.pythonhosted.org",
]);

/** Whether a config value points at a default public registry (anything else counts as a custom registry). */
const isDefaultRegistryValue = (value: string): boolean => {
  const matches = value.match(/https?:\/\/[^\s"',}\]]+/giu);
  if (!matches || matches.length === 0) {
    return false;
  }
  return matches.every((raw) => {
    try {
      const url = new URL(raw);
      return (
        url.protocol === "https:" &&
        !url.port &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash &&
        DEFAULT_REGISTRY_HOSTS.has(url.hostname.toLowerCase())
      );
    } catch {
      return false;
    }
  });
};

/** Registry / index settings in a stripped config file (returns what was found, for the stderr tail). */
export const findConfigRegistries = (basename: string, text: string): string[] => {
  const found: string[] = [];
  const lines = text.split(/\r?\n/u).filter((line) => !/^\s*[#;]/u.test(line));
  const valueCheck = (re: RegExp, label: string) => {
    for (const line of lines) {
      const match = re.exec(line);
      const value = match?.groups?.value;
      if (value !== undefined && !isDefaultRegistryValue(value)) {
        found.push(label);
        return;
      }
    }
  };
  const presence = (re: RegExp, label: string) => {
    if (lines.some((line) => re.test(line))) {
      found.push(label);
    }
  };

  if (basename === ".npmrc") {
    valueCheck(/^\s*(?:@[^:=\s]+:)?registry\s*=\s*(?<value>.*)$/iu, "registry");
  } else if (basename === ".yarnrc") {
    valueCheck(/^\s*"?registry"?\s+(?<value>.*)$/iu, "registry");
  } else if (basename.startsWith(".yarnrc")) {
    valueCheck(/^\s*npmRegistryServer\s*:\s*(?<value>.*)$/u, "npmRegistryServer");
    presence(/^\s*npmScopes\s*:/u, "npmScopes");
  } else if (basename === "bunfig.toml" || basename === ".bunfig.toml") {
    valueCheck(/^\s*registry\s*=\s*(?<value>.*)$/u, "install.registry");
    presence(/^\s*\[\s*install\s*\.\s*scopes(?:\s*\.|\s*\])|^\s*scopes\s*=/u, "install.scopes");
  } else if (basename === "pip.conf" || basename === "pip.ini" || basename === "uv.toml") {
    valueCheck(
      /^\s*(?:index-url|index_url|default-index|default_index|extra-index-url|extra_index_url|find-links|find_links)\s*=\s*(?<value>.*)$/u,
      "index-url",
    );
    presence(/^\s*\[\[?\s*index\s*\]\]?/u, "[[index]]");
    presence(/^\s*index\s*=/u, "index");
    if (basename === "uv.toml") {
      presence(/^\s*\[\s*sources(?:\s*\.|\s*\])|^\s*sources\s*=/u, "sources");
    }
  } else if (basename === "poetry.toml") {
    presence(/^\s*\[\s*repositories\b/u, "repositories");
  }
  return found;
};

/** Remove a TOML `#` comment that is not inside a basic or literal string. */
const stripTomlComment = (line: string): string => {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line.charAt(i);
    if (quote !== null) {
      if (ch === "\\" && quote === '"') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
};

const normalizeTomlKey = (key: string): string =>
  key
    .split(".")
    .map((part) => part.trim().replaceAll(/^["']|["']$/gu, ""))
    .join(".");

/**
 * Custom indexes in a pyproject.toml: `[tool.uv.index]` / `[[tool.uv.index]]`, `[[tool.poetry.source]]`,
 * `[tool.uv] index-url / extra-index-url / find-links` (non-default), and inline-table forms of those.
 * Line-based on purpose (no TOML parser dependency): it errs towards reporting, and the egress proxy blocks any
 * non-allowlisted host it might miss.
 */
export const findPyprojectRegistries = (text: string): string[] => {
  const found = new Set<string>();
  let table = "";
  let multiline: string | null = null;
  const check = (key: string, value: string) => {
    if (/^tool\.uv\.index(?:\.|$)/u.test(key)) {
      found.add("[tool.uv.index]");
    } else if (/^tool\.poetry\.source(?:\.|$)/u.test(key)) {
      found.add("[[tool.poetry.source]]");
    } else if (
      /^tool\.uv(?:\.pip)?\.(?:index-url|index_url|default-index|default_index|extra-index-url|extra_index_url|find-links|find_links)$/u.test(
        key,
      )
    ) {
      if (!isDefaultRegistryValue(value)) {
        found.add(key);
      }
    } else if (/^tool\.uv\.sources(?:\.|$)/u.test(key) && /\bindex\s*=/u.test(value)) {
      found.add("[tool.uv.sources]");
    } else if (
      /^tool(?:\.uv(?:\.pip)?|\.poetry)?$/u.test(key) &&
      /\b(?:index|index-url|index_url|default-index|default_index|extra-index-url|extra_index_url|find-links|find_links|source)\s*=/u.test(
        value,
      )
    ) {
      found.add(`${key} (inline table)`);
    }
  };

  for (const rawLine of text.split(/\r?\n/u)) {
    if (multiline !== null) {
      // Inside a multi-line string: nothing here is a table or key.
      if (rawLine.includes(multiline)) {
        multiline = null;
      }
      continue;
    }
    const line = stripTomlComment(rawLine).trim();
    if (!line) {
      continue;
    }
    const header = /^\[\[?\s*(?<header>[^[\]]+?)\s*\]\]?$/u.exec(line);
    if (header?.groups?.header !== undefined) {
      table = normalizeTomlKey(header.groups.header);
      check(table, "");
      continue;
    }
    const kv = /^(?<key>[A-Za-z0-9_."' -]+?)\s*=\s*(?<value>.*)$/u.exec(line);
    if (kv?.groups?.key === undefined || kv.groups.value === undefined) {
      continue;
    }
    const { value } = kv.groups;
    for (const delimiter of ['"""', "'''"]) {
      // opened, not closed on this line
      if (value.split(delimiter).length === 2) {
        multiline = delimiter;
      }
    }
    check((table ? `${table}.` : "") + normalizeTomlKey(kv.groups.key), value);
  }
  return [...found];
};

/** Top-level `registry`, `registries`, or `@scope:registry` keys in pnpm-workspace.yaml (pnpm ≥ 10 reads settings from it). */
export const findPnpmWorkspaceRegistries = (text: string): string[] => {
  const found: string[] = [];
  for (const line of text.split(/\r?\n/u)) {
    if (/^\s*#/u.test(line)) {
      continue;
    }
    const match =
      /^\s*["']?(?<key>(?:@[^:"'\s]+:)?registry|registries)["']?\s*:\s*(?<value>.*)$/u.exec(line);
    const key = match?.groups?.key;
    if (key === undefined) {
      continue;
    }
    const label = key.startsWith("@") ? "registries" : key;
    if (
      (label === "registries" || !isDefaultRegistryValue(match?.groups?.value ?? "")) &&
      !found.includes(label)
    ) {
      found.push(label);
    }
  }
  return found;
};

interface DecodedFile {
  path: string;
  content: Buffer;
}

export interface PreparedFiles {
  files: DecodedFile[];
  /** Repo-relative paths that were dropped (risky config or stripped directories). */
  stripped: string[];
  /** `path: what` for each custom registry / index found. Non-empty → `UNSUPPORTED_REGISTRY`. */
  registries: string[];
}

const decodeStrictBase64 = (encoded: string): Buffer => {
  try {
    const bytes = Uint8Array.fromBase64(encoded, { lastChunkHandling: "strict" });
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  } catch {
    throw new LockJobError("BAD_REQUEST", "file content is not valid base64");
  }
};

/** Decode the uploaded files, drop risky config and directories, and collect custom registry settings. */
export const prepareFiles = (
  files: readonly { path: string; contentBase64: string }[],
): PreparedFiles => {
  const out: PreparedFiles = { files: [], stripped: [], registries: [] };
  const seen = new Set<string>();
  for (const file of files) {
    const content = decodeStrictBase64(file.contentBase64);
    if (seen.has(file.path)) {
      throw new LockJobError("BAD_REQUEST", "duplicate file path");
    }
    seen.add(file.path);

    const segments = file.path.split("/");
    const basename = segments.at(-1) ?? file.path;
    if (segments.some((segment) => STRIPPED_SEGMENTS.has(segment))) {
      out.stripped.push(file.path);
      continue;
    }
    if (isRiskyConfig(basename)) {
      out.stripped.push(file.path);
      for (const what of findConfigRegistries(basename, content.toString("utf-8"))) {
        out.registries.push(`${file.path}: ${what}`);
      }
      continue;
    }
    if (basename === "pyproject.toml") {
      for (const what of findPyprojectRegistries(content.toString("utf-8"))) {
        out.registries.push(`${file.path}: ${what}`);
      }
    } else if (basename === "pnpm-workspace.yaml") {
      for (const what of findPnpmWorkspaceRegistries(content.toString("utf-8"))) {
        out.registries.push(`${file.path}: ${what}`);
      }
    }
    out.files.push({ path: file.path, content });
  }
  return out;
};

// ---------------------------------------------------------------------------------------------------------------
// Environment and output
// ---------------------------------------------------------------------------------------------------------------

export interface SandboxEnvOptions {
  /** Egress proxy URL, or `null` for none (local development / tests). */
  proxy: string | null;
  /** `PATH` for the child (the server's own PATH). */
  path?: string;
  /** pnpm 11+ `pmOnFail`: `"warn"` preserves existing `packageManagerDependencies` without downloading; `"ignore"` omits it. */
  pnpmPmOnFail?: "ignore" | "warn";
}

/**
 * Whether the first YAML document of `pnpm-lock.yaml` already tracks `packageManagerDependencies`.
 * Only the boot document (bounded to 64 KiB before the second `---` separator) is checked.
 */
export const hasPnpmPackageManagerDependencies = (lockfileText: string): boolean => {
  const head = lockfileText.slice(0, 64 * 1024);
  const start = head.startsWith("---") ? 3 : 0;
  const secondDoc = head.indexOf("\n---", start);
  const firstDoc = secondDoc === -1 ? head : head.slice(0, secondDoc);
  return /^[ \t]+packageManagerDependencies[ \t]*:/mu.test(firstDoc);
};

/**
 * The complete child environment. Built from scratch: nothing is inherited, so no `*_TOKEN`, no
 * `DEPS_SANDBOX_TOKEN`, no `npm_config_*` from the server. Every cache and config dir is inside the job dir.
 */
export const buildSandboxEnv = (
  jobDir: string,
  opts: SandboxEnvOptions,
): Record<string, string> => {
  const home = path.join(jobDir, "home");
  const cache = path.join(jobDir, "cache");
  const env: Record<string, string> = {
    HOME: home,
    PATH: opts.path !== undefined && opts.path.length > 0 ? opts.path : DEFAULT_PATH,
    TMPDIR: path.join(jobDir, "tmp"),
    LANG: "C.UTF-8",
    CI: "1",
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    DO_NOT_TRACK: "1",
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_CACHE_HOME: cache,
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    // npm (and older pnpm): no scripts, no user / global npmrc, cache in the job dir.
    npm_config_ignore_scripts: "true",
    npm_config_userconfig: path.join(home, ".npmrc"),
    npm_config_globalconfig: path.join(home, "npmrc-global"),
    npm_config_cache: path.join(cache, "npm"),
    npm_config_update_notifier: "false",
    npm_config_audit: "false",
    npm_config_fund: "false",
    // pnpm: never download another pnpm version for `packageManager`, disable scripts (pnpm 11+ ignores npm_config_*), store in job dir.
    npm_config_manage_package_manager_versions: "false",
    pnpm_config_manage_package_manager_versions: "false",
    pnpm_config_pm_on_fail: opts.pnpmPmOnFail ?? "ignore",
    pnpm_config_ignore_scripts: "true",
    pnpm_config_store_dir: path.join(cache, "pnpm-store"),
    pnpm_config_cache_dir: path.join(cache, "pnpm"),
    // Bun
    BUN_INSTALL_CACHE_DIR: path.join(cache, "bun"),
    // uv: never build source distributions or download a Python.
    UV_NO_BUILD: "1",
    UV_PYTHON_DOWNLOADS: "never",
    UV_NO_PROGRESS: "1",
    UV_CACHE_DIR: path.join(cache, "uv"),
    // Poetry
    POETRY_NO_INTERACTION: "1",
    POETRY_CACHE_DIR: path.join(cache, "poetry"),
    POETRY_CONFIG_DIR: path.join(home, ".config", "pypoetry"),
    POETRY_DATA_DIR: path.join(home, ".local", "share", "pypoetry"),
    POETRY_VIRTUALENVS_CREATE: "false",
    // The image's rootfs is read-only.
    PYTHONDONTWRITEBYTECODE: "1",
  };
  if (opts.proxy !== null && opts.proxy.length > 0) {
    env.HTTP_PROXY = opts.proxy;
    env.HTTPS_PROXY = opts.proxy;
    env.http_proxy = opts.proxy;
    env.https_proxy = opts.proxy;
  }
  return env;
};

/** Keeps the newest `limit` bytes of everything pushed into it. */
export class TailBuffer {
  private chunks: Buffer[] = [];
  private size = 0;
  private readonly limit: number;

  constructor(limit = MAX_CAPTURED_OUTPUT_BYTES) {
    this.limit = limit;
  }

  push(chunk: Buffer | string): void {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    if (buf.length >= this.limit) {
      this.chunks = [buf.subarray(buf.length - this.limit)];
      this.size = this.limit;
      return;
    }
    this.chunks.push(buf);
    this.size += buf.length;
    while (this.size > this.limit) {
      const [head] = this.chunks;
      if (!head) {
        break;
      }
      const excess = this.size - this.limit;
      if (head.length <= excess) {
        this.chunks.shift();
        this.size -= head.length;
      } else {
        this.chunks[0] = head.subarray(excess);
        this.size -= excess;
      }
    }
  }

  get byteLength(): number {
    return this.size;
  }

  toString(): string {
    return Buffer.concat(this.chunks).toString("utf-8");
  }
}

const ANSI =
  // oxlint-disable-next-line no-control-regex
  /\u001B\[[0-?]*[ -/]*[@-~]|\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)?|\u001B[@-Z\\-_]/gu;
// oxlint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu;
const KNOWN_TOKENS =
  /\b(?:npm_[A-Za-z0-9]{36}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|pypi-[A-Za-z0-9_-]{40,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9_-]{20,})\b/gu;
const SECRET_ASSIGNMENT =
  /\b(?<key>[A-Za-z0-9_.:/-]*(?:_authToken|_auth|_password|token|secret|password|passwd|api[_-]?key|credentials?)[A-Za-z0-9_.-]*)(?<sep>\s*[=:]\s*)(?<val>"[^"]*"|'[^']*'|\S+)/giu;

/**
 * Make tool output safe for the job log: strip ANSI escapes and control characters, redact credentials in URLs,
 * bearer tokens, `token=` / `_authToken=` style assignments, well-known token shapes and long opaque strings,
 * replace the job dir with `<job>`, and keep the last {@link MAX_SANDBOX_STDERR_TAIL_BYTES} bytes.
 */
export const sanitizeOutput = (
  raw: string,
  jobDir?: string,
  maxBytes = MAX_SANDBOX_STDERR_TAIL_BYTES,
): string => {
  let text = raw.replaceAll(ANSI, "").replaceAll(/\r\n?/gu, "\n").replaceAll(CONTROL, "");
  if (jobDir !== undefined && jobDir.length > 0) {
    text = text.split(jobDir).join("<job>");
  }
  text = text
    .replaceAll(/\b(?<scheme>[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/giu, "$<scheme>***@")
    .replaceAll(/\b(?<kind>Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/giu, "$<kind> ***")
    .replaceAll(KNOWN_TOKENS, "***")
    .replaceAll(SECRET_ASSIGNMENT, "$<key>$<sep>***")
    .replaceAll(/\b[a-f0-9]{32,}\b/giu, "***")
    .replaceAll(/[A-Za-z0-9+_-]{40,}={0,2}/gu, (s) =>
      /\d/u.test(s) && /[A-Za-z]/u.test(s) ? "***" : s,
    );
  text = text.replaceAll(/\n{3,}/gu, "\n\n").trim();

  const buf = Buffer.from(text, "utf-8");
  if (buf.length <= maxBytes) {
    return text;
  }
  // Cut on a byte boundary, then drop a partial leading character and the partial first line.
  let tail = buf
    .subarray(buf.length - maxBytes)
    .toString("utf-8")
    .replace(/^�+/u, "");
  const newline = tail.indexOf("\n");
  if (newline !== -1 && newline < 200) {
    tail = tail.slice(newline + 1);
  }
  return tail;
};

// ---------------------------------------------------------------------------------------------------------------
// Process control
// ---------------------------------------------------------------------------------------------------------------

/** The part of a ChildProcess the runner uses (lets tests pass fakes). */
export interface SpawnedProcess {
  readonly pid?: number | undefined;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  on: {
    (
      event: "close",
      listener: (code: number | null, signal: NodeJS.Signals | null) => void,
    ): unknown;
    (event: "error", listener: (err: Error) => void): unknown;
  };
  kill: (signal?: NodeJS.Signals | number) => boolean;
}

export interface SpawnOptions {
  cwd: string;
  env: Record<string, string>;
  /** POSIX: start a new process group so a timeout can kill everything the tool started. */
  detached: boolean;
}

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => SpawnedProcess;

export const defaultSpawn: SpawnFn = (command, args, options) =>
  nodeSpawn(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    detached: options.detached,
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
  });

/** SIGKILL the child's process group (POSIX), falling back to the child itself. Never throws. */
const killProcessTree = (child: SpawnedProcess): void => {
  if (child.pid !== undefined && child.pid > 0 && process.platform !== "win32") {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {
      // ESRCH: the group is already gone; fall through to the child itself.
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // already exited
  }
};

type StepOutcome =
  | { kind: "exit"; code: number | null; signal: NodeJS.Signals | null }
  | { kind: "timeout" }
  | {
      kind: "aborted";
    }
  | { kind: "spawn-error"; message: string };

interface StepRun {
  step: CommandStep;
  cwd: string;
  env: Record<string, string>;
  output: TailBuffer;
  deadline: number;
  spawn: SpawnFn;
  killTree: (child: SpawnedProcess) => void;
  signal?: AbortSignal | undefined;
}

const runStep = async (run: StepRun): Promise<StepOutcome> => {
  if (run.signal?.aborted === true) {
    return { kind: "aborted" };
  }
  const remaining = run.deadline - Date.now();
  if (remaining <= 0) {
    return { kind: "timeout" };
  }

  let child: SpawnedProcess;
  try {
    child = run.spawn(run.step.command, run.step.args, {
      cwd: run.cwd,
      env: run.env,
      detached: process.platform !== "win32",
    });
  } catch (error) {
    return { kind: "spawn-error", message: Error.isError(error) ? error.message : String(error) };
  }

  const { promise, resolve } = Promise.withResolvers<StepOutcome>();
  let reason: "timeout" | "aborted" | null = null;
  let settled = false;
  let reapTimer: ReturnType<typeof setTimeout> | undefined;
  const finish = (outcome: StepOutcome) => {
    if (settled) {
      return;
    }
    settled = true;
    clearTimeout(timer);
    clearTimeout(reapTimer);
    run.signal?.removeEventListener("abort", onAbort);
    // Reap anything the tool left behind in its process group.
    run.killTree(child);
    resolve(outcome);
  };
  const stop = (why: "timeout" | "aborted") => {
    if (reason !== null) {
      return;
    }
    reason = why;
    run.killTree(child);
    // If the child never reports `close` (stuck pipes held by a grandchild), give up after a grace period.
    reapTimer = setTimeout(() => {
      finish({ kind: why });
    }, 5000);
    reapTimer.unref();
  };
  const onAbort = () => {
    stop("aborted");
  };
  const timer = setTimeout(() => {
    stop("timeout");
  }, remaining);
  run.signal?.addEventListener("abort", onAbort, { once: true });

  child.stdout?.on("data", (chunk: Buffer) => {
    run.output.push(chunk);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    run.output.push(chunk);
  });
  child.on("error", (err) => {
    finish(reason === null ? { kind: "spawn-error", message: err.message } : { kind: reason });
  });
  child.on("close", (code, signal) => {
    finish(reason === null ? { kind: "exit", code, signal } : { kind: reason });
  });
  return await promise;
};

// ---------------------------------------------------------------------------------------------------------------
// The job
// ---------------------------------------------------------------------------------------------------------------

export interface RunLockOptions {
  /** Parent of the per-job temp dirs (a tmpfs in the container). */
  tmpRoot: string;
  timeoutMs?: number;
  /** Egress proxy URL; `null` disables it (local development / tests). */
  proxy: string | null;
  tools: ToolVersions;
  /** `PATH` for the child; defaults to the server's PATH. */
  pathEnv?: string;
  spawn?: SpawnFn;
  killTree?: (child: SpawnedProcess) => void;
  /** Aborts the running command (server shutdown or client disconnect). */
  signal?: AbortSignal;
  /** Test hook: called after the files are written, before the first command. */
  onPrepared?: (info: { jobDir: string; treeRoot: string; cwd: string }) => void | Promise<void>;
}

const isInside = (root: string, target: string): boolean => {
  const rel = path.relative(root, target);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
};

const resolveInside = (root: string, relPath: string): string => {
  const target = path.resolve(root, ...relPath.split("/"));
  if (!isInside(root, target)) {
    throw new LockJobError("BAD_REQUEST", "path escapes the job directory");
  }
  return target;
};

const failure = (code: LockErrorCode, stderrTail = ""): ParsedLockResponse => ({
  ok: false,
  code,
  stderrTail,
});

const joinPath = (dir: string, name: string): string => (dir === "" ? name : `${dir}/${name}`);

/** Write the prepared files under `treeRoot`, refusing anything that would land outside it. */
const writeTree = async (treeRoot: string, files: readonly DecodedFile[]): Promise<void> => {
  const realRoot = await fs.realpath(treeRoot);
  for (const file of files) {
    const target = resolveInside(treeRoot, file.path);
    try {
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      const realParent = await fs.realpath(path.dirname(target));
      if (realParent !== realRoot && !isInside(realRoot, realParent)) {
        throw new LockJobError("BAD_REQUEST", "path escapes the job directory");
      }
      // `wx`: O_CREAT | O_EXCL never follows or replaces an existing entry (symlink, directory, duplicate).
      await fs.writeFile(target, file.content, { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (error instanceof LockJobError) {
        throw error;
      }
      const code =
        typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
      if (code === "EEXIST" || code === "ENOTDIR" || code === "EISDIR") {
        throw new LockJobError("BAD_REQUEST", "conflicting file paths in the upload");
      }
      throw error;
    }
  }
};

/** Read the expected lockfile: a regular file (no symlink) inside the tree, at most MAX_LOCKFILE_BYTES. */
const readLockfile = async (
  treeRoot: string,
  relPath: string,
): Promise<Buffer | "missing" | "too-large"> => {
  const target = resolveInside(treeRoot, relPath);
  let stat;
  try {
    stat = await fs.lstat(target);
  } catch {
    return "missing";
  }
  if (!stat.isFile()) {
    return "missing";
  }
  const realRoot = await fs.realpath(treeRoot);
  const realParent = await fs.realpath(path.dirname(target));
  if (realParent !== realRoot && !isInside(realRoot, realParent)) {
    return "missing";
  }
  if (stat.size > MAX_LOCKFILE_BYTES) {
    return "too-large";
  }

  const noFollow = (fsConstants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
  // oxlint-disable-next-line eslint/no-bitwise -- POSIX open(2) flags require bitwise OR for O_NOFOLLOW
  const handle = await fs.open(target, fsConstants.O_RDONLY | noFollow);
  try {
    const fstat = await handle.stat();
    if (!fstat.isFile()) {
      return "missing";
    }
    if (fstat.size > MAX_LOCKFILE_BYTES) {
      return "too-large";
    }
    const buf = Buffer.alloc(fstat.size);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await handle.read(buf, offset, buf.length - offset, offset);
      if (bytesRead === 0) {
        break;
      }
      offset += bytesRead;
    }
    return buf.subarray(0, offset);
  } finally {
    await handle.close();
  }
};

const lockfileMatches = (pm: SandboxPackageManager, relPath: string): void => {
  const basename = relPath.split("/").at(-1) ?? relPath;
  if (pm === "BUN" && basename === "bun.lockb") {
    throw new LockJobError(
      "UNSUPPORTED_TOOL_VERSION",
      "binary bun.lockb is not supported; switch to bun.lock",
    );
  }
  if (!LOCKFILE_NAMES[pm].includes(basename)) {
    throw new LockJobError(
      "BAD_REQUEST",
      `expectLockfile must be one of ${LOCKFILE_NAMES[pm].join(", ")}`,
    );
  }
};

const hasWorkspaces = (packageJson: Buffer | undefined): boolean => {
  if (!packageJson) {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(packageJson.toString("utf-8"));
    return typeof parsed === "object" && parsed !== null && "workspaces" in parsed;
  } catch {
    return false;
  }
};

const isWorkspaceProject = (
  pm: SandboxPackageManager,
  workdir: string,
  byPath: ReadonlyMap<string, Buffer>,
  manifest: Buffer,
): boolean => {
  if (pm === "PNPM") {
    return byPath.has(joinPath(workdir, "pnpm-workspace.yaml"));
  }
  if (pm === "BUN") {
    return hasWorkspaces(manifest);
  }
  return false;
};

const restoreManifestFiles = async (
  treeRoot: string,
  manifests: readonly DecodedFile[],
): Promise<void> => {
  for (const file of manifests) {
    // Remove first: never follow a symlink the tool may have left in place of the manifest.
    const target = resolveInside(treeRoot, file.path);
    await fs.rm(target, { force: true });
    await fs.writeFile(target, file.content, { flag: "wx", mode: 0o600 });
  }
};

const executeSteps = async (params: {
  steps: readonly CommandStep[];
  treeRoot: string;
  cwd: string;
  env: Record<string, string>;
  manifests: readonly DecodedFile[];
  output: TailBuffer;
  deadline: number;
  spawn: SpawnFn;
  killTree: (child: SpawnedProcess) => void;
  signal?: AbortSignal | undefined;
  jobDir: string;
}): Promise<ParsedLockResponse | null> => {
  for (const step of params.steps) {
    if (step.restoreManifests === true) {
      await restoreManifestFiles(params.treeRoot, params.manifests);
    }
    const outcome = await runStep({
      step,
      cwd: params.cwd,
      env: params.env,
      output: params.output,
      deadline: params.deadline,
      spawn: params.spawn,
      killTree: params.killTree,
      signal: params.signal,
    });
    const tail = () => sanitizeOutput(params.output.toString(), params.jobDir);
    if (outcome.kind === "timeout") {
      return failure("TIMEOUT", tail());
    }
    if (outcome.kind === "aborted") {
      return failure("BUSY", "sandbox is shutting down");
    }
    if (outcome.kind === "spawn-error") {
      return failure(
        "UNSUPPORTED_TOOL_VERSION",
        sanitizeOutput(`${step.command} could not be started`),
      );
    }
    if (outcome.code !== 0) {
      return failure("COMMAND_FAILED", tail());
    }
  }
  return null;
};

const readAndVerifyLockfile = async (params: {
  pm: SandboxPackageManager;
  treeRoot: string;
  expectLockfile: string;
  inputLockfile: Buffer | undefined;
  output: TailBuffer;
  jobDir: string;
}): Promise<ParsedLockResponse> => {
  const lockfile = await readLockfile(params.treeRoot, params.expectLockfile);
  if (lockfile === "missing") {
    return failure("LOCKFILE_MISSING", sanitizeOutput(params.output.toString(), params.jobDir));
  }
  if (lockfile === "too-large") {
    return failure("TOO_LARGE", "generated lockfile exceeds the size cap");
  }

  const outputFormat = lockfileFormat(params.pm, lockfile.toString("utf-8"));
  const inputFormat = params.inputLockfile
    ? lockfileFormat(params.pm, params.inputLockfile.toString("utf-8"))
    : null;
  if (outputFormat === null || (inputFormat !== null && outputFormat !== inputFormat)) {
    return failure(
      "UNSUPPORTED_TOOL_VERSION",
      `lockfile format changed (${inputFormat ?? "none"} → ${outputFormat ?? "unknown"})`,
    );
  }

  return {
    ok: true,
    lockfile: { path: params.expectLockfile, contentBase64: lockfile.toString("base64") },
  };
};

const prepareJobWorkspace = async (params: {
  jobDir: string;
  workdir: string;
  files: readonly DecodedFile[];
  pm: SandboxPackageManager;
  inputLockfile: Buffer | undefined;
  proxy: string | null;
  pathEnv: string | undefined;
}): Promise<{ treeRoot: string; cwd: string; env: Record<string, string> }> => {
  const treeRoot = path.join(params.jobDir, "repo");
  for (const dir of [
    treeRoot,
    path.join(params.jobDir, "home"),
    path.join(params.jobDir, "tmp"),
    path.join(params.jobDir, "cache"),
  ]) {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  }
  await writeTree(treeRoot, params.files);
  const cwd = params.workdir === "" ? treeRoot : resolveInside(treeRoot, params.workdir);

  const pnpmPmOnFail =
    params.pm === "PNPM" &&
    params.inputLockfile !== undefined &&
    hasPnpmPackageManagerDependencies(params.inputLockfile.toString("utf-8"))
      ? "warn"
      : "ignore";
  const env = buildSandboxEnv(params.jobDir, {
    proxy: params.proxy,
    ...(params.pathEnv === undefined ? {} : { path: params.pathEnv }),
    pnpmPmOnFail,
  });
  return { treeRoot, cwd, env };
};

const ALLOWED_PINNED_MANIFESTS: Record<SandboxPackageManager, readonly string[]> = {
  NPM: ["package.json"],
  PNPM: ["package.json", "pnpm-workspace.yaml"],
  BUN: ["package.json"],
  POETRY: ["pyproject.toml"],
  UV: [],
};

const preparePinnedFiles = (
  pm: SandboxPackageManager,
  pinnedFiles: readonly { path: string; contentBase64: string }[],
  uploadedByPath: ReadonlyMap<string, Buffer>,
): Map<string, Buffer> => {
  if (pinnedFiles.length === 0) {
    return new Map();
  }
  const allowed = ALLOWED_PINNED_MANIFESTS[pm];
  if (allowed.length === 0) {
    throw new LockJobError("BAD_REQUEST", `pinnedFiles is not supported for ${pm}`);
  }
  const prepared = prepareFiles(pinnedFiles);
  if (prepared.registries.length > 0) {
    throw new LockJobError(
      "UNSUPPORTED_REGISTRY",
      `custom package registry configured: ${prepared.registries.join("; ")}`,
    );
  }
  if (prepared.stripped.length > 0) {
    throw new LockJobError(
      "BAD_REQUEST",
      "pinnedFiles must not contain risky config or stripped paths",
    );
  }
  const out = new Map<string, Buffer>();
  for (const file of prepared.files) {
    if (!uploadedByPath.has(file.path)) {
      throw new LockJobError("BAD_REQUEST", `pinnedFiles entry ${file.path} is missing from files`);
    }
    const basename = file.path.split("/").at(-1) ?? file.path;
    if (!allowed.includes(basename)) {
      throw new LockJobError(
        "BAD_REQUEST",
        `${file.path} is not a supported pinned manifest for ${pm}`,
      );
    }
    out.set(file.path, file.content);
  }
  return out;
};

/**
 * Run one lockfile job. Never throws for job-level problems: every outcome is a {@link ParsedLockResponse}.
 * Unexpected errors (fs failures) are returned as `INTERNAL` without details.
 */
export const runLock = async (
  request: ParsedLockRequest,
  options: RunLockOptions,
): Promise<ParsedLockResponse> => {
  const spawn = options.spawn ?? defaultSpawn;
  const killTree = options.killTree ?? killProcessTree;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pm = request.packageManager;
  let jobDir: string | null = null;

  try {
    lockfileMatches(pm, request.expectLockfile);
    const prepared = prepareFiles(request.files);
    if (prepared.registries.length > 0) {
      return failure(
        "UNSUPPORTED_REGISTRY",
        sanitizeOutput(`custom package registry configured: ${prepared.registries.join("; ")}`),
      );
    }

    const byPath = new Map(prepared.files.map((f) => [f.path, f.content]));
    const pinnedByPath = preparePinnedFiles(pm, request.pinnedFiles, byPath);
    const python = pm === "UV" || pm === "POETRY";
    const manifestPath = joinPath(request.workdir, python ? "pyproject.toml" : "package.json");
    const manifest = byPath.get(manifestPath);
    if (!manifest) {
      throw new LockJobError("BAD_REQUEST", `${manifestPath} is missing from the upload`);
    }
    const inputLockfile = byPath.get(request.expectLockfile);

    checkToolVersions(
      {
        packageManager: pm,
        ...(python ? {} : { packageJson: manifest.toString("utf-8") }),
        ...(inputLockfile === undefined ? {} : { lockfile: inputLockfile.toString("utf-8") }),
      },
      options.tools,
    );

    const workspace = isWorkspaceProject(pm, request.workdir, byPath, manifest);
    const steps = buildCommands(
      {
        packageManager: pm,
        upgrade: request.upgrade,
        lockfileOnly: request.lockfileOnly,
        pinned: pinnedByPath.size > 0,
      },
      { workspace },
    );

    // ---- temp dir
    await fs.mkdir(options.tmpRoot, { recursive: true });
    jobDir = await fs.mkdtemp(path.join(options.tmpRoot, "lock-"));
    const initialFiles =
      pinnedByPath.size === 0
        ? prepared.files
        : prepared.files.map((f) => {
            const pinned = pinnedByPath.get(f.path);
            return pinned === undefined ? f : { path: f.path, content: pinned };
          });
    const { treeRoot, cwd, env } = await prepareJobWorkspace({
      jobDir,
      workdir: request.workdir,
      files: initialFiles,
      pm,
      inputLockfile,
      proxy: options.proxy,
      pathEnv: options.pathEnv ?? process.env.PATH,
    });
    await options.onPrepared?.({ jobDir, treeRoot, cwd });

    // ---- run
    const output = new TailBuffer();
    const deadline = Date.now() + timeoutMs;
    const manifests = prepared.files.filter(
      (f) =>
        pinnedByPath.has(f.path) || f.path === "package.json" || f.path.endsWith("/package.json"),
    );
    const stepFailure = await executeSteps({
      steps,
      treeRoot,
      cwd,
      env,
      manifests,
      output,
      deadline,
      spawn,
      killTree,
      signal: options.signal,
      jobDir,
    });
    if (stepFailure !== null) {
      return stepFailure;
    }

    // ---- result
    return await readAndVerifyLockfile({
      pm,
      treeRoot,
      expectLockfile: request.expectLockfile,
      inputLockfile,
      output,
      jobDir,
    });
  } catch (error) {
    if (error instanceof LockJobError) {
      return failure(error.code, sanitizeOutput(error.message));
    }
    log.error({ packageManager: request.packageManager, err: error }, "job failed");
    return failure("INTERNAL");
  } finally {
    if (jobDir !== null) {
      await fs
        .rm(jobDir, { recursive: true, force: true, maxRetries: 3 })
        .catch((error: unknown) => {
          log.error({ jobDir, err: error }, `could not remove ${jobDir}`);
        });
    }
  }
};
