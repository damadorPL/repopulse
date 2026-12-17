"use client";

import { PlusIcon, XIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { startTransition, useActionState, useId, useState } from "react";
import type { ReactNode } from "react";
import { toast } from "sonner";

import { WatchedPathsPicker } from "@/components/repositories/watched-paths-picker";
import { Input } from "@/components/ui/input";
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
import {
  COMMIT_PREFIX_MAX_LENGTH,
  DEPS_NOTIFICATION_LEVEL_OPTIONS,
  formatAllowBreakingRule,
  formatIgnoreRule,
  GROUP_MODE_OPTIONS,
  MANIFEST_PATH_SUGGESTIONS,
  MAX_IGNORE_RULES,
  MAX_MANIFESTS_PER_PROJECT,
  MAX_OPEN_PRS_MAX,
  MIN_RELEASE_AGE_DAYS_MAX,
  RANGE_STRATEGY_OPTIONS,
  SCAN_INTERVAL_OPTIONS,
  UPDATE_LEVEL_OPTIONS,
  UPDATE_MODE_OPTIONS,
} from "@/lib/dependency-settings";
import type {
  AllowBreakingRuleValue,
  DepsGroupModeValue,
  DepsRangeStrategyValue,
  DepsUpdateLevelValue,
  DepsUpdateModeValue,
  IgnoreRuleValue,
} from "@/lib/dependency-settings";
import type { NotificationLevelValue } from "@/lib/subscription-settings";
import { cn } from "@/lib/utils";
import {
  allowBreakingDependencyAction,
  ignoreDependencyAction,
  removeAllowBreakingRuleAction,
  removeIgnoreRuleAction,
  updateDependencyProjectSettingsAction,
} from "@/server/actions/dependencies";
import type { AvailableGitHubApp } from "@/server/queries/dependencies";

export interface DependencySettingsValues {
  githubAppId: number | null;
  updateMode: DepsUpdateModeValue;
  maxUpdateLevel: DepsUpdateLevelValue;
  includePrereleases: boolean;
  minReleaseAgeDays: number;
  groupMode: DepsGroupModeValue;
  rangeStrategy: DepsRangeStrategyValue;
  maxOpenPrs: number;
  scanIntervalHours: number;
  notificationLevel: NotificationLevelValue;
  manifestPaths: string[];
  commitPrefix: string;
}

const SETTINGS_KEYS = [
  "githubAppId",
  "updateMode",
  "maxUpdateLevel",
  "includePrereleases",
  "minReleaseAgeDays",
  "groupMode",
  "rangeStrategy",
  "maxOpenPrs",
  "scanIntervalHours",
  "notificationLevel",
  "manifestPaths",
  "commitPrefix",
] as const satisfies readonly (keyof DependencySettingsValues)[];

const Row = ({
  label,
  htmlFor,
  hint,
  children,
}: {
  label: string;
  htmlFor?: string;
  hint?: ReactNode;
  children: ReactNode;
}) => (
  <div className="grid gap-1.5 sm:grid-cols-[14rem_1fr] sm:items-start sm:gap-4">
    <div>
      <Label htmlFor={htmlFor}>{label}</Label>
      {hint !== undefined && hint !== null && hint !== "" ? (
        <p className="mt-1 text-xs text-muted-foreground">{hint}</p>
      ) : null}
    </div>
    <div className="grid gap-1.5">{children}</div>
  </div>
);

const OptionSelect = <T extends string | number>({
  id,
  value,
  onChange,
  options,
  disabled,
  isDisabled,
}: {
  id: string;
  value: T;
  onChange: (value: T) => void;
  options: readonly { value: T; label: string }[];
  disabled?: boolean;
  isDisabled?: (value: T) => boolean;
}) => (
  <Select
    value={String(value)}
    onValueChange={(next) => {
      const option = options.find((o) => String(o.value) === next);
      if (option) {
        onChange(option.value);
      }
    }}
    disabled={disabled}
  >
    <SelectTrigger id={id} className="w-full sm:w-72">
      <SelectValue />
    </SelectTrigger>
    <SelectContent>
      {options.map((option) => (
        <SelectItem
          key={String(option.value)}
          value={String(option.value)}
          disabled={isDisabled?.(option.value)}
        >
          {option.label}
        </SelectItem>
      ))}
    </SelectContent>
  </Select>
);

const samePaths = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((value, index) => value === b[index]);

const assignChanged = <K extends keyof DependencySettingsValues>(
  target: Partial<DependencySettingsValues>,
  key: K,
  value: DependencySettingsValues[K],
) => {
  target[key] = value;
};

const validateAndDiffDependencySettings = (
  form: DependencySettingsValues,
  values: DependencySettingsValues,
  ageText: string,
  prsText: string,
  pathsDraft: string,
): { ok: false; error: string } | { ok: true; changed: Partial<DependencySettingsValues> } => {
  const minReleaseAgeDays = Number(ageText);
  const maxOpenPrs = Number(prsText);
  if (
    !Number.isInteger(minReleaseAgeDays) ||
    minReleaseAgeDays < 0 ||
    minReleaseAgeDays > MIN_RELEASE_AGE_DAYS_MAX
  ) {
    return {
      ok: false,
      error: `The minimum release age is a whole number of days from 0 to ${MIN_RELEASE_AGE_DAYS_MAX}.`,
    };
  }
  if (!Number.isInteger(maxOpenPrs) || maxOpenPrs < 1 || maxOpenPrs > MAX_OPEN_PRS_MAX) {
    return {
      ok: false,
      error: `Open pull requests: a whole number from 1 to ${MAX_OPEN_PRS_MAX}.`,
    };
  }
  const manifestPaths = pathsDraft.trim()
    ? [...form.manifestPaths, pathsDraft.trim()]
    : form.manifestPaths;
  const next = { ...form, minReleaseAgeDays, maxOpenPrs, manifestPaths };
  const changed: Partial<DependencySettingsValues> = {};
  for (const key of SETTINGS_KEYS) {
    const same =
      key === "manifestPaths"
        ? samePaths(next.manifestPaths, values.manifestPaths)
        : next[key] === values[key];
    if (!same) {
      assignChanged(changed, key, next[key]);
    }
  }
  return { ok: true, changed };
};

const UpdatePolicySection = ({
  id,
  form,
  savedUpdateMode,
  prModeReason,
  availableApps,
  ageText,
  pending,
  onSet,
  onAgeTextChange,
}: {
  id: string;
  form: DependencySettingsValues;
  savedUpdateMode: DepsUpdateModeValue;
  prModeReason: string | null;
  availableApps: readonly AvailableGitHubApp[];
  ageText: string;
  pending: boolean;
  onSet: <K extends keyof DependencySettingsValues>(
    key: K,
    value: DependencySettingsValues[K],
  ) => void;
  onAgeTextChange: (value: string) => void;
}) => (
  <>
    <Row
      label="Updates"
      htmlFor={`${id}-mode`}
      hint={UPDATE_MODE_OPTIONS.find((o) => o.value === form.updateMode)?.hint}
    >
      <OptionSelect
        id={`${id}-mode`}
        value={form.updateMode}
        onChange={(value) => {
          onSet("updateMode", value);
        }}
        options={UPDATE_MODE_OPTIONS}
        disabled={pending}
        isDisabled={(value) =>
          value !== "NOTIFY" && prModeReason !== null && savedUpdateMode === "NOTIFY"
        }
      />
      {prModeReason !== null && prModeReason !== "" && savedUpdateMode === "NOTIFY" ? (
        <p className="text-xs text-muted-foreground">Pull request modes: {prModeReason}</p>
      ) : null}
    </Row>

    {availableApps.length > 1 || form.githubAppId !== null ? (
      <Row
        label="GitHub App"
        htmlFor={`${id}-github-app`}
        hint="Used for private reads and pull requests. Auto-detect checks owner-matched Apps first."
      >
        <Select
          value={form.githubAppId === null ? "auto" : String(form.githubAppId)}
          onValueChange={(next) => {
            onSet("githubAppId", next === "auto" ? null : Number(next));
          }}
          disabled={pending}
        >
          <SelectTrigger id={`${id}-github-app`} className="w-full sm:w-72">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="auto">Auto-detect</SelectItem>
            {availableApps.map((app) => (
              <SelectItem key={app.appId} value={String(app.appId)}>
                {app.slug}
                {app.owner !== null && app.owner !== "" ? ` (${app.owner})` : ""}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Row>
    ) : null}

    <Row
      label="Maximum update level"
      htmlFor={`${id}-level`}
      hint={UPDATE_LEVEL_OPTIONS.find((o) => o.value === form.maxUpdateLevel)?.hint}
    >
      <OptionSelect
        id={`${id}-level`}
        value={form.maxUpdateLevel}
        onChange={(value) => {
          onSet("maxUpdateLevel", value);
        }}
        options={UPDATE_LEVEL_OPTIONS}
        disabled={pending}
      />
    </Row>

    <Row
      label="Pre-releases"
      htmlFor={`${id}-pre`}
      hint="Only when the current version is itself a pre-release of the same line."
    >
      <div className="flex items-center gap-2">
        <Switch
          id={`${id}-pre`}
          checked={form.includePrereleases}
          onCheckedChange={(checked) => {
            onSet("includePrereleases", checked);
          }}
          disabled={pending}
        />
        <span className="text-sm text-muted-foreground">
          {form.includePrereleases ? "Included" : "Ignored"}
        </span>
      </div>
    </Row>

    <Row
      label="Minimum release age"
      htmlFor={`${id}-age`}
      hint="Newer releases are held back, a guard against compromised releases."
    >
      <div className="flex items-center gap-2">
        <Input
          id={`${id}-age`}
          type="number"
          inputMode="numeric"
          min={0}
          max={MIN_RELEASE_AGE_DAYS_MAX}
          value={ageText}
          onChange={(event) => {
            onAgeTextChange(event.target.value);
          }}
          className="w-24"
          disabled={pending}
        />
        <span className="text-sm text-muted-foreground">days</span>
      </div>
    </Row>

    <Row
      label="Range strategy"
      htmlFor={`${id}-range`}
      hint={RANGE_STRATEGY_OPTIONS.find((o) => o.value === form.rangeStrategy)?.hint}
    >
      <OptionSelect
        id={`${id}-range`}
        value={form.rangeStrategy}
        onChange={(value) => {
          onSet("rangeStrategy", value);
        }}
        options={RANGE_STRATEGY_OPTIONS}
        disabled={pending}
      />
    </Row>
  </>
);

const PullRequestSection = ({
  id,
  form,
  prsText,
  prMode,
  pending,
  onSet,
  onPrsTextChange,
}: {
  id: string;
  form: DependencySettingsValues;
  prsText: string;
  prMode: boolean;
  pending: boolean;
  onSet: <K extends keyof DependencySettingsValues>(
    key: K,
    value: DependencySettingsValues[K],
  ) => void;
  onPrsTextChange: (value: string) => void;
}) => (
  <>
    <Row
      label="Grouping"
      htmlFor={`${id}-group`}
      hint={GROUP_MODE_OPTIONS.find((o) => o.value === form.groupMode)?.hint}
    >
      <OptionSelect
        id={`${id}-group`}
        value={form.groupMode}
        onChange={(value) => {
          onSet("groupMode", value);
        }}
        options={GROUP_MODE_OPTIONS}
        disabled={pending}
      />
    </Row>

    <Row
      label="Open pull requests"
      htmlFor={`${id}-prs`}
      hint="At most this many at a time; majors wait last."
    >
      <Input
        id={`${id}-prs`}
        type="number"
        inputMode="numeric"
        min={1}
        max={MAX_OPEN_PRS_MAX}
        value={prsText}
        onChange={(event) => {
          onPrsTextChange(event.target.value);
        }}
        className="w-24"
        disabled={pending || !prMode}
      />
    </Row>

    <Row
      label="Commit prefix"
      htmlFor={`${id}-prefix`}
      hint="Starts every commit message and pull request title."
    >
      <Input
        id={`${id}-prefix`}
        value={form.commitPrefix}
        onChange={(event) => {
          onSet("commitPrefix", event.target.value);
        }}
        maxLength={COMMIT_PREFIX_MAX_LENGTH}
        className="w-full font-mono sm:w-72"
        disabled={pending || !prMode}
      />
    </Row>
  </>
);

const ScheduleAndManifestsSection = ({
  id,
  fullName,
  form,
  pathsDraft,
  suggestions,
  pending,
  onSet,
  onPathsDraftChange,
}: {
  id: string;
  fullName: string;
  form: DependencySettingsValues;
  pathsDraft: string;
  suggestions: string[];
  pending: boolean;
  onSet: <K extends keyof DependencySettingsValues>(
    key: K,
    value: DependencySettingsValues[K],
  ) => void;
  onPathsDraftChange: (draft: string) => void;
}) => (
  <>
    <Row label="Check" htmlFor={`${id}-interval`}>
      <OptionSelect<number>
        id={`${id}-interval`}
        value={form.scanIntervalHours}
        onChange={(value) => {
          onSet("scanIntervalHours", value);
        }}
        options={SCAN_INTERVAL_OPTIONS}
        disabled={pending}
      />
    </Row>

    <Row
      label="Notifications"
      htmlFor={`${id}-notify`}
      hint={DEPS_NOTIFICATION_LEVEL_OPTIONS.find((o) => o.value === form.notificationLevel)?.hint}
    >
      <OptionSelect
        id={`${id}-notify`}
        value={form.notificationLevel}
        onChange={(value) => {
          onSet("notificationLevel", value);
        }}
        options={DEPS_NOTIFICATION_LEVEL_OPTIONS}
        disabled={pending}
      />
    </Row>

    <Row
      label="Manifest paths"
      htmlFor={`${id}-paths`}
      hint={`Empty: every package.json, pnpm-workspace.yaml (catalogs), pyproject.toml and requirements file is detected. At most ${MAX_MANIFESTS_PER_PROJECT}.`}
    >
      <WatchedPathsPicker
        id={`${id}-paths`}
        repo={fullName}
        paths={form.manifestPaths}
        onPathsChange={(paths) => {
          onSet("manifestPaths", paths);
        }}
        draft={pathsDraft}
        onDraftChange={onPathsDraftChange}
      />
      {suggestions.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className="text-muted-foreground">Add:</span>
          {suggestions.map((path) => (
            <button
              key={path}
              type="button"
              onClick={() => {
                onSet("manifestPaths", [...form.manifestPaths, path]);
              }}
              disabled={pending || form.manifestPaths.length >= MAX_MANIFESTS_PER_PROJECT}
              className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono hover:bg-accent"
            >
              <PlusIcon className="size-3" aria-hidden />
              {path}
            </button>
          ))}
        </div>
      ) : null}
    </Row>
  </>
);

/**
 * Project settings: mode, policy, grouping, PR limits, schedule, notifications, manifest
 * paths and commit prefix. Only changed fields are sent. PR modes are disabled with `prModeReason`.
 */
export const DependencySettingsForm = ({
  projectId,
  fullName,
  values,
  prModeReason,
  availableApps,
  detectedManifests,
}: {
  projectId: string;
  fullName: string;
  values: DependencySettingsValues;
  /** Why the PR modes can't be chosen, or `null` (the server re-checks the App and write access). */
  prModeReason: string | null;
  availableApps: readonly AvailableGitHubApp[];
  detectedManifests: string[];
}) => {
  const router = useRouter();
  const id = useId();
  const [form, setForm] = useState<DependencySettingsValues>(() => ({ ...values }));
  const [ageText, setAgeText] = useState(String(values.minReleaseAgeDays));
  const [prsText, setPrsText] = useState(String(values.maxOpenPrs));
  const [pathsDraft, setPathsDraft] = useState("");

  const set = <K extends keyof DependencySettingsValues>(
    key: K,
    value: DependencySettingsValues[K],
  ) => {
    setForm((current) => ({ ...current, [key]: value }));
  };

  const prMode = form.updateMode !== "NOTIFY";
  const manifestPathSet = new Set(form.manifestPaths);
  const suggestions = [...new Set([...detectedManifests, ...MANIFEST_PATH_SUGGESTIONS])]
    .filter((path) => !manifestPathSet.has(path))
    .slice(0, 8);

  const [actionState, formAction, pending] = useActionState(
    async (): Promise<{
      error: string;
      forForm: DependencySettingsValues;
      forAge: string;
      forPrs: string;
      forDraft: string;
    } | null> => {
      const diff = validateAndDiffDependencySettings(form, values, ageText, prsText, pathsDraft);
      if (!diff.ok) {
        return {
          error: diff.error,
          forForm: form,
          forAge: ageText,
          forPrs: prsText,
          forDraft: pathsDraft,
        };
      }
      if (Object.keys(diff.changed).length === 0) {
        toast.info("Nothing changed");
        return null;
      }
      const result = await updateDependencyProjectSettingsAction({
        projectId,
        ...diff.changed,
      });
      if (!result.ok) {
        if (result.error.code === "UNAUTHORIZED") {
          router.push("/login");
        }
        toast.error(result.error.message);
        return {
          error: result.error.message,
          forForm: form,
          forAge: ageText,
          forPrs: prsText,
          forDraft: pathsDraft,
        };
      }
      setPathsDraft("");
      toast.success(`Settings of ${fullName} saved`, {
        description: result.data.rescanQueued
          ? "Re-checking the project with the new policy…"
          : undefined,
      });
      return null;
    },
    null,
  );

  const error =
    actionState !== null &&
    actionState.forForm === form &&
    actionState.forAge === ageText &&
    actionState.forPrs === prsText &&
    actionState.forDraft === pathsDraft
      ? actionState.error
      : null;

  return (
    <form action={formAction} className="grid gap-5">
      <UpdatePolicySection
        id={id}
        form={form}
        savedUpdateMode={values.updateMode}
        prModeReason={prModeReason}
        availableApps={availableApps}
        ageText={ageText}
        pending={pending}
        onSet={set}
        onAgeTextChange={setAgeText}
      />

      <PullRequestSection
        id={id}
        form={form}
        prsText={prsText}
        prMode={prMode}
        pending={pending}
        onSet={set}
        onPrsTextChange={setPrsText}
      />

      <ScheduleAndManifestsSection
        id={id}
        fullName={fullName}
        form={form}
        pathsDraft={pathsDraft}
        suggestions={suggestions}
        pending={pending}
        onSet={set}
        onPathsDraftChange={setPathsDraft}
      />

      {error !== null && error !== "" ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <div>
        <SubmitButton size="sm" pendingLabel="Saving…">
          Save settings
        </SubmitButton>
      </div>
    </form>
  );
};

type IgnoreRuleCommand =
  | { type: "add"; formData: FormData }
  | { type: "remove"; rule: IgnoreRuleValue };

interface IgnoreRulesState {
  error: string | null;
  name: string;
  versions: string;
}

/**
 * Ignore rules: name patterns with `*` at the start and/or end, optionally limited to a
 * version range. Adding applies at once; removing re-checks the project ("Re-checking…").
 */
export const IgnoreRulesEditor = ({
  projectId,
  rules,
}: {
  projectId: string;
  rules: IgnoreRuleValue[];
}) => {
  const router = useRouter();
  const id = useId();

  const [state, dispatch, busy] = useActionState(
    async (prev: IgnoreRulesState, command: IgnoreRuleCommand): Promise<IgnoreRulesState> => {
      if (command.type === "remove") {
        const result = await removeIgnoreRuleAction({
          projectId,
          name: command.rule.name,
          versions: command.rule.versions,
        });
        if (!result.ok) {
          if (result.error.code === "UNAUTHORIZED") {
            router.push("/login");
          }
          toast.error(result.error.message);
          return { ...prev, error: result.error.message };
        }
        toast.success(`Removed “${formatIgnoreRule(command.rule)}”`, {
          description: result.data.rescanQueued ? "Re-checking…" : "The next check applies it.",
        });
        return { ...prev, error: null };
      }

      const rawName = command.formData.get("name");
      const rawVersions = command.formData.get("versions");
      const name = typeof rawName === "string" ? rawName : "";
      const versions = typeof rawVersions === "string" ? rawVersions : "";

      if (!name.trim()) {
        return { error: "Enter a package name or pattern.", name, versions };
      }
      const result = await ignoreDependencyAction({
        projectId,
        name: name.trim(),
        versions: versions.trim() || undefined,
      });
      if (!result.ok) {
        if (result.error.code === "UNAUTHORIZED") {
          router.push("/login");
        }
        toast.error(result.error.message);
        return { error: result.error.message, name, versions };
      }
      let description: string | undefined;
      if (result.data.rescanQueued) {
        description = "Re-checking the project…";
      } else if (result.data.ignored > 0) {
        description = `${result.data.ignored} dependenc${result.data.ignored === 1 ? "y is" : "ies are"} now ignored.`;
      }
      toast.success("Ignore rule added", { description });
      return { error: null, name: "", versions: "" };
    },
    { error: null, name: "", versions: "" },
  );

  const error = state.error;

  return (
    <div className="grid gap-3">
      {rules.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No ignore rules. Use a row&apos;s menu in the table, or add one here.
        </p>
      ) : (
        <ul className="flex flex-wrap gap-1.5">
          {rules.map((rule) => (
            <li
              key={formatIgnoreRule(rule)}
              className="inline-flex items-center gap-1 rounded-full border py-0.5 pr-1 pl-2.5 font-mono text-xs"
            >
              {rule.name}
              {rule.versions !== undefined && rule.versions !== "" ? (
                <span className="text-muted-foreground">{rule.versions}</span>
              ) : null}
              <button
                type="button"
                onClick={() => {
                  startTransition(() => {
                    dispatch({ type: "remove", rule });
                  });
                }}
                disabled={busy}
                className="rounded-full p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                aria-label={`Remove ignore rule ${formatIgnoreRule(rule)}`}
              >
                <XIcon className="size-3" />
              </button>
            </li>
          ))}
        </ul>
      )}
      {rules.length < MAX_IGNORE_RULES ? (
        <form
          action={(formData) => {
            dispatch({ type: "add", formData });
          }}
          className="flex flex-wrap items-end gap-2"
        >
          <div className="grid gap-1">
            <Label htmlFor={`${id}-name`} className="text-xs">
              Package or pattern
            </Label>
            <Input
              id={`${id}-name`}
              name="name"
              defaultValue={state.name}
              placeholder="@types/*"
              className="h-8 w-48 font-mono text-xs"
              maxLength={214}
              disabled={busy}
            />
          </div>
          <div className="grid gap-1">
            <Label htmlFor={`${id}-versions`} className="text-xs">
              Versions (optional)
            </Label>
            <Input
              id={`${id}-versions`}
              name="versions"
              defaultValue={state.versions}
              placeholder=">=3"
              className="h-8 w-32 font-mono text-xs"
              maxLength={256}
              disabled={busy}
            />
          </div>
          <SubmitButton size="sm" variant="outline" disabled={busy} idleIcon={<PlusIcon />}>
            Add rule
          </SubmitButton>
        </form>
      ) : (
        <p className="text-xs text-muted-foreground">At most {MAX_IGNORE_RULES} rules.</p>
      )}
      {error !== null && error !== "" ? (
        <p role="alert" className={cn("text-sm text-destructive")}>
          {error}
        </p>
      ) : null}
    </div>
  );
};

interface AllowBreakingRulesState {
  error: string | null;
  name: string;
  version: string;
}

type AllowBreakingRuleCommand =
  | { type: "remove"; rule: AllowBreakingRuleValue }
  | { type: "add"; formData: FormData };

/**
 * Breaking-update overrides (`allowBreakingRules`): allow a single version once or all future
 * breaking updates for a package/pattern above `maxUpdateLevel`.
 */
export const AllowBreakingRulesEditor = ({
  projectId,
  rules,
}: {
  projectId: string;
  rules: AllowBreakingRuleValue[];
}) => {
  const router = useRouter();
  const id = useId();

  const [state, dispatch, busy] = useActionState(
    async (
      prev: AllowBreakingRulesState,
      command: AllowBreakingRuleCommand,
    ): Promise<AllowBreakingRulesState> => {
      if (command.type === "remove") {
        const result = await removeAllowBreakingRuleAction({
          projectId,
          name: command.rule.name,
          version: command.rule.version,
        });
        if (!result.ok) {
          if (result.error.code === "UNAUTHORIZED") {
            router.push("/login");
          }
          toast.error(result.error.message);
          return { ...prev, error: result.error.message };
        }
        toast.success(`Removed “${formatAllowBreakingRule(command.rule)}”`, {
          description: result.data.rescanQueued ? "Re-checking…" : "The next check applies it.",
        });
        return { ...prev, error: null };
      }

      const rawName = command.formData.get("name");
      const rawVersion = command.formData.get("version");
      const name = typeof rawName === "string" ? rawName : "";
      const version = typeof rawVersion === "string" ? rawVersion : "";

      if (!name.trim()) {
        return { error: "Enter a package name or pattern.", name, version };
      }
      const result = await allowBreakingDependencyAction({
        projectId,
        name: name.trim(),
        version: version.trim() || undefined,
      });
      if (!result.ok) {
        if (result.error.code === "UNAUTHORIZED") {
          router.push("/login");
        }
        toast.error(result.error.message);
        return { error: result.error.message, name, version };
      }
      toast.success("Breaking-update override added", {
        description: result.data.rescanQueued ? "Re-checking the project…" : undefined,
      });
      return { error: null, name: "", version: "" };
    },
    { error: null, name: "", version: "" },
  );

  const error = state.error;

  return (
    <div className="grid gap-3">
      {rules.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No breaking-update overrides. Use a row&apos;s menu on an &ldquo;Above level&rdquo;
          dependency, or add one here.
        </p>
      ) : (
        <ul className="flex flex-wrap gap-1.5">
          {rules.map((rule) => (
            <li
              key={formatAllowBreakingRule(rule)}
              className="inline-flex items-center gap-1 rounded-full border py-0.5 pr-1 pl-2.5 font-mono text-xs"
            >
              {rule.name}
              <span className="text-muted-foreground">
                {rule.version !== undefined && rule.version !== ""
                  ? `${rule.version} once`
                  : "always"}
              </span>
              <button
                type="button"
                onClick={() => {
                  startTransition(() => {
                    dispatch({ type: "remove", rule });
                  });
                }}
                disabled={busy}
                className="rounded-full p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                aria-label={`Remove breaking-update override ${formatAllowBreakingRule(rule)}`}
              >
                <XIcon className="size-3" />
              </button>
            </li>
          ))}
        </ul>
      )}
      {rules.length < MAX_IGNORE_RULES ? (
        <form
          action={(formData) => {
            dispatch({ type: "add", formData });
          }}
          className="flex flex-wrap items-end gap-2"
        >
          <div className="grid gap-1">
            <Label htmlFor={`${id}-name`} className="text-xs">
              Package or pattern
            </Label>
            <Input
              id={`${id}-name`}
              name="name"
              defaultValue={state.name}
              placeholder="oxfmt"
              className="h-8 w-48 font-mono text-xs"
              maxLength={214}
              disabled={busy}
            />
          </div>
          <div className="grid gap-1">
            <Label htmlFor={`${id}-version`} className="text-xs">
              Version once (optional)
            </Label>
            <Input
              id={`${id}-version`}
              name="version"
              defaultValue={state.version}
              placeholder="0.83.0"
              className="h-8 w-32 font-mono text-xs"
              maxLength={128}
              disabled={busy}
            />
          </div>
          <SubmitButton size="sm" variant="outline" disabled={busy} idleIcon={<PlusIcon />}>
            Allow breaking
          </SubmitButton>
        </form>
      ) : (
        <p className="text-xs text-muted-foreground">At most {MAX_IGNORE_RULES} overrides.</p>
      )}
      {error !== null && error !== "" ? (
        <p role="alert" className={cn("text-sm text-destructive")}>
          {error}
        </p>
      ) : null}
    </div>
  );
};
