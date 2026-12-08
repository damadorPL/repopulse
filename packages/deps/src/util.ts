/** Small helpers shared by the parsers. Pure and browser-safe. */

/** Trims all trailing occurrences of `char` (single character) without regex backtracking. */
export const trimTrailingChar = (value: string, char: string): string => {
  let end = value.length;
  while (end > 0 && value.charAt(end - 1) === char) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
};

/** Trims all leading and trailing occurrences of `char` (single character) without regex backtracking. */
export const trimChar = (value: string, char: string): string => {
  let start = 0;
  let end = value.length;
  while (start < end && value.charAt(start) === char) {
    start += 1;
  }
  while (end > start && value.charAt(end - 1) === char) {
    end -= 1;
  }
  return start === 0 && end === value.length ? value : value.slice(start, end);
};

/** PEP 503 name normalization: lowercase, runs of `-`, `_`, `.` become one `-`. */
export const normalizePypiName = (name: string): string =>
  name
    .trim()
    .toLowerCase()
    .replaceAll(/[-_.]+/gu, "-");

/** UTF-8 byte length without allocating (`Buffer` is not available in every consumer). */
export const utf8ByteLength = (text: string): number => {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.codePointAt(i) ?? 0;
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x8_00) {
      bytes += 2;
    } else if (code >= 0x1_00_00 || (code >= 0xd8_00 && code <= 0xdb_ff)) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
};

/** Directory part of a repo-relative path: `"a/b/c.json"` → `"a/b"`, `"c.json"` → `""`. */
export const dirname = (path: string): string => {
  const index = path.lastIndexOf("/");
  return index === -1 ? "" : path.slice(0, index);
};

/** File name part of a repo-relative path. */
export const basename = (path: string): string => {
  const index = path.lastIndexOf("/");
  return index === -1 ? path : path.slice(index + 1);
};

/** Joins repo-relative path parts, dropping empty ones. */
export const joinPath = (...parts: string[]): string =>
  parts.filter((part) => part !== "").join("/");

/**
 * Resolves `relative` against directory `dir` (both repo-relative, POSIX). Returns `null` when the result escapes
 * the repository root or is absolute.
 */
export const resolveRelativePath = (dir: string, relative: string): string | null => {
  if (
    relative.startsWith("/") ||
    /^[A-Za-z]:/u.test(relative) ||
    relative.includes("\\") ||
    relative.includes("\0")
  ) {
    return null;
  }
  const segments = dir === "" ? [] : dir.split("/");
  for (const segment of relative.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      if (segments.length === 0) {
        return null;
      }
      segments.pop();
    } else {
      segments.push(segment);
    }
  }
  return segments.length === 0 ? null : segments.join("/");
};

/** Path of `path` relative to directory `from` (which must contain it). `""` when equal. */
export const relativeTo = (path: string, from: string): string => {
  if (from === "") {
    return path;
  }
  if (path === from) {
    return "";
  }
  return path.slice(from.length + 1);
};

const simpleGlobToRegExp = (pattern: string): RegExp => {
  let source = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern.charAt(i);
    if (char === "*") {
      if (pattern.charAt(i + 1) === "*") {
        if (pattern.charAt(i + 2) === "/") {
          source += "(?:[^/]+/)*";
          i += 2;
        } else {
          source += ".*";
          i += 1;
        }
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replaceAll(/[.+^${}()|[\]\\]/gu, "\\$&");
    }
  }
  return new RegExp(`^${source}$`, "u");
};

const compileGlobSegments = (
  pattern: string,
): { patSegs: { test: (input: string) => boolean }[]; isGlobstar: boolean[] } => {
  const rawSegs = pattern.split("/");
  const patSegs: { test: (input: string) => boolean }[] = [];
  const isGlobstar: boolean[] = [];
  for (const [i, seg] of rawSegs.entries()) {
    if (seg === "**") {
      if (isGlobstar.at(-1) === true) {
        continue;
      }
      // Trailing `/**` in `packages/**` requires at least one child segment under `packages`.
      if (i === rawSegs.length - 1 && rawSegs.length > 1) {
        patSegs.push(/^[^/]+$/u);
        isGlobstar.push(false);
      }
      patSegs.push(/^.*$/u);
      isGlobstar.push(true);
    } else {
      patSegs.push(segmentToRegExp(seg));
      isGlobstar.push(false);
    }
  }
  return { patSegs, isGlobstar };
};

/**
 * Minimal workspace glob → RegExp (npm / pnpm / Bun / uv `workspaces` entries): `*` = one segment, `**` = any
 * depth, `?` = one character. A trailing `/` is ignored. Uses segment-based dynamic programming and linear
 * intra-segment wildcard matching so untrusted globs cannot trigger superlinear regex backtracking.
 */
export const workspaceGlobToRegExp = (glob: string): RegExp => {
  let pattern = trimTrailingChar(glob.trim().replace(/^\.\//u, ""), "/");
  if (pattern === "" || pattern === ".") {
    return /^$/u;
  }
  if (pattern.length > 512) {
    return /^(?!)$/u;
  }
  pattern = pattern.replaceAll(/\/+/gu, "/");
  // Fast real RegExp for simple patterns (at most one `**` or a couple of `*`s).
  if ((pattern.match(/\*\*/gu)?.length ?? 0) <= 1 && (pattern.match(/\*/gu)?.length ?? 0) <= 3) {
    return simpleGlobToRegExp(pattern);
  }
  const { patSegs, isGlobstar } = compileGlobSegments(pattern);
  const fake = /^$/u;
  fake.test = (dir: string): boolean => {
    if (dir === "") {
      return false;
    }
    return matchGlobSegments(dir.split("/"), patSegs, isGlobstar);
  };
  return fake;
};

const matchGlobSegments = (
  dirSegs: readonly string[],
  patSegs: readonly { test: (input: string) => boolean }[],
  isGlobstar: readonly boolean[],
): boolean => {
  const n = dirSegs.length;
  const m = patSegs.length;
  let dp = new Uint8Array(n + 1);
  dp[0] = 1;
  for (let j = 0; j < m; j += 1) {
    const next = new Uint8Array(n + 1);
    if (isGlobstar[j] === true) {
      let seen = 0;
      for (let i = 0; i <= n; i += 1) {
        if (dp[i] === 1) {
          seen = 1;
        }
        next[i] = seen;
      }
    } else {
      const re = patSegs[j];
      if (re) {
        for (let i = 0; i < n; i += 1) {
          const seg = dirSegs[i];
          if (seg !== undefined && dp[i] === 1 && re.test(seg)) {
            next[i + 1] = 1;
          }
        }
      }
    }
    dp = next;
  }
  return dp[n] === 1;
};

const segmentToRegExp = (seg: string): { test: (input: string) => boolean } => {
  // Collapse consecutive `*` inside a single path segment and use linear segment matching when multiple `*` exist.
  const collapsed = seg.replaceAll(/\*+/gu, "*");
  const parts = collapsed.split("*");
  if (parts.length === 1) {
    const src = (parts[0] ?? "").replaceAll(/[.+^${}()|[\]\\]/gu, "\\$&").replaceAll("?", "[^/]");
    return new RegExp(`^${src}$`, "u");
  }
  // Linear scan across `*`-separated subparts within a single segment (no backtracking).
  const partRegexes = parts.map(
    (p) => new RegExp(p.replaceAll(/[.+^${}()|[\]\\]/gu, "\\$&").replaceAll("?", "[^/]"), "yu"),
  );
  return {
    test(input: string): boolean {
      // First part must match at start (pos = 0).
      const [first] = partRegexes;
      if (!first) {
        return false;
      }
      first.lastIndex = 0;
      if (!first.test(input)) {
        return false;
      }
      let pos = first.lastIndex;

      // Last part must match at the end; check intermediate parts greedily from left to right.
      for (let k = 1; k < partRegexes.length - 1; k += 1) {
        const sub = partRegexes[k];
        if (!sub) {
          return false;
        }
        let found = false;
        while (pos <= input.length) {
          sub.lastIndex = pos;
          if (sub.test(input)) {
            pos = sub.lastIndex;
            found = true;
            break;
          }
          pos += 1;
        }
        if (!found) {
          return false;
        }
      }

      const lastPart = parts.at(-1) ?? "";
      if (lastPart === "") {
        return true;
      }
      const last = partRegexes.at(-1);
      if (!last) {
        return false;
      }
      // Count character length of lastPart (each `?` or literal is 1 char).
      const endStart = input.length - lastPart.length;
      if (endStart < pos) {
        return false;
      }
      last.lastIndex = endStart;
      return last.test(input) && last.lastIndex === input.length;
    },
  };
};

const matchesSingleWorkspaceGlob = (dir: string, glob: string): boolean => {
  let pattern = trimTrailingChar(glob.trim().replace(/^\.\//u, ""), "/");
  if (pattern === "" || pattern === ".") {
    return dir === "";
  }
  if (pattern.length > 512) {
    return false;
  }
  pattern = pattern.replaceAll(/\/+/gu, "/");
  if (!pattern.includes("**") && (pattern.match(/\*/gu)?.length ?? 0) <= 2) {
    return workspaceGlobToRegExp(pattern).test(dir);
  }
  const dirSegs = dir === "" ? [] : dir.split("/");
  const { patSegs, isGlobstar } = compileGlobSegments(pattern);
  return matchGlobSegments(dirSegs, patSegs, isGlobstar);
};

/** `true` when directory `dir` matches the workspace globs (with `!` negations, evaluated in order). */
export const matchesWorkspaceGlobs = (dir: string, globs: readonly string[]): boolean => {
  let matched = false;
  for (const glob of globs) {
    if (glob.startsWith("!")) {
      if (matched && matchesSingleWorkspaceGlob(dir, glob.slice(1))) {
        matched = false;
      }
    } else if (!matched && matchesSingleWorkspaceGlob(dir, glob)) {
      matched = true;
    }
  }
  return matched;
};

/** Structural deep equality for JSON / TOML values (TOML dates compare by string form). */
export const deepEqual = (a: unknown, b: unknown): boolean => {
  if (a === b) {
    return true;
  }
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") {
    return Number.isNaN(a) && Number.isNaN(b);
  }
  if (Array.isArray(a) !== Array.isArray(b)) {
    return false;
  }
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.toString() === b.toString();
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => deepEqual(item, b[index]));
  }
  if (!isRecord(a) || !isRecord(b)) {
    return false;
  }
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) {
    return false;
  }
  return aKeys.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]));
};

/** `true` for a plain object (not an array, not null). */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
