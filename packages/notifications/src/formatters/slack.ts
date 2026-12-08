import {
  githubLinkLabel,
  markdownToSlack,
  releaseKindLabel,
  releaseSummary,
  truncateText,
} from "../markdown.js";
import type { MessageContext } from "../types.js";

/** Slack limits: header text 150 characters, section text 3000, button URL 3000. */
const HEADER_LIMIT = 150;
const SECTION_LIMIT = 2900;

type TextObject =
  | { type: "plain_text"; text: string; emoji?: boolean }
  | { type: "mrkdwn"; text: string };

export interface SlackWebhookPayload {
  text: string;
  blocks: (
    | { type: "header"; text: TextObject }
    | { type: "context"; elements: TextObject[] }
    | { type: "section"; text: TextObject }
    | {
        type: "actions";
        elements: {
          type: "button";
          text: TextObject;
          url: string;
          style?: "primary";
          action_id: string;
        }[];
      }
  )[];
  unfurl_links: boolean;
  unfurl_media: boolean;
}

const escapeSlack = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** Slack Block Kit: header (repo + version), context line, summary section, two link buttons. */
export const formatSlackPayload = (ctx: MessageContext): SlackWebhookPayload => {
  const { release, repository, rule } = ctx;
  const headline = `${repository.fullName} ${release.tagName}`;
  const context = [
    `*${releaseKindLabel(release)}*`,
    release.title !== "" && release.title !== release.tagName ? escapeSlack(release.title) : null,
    rule.tag !== null && rule.tag !== undefined ? `Tag: ${escapeSlack(rule.tag.name)}` : null,
    ctx.test === true ? "_Test notification_" : null,
  ]
    .filter(Boolean)
    .join("  ·  ");

  return {
    // Fallback for push notifications and clients without Block Kit.
    text: `${release.source === "COMMIT" ? "New commit" : "New release"}: ${headline}`,
    blocks: [
      {
        type: "header",
        text: { type: "plain_text", text: truncateText(headline, HEADER_LIMIT), emoji: true },
      },
      { type: "context", elements: [{ type: "mrkdwn", text: context }] },
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: truncateText(markdownToSlack(releaseSummary(release)), SECTION_LIMIT),
        },
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: "Open in RepoPulse" },
            url: ctx.readerUrl,
            style: "primary",
            action_id: "open_repopulse",
          },
          {
            type: "button",
            text: { type: "plain_text", text: githubLinkLabel(release) },
            url: release.htmlUrl,
            action_id: "open_github",
          },
        ],
      },
    ],
    unfurl_links: false,
    unfurl_media: false,
  };
};
