import type { NotificationReleaseInput, SemverType } from "./types.js";

/**
 * Text helpers shared by the formatters. Release notes are GitHub-flavored Markdown that often
 * contains raw HTML (`<details>`, `<img>`, comments), which chat services and push apps can't render.
 */

const SEMVER_LABELS: Record<SemverType, string> = {
  MAJOR: "Major",
  MINOR: "Minor",
  PATCH: "Patch",
  PRERELEASE: "Pre-release",
  OTHER: "Release",
};

const semverLabel = (type: SemverType): string => SEMVER_LABELS[type];

/** "Major release", "Pre-release", "Git tag", "Commit", … */
export const releaseKindLabel = (
  release: Pick<NotificationReleaseInput, "semverType" | "source">,
): string => {
  if (release.source === "COMMIT") {
    return "Commit";
  }
  if (release.source === "TAG") {
    return release.semverType === "OTHER" ? "Git tag" : `${semverLabel(release.semverType)} tag`;
  }
  return release.semverType === "PRERELEASE"
    ? "Pre-release"
    : `${semverLabel(release.semverType)} release`;
};

/** Label of the "open on GitHub" button: tags and commits have no release notes page. */
export const githubLinkLabel = (release: Pick<NotificationReleaseInput, "source">): string => {
  if (release.source === "COMMIT") {
    return "View commit on GitHub";
  }
  return release.source === "TAG" ? "View on GitHub" : "Release notes on GitHub";
};

/** Trims all trailing occurrences of `char` (single character) without regex backtracking. */
export const trimTrailingChar = (value: string, char: string): string => {
  let end = value.length;
  while (end > 0 && value.charAt(end - 1) === char) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
};

const BLOCK_HTML_TAGS = new Set([
  "p",
  "div",
  "details",
  "summary",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "ul",
  "ol",
  "li",
  "table",
  "tr",
]);

const isAsciiLetter = (code: number): boolean =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122);

const isTagNameChar = (code: number): boolean =>
  isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 45;

const isAsciiWhitespace = (code: number): boolean =>
  code === 32 || code === 9 || code === 10 || code === 11 || code === 12 || code === 13;

const consumeBrTag = (text: string, pos: number): number | null => {
  let brPos = pos;
  while (brPos < text.length && isAsciiWhitespace(text.codePointAt(brPos) ?? -1)) {
    brPos += 1;
  }
  if (text.codePointAt(brPos) === 47) {
    brPos += 1;
  }
  return text.codePointAt(brPos) === 62 ? brPos + 1 : null;
};

const tryConsumeHtmlTag = (
  text: string,
  lt: number,
): { replacement: string; nextIndex: number } | null => {
  if (text.startsWith("<!--", lt)) {
    const end = text.indexOf("-->", lt + 4);
    if (end !== -1) {
      return { replacement: "", nextIndex: end + 3 };
    }
  }

  let pos = lt + 1;
  const isClosing = text.codePointAt(pos) === 47;
  if (isClosing) {
    pos += 1;
  }
  const firstChar = text.codePointAt(pos);
  if (firstChar === undefined || !isAsciiLetter(firstChar)) {
    return null;
  }

  const nameStart = pos;
  pos += 1;
  while (pos < text.length && isTagNameChar(text.codePointAt(pos) ?? -1)) {
    pos += 1;
  }
  const tagName = text.slice(nameStart, pos).toLowerCase();
  const afterName = text.codePointAt(pos) ?? -1;
  if (text.codePointAt(pos - 1) === 45 || afterName === 95) {
    return null;
  }
  if (tagName === "br" && !isClosing) {
    const brNext = consumeBrTag(text, pos);
    if (brNext !== null) {
      return { replacement: "\n", nextIndex: brNext };
    }
  }
  const close = text.indexOf(">", pos);
  if (close === -1) {
    return null;
  }
  return { replacement: BLOCK_HTML_TAGS.has(tagName) ? "\n" : "", nextIndex: close + 1 };
};

const stripHtmlOnce = (text: string): string => {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const lt = text.indexOf("<", i);
    if (lt === -1) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, lt);

    const consumed = tryConsumeHtmlTag(text, lt);
    if (consumed !== null) {
      out += consumed.replacement;
      i = consumed.nextIndex;
      continue;
    }

    out += "<";
    i = lt + 1;
  }
  return out;
};

/** Normalizes line endings, drops HTML comments and tags (keeping their text) and squeezes blank lines. */
export const cleanMarkdown = (markdown: string): string => {
  let text = markdown.replaceAll(/\r\n?/gu, "\n");
  let prev: string;
  do {
    prev = text;
    text = stripHtmlOnce(text);
  } while (text !== prev);

  return text
    .replaceAll(/[ \t]+\n/gu, "\n")
    .replaceAll(/\n{3,}/gu, "\n\n")
    .trim();
};

/** Cuts at a code-point boundary, preferring the last line break or space near the end. */
export const truncateText = (text: string, maxLength: number, ellipsis = "…"): string => {
  if (text.length <= maxLength) {
    return text;
  }
  const budget = Math.max(0, maxLength - ellipsis.length);
  let cut = budget;
  // Never split a surrogate pair (codePointAt at a high surrogate returns >= 0x10000 when paired, or 0xd800..0xdbff when unpaired).
  const code = text.codePointAt(cut - 1);
  if (code !== undefined && (code >= 0x1_00_00 || (code >= 0xd8_00 && code <= 0xdb_ff))) {
    cut -= 1;
  }
  const window = text.slice(0, cut);
  const boundary = Math.max(window.lastIndexOf("\n"), window.lastIndexOf(" "));
  if (boundary > budget * 0.8) {
    cut = boundary;
  }
  return `${text.slice(0, cut).trimEnd()}${ellipsis}`;
};

/** Like `truncateText`, but the limit is UTF-8 bytes (ntfy's message limit is 4096 bytes). */
export const truncateBytes = (text: string, maxBytes: number, ellipsis = "…"): string => {
  if (Buffer.byteLength(text, "utf-8") <= maxBytes) {
    return text;
  }
  const budget = maxBytes - Buffer.byteLength(ellipsis, "utf-8");
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), "utf-8") <= budget) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return truncateText(text, low + ellipsis.length, ellipsis);
};

/** Release notes cleaned for display, or a placeholder when there are none. */
export const releaseSummary = (release: NotificationReleaseInput): string => {
  const cleaned = cleanMarkdown(release.bodyMarkdown);
  return cleaned || "_No release notes were published for this version._";
};

const escapeSlackEntities = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/**
 * GitHub Markdown → Slack mrkdwn: `*bold*`, `<url|text>` links, `•` bullets, headings as bold
 * lines. `&`, `<` and `>` are escaped first, as Slack requires.
 */
export const markdownToSlack = (markdown: string): string => {
  const fences: string[] = [];
  const inlineCodes: string[] = [];
  /* oxlint-disable no-control-regex -- null/SOH delimiters protect fenced and inline code during conversion. */
  const sanitized = markdown.replaceAll(/\u0000|\u0001/gu, "");

  const withoutFences = sanitized.replaceAll(
    /```[^\n]*\n(?<code>[\s\S]*?)```/gu,
    (_match, code: string) => {
      fences.push(code.replace(/\n$/u, ""));
      return `\u0000${fences.length - 1}\u0000`;
    },
  );

  const withoutCode = withoutFences.replaceAll(/`(?<code>[^`\n]+)`/gu, (_match, code: string) => {
    inlineCodes.push(code);
    return `\u0001${inlineCodes.length - 1}\u0001`;
  });

  const formatSlackLinkText = (text: string) =>
    text
      .replaceAll(
        /\u0001(?<idx>\d+)\u0001/gu,
        (_m, idx: string) => `\`${escapeSlackEntities(inlineCodes[Number(idx)] ?? "")}\``,
      )
      .replaceAll("|", "&#124;");

  const converted = escapeSlackEntities(withoutCode)
    .replaceAll(/^&gt; ?/gmu, "> ")
    .replaceAll(
      /!\[(?<alt>[^\]]*)\]\((?<url>https?:\/\/[^)\s]+)\)/gu,
      (_m, alt: string, url: string) => `<${url}|${formatSlackLinkText(alt) || "image"}>`,
    )
    .replaceAll(
      /\[(?<text>[^\]]+)\]\((?<url>https?:\/\/[^)\s]+)\)/gu,
      (_m, text: string, url: string) => `<${url}|${formatSlackLinkText(text)}>`,
    )
    .replaceAll(
      /^#{1,6}\s+(?<heading>.+?)\s*#*$/gmu,
      (_m, heading: string) => `*${heading.replaceAll("**", "")}*`,
    )
    .replaceAll(/\*\*(?<a>.+?)\*\*|__(?<b>.+?)__/gu, (_m, a?: string, b?: string) => `*${a ?? b}*`)
    .replaceAll(/~~(?<strike>.+?)~~/gu, "~$<strike>~")
    .replaceAll(/^(?<indent>\s*)[-*+]\s+/gmu, "$<indent>• ");

  return converted
    .replaceAll(
      /\u0001(?<index>\d+)\u0001/gu,
      (_m, index: string) => `\`${escapeSlackEntities(inlineCodes[Number(index)] ?? "")}\``,
    )
    .replaceAll(
      /\u0000(?<index>\d+)\u0000/gu,
      (_m, index: string) => `\`\`\`${escapeSlackEntities(fences[Number(index)] ?? "")}\`\`\``,
    );
  /* oxlint-enable no-control-regex */
};

export const escapeHtml = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

/** Returns `href.trim()` when it is a valid `http:` or `https:` URL, else `null`. */
export const safeHttpUrl = (href: string): string | null => {
  const trimmed = href.trim();
  if (!/^https?:/iu.test(trimmed)) {
    return null;
  }
  try {
    const { protocol } = new URL(trimmed);
    return protocol === "http:" || protocol === "https:" ? trimmed : null;
  } catch {
    return null;
  }
};

/** Validates `#rrggbb` hex colors for inline HTML styles, falling back to a neutral slate color. */
export const safeHexColor = (colorHex: string, fallback = "#475569"): string =>
  /^#[0-9a-f]{6}$/iu.test(colorHex) ? colorHex : fallback;

/** Inline Markdown on already-escaped text: code, bold, italics, http(s) links. */
const inlineHtml = (escaped: string): string => {
  const codeSpans: string[] = [];
  const withPlaceholders = escaped
    .replaceAll("\0", "")
    .replaceAll(/`(?<code>[^`]+)`/gu, (_m, code: string) => {
      codeSpans.push(
        `<code style="font-family:SFMono-Regular,Consolas,monospace;background:#f1f5f9;border-radius:4px;padding:1px 4px;font-size:13px">${code}</code>`,
      );
      return `\u0000${codeSpans.length - 1}\u0000`;
    });

  const formatted = withPlaceholders
    .replaceAll(
      /\*\*(?<a>.+?)\*\*|__(?<b>.+?)__/gu,
      (_m, a?: string, b?: string) => `<strong>${a ?? b}</strong>`,
    )
    .replaceAll(
      /(?<prefix>^|[\s(])[*_](?<inner>[^*_\s][^*_]*?)[*_](?=[\s).,!?:;]|$)/gu,
      "$<prefix><em>$<inner></em>",
    )
    .replaceAll(
      /!?\[(?<text>[^\]]+)\]\((?<url>https?:\/\/[^)\s"]+)\)/gu,
      (_m, text: string, url: string) => `<a href="${url}" style="color:#2563eb">${text}</a>`,
    );

  return formatted.replaceAll(
    // oxlint-disable-next-line no-control-regex -- null delimiters protect inline code spans during formatting.
    /\u0000(?<index>\d+)\u0000/gu,
    (_m, index: string) => codeSpans[Number(index)] ?? "",
  );
};

const renderEmailHeading = (line: string): string | null => {
  const heading = /^(?<hashes>#{1,6})\s+(?<text>.+?)\s*#*$/u.exec(line);
  if (heading?.groups === undefined) {
    return null;
  }
  const hashes = heading.groups.hashes ?? "";
  const headingText = heading.groups.text ?? "";
  const size = hashes.length <= 2 ? 17 : 15;
  return `<p style="margin:16px 0 8px;font-size:${size}px;font-weight:600">${inlineHtml(escapeHtml(headingText))}</p>`;
};

/**
 * A deliberately small Markdown → HTML renderer for emails: everything is escaped first, so
 * release notes can never inject markup. Supports headings, lists, code blocks, quotes,
 * paragraphs and inline code/bold/italics/links.
 */
export const markdownToEmailHtml = (markdown: string): string => {
  const lines = markdown.split("\n");
  const html: string[] = [];
  let paragraph: string[] = [];
  let list: string[] | null = null;
  let code: string[] | null = null;

  const flushParagraph = () => {
    if (paragraph.length) {
      html.push(
        `<p style="margin:0 0 12px">${paragraph.map((l) => inlineHtml(escapeHtml(l))).join("<br>")}</p>`,
      );
    }
    paragraph = [];
  };
  const flushList = () => {
    if (list) {
      html.push(
        `<ul style="margin:0 0 12px;padding-left:20px">${list.map((item) => `<li style="margin:0 0 4px">${item}</li>`).join("")}</ul>`,
      );
    }
    list = null;
  };

  for (const line of lines) {
    if (code) {
      if (line.startsWith("```")) {
        html.push(
          `<pre style="margin:0 0 12px;padding:12px;background:#f1f5f9;border-radius:6px;overflow-x:auto;font-size:13px;line-height:1.45"><code>${escapeHtml(code.join("\n"))}</code></pre>`,
        );
        code = null;
      } else {
        code.push(line);
      }
      continue;
    }
    if (line.startsWith("```")) {
      flushParagraph();
      flushList();
      code = [];
      continue;
    }
    const headingHtml = renderEmailHeading(line);
    if (headingHtml !== null) {
      flushParagraph();
      flushList();
      html.push(headingHtml);
      continue;
    }
    const item = /^\s*(?:[-*+]|\d+[.)])\s+(?<text>.*)$/u.exec(line);
    if (item !== null) {
      flushParagraph();
      list ??= [];
      list.push(inlineHtml(escapeHtml(item.groups?.text ?? "")));
      continue;
    }
    const quote = /^>\s?(?<text>.*)$/u.exec(line);
    if (quote !== null) {
      flushParagraph();
      flushList();
      html.push(
        `<blockquote style="margin:0 0 12px;padding:0 12px;border-left:3px solid #cbd5e1;color:#475569">${inlineHtml(escapeHtml(quote.groups?.text ?? ""))}</blockquote>`,
      );
      continue;
    }
    if (line.trim() === "") {
      flushParagraph();
      flushList();
      continue;
    }
    flushList();
    paragraph.push(line);
  }
  if (code) {
    html.push(`<pre style="margin:0 0 12px"><code>${escapeHtml(code.join("\n"))}</code></pre>`);
  }
  flushParagraph();
  flushList();
  return html.join("\n");
};
