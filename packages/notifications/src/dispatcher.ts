import { maskDestination } from "./channels.js";
import {
  applyCustomWebhookIdempotencyHeaders,
  assertDeliverableChannel,
  buildPreparedWebhookRequest,
  deliverEmailNotification,
  deliverWebhookNotification,
  jsonRequest,
  requireWebhookUrl,
} from "./delivery-helpers.js";
import type { WebhookChannel } from "./delivery-helpers.js";
import { NotificationDeliveryError } from "./errors.js";
import { formatCustomWebhookPayload } from "./formatters/custom.js";
import { formatDiscordPayload } from "./formatters/discord.js";
import { renderReleaseEmail } from "./formatters/email.js";
import type { MailSender, SmtpConfig } from "./formatters/email.js";
import { buildGotifyRequest, buildNtfyRequest } from "./formatters/ntfy-gotify.js";
import type { PreparedRequest } from "./formatters/ntfy-gotify.js";
import { formatSlackPayload } from "./formatters/slack.js";
import type { WebhookSender } from "./http.js";
import { trimTrailingChar } from "./markdown.js";
import type { InternalHostsPolicy, ResolveAll } from "./ssrf-guard.js";
import type { DispatchInput, MessageContext } from "./types.js";

export interface DispatchOptions {
  /** Defaults to `process.env` (ALLOW_INTERNAL_WEBHOOK_HOSTS, APP_BASE_URL). */
  env?: Record<string, string | undefined>;
  /**
   * Outgoing email settings (Admin → Email, see `toSmtpConfig`). Required for email rules;
   * `null`/missing = email is not set up.
   */
  smtp?: SmtpConfig | null;
  /** Overrides `APP_BASE_URL`/`AUTH_URL` for links back to RepoPulse. */
  appBaseUrl?: string;
  /** Deterministic delivery key (`Idempotency-Key` / `X-RepoPulse-Delivery` / email `Message-ID`). */
  idempotencyKey?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Injected transports (tests). */
  sendWebhook?: WebhookSender;
  sendMail?: MailSender;
  resolveAll?: ResolveAll;
  policy?: InternalHostsPolicy;
}

export interface DispatchResult {
  channel: string;
  /** Masked destination, safe to log and display. */
  destination: string;
  /** HTTP status of webhook deliveries. */
  status?: number;
}

/**
 * Public URL of the web app: `APP_BASE_URL`, falling back to legacy `AUTH_URL`/`NEXTAUTH_URL`. A bare
 * domain (Coolify's `SERVICE_FQDN_*` may come without a scheme) gets `https://`.
 */
export const resolveAppBaseUrl = (
  env: Record<string, string | undefined> = process.env,
): string => {
  const candidate = [env.APP_BASE_URL, env.AUTH_URL, env.NEXTAUTH_URL]
    .map((v) => v?.trim())
    .find((v): v is string => v !== undefined && v.length > 0);
  const raw = candidate ?? "http://localhost:3000";
  const withScheme = /^https?:\/\//iu.test(raw) ? raw : `https://${raw}`;
  return trimTrailingChar(withScheme, "/");
};

/** The feed with the release's changelog drawer open (`?release=` is read by the dashboard). */
export const releaseReaderUrl = (appBaseUrl: string, releaseId: string): string =>
  `${appBaseUrl}/?release=${encodeURIComponent(releaseId)}`;

export { SMTP_NOT_CONFIGURED_MESSAGE } from "./delivery-helpers.js";

const formatReleaseWebhookRequest = (
  channel: WebhookChannel,
  url: string,
  ctx: MessageContext,
  idempotencyKey?: string,
): PreparedRequest => {
  switch (channel) {
    case "DISCORD_WEBHOOK": {
      return jsonRequest(url, formatDiscordPayload(ctx));
    }
    case "SLACK_WEBHOOK": {
      return jsonRequest(url, formatSlackPayload(ctx));
    }
    case "NTFY_WEBHOOK": {
      return buildNtfyRequest(ctx, url);
    }
    case "GOTIFY_WEBHOOK": {
      return buildGotifyRequest(ctx, url);
    }
    case "CUSTOM_WEBHOOK": {
      const request = jsonRequest(url, formatCustomWebhookPayload(ctx));
      request.headers["X-RepoPulse-Event"] = ctx.test === true ? "test" : "release.published";
      return applyCustomWebhookIdempotencyHeaders(request, idempotencyKey);
    }
    default: {
      const exhaustive: never = channel;
      throw new NotificationDeliveryError(`Unsupported webhook channel: ${String(exhaustive)}`, {
        permanent: true,
      });
    }
  }
};

/**
 * Formats and delivers one notification for `rule` over its channel. Resolves when the service
 * accepted it; throws `NotificationDeliveryError` (with `permanent`) otherwise.
 *
 * Rule filters (`enabled`, `onlyMajorReleases`, tag scope) are the caller's job: the worker
 * applies them, "Send Test" deliberately skips them.
 */
export const dispatchNotification = async (
  input: DispatchInput,
  options: DispatchOptions = {},
): Promise<DispatchResult> => {
  const env = options.env ?? process.env;
  const { rule } = input;
  const channel = assertDeliverableChannel(rule.channel);

  const destination = maskDestination(channel, rule.destinationUrl);
  const appBaseUrl = trimTrailingChar(options.appBaseUrl ?? resolveAppBaseUrl(env), "/");
  const ctx: MessageContext = {
    ...input,
    appBaseUrl,
    readerUrl: input.readerUrl ?? releaseReaderUrl(appBaseUrl, input.release.id),
  };

  if (channel === "EMAIL_INSTANT") {
    const dest = rule.destinationUrl?.trim();
    const to = dest !== undefined && dest.length > 0 ? dest : input.user.email;
    return await deliverEmailNotification(to, options, () => renderReleaseEmail(ctx), appBaseUrl);
  }

  const url = requireWebhookUrl(channel, rule.destinationUrl);
  const request = buildPreparedWebhookRequest(channel, (webhookChannel) =>
    formatReleaseWebhookRequest(webhookChannel, url, ctx, options.idempotencyKey),
  );
  return await deliverWebhookNotification(channel, destination, request, env, options);
};

/** The synthetic release used by "Send Test". */
export const buildTestRelease = (now = new Date()) => ({
  release: {
    id: "repopulse-test-release",
    tagName: "v1.0.0",
    title: "v1.0.0 - RepoPulse Test Release",
    bodyMarkdown: [
      "## What's new",
      "",
      "- Your notification rule works: this is how new releases will look.",
      "- Changelogs are summarized, with links to RepoPulse and GitHub.",
      "",
      "_This is a test notification. No repository actually released anything._",
    ].join("\n"),
    htmlUrl: "https://github.com",
    semverType: "MAJOR" as const,
    isPrerelease: false,
    publishedAt: now,
    source: "RELEASE" as const,
  },
  repository: {
    fullName: "repopulse/test-release",
    htmlUrl: "https://github.com",
    avatarUrl: null,
  },
});
