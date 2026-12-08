import { releaseKindLabel, releaseSummary, truncateBytes, truncateText } from "../markdown.js";
import type { MessageContext } from "../types.js";
import { WebhookUrlError } from "../webhook-url-error.js";

export interface PreparedRequest {
  url: URL;
  headers: Record<string, string>;
  body: string;
}

/** ntfy turns messages over 4096 bytes into attachments; stay below that. */
const NTFY_BODY_LIMIT_BYTES = 3800;
const GOTIFY_MESSAGE_LIMIT = 3800;

/** HTTP headers must be Latin-1; ntfy decodes RFC 2047 encoded words for anything else. */
export const encodeHeaderValue = (value: string): string => {
  const singleLine = value.replaceAll(/[\r\n]+/gu, " ");
  return /^[\u0020-\u007E]*$/u.test(singleLine)
    ? singleLine
    : `=?UTF-8?B?${Buffer.from(singleLine, "utf-8").toString("base64")}?=`;
};

/** Strips CR/LF and percent-encodes `,` and `;` so URLs cannot inject headers or extra ntfy Actions. */
export const sanitizeNtfyHeaderUrl = (url: string): string =>
  url
    .replaceAll(/[\r\n]+/gu, "")
    .replaceAll(",", "%2C")
    .replaceAll(";", "%3B");

const pushBody = (ctx: MessageContext): string => {
  const { release } = ctx;
  const heading =
    release.title !== "" && release.title !== release.tagName ? `**${release.title}**\n\n` : "";
  const test = ctx.test === true ? "_This is a test notification from RepoPulse._\n\n" : "";
  return `${test}${heading}${releaseSummary(release)}`;
};

/**
 * ntfy: the topic URL receives the Markdown body; title, priority, tags and the click target
 * travel as headers (https://docs.ntfy.sh/publish/).
 */
export const buildNtfyRequest = (ctx: MessageContext, destinationUrl: string): PreparedRequest => {
  const { release, repository } = ctx;
  return {
    url: new URL(destinationUrl),
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      Title: encodeHeaderValue(
        truncateText(
          `${release.source === "COMMIT" ? "New Commit" : "New Release"}: ${repository.fullName} ${release.tagName}`,
          250,
        ),
      ),
      Priority: release.semverType === "MAJOR" ? "high" : "default",
      Tags: "package,rocket",
      Click: sanitizeNtfyHeaderUrl(release.htmlUrl),
      Markdown: "yes",
      Actions: `view, Open in RepoPulse, ${sanitizeNtfyHeaderUrl(ctx.readerUrl)}`,
    },
    body: truncateBytes(pushBody(ctx), NTFY_BODY_LIMIT_BYTES),
  };
};

/**
 * Gotify's `POST /message`. The app token may be given as `?token=`; it is moved into the
 * `X-Gotify-Key` header so it never shows up in proxy access logs. The `/message` path is
 * appended when the URL only names the server (also behind a sub-path).
 */
export const resolveGotifyEndpoint = (destinationUrl: string): { url: URL; token: string } => {
  const url = new URL(destinationUrl);
  const token = url.searchParams.get("token") ?? "";
  if (!token) {
    throw new WebhookUrlError(
      "The Gotify URL needs the application token, e.g. https://gotify.example.com/message?token=…",
    );
  }
  url.searchParams.delete("token");
  if (!/\/message\/?$/u.test(url.pathname)) {
    url.pathname = `${url.pathname.replace(/\/+$/u, "")}/message`;
  }
  return { url, token };
};

interface GotifyMessage {
  title: string;
  message: string;
  priority: number;
  extras: {
    "client::display": { contentType: "text/markdown" };
    "client::notification": { click: { url: string } };
  };
}

const formatGotifyMessage = (ctx: MessageContext): GotifyMessage => {
  const { release, repository } = ctx;
  return {
    title: truncateText(
      `${release.source === "COMMIT" ? "New Commit" : "New Release"}: ${repository.fullName} ${release.tagName}`,
      250,
    ),
    message: `${truncateText(pushBody(ctx), GOTIFY_MESSAGE_LIMIT)}\n\n${releaseKindLabel(release)} · [Open in RepoPulse](${ctx.readerUrl})`,
    priority: release.semverType === "MAJOR" ? 8 : 5,
    extras: {
      "client::display": { contentType: "text/markdown" },
      "client::notification": { click: { url: release.htmlUrl } },
    },
  };
};

export const buildGotifyRequest = (
  ctx: MessageContext,
  destinationUrl: string,
): PreparedRequest => {
  const { url, token } = resolveGotifyEndpoint(destinationUrl);
  return {
    url,
    headers: { "Content-Type": "application/json", "X-Gotify-Key": token },
    body: JSON.stringify(formatGotifyMessage(ctx)),
  };
};
