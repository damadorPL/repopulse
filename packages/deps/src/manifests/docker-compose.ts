/** Docker Compose parser: extracts `services.<name>.image` entries with editable spans. */
import { isMap, isScalar, parseDocument } from "yaml";

import type { ParsedDependency, TextSpan } from "../types.js";
import { isValidDockerTag } from "../versions/docker.js";

export interface ParsedDockerCompose {
  format: "docker-compose";
  file: string;
  dependencies: ParsedDependency[];
  warnings: string[];
}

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

const scalarSpan = (
  text: string,
  range: [number, number, number] | null | undefined,
  value: string,
): TextSpan | null => {
  if (!range) {
    return null;
  }
  const [start, valueEnd] = range;
  const raw = text.slice(start, valueEnd);
  const idx = raw.indexOf(value);
  if (idx === -1) {
    return null;
  }
  return { start: start + idx, end: start + idx + value.length };
};

/** Parses a `docker-compose*.yml` / `compose*.yml` file for service `image:` references. */
export const parseDockerCompose = (
  text: string,
  file = "docker-compose.yml",
): ParsedDockerCompose => {
  const doc = parseDocument(text, { keepSourceTokens: true });
  const dependencies: ParsedDependency[] = [];
  const warnings: string[] = doc.errors.map((err) => `${file}: ${err.message}`);

  if (!isMap(doc.contents)) {
    return { format: "docker-compose", file, dependencies, warnings };
  }

  const servicesNode = doc.contents.get("services", true);
  if (!isMap(servicesNode)) {
    return { format: "docker-compose", file, dependencies, warnings };
  }

  for (const pair of servicesNode.items) {
    if (!isScalar(pair.key) || !isMap(pair.value)) {
      continue;
    }
    const serviceName = String(pair.key.value);
    const imageNode = pair.value.get("image", true);
    if (!isScalar(imageNode) || typeof imageNode.value !== "string") {
      continue;
    }

    const rawImage = imageNode.value.trim();
    if (!rawImage) {
      continue;
    }

    if (rawImage.includes("$")) {
      dependencies.push({
        name: rawImage.toLowerCase(),
        rawName: rawImage,
        kind: "PROD",
        group: serviceName,
        declared: "",
        rangeSyntax: "docker",
        span: null,
        supported: false,
        unsupportedReason: "Interpolated variable in Docker image",
        file,
      });
      continue;
    }

    const { image, tag, tagOffset, hasDigest } = splitImageTag(rawImage);
    const fullSpan = scalarSpan(text, imageNode.range, rawImage);
    let supported = true;
    let unsupportedReason: string | undefined;
    let span: TextSpan | null = null;

    if (hasDigest) {
      supported = false;
      unsupportedReason = "Digest-pinned Docker image";
    } else if (tag === null || tag === "") {
      supported = false;
      unsupportedReason = "Untagged Docker image";
    } else if (!isValidDockerTag(tag)) {
      supported = false;
      unsupportedReason = `Non-version Docker tag "${tag}"`;
    } else if (fullSpan && tagOffset !== -1) {
      span = {
        start: fullSpan.start + tagOffset,
        end: fullSpan.start + tagOffset + tag.length,
      };
    }

    dependencies.push({
      name: image.toLowerCase(),
      rawName: image,
      kind: "PROD",
      group: serviceName,
      declared: tag ?? "",
      rangeSyntax: "docker",
      span: supported ? span : null,
      supported,
      ...(unsupportedReason ? { unsupportedReason } : {}),
      file,
    });
  }

  return { format: "docker-compose", file, dependencies, warnings };
};
