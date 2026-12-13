"use client";

import { format } from "date-fns";
import { BellOffIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Suspense,
  startTransition,
  use,
  useActionState,
  useId,
  useOptimistic,
  useState,
} from "react";
import type { ReactNode } from "react";
import { browser } from "react-dom";
import { toast } from "sonner";

import { LocalDateTime } from "@/components/feed/relative-time";
import { useBrowserNow } from "@/components/repositories/use-client-now";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { SubmitButton } from "@/components/ui/submit-button";
import {
  CURRENT_VERSION_MAX_LENGTH,
  isNotificationLevel,
  NOTE_MAX_LENGTH,
  NOTIFICATION_LEVEL_OPTIONS,
  SNOOZE_PRESETS,
  snoozeUntil,
} from "@/lib/subscription-settings";
import type {
  NotificationLevelValue,
  SubscriptionSettingsInput,
} from "@/lib/subscription-settings";
import { cn } from "@/lib/utils";
import { formatVersionStatus } from "@/lib/version-compare";
import type { VersionStatus } from "@/lib/version-compare";
import { updateSubscriptionSettingsAction } from "@/server/actions/repositories";

type Patch = Omit<SubscriptionSettingsInput, "subscriptionId">;
type FieldErrorState = { field: string; message: string } | null;

interface PatchRequest {
  field: string;
  patch: Patch;
  success: string;
}

const Row = ({
  anchorId,
  label,
  htmlFor,
  hint,
  children,
}: {
  anchorId?: string;
  label: string;
  htmlFor?: string;
  hint?: string;
  children: ReactNode;
}) => (
  <div
    id={anchorId}
    className={cn(
      "grid gap-1.5 sm:grid-cols-[14rem_1fr] sm:items-start sm:gap-4",
      anchorId !== undefined && anchorId !== "" && "scroll-mt-20",
    )}
  >
    <div>
      {htmlFor !== undefined && htmlFor !== "" ? (
        <Label htmlFor={htmlFor}>{label}</Label>
      ) : (
        <span className="text-sm font-medium">{label}</span>
      )}
      {hint !== undefined && hint !== "" ? (
        <p className="mt-1 text-xs text-muted-foreground">{hint}</p>
      ) : null}
    </div>
    <div className="grid gap-1.5">{children}</div>
  </div>
);

const FieldError = ({ error, field }: { error: FieldErrorState; field: string }) => {
  if (error?.field !== field) {
    return null;
  }
  return (
    <p role="alert" className="text-sm text-destructive">
      {error.message}
    </p>
  );
};

const CLIENT_SNOOZE = browser("Snooze status and minimum date depend on the viewer's local clock");

/** Local `YYYY-MM-DD` of a date, for `<input type="date">`. */
const dateInputValue = (date: Date): string => format(date, "yyyy-MM-dd");

type SnoozeActionState = { message: string; forDate: string | null } | null;

const ClientSnoozeBody = ({
  id,
  fullName,
  snoozedUntil,
  pending,
  onRunPatch,
}: {
  id: string;
  fullName: string;
  snoozedUntil: string | null;
  pending: boolean;
  onRunPatch: (patch: Patch, success: string) => Promise<string | null>;
}) => {
  use(CLIENT_SNOOZE);
  const now = useBrowserNow();
  const [snoozeDate, setSnoozeDate] = useState("");

  const [actionState, formAction, snoozePending] = useActionState(
    async (_prev: SnoozeActionState, formData: FormData): Promise<SnoozeActionState> => {
      const intent = formData.get("intent");
      if (intent === "end") {
        const message = await onRunPatch({ snoozedUntil: null }, "Snooze ended");
        return message !== null ? { message, forDate: null } : null;
      }
      if (intent === "preset") {
        const preset = SNOOZE_PRESETS.find((p) => p.days === Number(formData.get("days")));
        if (!preset) {
          return null;
        }
        const until = snoozeUntil(preset.days);
        const message = await onRunPatch(
          { snoozedUntil: until.toISOString() },
          `Notifications of ${fullName} snoozed for ${preset.label}`,
        );
        return message !== null ? { message, forDate: null } : null;
      }
      if (!snoozeDate) {
        return null;
      }
      const [y, m, d] = snoozeDate.split("-").map(Number);
      if (y === undefined || m === undefined || d === undefined) {
        return null;
      }
      // Through the end of the chosen day, in the viewer's time zone.
      const until = new Date(y, m - 1, d + 1);
      const message = await onRunPatch(
        { snoozedUntil: until.toISOString() },
        `Notifications of ${fullName} snoozed until ${format(until, "PPp")}`,
      );
      if (message !== null) {
        return { message, forDate: snoozeDate };
      }
      setSnoozeDate("");
      return null;
    },
    null,
  );

  const snoozed =
    snoozedUntil !== null &&
    snoozedUntil !== "" &&
    new Date(snoozedUntil).getTime() > now.getTime();
  const minDate = dateInputValue(now);
  const snoozeError =
    actionState !== null && (actionState.forDate === null || actionState.forDate === snoozeDate)
      ? { field: "snooze", message: actionState.message }
      : null;

  if (snoozed && snoozedUntil !== null && snoozedUntil !== "") {
    return (
      <>
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-md bg-amber-500/10 px-2 py-1 text-sm text-amber-800 dark:text-amber-300">
            <BellOffIcon className="size-3.5" aria-hidden />
            Snoozed until <LocalDateTime date={snoozedUntil} />
          </span>
          <form action={formAction}>
            <input type="hidden" name="intent" value="end" />
            <SubmitButton variant="outline" size="sm" disabled={pending || snoozePending}>
              End snooze
            </SubmitButton>
          </form>
        </div>
        <FieldError error={snoozeError} field="snooze" />
      </>
    );
  }

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        {SNOOZE_PRESETS.map((preset) => (
          <form key={preset.key} action={formAction}>
            <input type="hidden" name="intent" value="preset" />
            <input type="hidden" name="days" value={preset.days} />
            <SubmitButton variant="outline" size="sm" disabled={pending || snoozePending}>
              {preset.label}
            </SubmitButton>
          </form>
        ))}
        <form action={formAction} className="flex items-center gap-2">
          <input type="hidden" name="intent" value="date" />
          <Input
            id={id}
            type="date"
            value={snoozeDate}
            min={minDate}
            onChange={(event) => {
              setSnoozeDate(event.target.value);
            }}
            className="h-8 w-40"
            aria-label="Snooze until the end of"
          />
          <SubmitButton
            variant="outline"
            size="sm"
            disabled={pending || snoozePending || !snoozeDate}
          >
            Snooze until
          </SubmitButton>
        </form>
      </div>
      <FieldError error={snoozeError} field="snooze" />
    </>
  );
};

const SnoozeControl = ({
  id,
  fullName,
  snoozedUntil,
  pending,
  onRunPatch,
}: {
  id: string;
  fullName: string;
  snoozedUntil: string | null;
  pending: boolean;
  onRunPatch: (patch: Patch, success: string) => Promise<string | null>;
}) => (
  <Row
    label="Snooze"
    htmlFor={id}
    hint="Pause external notifications for a while. Nothing is sent for what happened meanwhile."
  >
    <Suspense fallback={<Skeleton className="h-8 w-full max-w-md" />}>
      <ClientSnoozeBody
        id={id}
        fullName={fullName}
        snoozedUntil={snoozedUntil}
        pending={pending}
        onRunPatch={onRunPatch}
      />
    </Suspense>
  </Row>
);

const NoteRow = ({
  id,
  noteDraft,
  noteDirty,
  pending,
  onChange,
  onSave,
}: {
  id: string;
  noteDraft: string;
  noteDirty: boolean;
  pending: boolean;
  onChange: (value: string) => void;
  onSave: () => Promise<string | null>;
}) => {
  const [actionState, formAction] = useActionState(
    async (): Promise<{ message: string; forDraft: string } | null> => {
      const message = await onSave();
      return message !== null ? { message, forDraft: noteDraft } : null;
    },
    null,
  );
  const noteError =
    actionState !== null && actionState.forDraft === noteDraft
      ? { field: "note", message: actionState.message }
      : null;

  return (
    <Row
      label="Note"
      htmlFor={id}
      hint="Only you see it. Shown on the repository card and included in the list search."
    >
      <form action={formAction} className="grid gap-2">
        <textarea
          id={id}
          value={noteDraft}
          onChange={(event) => {
            onChange(event.target.value);
          }}
          maxLength={NOTE_MAX_LENGTH}
          rows={3}
          placeholder="Why you track it, what blocks an upgrade…"
          className="min-h-20 w-full rounded-md border border-input bg-transparent px-3 py-2 text-base shadow-xs outline-hidden placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 md:text-sm"
        />
        <div className="flex items-center gap-2">
          <SubmitButton size="sm" disabled={pending || !noteDirty}>
            Save note
          </SubmitButton>
          <span className="ml-auto text-xs text-muted-foreground tabular-nums">
            {noteDraft.length.toLocaleString("en")} / {NOTE_MAX_LENGTH.toLocaleString("en")}
          </span>
        </div>
        <FieldError error={noteError} field="note" />
      </form>
    </Row>
  );
};

const MyVersionRow = ({
  id,
  versionDraft,
  versionDirty,
  currentVersion,
  versionStatus,
  pending,
  onChange,
  onSave,
  onClear,
}: {
  id: string;
  versionDraft: string;
  versionDirty: boolean;
  currentVersion: string | null;
  versionStatus: VersionStatus | null;
  pending: boolean;
  onChange: (value: string) => void;
  onSave: () => Promise<string | null>;
  onClear: () => Promise<string | null>;
}) => {
  const [actionState, formAction, versionPending] = useActionState(
    async (
      _prev: { message: string; forDraft: string } | null,
      formData: FormData,
    ): Promise<{ message: string; forDraft: string } | null> => {
      const message = formData.get("intent") === "clear" ? await onClear() : await onSave();
      return message !== null ? { message, forDraft: versionDraft } : null;
    },
    null,
  );
  const versionError =
    actionState !== null && actionState.forDraft === versionDraft
      ? { field: "version", message: actionState.message }
      : null;

  return (
    <Row
      anchorId="my-version"
      label="My version"
      htmlFor={id}
      hint="The version you currently run. Marked as “Your version” in the feed, with newer releases labeled “Newer than yours” and your status shown on Tracked Repositories (filter by “My version”)."
    >
      <div className="flex flex-wrap items-center gap-2">
        <form action={formAction} className="flex flex-wrap items-center gap-2">
          <Input
            id={id}
            value={versionDraft}
            onChange={(event) => {
              onChange(event.target.value);
            }}
            maxLength={CURRENT_VERSION_MAX_LENGTH}
            placeholder="v2.4.1"
            autoComplete="off"
            spellCheck={false}
            className="h-8 w-48 font-mono"
          />
          <SubmitButton size="sm" disabled={pending || versionPending || !versionDirty}>
            Save
          </SubmitButton>
        </form>
        {currentVersion !== null && currentVersion !== "" ? (
          <form action={formAction}>
            <input type="hidden" name="intent" value="clear" />
            <SubmitButton variant="outline" size="sm" disabled={pending || versionPending}>
              Remove
            </SubmitButton>
          </form>
        ) : null}
        {currentVersion !== null && currentVersion !== "" ? (
          <span className="text-sm text-muted-foreground">
            {versionStatus
              ? formatVersionStatus(versionStatus)
              : "No stored release matches this version."}
          </span>
        ) : null}
      </div>
      <FieldError error={versionError} field="version" />
    </Row>
  );
};

/**
 * The "Notifications & feed" section of the repository settings page: notification
 * level, snooze, personal note and "my version". Each field saves on its own through
 * `updateSubscriptionSettingsAction`.
 */
export const SubscriptionSettingsForm = ({
  subscriptionId,
  fullName,
  tracksReleases,
  notificationLevel,
  snoozedUntil,
  note,
  currentVersion,
  versionStatus,
}: {
  subscriptionId: string;
  fullName: string;
  /** "My version" compares releases and tags: hidden for a files / folders only subscription. */
  tracksReleases: boolean;
  notificationLevel: NotificationLevelValue;
  snoozedUntil: string | null;
  note: string | null;
  currentVersion: string | null;
  versionStatus: VersionStatus | null;
}) => {
  const router = useRouter();
  const [level, setLevel] = useOptimistic(notificationLevel);
  const [noteEdit, setNoteEdit] = useState<{ base: string | null; value: string } | null>(null);
  const [versionEdit, setVersionEdit] = useState<{ base: string | null; value: string } | null>(
    null,
  );
  const noteDraft = noteEdit?.base === note ? noteEdit.value : (note ?? "");
  const versionDraft =
    versionEdit?.base === currentVersion ? versionEdit.value : (currentVersion ?? "");
  const ids = { level: useId(), note: useId(), version: useId(), snooze: useId() };

  const [error, dispatchPatch, pending] = useActionState(
    async (_prev: FieldErrorState, req: PatchRequest): Promise<FieldErrorState> => {
      const result = await updateSubscriptionSettingsAction({ subscriptionId, ...req.patch });
      if (!result.ok) {
        if (result.error.code === "UNAUTHORIZED") {
          router.push("/login");
        }
        toast.error(result.error.message);
        return { field: req.field, message: result.error.message };
      }
      toast.success(req.success);
      return null;
    },
    null,
  );

  const save = (field: string, patch: Patch, success: string, optimistic?: () => void) => {
    startTransition(() => {
      optimistic?.();
      dispatchPatch({ field, patch, success });
    });
  };

  const runFieldPatch = async (patch: Patch, success: string): Promise<string | null> => {
    const result = await updateSubscriptionSettingsAction({ subscriptionId, ...patch });
    if (!result.ok) {
      if (result.error.code === "UNAUTHORIZED") {
        router.push("/login");
      }
      toast.error(result.error.message);
      return result.error.message;
    }
    toast.success(success);
    return null;
  };

  const saveNote = (): Promise<string | null> =>
    runFieldPatch(
      { note: noteDraft.trim() ? noteDraft : null },
      noteDraft.trim() ? "Note saved" : "Note removed",
    );

  const saveVersion = (): Promise<string | null> => {
    const value = versionDraft.trim();
    return runFieldPatch(
      { currentVersion: value || null },
      value ? `Your version of ${fullName} is ${value}` : `Removed your version of ${fullName}`,
    );
  };

  const clearVersion = (): Promise<string | null> =>
    runFieldPatch({ currentVersion: null }, `Removed your version of ${fullName}`);

  const levelOption = NOTIFICATION_LEVEL_OPTIONS.find((option) => option.value === level);

  return (
    <div className="grid gap-6">
      <Row
        label="Notifications"
        htmlFor={ids.level}
        hint="Applied before your notification rules. The feed and unread count always update."
      >
        <Select
          value={level}
          onValueChange={(value) => {
            if (!isNotificationLevel(value) || value === level) {
              return;
            }
            const option = NOTIFICATION_LEVEL_OPTIONS.find((o) => o.value === value);
            if (!option) {
              return;
            }
            save(
              "level",
              { notificationLevel: value },
              `${fullName}: ${option.label.toLowerCase()}`,
              () => {
                setLevel(value);
              },
            );
          }}
          disabled={pending}
        >
          <SelectTrigger id={ids.level} className="w-full sm:w-64">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {NOTIFICATION_LEVEL_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p className="text-xs text-muted-foreground">
          {levelOption?.hint} Commits count as “other” updates.{" "}
          <Link
            href="/settings/notifications"
            className="font-medium text-foreground hover:underline"
          >
            Notification rules
          </Link>
        </p>
        <FieldError error={error} field="level" />
      </Row>

      <SnoozeControl
        id={ids.snooze}
        fullName={fullName}
        snoozedUntil={snoozedUntil}
        pending={pending}
        onRunPatch={runFieldPatch}
      />

      <NoteRow
        id={ids.note}
        noteDraft={noteDraft}
        noteDirty={noteDraft !== (note ?? "")}
        pending={pending}
        onChange={(value) => {
          setNoteEdit({ base: note, value });
        }}
        onSave={saveNote}
      />

      {tracksReleases ? (
        <MyVersionRow
          id={ids.version}
          versionDraft={versionDraft}
          versionDirty={versionDraft.trim() !== (currentVersion ?? "")}
          currentVersion={currentVersion}
          versionStatus={versionStatus}
          pending={pending}
          onChange={(value) => {
            setVersionEdit({ base: currentVersion, value });
          }}
          onSave={saveVersion}
          onClear={clearVersion}
        />
      ) : null}
    </div>
  );
};
