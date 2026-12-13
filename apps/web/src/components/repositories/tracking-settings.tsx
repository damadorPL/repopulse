"use client";

import { useRouter } from "next/navigation";
import { useActionState, useId, useOptimistic, useState, useTransition } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { SubmitButton } from "@/components/ui/submit-button";
import { Switch } from "@/components/ui/switch";
import { isTrackMode, PATHS_OPTION, TRACK_MODE_OPTIONS } from "@/lib/track-modes";
import type { TrackModeValue } from "@/lib/track-modes";
import { validateWatchedPaths } from "@/lib/watched-paths";
import {
  updateSubscriptionSettingsAction,
  updateTrackModeAction,
} from "@/server/actions/repositories";

import { WatchedPathsPicker } from "./watched-paths-picker";

interface Tracking {
  trackMode: TrackModeValue;
  trackPaths: boolean;
}

const samePaths = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((path, i) => path === b[i]);

const notifyTrackingImports = (
  fullName: string,
  data: { importingPaths: boolean; importingTags: boolean },
) => {
  toast.success(`Tracking of ${fullName} updated`);
  if (data.importingPaths) {
    toast.info(`Importing commits of ${fullName}…`, {
      description: "Recent commits that change the watched paths appear in the feed in a moment.",
    });
  }
  if (data.importingTags) {
    toast.info(`Importing the Git tags of ${fullName}…`, {
      description: "Tags without a GitHub release appear in the feed in a moment.",
    });
  }
};

const WatchedPathsForm = ({
  pathsId,
  fullName,
  enabling,
  paths,
  draft,
  pathsError,
  dirty,
  pending,
  onPathsChange,
  onDraftChange,
  formAction,
  onCancel,
}: {
  pathsId: string;
  fullName: string;
  enabling: boolean;
  paths: string[];
  draft: string;
  pathsError: string | null;
  dirty: boolean;
  pending: boolean;
  onPathsChange: (next: string[]) => void;
  onDraftChange: (next: string) => void;
  formAction: (formData: FormData) => void;
  onCancel: () => void;
}) => {
  const idleSubmitLabel = enabling ? "Save and watch" : "Save paths";
  return (
    <form action={formAction} className="grid gap-2">
      <Label htmlFor={pathsId} className="sr-only">
        Watched files and folders
      </Label>
      <WatchedPathsPicker
        id={pathsId}
        repo={fullName}
        paths={paths}
        onPathsChange={onPathsChange}
        draft={draft}
        onDraftChange={onDraftChange}
        error={pathsError}
        describedBy={`${pathsId}-help`}
      />
      <p id={`${pathsId}-help`} className="text-xs text-muted-foreground">
        Commits on the default branch that change these paths show up in the feed. A folder matches
        every file inside it.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <SubmitButton
          size="sm"
          disabled={pending || !dirty || (paths.length === 0 && !draft.trim())}
          pendingLabel="Saving…"
        >
          {idleSubmitLabel}
        </SubmitButton>
        {dirty ? (
          <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={onCancel}>
            Cancel
          </Button>
        ) : null}
      </div>
    </form>
  );
};

const PrereleaseToggleRow = ({
  id,
  checked,
  pending,
  onChange,
}: {
  id: string;
  checked: boolean;
  pending: boolean;
  onChange: (checked: boolean) => void;
}) => (
  <div className="grid gap-1.5 sm:grid-cols-[14rem_1fr] sm:items-start sm:gap-4">
    <div className="flex items-center gap-2">
      <Switch id={id} checked={checked} onCheckedChange={onChange} disabled={pending} />
      <Label htmlFor={id}>Include pre-releases</Label>
    </div>
    <p className="text-xs text-muted-foreground sm:pt-0.5">
      Alpha, beta and release candidates. Turning this on marks the stored pre-releases among the 10
      newest updates as unread; turning it off removes unread pre-releases from your feed.
    </p>
  </div>
);

const buildWatchedPathsKey = (
  paths: readonly string[],
  draft: string,
  enabling: { mode: TrackModeValue | null } | null,
): string => `${paths.join("\n")}\0${draft}\0${enabling ? (enabling.mode ?? "on") : "off"}`;

const ReleaseModeRow = ({
  id,
  value,
  pending,
  enablingNone,
  hint,
  onChange,
}: {
  id: string;
  value: TrackModeValue;
  pending: boolean;
  enablingNone: boolean;
  hint: string | undefined;
  onChange: (value: string) => void;
}) => (
  <div className="grid gap-1.5 sm:grid-cols-[14rem_1fr] sm:items-start sm:gap-4">
    <div>
      <Label htmlFor={id}>Releases</Label>
      <p className="mt-1 text-xs text-muted-foreground">
        What the feed shows of this repository&apos;s releases.
      </p>
    </div>
    <div className="grid gap-1.5">
      <Select value={value} onValueChange={onChange} disabled={pending}>
        <SelectTrigger id={id} className="w-full sm:w-64">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {TRACK_MODE_OPTIONS.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p className="text-xs text-muted-foreground">
        {enablingNone ? "Add watched paths below to save “No releases”." : hint}
      </p>
    </div>
  </div>
);

const useWatchedPathsEditor = ({
  watchedPaths,
  enabling,
  trackMode,
  onSave,
}: {
  watchedPaths: string[];
  enabling: { mode: TrackModeValue | null } | null;
  trackMode: TrackModeValue;
  onSave: (next: Tracking, nextPaths: string[]) => Promise<string | null>;
}) => {
  const [pathsEdit, setPathsEdit] = useState<{
    base: string[];
    paths: string[];
    draft: string;
  } | null>(null);

  // Server data changed (saved here or elsewhere): start the editor from it again.
  const isCurrentEdit = pathsEdit !== null && samePaths(pathsEdit.base, watchedPaths);
  const paths = isCurrentEdit ? pathsEdit.paths : watchedPaths;
  const draft = isCurrentEdit ? pathsEdit.draft : "";

  const setPaths = (nextPaths: string[]) => {
    setPathsEdit((current) => ({
      base: watchedPaths,
      paths: nextPaths,
      draft: current !== null && samePaths(current.base, watchedPaths) ? current.draft : "",
    }));
  };

  const setDraft = (nextDraft: string) => {
    setPathsEdit((current) => ({
      base: watchedPaths,
      paths:
        current !== null && samePaths(current.base, watchedPaths) ? current.paths : watchedPaths,
      draft: nextDraft,
    }));
  };

  const reset = () => {
    setPathsEdit(null);
  };

  const pathsKey = buildWatchedPathsKey(paths, draft, enabling);

  const [actionState, formAction, pending] = useActionState(
    async (): Promise<{ error: string; forKey: string } | null> => {
      // Include text typed but not yet added as a chip.
      const validation = validateWatchedPaths([...paths, draft]);
      if (!validation.ok) {
        return { error: validation.message, forKey: pathsKey };
      }
      const error = await onSave(
        { trackMode: enabling?.mode ?? trackMode, trackPaths: true },
        validation.paths,
      );
      return error !== null ? { error, forKey: pathsKey } : null;
    },
    null,
  );

  const error = actionState !== null && actionState.forKey === pathsKey ? actionState.error : null;
  const dirty = enabling !== null || !samePaths(paths, watchedPaths) || draft.trim() !== "";

  return { paths, draft, dirty, error, pending, formAction, setPaths, setDraft, reset };
};

const WatchedPathsRow = ({
  switchId,
  pathsId,
  fullName,
  editorOpen,
  enabling,
  locked,
  paths,
  draft,
  pathsError,
  dirty,
  pending,
  onToggle,
  onPathsChange,
  onDraftChange,
  formAction,
  onCancel,
}: {
  switchId: string;
  pathsId: string;
  fullName: string;
  editorOpen: boolean;
  enabling: boolean;
  locked: boolean;
  paths: string[];
  draft: string;
  pathsError: string | null;
  dirty: boolean;
  pending: boolean;
  onToggle: (checked: boolean) => void;
  onPathsChange: (next: string[]) => void;
  onDraftChange: (next: string) => void;
  formAction: (formData: FormData) => void;
  onCancel: () => void;
}) => (
  <div className="grid gap-1.5 sm:grid-cols-[14rem_1fr] sm:items-start sm:gap-4">
    <div>
      <div className="flex items-center gap-2">
        <Switch
          id={switchId}
          checked={editorOpen}
          onCheckedChange={onToggle}
          disabled={pending || locked}
        />
        <Label htmlFor={switchId}>{PATHS_OPTION.label}</Label>
      </div>
      <p className="mt-1 text-xs text-muted-foreground">
        {locked ? "Choose a release mode first to stop watching paths." : PATHS_OPTION.hint}
      </p>
    </div>
    {editorOpen ? (
      <WatchedPathsForm
        pathsId={pathsId}
        fullName={fullName}
        enabling={enabling}
        paths={paths}
        draft={draft}
        pathsError={pathsError}
        dirty={dirty}
        pending={pending}
        onPathsChange={onPathsChange}
        onDraftChange={onDraftChange}
        formAction={formAction}
        onCancel={onCancel}
      />
    ) : (
      <p className="text-sm text-muted-foreground">Off</p>
    )}
  </div>
);

/**
 * The Tracking section of the repository settings page: release mode, "Files / folders"
 * with the watched paths editor inline, and "Include pre-releases". Saves via
 * `updateTrackModeAction` (and pre-releases via `updateSubscriptionSettingsAction`). Something must stay tracked: choosing "No releases" without
 * watched paths, or turning "Files / folders" on, saves together with the paths.
 */
export const TrackingSettings = ({
  subscriptionId,
  fullName,
  trackMode,
  trackPaths,
  watchedPaths,
  includePrereleases,
}: {
  subscriptionId: string;
  fullName: string;
  trackMode: TrackModeValue;
  trackPaths: boolean;
  watchedPaths: string[];
  includePrereleases: boolean;
}) => {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [optimistic, setOptimistic] = useOptimistic<Tracking>({ trackMode, trackPaths });
  const [prereleases, setPrereleases] = useOptimistic(includePrereleases);
  /** The paths editor is open for turning "Files / folders" on (with an optional release mode to save along). */
  const [enabling, setEnabling] = useState<{ mode: TrackModeValue | null } | null>(null);
  const modeId = useId();
  const pathsId = useId();
  const pathsSwitchId = useId();
  const prereleaseId = useId();

  const handleError = (code: string, message: string) => {
    if (code === "UNAUTHORIZED") {
      router.push("/login");
    }
    toast.error(message);
  };

  const saveTracking = async (
    next: Tracking,
    nextPaths?: string[],
    onDone?: () => void,
  ): Promise<string | null> => {
    setOptimistic(next);
    const result = await updateTrackModeAction({
      subscriptionId,
      ...next,
      ...(nextPaths ? { watchedPaths: nextPaths } : {}),
    });
    if (!result.ok) {
      handleError(result.error.code, result.error.message);
      return result.error.message;
    }
    onDone?.();
    notifyTrackingImports(fullName, result.data);
    return null;
  };

  const pathsEditor = useWatchedPathsEditor({
    watchedPaths,
    enabling,
    trackMode: optimistic.trackMode,
    onSave: async (next, nextPaths) =>
      await saveTracking(next, nextPaths, () => {
        setEnabling(null);
      }),
  });

  const save = (next: Tracking, nextPaths?: string[], onDone?: () => void) => {
    startTransition(async () => {
      await saveTracking(next, nextPaths, onDone);
    });
  };

  const changeMode = (value: string) => {
    if (!isTrackMode(value) || value === optimistic.trackMode) {
      return;
    }
    // "No releases" alone would track nothing: ask for paths first.
    if (value === "NONE" && !optimistic.trackPaths) {
      setEnabling({ mode: "NONE" });
      return;
    }
    save({ ...optimistic, trackMode: value });
  };

  const togglePaths = (checked: boolean) => {
    if (checked) {
      setEnabling({ mode: null });
      pathsEditor.reset();
      return;
    }
    if (enabling) {
      setEnabling(null);
      return;
    }
    save({ ...optimistic, trackPaths: false });
  };

  const togglePrereleases = (checked: boolean) => {
    startTransition(async () => {
      setPrereleases(checked);
      const result = await updateSubscriptionSettingsAction({
        subscriptionId,
        includePrereleases: checked,
      });
      if (!result.ok) {
        handleError(result.error.code, result.error.message);
        return;
      }
      toast.success(
        checked
          ? `Pre-releases of ${fullName} now show in your feed`
          : `Pre-releases of ${fullName} are hidden`,
      );
    });
  };

  const anyPending = pending || pathsEditor.pending;
  const editorOpen = optimistic.trackPaths || enabling !== null;
  const pathsLocked = optimistic.trackPaths && optimistic.trackMode === "NONE";
  const modeOption = TRACK_MODE_OPTIONS.find((option) => option.value === optimistic.trackMode);

  return (
    <div className="grid gap-5">
      <ReleaseModeRow
        id={modeId}
        value={enabling?.mode ?? optimistic.trackMode}
        pending={anyPending}
        enablingNone={enabling?.mode === "NONE"}
        hint={modeOption?.hint}
        onChange={changeMode}
      />

      <WatchedPathsRow
        switchId={pathsSwitchId}
        pathsId={pathsId}
        fullName={fullName}
        editorOpen={editorOpen}
        enabling={enabling !== null}
        locked={pathsLocked}
        paths={pathsEditor.paths}
        draft={pathsEditor.draft}
        pathsError={pathsEditor.error}
        dirty={pathsEditor.dirty}
        pending={anyPending}
        onToggle={togglePaths}
        onPathsChange={pathsEditor.setPaths}
        onDraftChange={pathsEditor.setDraft}
        formAction={pathsEditor.formAction}
        onCancel={() => {
          setEnabling(null);
          pathsEditor.reset();
        }}
      />

      {optimistic.trackMode === "NONE" ? null : (
        <PrereleaseToggleRow
          id={prereleaseId}
          checked={prereleases}
          pending={anyPending}
          onChange={togglePrereleases}
        />
      )}
    </div>
  );
};
