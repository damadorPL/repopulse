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
import { resolveAppBaseUrl } from "./dispatcher.js";
import type { DispatchOptions, DispatchResult } from "./dispatcher.js";
import { NotificationDeliveryError } from "./errors.js";
import {
  buildDependencyContext,
  buildDependencyGotifyRequest,
  buildDependencyNtfyRequest,
  formatDependencyDiscordPayload,
  formatDependencySlackPayload,
  formatDependencyWebhookPayload,
  renderDependencyEmail,
} from "./formatters/dependencies.js";
import type {
  DependencyMessageContext,
  DependencyNotificationInput,
} from "./formatters/dependencies.js";
import type { PreparedRequest } from "./formatters/ntfy-gotify.js";
import { trimTrailingChar } from "./markdown.js";

const formatDependencyWebhookRequest = (
  channel: WebhookChannel,
  url: string,
  ctx: DependencyMessageContext,
  idempotencyKey?: string,
): PreparedRequest => {
  switch (channel) {
    case "DISCORD_WEBHOOK": {
      return jsonRequest(url, formatDependencyDiscordPayload(ctx));
    }
    case "SLACK_WEBHOOK": {
      return jsonRequest(url, formatDependencySlackPayload(ctx));
    }
    case "NTFY_WEBHOOK": {
      return buildDependencyNtfyRequest(ctx, url);
    }
    case "GOTIFY_WEBHOOK": {
      return buildDependencyGotifyRequest(ctx, url);
    }
    case "CUSTOM_WEBHOOK": {
      const request = jsonRequest(url, formatDependencyWebhookPayload(ctx));
      request.headers["X-RepoPulse-Event"] = ctx.test === true ? "test" : ctx.event;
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
 * Formats and delivers one dependency notification (an outdated digest or a pull request event)
 * over `rule`'s channel. Same options, transports, SSRF guard and error classification as
 * `dispatchNotification`: resolves when the service accepted it, throws `NotificationDeliveryError`
 * (with `permanent`) otherwise.
 *
 * `IN_APP` and `EMAIL_DIGEST` rules are rejected with a permanent error, exactly like release
 * notifications: in-app is the project page + SSE event, and email digests have no sender yet. The
 * caller should not queue jobs for them (check `isDeliverableChannel`), or mark such jobs `SKIPPED`.
 *
 * Rule filters (enabled, events, level) are the caller's job.
 */
export const dispatchDependencyNotification = async (
  input: DependencyNotificationInput,
  options: DispatchOptions = {},
): Promise<DispatchResult> => {
  const env = options.env ?? process.env;
  const { rule } = input;
  const channel = assertDeliverableChannel(rule.channel);

  const destination = maskDestination(channel, rule.destinationUrl);
  const appBaseUrl = trimTrailingChar(options.appBaseUrl ?? resolveAppBaseUrl(env), "/");
  const ctx = buildDependencyContext(input, appBaseUrl);

  if (channel === "EMAIL_INSTANT") {
    const dest = rule.destinationUrl?.trim();
    const to = dest !== undefined && dest.length > 0 ? dest : input.user?.email.trim();
    if (to === undefined || to === "") {
      throw new NotificationDeliveryError(
        "This email rule has no recipient and the account has no email address.",
        {
          permanent: true,
        },
      );
    }
    return await deliverEmailNotification(
      to,
      options,
      () => renderDependencyEmail(ctx),
      appBaseUrl,
    );
  }

  const url = requireWebhookUrl(channel, rule.destinationUrl);
  const request = buildPreparedWebhookRequest(channel, (webhookChannel) =>
    formatDependencyWebhookRequest(webhookChannel, url, ctx, options.idempotencyKey),
  );
  return await deliverWebhookNotification(channel, destination, request, env, options);
};
