"use client";

import { LoaderCircleIcon, PlusIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import type { SubmitEvent } from "react";
import { toast } from "sonner";

import { CHANNEL_INFO, DELIVERABLE_CHANNELS } from "@repopulse/notifications/channels";
import type { DeliverableChannel } from "@repopulse/notifications/channels";

import { TagDot } from "@/components/feed/tag-pill";
import { ChannelGlyph } from "@/components/notifications/channel-icon";
import { NotificationEventCheckboxes } from "@/components/notifications/notification-event-checkboxes";
import { sendTestWithToast } from "@/components/notifications/send-test";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  DEFAULT_NOTIFICATION_EVENTS,
  isEventAllowedForScope,
  NOTIFICATION_EVENT_LABELS,
} from "@/lib/notification-events";
import type { NotificationEventValue } from "@/lib/notification-events";
import { createNotificationRuleAction } from "@/server/actions/notifications";
import type { TagPill } from "@/server/queries/feed";

/** Radix Select can't hold an empty value, so "all repositories" gets a sentinel. */
const ALL = "__all__";

const DestinationHint = ({
  hint,
  emailUnavailable,
  canConfigureSmtp,
}: {
  hint: string;
  emailUnavailable: boolean;
  canConfigureSmtp: boolean;
}) => {
  if (!emailUnavailable) {
    return hint;
  }
  if (canConfigureSmtp) {
    return (
      <>
        Email needs an SMTP server.{" "}
        <Link
          href="/admin/email"
          className="font-medium text-foreground underline underline-offset-2"
        >
          Set it up in Admin → Email
        </Link>
        .
      </>
    );
  }
  return "Email isn't set up on this RepoPulse instance yet. Ask the super admin to configure SMTP.";
};

const RuleScopeFields = ({
  channel,
  scope,
  tags,
  smtpConfigured,
  onChannelChange,
  onScopeChange,
}: {
  channel: DeliverableChannel;
  scope: string;
  tags: TagPill[];
  smtpConfigured: boolean;
  onChannelChange: (channel: DeliverableChannel) => void;
  onScopeChange: (scope: string) => void;
}) => (
  /* items-start: the Repositories column can carry a hint, which would otherwise stretch the Channel column. */
  <div className="grid items-start gap-4 sm:grid-cols-2">
    <div className="grid gap-2">
      <Label htmlFor="rule-channel">Channel</Label>
      <Select
        value={channel}
        onValueChange={(value) => {
          const match = DELIVERABLE_CHANNELS.find((c) => c === value);
          if (match) {
            onChannelChange(match);
          }
        }}
      >
        <SelectTrigger id="rule-channel" className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {DELIVERABLE_CHANNELS.map((value) => (
            <SelectItem key={value} value={value}>
              <ChannelGlyph channel={value} className="text-muted-foreground" />
              {CHANNEL_INFO[value].label}
              {value === "EMAIL_INSTANT" && !smtpConfigured ? (
                <span className="text-xs text-muted-foreground">· SMTP not configured</span>
              ) : null}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>

    <div className="grid gap-2">
      <Label htmlFor="rule-scope">Repositories</Label>
      <Select value={scope} onValueChange={onScopeChange}>
        <SelectTrigger id="rule-scope" className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL}>All repositories</SelectItem>
          {tags.map((tag) => (
            <SelectItem key={tag.id} value={tag.id}>
              <TagDot color={tag.colorHex} />
              Tagged “{tag.name}”
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {tags.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          Create tags in the sidebar to limit a rule to some repositories.
        </p>
      ) : null}
    </div>
  </div>
);

const isAddRuleSubmitDisabled = ({
  pending,
  emailUnavailable,
  limitReached,
  eventCount,
  isEmail,
  destination,
}: {
  pending: boolean;
  emailUnavailable: boolean;
  limitReached: boolean;
  eventCount: number;
  isEmail: boolean;
  destination: string;
}): boolean =>
  pending ||
  emailUnavailable ||
  limitReached ||
  eventCount === 0 ||
  (!isEmail && !destination.trim());

const RuleDestinationField = ({
  info,
  isEmail,
  destination,
  onDestinationChange,
  emailUnavailable,
  canConfigureSmtp,
  hasError,
}: {
  info: (typeof CHANNEL_INFO)[DeliverableChannel];
  isEmail: boolean;
  destination: string;
  onDestinationChange: (value: string) => void;
  emailUnavailable: boolean;
  canConfigureSmtp: boolean;
  hasError: boolean;
}) => (
  <div className="grid gap-2">
    <Label htmlFor="rule-destination">{info.destinationLabel}</Label>
    <Input
      id="rule-destination"
      type={isEmail ? "email" : "url"}
      inputMode={isEmail ? "email" : "url"}
      value={destination}
      onChange={(e) => {
        onDestinationChange(e.target.value);
      }}
      placeholder={info.placeholder}
      autoComplete="off"
      spellCheck={false}
      required={!isEmail}
      disabled={emailUnavailable}
      className="font-mono text-[13px]"
      aria-invalid={hasError ? true : undefined}
      aria-describedby="rule-destination-hint"
    />
    <p id="rule-destination-hint" className="text-xs text-muted-foreground">
      <DestinationHint
        hint={info.hint}
        emailUnavailable={emailUnavailable}
        canConfigureSmtp={canConfigureSmtp}
      />
    </p>
  </div>
);

const AddRuleSubmitBar = ({
  disabled,
  pending,
  limitReached,
}: {
  disabled: boolean;
  pending: boolean;
  limitReached: boolean;
}) => (
  <div className="flex flex-wrap items-center gap-3">
    <Button type="submit" disabled={disabled}>
      {pending ? <LoaderCircleIcon className="motion-safe:animate-spin" /> : <PlusIcon />}
      {pending ? "Checking destination…" : "Add rule"}
    </Button>
    {limitReached ? (
      <p className="text-sm text-muted-foreground">
        Rule limit reached. Delete a rule to add another.
      </p>
    ) : null}
  </div>
);

export const AddNotificationRuleForm = ({
  tags,
  smtpConfigured,
  canConfigureSmtp = false,
  limitReached,
}: {
  tags: TagPill[];
  smtpConfigured: boolean;
  /** The super admin gets a link to Admin → Email when SMTP isn't set up. */
  canConfigureSmtp?: boolean;
  limitReached: boolean;
}) => {
  const router = useRouter();
  const [channel, setChannel] = useState<DeliverableChannel>("DISCORD_WEBHOOK");
  const [scope, setScope] = useState<string>(ALL);
  const [destination, setDestination] = useState("");
  const [onlyMajor, setOnlyMajor] = useState(false);
  const [events, setEvents] = useState<NotificationEventValue[]>(DEFAULT_NOTIFICATION_EVENTS);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const info = CHANNEL_INFO[channel];
  const isEmail = info.destination === "email";
  const emailUnavailable = isEmail && !smtpConfigured;
  const tagScoped = scope !== ALL;
  /** Tag-scoped rules support only releases: what the form shows is what gets sent. */
  const effectiveEvents = events.filter((event) => isEventAllowedForScope(event, tagScoped));
  const hasError = error !== null && error !== "";

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    startTransition(async () => {
      const result = await createNotificationRuleAction({
        tagId: scope === ALL ? null : scope,
        channel,
        destinationUrl: destination,
        onlyMajorReleases: onlyMajor,
        events: effectiveEvents,
      });
      if (!result.ok) {
        if (result.error.code === "UNAUTHORIZED") {
          router.push("/login");
        }
        setError(result.error.message);
        toast.error(result.error.message);
        return;
      }
      const rule = result.data;
      const { label } = CHANNEL_INFO[channel];
      const what = rule.events.map((ev) => NOTIFICATION_EVENT_LABELS[ev]).join(", ");
      toast.success(`${label} rule added`, {
        description: rule.tag
          ? `${what} of repositories tagged “${rule.tag.name}”.`
          : `${what} of all your repositories.`,
        action: {
          label: "Send test",
          onClick: () => {
            sendTestWithToast(rule.id, label).catch(() => false);
          },
        },
      });
      setDestination("");
      setOnlyMajor(false);
      setEvents(DEFAULT_NOTIFICATION_EVENTS);
    });
  };

  return (
    <form
      onSubmit={submit}
      noValidate
      className="grid gap-4 rounded-lg border bg-card p-4 sm:p-5"
      aria-labelledby="add-rule-heading"
    >
      <div>
        <h2 id="add-rule-heading" className="font-medium">
          Add notification rule
        </h2>
        <p className="mt-0.5 text-sm text-muted-foreground">
          Choose where alerts go and which repositories trigger them.
        </p>
      </div>

      <RuleScopeFields
        channel={channel}
        scope={scope}
        tags={tags}
        smtpConfigured={smtpConfigured}
        onChannelChange={(next) => {
          setChannel(next);
          setDestination("");
          setError(null);
        }}
        onScopeChange={setScope}
      />

      <RuleDestinationField
        info={info}
        isEmail={isEmail}
        destination={destination}
        onDestinationChange={setDestination}
        emailUnavailable={emailUnavailable}
        canConfigureSmtp={canConfigureSmtp}
        hasError={hasError}
      />

      <NotificationEventCheckboxes
        idPrefix="rule-event"
        value={effectiveEvents}
        onChange={setEvents}
        tagScoped={tagScoped}
      />

      <Label className="items-start font-normal">
        <Checkbox
          className="mt-0.5"
          checked={onlyMajor}
          onCheckedChange={(v) => {
            setOnlyMajor(v === true);
          }}
        />
        <span className="grid gap-0.5">
          Only major releases
          <span className="text-xs text-muted-foreground">
            Skip minor, patch and pre-releases (for example v2.0.0, but not v2.0.1). Dependency
            notifications follow each project&apos;s own notification level.
          </span>
        </span>
      </Label>

      {hasError ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}

      <AddRuleSubmitBar
        disabled={isAddRuleSubmitDisabled({
          pending,
          emailUnavailable,
          limitReached,
          eventCount: effectiveEvents.length,
          isEmail,
          destination,
        })}
        pending={pending}
        limitReached={limitReached}
      />
    </form>
  );
};
