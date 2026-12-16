/** Dockerfile parser: extracts `FROM <image>:<tag>` dependencies (including `ARG` tag substitution). */
import type { ParsedDependency, TextSpan } from "../types.js";
import { isValidDockerTag } from "../versions/docker.js";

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

/** Parses a Dockerfile and returns `FROM` image dependencies with editable spans. */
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
  // Track exact line start offsets including CRLF/LF.
  let searchPos = 0;
  for (const line of lines) {
    const lineStart = searchPos;
    const lineEnd = lineStart + line.length;
    if (text[lineEnd] === "\r" && text[lineEnd + 1] === "\n") {
      searchPos = lineEnd + 2;
    } else if (text[lineEnd] === "\n" || text[lineEnd] === "\r") {
      searchPos = lineEnd + 1;
    } else {
      searchPos = lineEnd;
    }
    offset = lineStart;

    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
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
