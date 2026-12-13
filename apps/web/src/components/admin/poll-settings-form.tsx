"use client";

import { ClockIcon, RotateCcwIcon, SaveIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useActionState, useState } from "react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SubmitButton } from "@/components/ui/submit-button";
import { cn } from "@/lib/utils";
import { savePollSettingsAction } from "@/server/actions/poll-settings";
import type { PollSettingsView } from "@/server/poll-settings";

const PRESETS: readonly { minutes: number; label: string }[] = [
  { minutes: 15, label: "15 min" },
  { minutes: 30, label: "30 min" },
  { minutes: 60, label: "1 hour" },
  { minutes: 120, label: "2 hours" },
  { minutes: 360, label: "6 hours" },
  { minutes: 1440, label: "24 hours" },
];

const numberFormat = new Intl.NumberFormat("en");

const formatDuration = (minutes: number): string => {
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${hours} ${hours === 1 ? "hour" : "hours"}`;
  }
  return `${numberFormat.format(minutes)} minutes`;
};

const toDraftValue = (overrideMinutes: number | null): string =>
  overrideMinutes === null ? "" : String(overrideMinutes);

const formatFallbackLabel = (saved: PollSettingsView): string =>
  saved.fallbackSource === "env"
    ? `POLL_INTERVAL_CRON (${saved.fallbackCron})`
    : `default ${formatDuration(saved.fallbackMinutes)} (${saved.fallbackCron})`;

const parsePollDraft = (
  draft: string,
  saved: PollSettingsView,
): { value: number | null } | { error: string } => {
  const trimmed = draft.trim();
  if (trimmed === "") {
    return { value: null };
  }
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < saved.min || parsed > saved.max) {
    return {
      error: `Enter a whole number from ${numberFormat.format(saved.min)} to ${numberFormat.format(saved.max)} minutes, or leave it empty.`,
    };
  }
  return { value: parsed };
};

const PollScheduleHeader = ({ saved }: { saved: PollSettingsView }) => (
  <div className="flex flex-wrap items-center justify-between gap-2">
    <div className="flex items-center gap-2">
      <ClockIcon className="size-4 text-muted-foreground" aria-hidden />
      <h3 id="poll-interval-heading" className="font-medium">
        Default recheck interval
      </h3>
      {saved.source === "admin" ? (
        <Badge variant="secondary" className="text-[10px]">
          Custom
        </Badge>
      ) : null}
    </div>
    <span className="text-xs text-muted-foreground tabular-nums">
      Active:{" "}
      {saved.source === "admin" || saved.fallbackCronInferred
        ? `every ${formatDuration(saved.intervalMinutes)}`
        : saved.fallbackCron}
    </span>
  </div>
);

const PollIntervalControls = ({
  saved,
  draft,
  fallbackLabel,
  saving,
  onChangeDraft,
}: {
  saved: PollSettingsView;
  draft: string;
  fallbackLabel: string;
  saving: boolean;
  onChangeDraft: (next: string) => void;
}) => (
  <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_16rem] sm:items-start sm:gap-4">
    <div className="space-y-2">
      <Label htmlFor="poll-interval-minutes">Recheck interval</Label>
      <div className="flex flex-wrap gap-1.5" role="group" aria-label="Quick interval presets">
        {PRESETS.map((preset) => {
          const selected = draft.trim() === String(preset.minutes);
          return (
            <Button
              key={preset.minutes}
              type="button"
              size="sm"
              variant={selected ? "secondary" : "outline"}
              onClick={() => {
                onChangeDraft(String(preset.minutes));
              }}
              disabled={saving}
              className="h-7 px-2.5 text-xs"
            >
              {preset.label}
            </Button>
          );
        })}
      </div>
    </div>

    <div className="grid gap-1">
      <div className="flex items-center gap-1.5">
        <div className="relative flex-1">
          <Input
            id="poll-interval-minutes"
            type="number"
            inputMode="numeric"
            min={saved.min}
            max={saved.max}
            step={1}
            value={draft}
            placeholder={String(saved.fallbackMinutes)}
            onChange={(event) => {
              onChangeDraft(event.target.value);
            }}
            aria-describedby="poll-interval-fallback"
            className="pr-19 tabular-nums"
          />
          <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-xs text-muted-foreground">
            minutes
          </span>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className={cn(draft === "" && "invisible")}
          onClick={() => {
            onChangeDraft("");
          }}
          aria-label={`Reset recheck interval to ${fallbackLabel}`}
          title={`Reset to ${fallbackLabel}`}
        >
          <RotateCcwIcon />
        </Button>
      </div>
      <p id="poll-interval-fallback" className="text-[11px] text-muted-foreground">
        Empty = {fallbackLabel}
      </p>
    </div>
  </div>
);

export const PollSettingsForm = ({ settings }: { settings: PollSettingsView }) => {
  const router = useRouter();
  const [savedOverride, setSavedOverride] = useState<{
    base: PollSettingsView;
    value: PollSettingsView;
  } | null>(null);
  const saved = savedOverride?.base === settings ? savedOverride.value : settings;
  const savedDraft = toDraftValue(saved.overrideMinutes);
  const [draftOverride, setDraftOverride] = useState<string | null>(null);
  const draft = draftOverride ?? savedDraft;
  const dirty = draft.trim() !== savedDraft;

  const fallbackLabel = formatFallbackLabel(saved);

  const [actionState, formAction, saving] = useActionState(
    async (): Promise<{ error: string; forDraft: string } | null> => {
      const parsed = parsePollDraft(draft, saved);
      if ("error" in parsed) {
        return { error: parsed.error, forDraft: draft };
      }
      const result = await savePollSettingsAction({ pollIntervalMinutes: parsed.value });
      if (!result.ok) {
        toast.error(result.error.message);
        return { error: result.error.message, forDraft: draft };
      }
      setSavedOverride({ base: settings, value: result.data });
      setDraftOverride(null);
      toast.success("Default recheck interval saved", {
        description:
          result.data.overrideMinutes === null
            ? `Reverted to ${fallbackLabel}.`
            : `Tracked repositories will be checked every ${formatDuration(result.data.intervalMinutes)}.`,
      });
      router.refresh();
      return null;
    },
    null,
  );

  const error = actionState !== null && actionState.forDraft === draft ? actionState.error : null;

  return (
    <section
      aria-labelledby="poll-interval-heading"
      className="rounded-lg border bg-card p-4 sm:p-5"
    >
      <form action={formAction} className="space-y-4" noValidate>
        <PollScheduleHeader saved={saved} />

        <p className="text-sm text-muted-foreground">
          How often RepoPulse checks tracked repositories for new releases, tags, and watched paths.
          Changes take effect right away without restarting the worker.
        </p>

        <PollIntervalControls
          saved={saved}
          draft={draft}
          fallbackLabel={fallbackLabel}
          saving={saving}
          onChangeDraft={(next) => {
            setDraftOverride(next === savedDraft ? null : next);
          }}
        />

        {error !== null && error !== "" ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center justify-end gap-2 border-t pt-4">
          {dirty ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setDraftOverride(null);
              }}
              disabled={saving}
            >
              Discard changes
            </Button>
          ) : null}
          <SubmitButton size="sm" disabled={!dirty} idleIcon={<SaveIcon />} pendingLabel="Saving…">
            Save
          </SubmitButton>
        </div>
      </form>
    </section>
  );
};
