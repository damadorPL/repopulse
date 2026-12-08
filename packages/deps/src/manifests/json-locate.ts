/**
 * Locates string values in a JSON document: `JSON.parse` gives values, this scanner gives the offsets of every
 * string value (by key path), so rewrites can be span edits. Also tolerates trailing commas (for `bun.lock`).
 */
import type { TextSpan } from "../types.js";

interface LocatedString {
  /** Span of the raw string content (between the quotes). */
  span: TextSpan;
  /** `true` when the raw content has no escape sequences (raw text = decoded value). */
  plain: boolean;
}

export class JsonScanError extends Error {
  readonly offset: number;

  constructor(message: string, offset: number) {
    super(`${message} at offset ${offset}`);
    this.name = "JsonScanError";
    this.offset = offset;
  }
}

/** Key path → string location, path encoded with {@link jsonPathKey}. */
export type JsonLocations = Map<string, LocatedString>;

export const jsonPathKey = (path: readonly (string | number)[]): string => JSON.stringify(path);

/**
 * Scans `text` and records every string value up to `maxDepth` levels deep. With `allowTrailingCommas`, also
 * returns the text with trailing commas blanked (same length, so offsets are kept) for `JSON.parse`.
 */
export const locateJsonStrings = (
  text: string,
  options: { maxDepth?: number; allowTrailingCommas?: boolean; allowComments?: boolean } = {},
): { locations: JsonLocations; cleaned: string } => {
  const maxDepth = options.maxDepth ?? 4;
  const locations: JsonLocations = new Map();
  // Offsets blanked out in `cleaned` (trailing commas, comment characters); same length keeps offsets valid.
  const blanks: [number, number][] = [];
  let i = 0;

  const fail = (message: string): never => {
    throw new JsonScanError(message, i);
  };

  const skipWhitespace = (): void => {
    for (;;) {
      const char = text[i];
      if (char === " " || char === "\t" || char === "\n" || char === "\r" || char === "\uFEFF") {
        i += 1;
      } else if (options.allowComments === true && char === "/" && text[i + 1] === "/") {
        const start = i;
        while (i < text.length && text[i] !== "\n" && text[i] !== "\r") {
          i += 1;
        }
        blanks.push([start, i]);
      } else if (options.allowComments === true && char === "/" && text[i + 1] === "*") {
        const end = text.indexOf("*/", i + 2);
        if (end === -1) {
          fail("Unterminated comment");
        }
        for (let at = i; at < end + 2; at += 1) {
          if (text[at] !== "\n" && text[at] !== "\r") {
            blanks.push([at, at + 1]);
          }
        }
        i = end + 2;
      } else {
        return;
      }
    }
  };

  const readString = (): { value: string; span: TextSpan; plain: boolean } => {
    if (text[i] !== '"') {
      fail("Expected string");
    }
    i += 1;
    const start = i;
    let plain = true;
    while (i < text.length && text[i] !== '"') {
      if (text[i] === "\\") {
        plain = false;
        i += 2;
      } else if (text[i] === "\n") {
        fail("Newline in string");
      } else {
        i += 1;
      }
    }
    if (i >= text.length) {
      fail("Unterminated string");
    }
    const end = i;
    i += 1;
    const raw = text.slice(start - 1, end + 1);
    let value: string;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "string") {
        return fail("Invalid string");
      }
      value = parsed;
    } catch {
      return fail("Invalid string");
    }
    return { value, span: { start, end }, plain };
  };

  const readObject = (path: (string | number)[]): void => {
    i += 1;
    skipWhitespace();
    if (text[i] === "}") {
      i += 1;
      return;
    }
    for (;;) {
      skipWhitespace();
      if (options.allowTrailingCommas === true && text[i] === "}") {
        i += 1;
        return;
      }
      const key = readString().value;
      skipWhitespace();
      if (text[i] !== ":") {
        fail("Expected ':'");
      }
      i += 1;
      readValue([...path, key]);
      skipWhitespace();
      if (text[i] === ",") {
        const commaAt = i;
        i += 1;
        skipWhitespace();
        if (text[i] === "}") {
          if (options.allowTrailingCommas !== true) {
            fail("Trailing comma");
          }
          blanks.push([commaAt, commaAt + 1]);
        }
        continue;
      }
      if (text[i] === "}") {
        i += 1;
        return;
      }
      fail("Expected ',' or '}'");
    }
  };

  const readArray = (path: (string | number)[]): void => {
    i += 1;
    skipWhitespace();
    if (text[i] === "]") {
      i += 1;
      return;
    }
    let index = 0;
    for (;;) {
      skipWhitespace();
      if (options.allowTrailingCommas === true && text[i] === "]") {
        i += 1;
        return;
      }
      readValue([...path, index]);
      index += 1;
      skipWhitespace();
      if (text[i] === ",") {
        const commaAt = i;
        i += 1;
        skipWhitespace();
        if (text[i] === "]") {
          if (options.allowTrailingCommas !== true) {
            fail("Trailing comma");
          }
          blanks.push([commaAt, commaAt + 1]);
        }
        continue;
      }
      if (text[i] === "]") {
        i += 1;
        return;
      }
      fail("Expected ',' or ']'");
    }
  };

  const readValue = (path: (string | number)[]): void => {
    skipWhitespace();
    const char = text[i];
    if (char === "{") {
      readObject(path);
      return;
    }
    if (char === "[") {
      readArray(path);
      return;
    }
    if (char === '"') {
      const { span, plain } = readString();
      if (path.length <= maxDepth) {
        locations.set(jsonPathKey(path), { span, plain });
      }
      return;
    }
    const literal = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/u.exec(
      text.slice(i, i + 64),
    );
    if (!literal) {
      return fail("Unexpected token");
    }
    i += literal[0].length;
  };

  readValue([]);
  skipWhitespace();
  if (i < text.length) {
    fail("Unexpected trailing content");
  }
  if (blanks.length === 0) {
    return { locations, cleaned: text };
  }
  blanks.sort((a, b) => a[0] - b[0]);
  let cleaned = "";
  let at = 0;
  for (const [start, end] of blanks) {
    cleaned += text.slice(at, start) + " ".repeat(end - start);
    at = end;
  }
  return { locations, cleaned: cleaned + text.slice(at) };
};

/** `JSON.parse` for JSONC-ish text (trailing commas, comments), as written by Bun in `bun.lock`. */
export const parseJsonWithTrailingCommas = (text: string): unknown => {
  const { cleaned } = locateJsonStrings(text, {
    maxDepth: 0,
    allowTrailingCommas: true,
    allowComments: true,
  });
  return JSON.parse(cleaned.codePointAt(0) === 0xfe_ff ? cleaned.slice(1) : cleaned);
};
