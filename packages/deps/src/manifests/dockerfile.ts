/** Dockerfile parser: extracts `FROM <image>:<tag>` and `RUN npm install -g <pkg>@<version>` dependencies. */
import type { ParsedDependency, TextSpan } from "../types.js";
import { isValidDockerTag } from "../versions/docker.js";
import { isValidRange } from "../versions/index.js";

export interface ParsedDockerfile {
  format: "dockerfile";
  file: string;
  dependencies: ParsedDependency[];
  warnings: string[];
}

interface ArgDef {
  value: string;
  span: TextSpan;
}

const ARG_LINE_RE =
  /^\s*ARG\s+(?<name>[A-Za-z_][A-Za-z0-9_]*)(?:=(?<value>"[^"]*"|'[^']*'|[^\s#]+))?/iu;
const FROM_LINE_RE =
  /^\s*FROM\s+(?:--platform=(?<platform>\S+)\s+)?(?<image>\S+)(?:\s+AS\s+(?<stage>[A-Za-z0-9_.-]+))?/iu;
const ARG_VAR_RE =
  /^\$(?:\{(?<braced>[A-Za-z_][A-Za-z0-9_]*)\}|(?<plain>[A-Za-z_][A-Za-z0-9_]*))$/u;
const RUN_LINE_RE = /^\s*RUN\b/iu;
const NPM_PKG_NAME_RE = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/iu;
const NPM_VALUE_FLAGS = new Set([
  "-C",
  "--cache",
  "--fetch-retries",
  "--location",
  "--loglevel",
  "--prefix",
  "--registry",
  "--tag",
  "--userconfig",
]);

interface ShellToken {
  value: string;
  /** Offset of `value` inside `blockText` (inside quotes if quoted). */
  start: number;
}

/** Splits a `RUN` body into `&&`/`||`/`;`/`|`/`&` segments while preserving offsets in `blockText`. */
const splitShellSegments = (
  blockText: string,
  bodyStart: number,
): { start: number; end: number }[] => {
  const segments: { start: number; end: number }[] = [];
  let quote: "'" | '"' | null = null;
  let segStart = bodyStart;
  for (let i = bodyStart; i < blockText.length; i += 1) {
    const ch = blockText[i];
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < blockText.length) {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "&" || ch === "|" || ch === ";") {
      segments.push({ start: segStart, end: i });
      if ((ch === "&" || ch === "|") && blockText[i + 1] === ch) {
        i += 1;
      }
      segStart = i + 1;
    }
  }
  segments.push({ start: segStart, end: blockText.length });
  return segments;
};

/** Tokenizes one shell segment into words with exact offsets in `blockText`. */
const tokenizeSegment = (blockText: string, start: number, end: number): ShellToken[] => {
  const tokens: ShellToken[] = [];
  let i = start;
  while (i < end) {
    while (i < end && /\s/u.test(blockText[i] ?? "")) {
      i += 1;
    }
    if (i >= end) {
      break;
    }
    const ch = blockText[i];
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const valStart = i + 1;
      i += 1;
      while (i < end && blockText[i] !== quote) {
        if (quote === '"' && blockText[i] === "\\" && i + 1 < end) {
          i += 1;
        }
        i += 1;
      }
      tokens.push({ value: blockText.slice(valStart, i), start: valStart });
      if (i < end && blockText[i] === quote) {
        i += 1;
      }
    } else {
      const valStart = i;
      while (i < end && !/\s/u.test(blockText[i] ?? "")) {
        i += 1;
      }
      tokens.push({ value: blockText.slice(valStart, i), start: valStart });
    }
  }
  return tokens;
};

/** Parses `RUN npm install -g <pkg>@<version>` commands in a logical `RUN` block. */
const parseRunNpmGlobals = (params: {
  blockText: string;
  blockStart: number;
  file: string;
  stageArgs: ReadonlyMap<string, ArgDef>;
  globalArgs: ReadonlyMap<string, ArgDef>;
  seenSpans: Set<string>;
  dependencies: ParsedDependency[];
}): void => {
  const { blockText, blockStart, file, stageArgs, globalArgs, seenSpans, dependencies } = params;
  // Preserve 1-to-1 character offsets with `text` by replacing line continuations and comment lines with spaces.
  const normalized = blockText
    .replaceAll(/\\\r?\n/gu, (match) => " ".repeat(match.length))
    .replaceAll(/^[ \t]*#[^\r\n]*/gmu, (match) => " ".repeat(match.length));
  const runPrefix = /^\s*RUN\b\s*/iu.exec(normalized);
  if (!runPrefix) {
    return;
  }

  for (const seg of splitShellSegments(normalized, runPrefix[0].length)) {
    const tokens = tokenizeSegment(normalized, seg.start, seg.end);
    let idx = 0;
    while (
      idx < tokens.length &&
      (tokens[idx]?.value === "env" || /^[A-Za-z_][A-Za-z0-9_]*=.*/u.test(tokens[idx]?.value ?? ""))
    ) {
      idx += 1;
    }
    const cmd = tokens[idx]?.value ?? "";
    if (cmd !== "npm" && !cmd.endsWith("/npm")) {
      continue;
    }
    const sub = tokens[idx + 1]?.value ?? "";
    if (sub !== "install" && sub !== "i" && sub !== "add") {
      continue;
    }
    const args = tokens.slice(idx + 2);
    const isGlobal = args.some(
      (t) => t.value === "-g" || t.value === "--global" || t.value === "--location=global",
    );
    if (!isGlobal) {
      continue;
    }

    for (let a = 0; a < args.length; a += 1) {
      const token = args[a];
      if (!token) {
        continue;
      }
      if (token.value.startsWith("-")) {
        if (!token.value.includes("=") && NPM_VALUE_FLAGS.has(token.value)) {
          a += 1;
        }
        continue;
      }
      const atIdx = token.value.lastIndexOf("@");
      if (atIdx <= 0) {
        continue;
      }
      const rawName = token.value.slice(0, atIdx);
      const rawSpec = token.value.slice(atIdx + 1);
      if (!NPM_PKG_NAME_RE.test(rawName) || rawSpec.length === 0) {
        continue;
      }

      let declared = rawSpec;
      let span: TextSpan | null = {
        start: blockStart + token.start + atIdx + 1,
        end: blockStart + token.start + atIdx + 1 + rawSpec.length,
      };
      let supported = true;
      let unsupportedReason: string | undefined;

      if (rawSpec.includes("$")) {
        const varMatch = ARG_VAR_RE.exec(rawSpec);
        const varName = varMatch?.groups?.braced ?? varMatch?.groups?.plain ?? "";
        const argDef = varName ? (stageArgs.get(varName) ?? globalArgs.get(varName)) : undefined;
        if (argDef) {
          declared = argDef.value;
          span = argDef.span;
        } else {
          supported = false;
          unsupportedReason = `Unresolved variable in npm spec "${rawSpec}"`;
          span = null;
        }
      }

      if (supported && !isValidRange("npm", declared)) {
        supported = false;
        unsupportedReason = `Non-version npm spec "${declared}"`;
        span = null;
      }

      const name = rawName.toLowerCase();
      const dedupeKey = `npm\0${name}\0${span?.start ?? -1}`;
      if (seenSpans.has(dedupeKey)) {
        continue;
      }
      seenSpans.add(dedupeKey);

      dependencies.push({
        ecosystem: "NPM",
        name,
        rawName,
        kind: "PROD",
        group: "npm-global",
        declared,
        rangeSyntax: "npm",
        span,
        supported,
        ...(unsupportedReason ? { unsupportedReason } : {}),
        file,
      });
    }
  }
};

const unquote = (raw: string): { value: string; quoteOffset: number } => {
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    return { value: raw.slice(1, -1), quoteOffset: 1 };
  }
  return { value: raw, quoteOffset: 0 };
};

/** Splits `ghcr.io/astral-sh/uv:0.13.17` into `{ image, tag, tagOffset }` (respecting registry ports). */
const splitImageTag = (
  imageRef: string,
): { image: string; tag: string | null; tagOffset: number; hasDigest: boolean } => {
  const atIdx = imageRef.indexOf("@");
  const hasDigest = atIdx !== -1;
  const withoutDigest = hasDigest ? imageRef.slice(0, atIdx) : imageRef;
  const lastSlash = withoutDigest.lastIndexOf("/");
  const lastColon = withoutDigest.lastIndexOf(":");
  if (lastColon > lastSlash) {
    return {
      image: withoutDigest.slice(0, lastColon),
      tag: withoutDigest.slice(lastColon + 1),
      tagOffset: lastColon + 1,
      hasDigest,
    };
  }
  return { image: withoutDigest, tag: null, tagOffset: -1, hasDigest };
};

/** Parses a Dockerfile and returns `FROM` image and `RUN npm install -g` dependencies with editable spans. */
export const parseDockerfile = (text: string, file = "Dockerfile"): ParsedDockerfile => {
  const dependencies: ParsedDependency[] = [];
  const warnings: string[] = [];
  const globalArgs = new Map<string, ArgDef>();
  let stageArgs = new Map<string, ArgDef>();
  let seenFrom = false;
  const stages = new Set<string>();
  const seenSpans = new Set<string>();

  let offset = 0;
  const lines = text.split(/\r?\n/u);
  const advanceSearchPos = (lineEnd: number): number => {
    if (text[lineEnd] === "\r" && text[lineEnd + 1] === "\n") {
      return lineEnd + 2;
    }
    if (text[lineEnd] === "\n" || text[lineEnd] === "\r") {
      return lineEnd + 1;
    }
    return lineEnd;
  };
  // Track exact line start offsets including CRLF/LF.
  let searchPos = 0;
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx] ?? "";
    const lineStart = searchPos;
    const lineEnd = lineStart + line.length;
    searchPos = advanceSearchPos(lineEnd);
    offset = lineStart;

    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    if (RUN_LINE_RE.test(line)) {
      let blockEnd = lineEnd;
      let curLine = line;
      while (curLine.trimEnd().endsWith("\\") && lineIdx + 1 < lines.length) {
        lineIdx += 1;
        curLine = lines[lineIdx] ?? "";
        const nextEnd = searchPos + curLine.length;
        blockEnd = nextEnd;
        searchPos = advanceSearchPos(nextEnd);
      }
      parseRunNpmGlobals({
        blockText: text.slice(lineStart, blockEnd),
        blockStart: lineStart,
        file,
        stageArgs,
        globalArgs,
        seenSpans,
        dependencies,
      });
      continue;
    }

    const argMatch = ARG_LINE_RE.exec(line);
    if (argMatch?.groups?.name) {
      const argName = argMatch.groups.name;
      const rawVal = argMatch.groups.value;
      if (rawVal !== undefined) {
        const { value, quoteOffset } = unquote(rawVal);
        const valIndex = line.indexOf(rawVal, argMatch.index);
        if (valIndex !== -1 && value.length > 0) {
          const def: ArgDef = {
            value,
            span: {
              start: offset + valIndex + quoteOffset,
              end: offset + valIndex + quoteOffset + value.length,
            },
          };
          if (seenFrom) {
            stageArgs.set(argName, def);
          } else {
            globalArgs.set(argName, def);
          }
        }
      }
      continue;
    }

    const fromMatch = FROM_LINE_RE.exec(line);
    if (fromMatch?.groups?.image) {
      seenFrom = true;
      stageArgs = new Map<string, ArgDef>();
      const rawImage = fromMatch.groups.image;
      const stageName = fromMatch.groups.stage;
      if (stageName) {
        stages.add(stageName.toLowerCase());
      }

      const { image, tag, tagOffset, hasDigest } = splitImageTag(rawImage);
      if (
        image.toLowerCase() === "scratch" ||
        (tag === null && !hasDigest && stages.has(image.toLowerCase()))
      ) {
        continue;
      }
      if (image.includes("$")) {
        continue;
      }

      const rawImageIndex = line.indexOf(rawImage, fromMatch.index);
      let declared = tag ?? "";
      let span: TextSpan | null = null;
      let supported = true;
      let unsupportedReason: string | undefined;

      if (hasDigest) {
        supported = false;
        unsupportedReason = "Digest-pinned Docker image";
      } else if (tag === null || tag === "") {
        supported = false;
        unsupportedReason = "Untagged Docker image";
      } else {
        const varMatch = ARG_VAR_RE.exec(tag);
        if (varMatch?.groups) {
          const varName = varMatch.groups.braced ?? varMatch.groups.plain ?? "";
          const argDef = stageArgs.get(varName) ?? globalArgs.get(varName);
          if (!argDef) {
            supported = false;
            unsupportedReason = `Unresolved ARG ${tag}`;
          } else {
            declared = argDef.value;
            span = argDef.span;
          }
        } else if (rawImageIndex !== -1 && tagOffset !== -1) {
          span = {
            start: offset + rawImageIndex + tagOffset,
            end: offset + rawImageIndex + tagOffset + tag.length,
          };
        }
      }

      if (supported && !isValidDockerTag(declared)) {
        supported = false;
        unsupportedReason = `Non-version Docker tag "${declared}"`;
      }

      const dedupeKey = `${image.toLowerCase()}\0${span?.start ?? -1}`;
      if (seenSpans.has(dedupeKey)) {
        continue;
      }
      seenSpans.add(dedupeKey);

      dependencies.push({
        name: image.toLowerCase(),
        rawName: image,
        kind: "PROD",
        group: stageName ?? "",
        declared,
        rangeSyntax: "docker",
        span: supported ? span : null,
        supported,
        ...(unsupportedReason ? { unsupportedReason } : {}),
        file,
      });
    }
  }

  return { format: "dockerfile", file, dependencies, warnings };
};
