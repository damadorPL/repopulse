/**
 * A small TOML tokenizer that records the location of every string value by key path. `smol-toml` gives the
 * values, but TOML parsers do not expose positions, so span edits need this.
 *
 * It understands table headers, array-of-table headers, dotted / quoted keys, all four string forms, arrays and
 * inline tables (nested), comments and other scalars (skipped). Values are not validated: run `smol-toml` first.
 */
import type { TextSpan } from "../types.js";

export interface TomlLocatedString {
  /** Span of the raw string content (between the quotes). */
  span: TextSpan;
  /** Raw content equals the decoded value (literal strings, basic strings without escapes, single line). */
  plain: boolean;
}

export type TomlPath = readonly (string | number)[];

export const tomlPathKey = (path: TomlPath): string => JSON.stringify(path);

class TomlLocateError extends Error {
  readonly offset: number;

  constructor(message: string, offset: number) {
    super(`${message} at offset ${offset}`);
    this.name = "TomlLocateError";
    this.offset = offset;
  }
}

/** Key path → location of every string value in the document. */
export const locateTomlStrings = (text: string): Map<string, TomlLocatedString> => {
  const located = new Map<string, TomlLocatedString>();
  const arrayTableCounts = new Map<string, number>();
  let i = text.codePointAt(0) === 0xfe_ff ? 1 : 0;
  let table: (string | number)[] = [];

  const fail = (message: string): never => {
    throw new TomlLocateError(message, i);
  };
  const skipInline = (): void => {
    while (text[i] === " " || text[i] === "\t") {
      i += 1;
    }
  };
  const skipComment = (): void => {
    if (text[i] === "#") {
      while (i < text.length && text[i] !== "\n") {
        i += 1;
      }
    }
  };
  const skipBlank = (): void => {
    for (;;) {
      skipInline();
      skipComment();
      if (text[i] === "\n" || text[i] === "\r") {
        i += 1;
      } else {
        return;
      }
    }
  };

  const readQuotedKey = (): string => {
    const quote = text[i];
    i += 1;
    const start = i;
    while (i < text.length && text[i] !== quote) {
      if (quote === '"' && text[i] === "\\") {
        i += 1;
      }
      if (text[i] === "\n") {
        fail("Newline in key");
      }
      i += 1;
    }
    const raw = text.slice(start, i);
    i += 1;
    if (quote === "'") {
      return raw;
    }
    try {
      const parsed: unknown = JSON.parse(`"${raw}"`);
      return typeof parsed === "string" ? parsed : raw;
    } catch {
      return raw;
    }
  };

  const readKey = (): string[] => {
    const parts: string[] = [];
    for (;;) {
      skipInline();
      if (text[i] === '"' || text[i] === "'") {
        parts.push(readQuotedKey());
      } else {
        const match = /^[A-Za-z0-9_-]+/u.exec(text.slice(i, i + 256));
        if (!match) {
          return fail("Expected key");
        }
        parts.push(match[0]);
        i += match[0].length;
      }
      skipInline();
      if (text[i] !== ".") {
        return parts;
      }
      i += 1;
    }
  };

  const readTripleString = (path: (string | number)[], char: string): void => {
    const start = i + 3;
    let end = text.indexOf(char.repeat(3), start);
    if (end === -1) {
      fail("Unterminated multi-line string");
    }
    // Up to two extra quotes may close the string (`""""` / `"""""`).
    while (text[end + 3] === char) {
      end += 1;
    }
    if (char === '"') {
      // Skip escaped closing quotes (`\"""`).
      let at = start;
      for (;;) {
        const close = text.indexOf('"""', at);
        if (close === -1) {
          fail("Unterminated multi-line string");
        }
        let backslashes = 0;
        for (let k = close - 1; k >= start && text[k] === "\\"; k -= 1) {
          backslashes += 1;
        }
        if (backslashes % 2 === 0) {
          end = close;
          while (text[end + 3] === '"') {
            end += 1;
          }
          break;
        }
        at = close + 1;
      }
    }
    located.set(tomlPathKey(path), { span: { start, end }, plain: false });
    i = end + 3;
  };

  const readSingleString = (path: (string | number)[], char: string): void => {
    i += 1;
    const start = i;
    let plain = true;
    while (i < text.length && text[i] !== char) {
      if (text[i] === "\n") {
        fail("Newline in string");
      }
      if (char === '"' && text[i] === "\\") {
        plain = false;
        i += 1;
      }
      i += 1;
    }
    if (i >= text.length) {
      fail("Unterminated string");
    }
    located.set(tomlPathKey(path), { span: { start, end: i }, plain });
    i += 1;
  };

  const readArrayValue = (path: (string | number)[]): void => {
    i += 1;
    let index = 0;
    for (;;) {
      skipBlank();
      if (text[i] === "]") {
        i += 1;
        return;
      }
      readValue([...path, index]);
      index += 1;
      skipBlank();
      if (text[i] === ",") {
        i += 1;
        continue;
      }
      if (text[i] === "]") {
        i += 1;
        return;
      }
      fail("Expected ',' or ']'");
    }
  };

  const readInlineTableValue = (path: (string | number)[]): void => {
    i += 1;
    skipInline();
    if (text[i] === "}") {
      i += 1;
      return;
    }
    for (;;) {
      skipBlank();
      if (text[i] === "}") {
        i += 1;
        return;
      }
      const key = readKey();
      if (text[i] !== "=") {
        fail("Expected '='");
      }
      i += 1;
      readValue([...path, ...key]);
      skipBlank();
      if (text[i] === ",") {
        i += 1;
        continue;
      }
      if (text[i] === "}") {
        i += 1;
        return;
      }
      fail("Expected ',' or '}'");
    }
  };

  const readValue = (path: (string | number)[]): void => {
    skipInline();
    const char = text[i];
    if (char === '"' || char === "'") {
      if (text.startsWith(char.repeat(3), i)) {
        readTripleString(path, char);
      } else {
        readSingleString(path, char);
      }
      return;
    }
    if (char === "[") {
      readArrayValue(path);
      return;
    }
    if (char === "{") {
      readInlineTableValue(path);
      return;
    }
    // Numbers, booleans, dates (a local date-time may contain one space before the time).
    const scalar = /^[^\s,\]}#]+(?: \d{2}:\d{2}[^\s,\]}#]*)?/u.exec(text.slice(i, i + 128));
    if (!scalar) {
      return fail("Expected value");
    }
    i += scalar[0].length;
  };

  while (i < text.length) {
    skipBlank();
    if (i >= text.length) {
      break;
    }
    if (text[i] === "[") {
      const isArray = text[i + 1] === "[";
      i += isArray ? 2 : 1;
      const key = readKey();
      if (text[i] !== "]" || (isArray && text[i + 1] !== "]")) {
        fail("Expected ']'");
      }
      i += isArray ? 2 : 1;
      if (isArray) {
        const pathKey = tomlPathKey(key);
        const index = arrayTableCounts.get(pathKey) ?? 0;
        arrayTableCounts.set(pathKey, index + 1);
        table = [...key, index];
      } else {
        table = key;
      }
      continue;
    }
    const key = readKey();
    if (text[i] !== "=") {
      fail("Expected '='");
    }
    i += 1;
    readValue([...table, ...key]);
    skipInline();
    skipComment();
    if (i < text.length && text[i] !== "\n" && text[i] !== "\r") {
      fail("Expected end of line");
    }
  }
  return located;
};
