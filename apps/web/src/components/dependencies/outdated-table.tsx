"use client";

import {
  ArrowUpCircleIcon,
  BanIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  FileTextIcon,
  RssIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { useDeferredValue, useState, useTransition } from "react";
import { toast } from "sonner";

import { RelativeTime } from "@/components/feed/relative-time";
import { SemverBadge } from "@/components/feed/semver-badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { filterUpdateRows } from "@/lib/dependency-list-filters";
import type { UpdateTableFilters } from "@/lib/dependency-list-filters";
import {
  changelogUrl,
  DEPENDENCY_KINDS,
  DEPENDENCY_UPDATE_STATUSES,
  githubRepoFromUrl,
  KIND_LABELS,
  registryUrl,
  STATUS_META,
  statusExplanation,
} from "@/lib/dependency-settings";
import type { DependencyUpdateStatusValue } from "@/lib/dependency-settings";
import { cn } from "@/lib/utils";
import {
  allowBreakingDependencyAction,
  ignoreDependencyAction,
} from "@/server/actions/dependencies";
import { addRepositoryAction } from "@/server/actions/repositories";
import type { DependencyManifestView, DependencyUpdateView } from "@/server/queries/dependencies";

const ALL = "__all__";

const STATUS_RANK: Record<DependencyUpdateStatusValue, number> = {
  OUTDATED: 0,
  TOO_NEW: 1,
  BLOCKED_BY_RANGE: 2,
  ABOVE_LEVEL: 3,
  DISMISSED: 4,
  IGNORED: 5,
  UNSUPPORTED_SOURCE: 6,
};

const STATUS_TONE: Record<DependencyUpdateStatusValue, string> = {
  OUTDATED: "text-foreground font-medium",
  TOO_NEW: "text-amber-700 dark:text-amber-400",
  BLOCKED_BY_RANGE: "text-amber-700 dark:text-amber-400",
  ABOVE_LEVEL: "text-muted-foreground",
  DISMISSED: "text-muted-foreground",
  IGNORED: "text-muted-foreground",
  UNSUPPORTED_SOURCE: "text-muted-foreground",
};

const FilterSelect = <T extends string>({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: T | undefined;
  onChange: (value: T | undefined) => void;
  options: readonly { value: T; label: string }[];
}) => (
  <Select
    value={value ?? ALL}
    onValueChange={(next) => {
      const matched = options.find((option) => option.value === next);
      onChange(matched?.value);
    }}
  >
    <SelectTrigger className="h-8 w-auto min-w-32 text-xs" aria-label={label}>
      <SelectValue />
    </SelectTrigger>
    <SelectContent>
      <SelectItem value={ALL}>All {label.toLowerCase()}</SelectItem>
      {options.map((option) => (
        <SelectItem key={option.value} value={option.value}>
          {option.label}
        </SelectItem>
      ))}
    </SelectContent>
  </Select>
);

const Version = ({ value, className }: { value: string | null; className?: string }) =>
  value !== null && value !== "" ? (
    <code className={cn("font-mono text-xs", className)}>{value}</code>
  ) : (
    <span className="text-muted-foreground">—</span>
  );

const ECOSYSTEM_REGISTRY_LABELS: Record<string, string> = {
  NPM: "npm",
  PYPI: "PyPI",
  DOCKER: "Docker",
};

const menuButtonClass = "flex items-center gap-2 rounded-sm px-2 py-1.5 text-left hover:bg-accent";

const useDependencyRowActions = ({
  projectId,
  row,
  onUnauthorized,
  onTracked,
}: {
  projectId: string;
  row: DependencyUpdateView;
  onUnauthorized: () => void;
  onTracked: () => void;
}) => {
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const source = githubRepoFromUrl(row.sourceRepoUrl);

  const handleActionError = (code: string, message: string) => {
    if (code === "UNAUTHORIZED") {
      onUnauthorized();
    }
    toast.error(message);
  };

  const ignore = (versions?: string) => {
    startTransition(async () => {
      const result = await ignoreDependencyAction({ projectId, name: row.name, versions });
      if (!result.ok) {
        handleActionError(result.error.code, result.error.message);
        return;
      }
      setOpen(false);
      toast.success(
        versions !== undefined && versions !== ""
          ? `Ignoring ${row.name} ${versions}`
          : `Ignoring ${row.name}`,
        {
          description: result.data.rescanQueued
            ? "Re-checking the project for other versions…"
            : "Remove the rule in Settings to undo.",
        },
      );
    });
  };

  const track = () => {
    if (!source) {
      return;
    }
    startTransition(async () => {
      const result = await addRepositoryAction({
        repoUrlOrSlug: source.fullName,
        includePrereleases: false,
        tagIds: [],
      });
      if (!result.ok) {
        handleActionError(result.error.code, result.error.message);
        return;
      }
      setOpen(false);
      toast.success(`Tracking the releases of ${result.data.fullName}`);
      onTracked();
    });
  };

  const allowBreaking = (targetVersion?: string) => {
    startTransition(async () => {
      const result = await allowBreakingDependencyAction({
        projectId,
        name: row.name,
        version: targetVersion,
      });
      if (!result.ok) {
        handleActionError(result.error.code, result.error.message);
        return;
      }
      setOpen(false);
      toast.success(
        targetVersion !== undefined && targetVersion !== ""
          ? `Allowing ${row.name} ${targetVersion} once`
          : `Always allowing breaking updates for ${row.name}`,
        {
          description: result.data.rescanQueued
            ? "Re-checking the project…"
            : "Manage overrides in Settings.",
        },
      );
    });
  };

  return {
    open,
    setOpen,
    pending,
    source,
    ignore,
    track,
    allowBreaking,
  };
};

const RowMutationActions = ({
  row,
  version,
  pending,
  onAllowBreaking,
  onIgnore,
}: {
  row: DependencyUpdateView;
  version: string | null;
  pending: boolean;
  onAllowBreaking: (targetVersion?: string) => void;
  onIgnore: (versions?: string) => void;
}) => {
  const hasVersion = version !== null && version !== "";
  const canIgnore = row.status !== "IGNORED" && row.status !== "UNSUPPORTED_SOURCE";
  const canAllowBreaking = row.status === "ABOVE_LEVEL";

  return (
    <>
      {canAllowBreaking && hasVersion ? (
        <button
          type="button"
          className={menuButtonClass}
          onClick={() => {
            onAllowBreaking(version);
          }}
          disabled={pending}
        >
          <ArrowUpCircleIcon className="size-4 text-muted-foreground" aria-hidden />
          Allow {version} once
        </button>
      ) : null}
      {canAllowBreaking ? (
        <button
          type="button"
          className={menuButtonClass}
          onClick={() => {
            onAllowBreaking();
          }}
          disabled={pending}
        >
          <ShieldCheckIcon className="size-4 text-muted-foreground" aria-hidden />
          Always allow breaking updates
        </button>
      ) : null}
      {canIgnore && hasVersion ? (
        <button
          type="button"
          className={menuButtonClass}
          onClick={() => {
            onIgnore(row.ecosystem === "PYPI" ? `==${version}` : version);
          }}
          disabled={pending}
        >
          <BanIcon className="size-4 text-muted-foreground" aria-hidden />
          Ignore {version}
        </button>
      ) : null}
      {canIgnore ? (
        <button
          type="button"
          className={menuButtonClass}
          onClick={() => {
            onIgnore();
          }}
          disabled={pending}
        >
          <BanIcon className="size-4 text-muted-foreground" aria-hidden />
          Ignore {row.name}
        </button>
      ) : null}
    </>
  );
};

const RowExternalLinks = ({ row }: { row: DependencyUpdateView }) => {
  const changelog = changelogUrl(row.sourceRepoUrl);
  const registryLabel = ECOSYSTEM_REGISTRY_LABELS[row.ecosystem] ?? "GitHub";

  return (
    <>
      {changelog !== null && changelog !== "" ? (
        <a
          href={changelog}
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center gap-2 rounded-sm px-2 py-1.5 hover:bg-accent"
        >
          <FileTextIcon className="size-4 text-muted-foreground" aria-hidden />
          Changelog
          <ExternalLinkIcon className="ml-auto size-3.5 text-muted-foreground" aria-hidden />
        </a>
      ) : null}
      <a
        href={registryUrl(row.ecosystem, row.name)}
        target="_blank"
        rel="noopener noreferrer"
        className="flex items-center gap-2 rounded-sm px-2 py-1.5 hover:bg-accent"
      >
        <ExternalLinkIcon className="size-4 text-muted-foreground" aria-hidden />
        {registryLabel} page
      </a>
    </>
  );
};

/** Row actions: ignore this version / the dependency, changelog, and "Track releases" (the bridge back to the feed). */
const RowActions = ({
  projectId,
  row,
  tracked,
  onUnauthorized,
  onTracked,
}: {
  projectId: string;
  row: DependencyUpdateView;
  /** The dependency's source repository is already tracked (or unknown). */
  tracked: boolean;
  onUnauthorized: () => void;
  onTracked: () => void;
}) => {
  const { open, setOpen, pending, source, ignore, track, allowBreaking } = useDependencyRowActions({
    projectId,
    row,
    onUnauthorized,
    onTracked,
  });
  const version = row.targetVersion ?? row.latestVersion;
  const trackableSourceName = source && !tracked ? source.fullName : null;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={`Actions for ${row.name}`}
          disabled={pending}
        >
          <EllipsisIcon />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-60 p-1">
        <div className="grid text-sm">
          <RowMutationActions
            row={row}
            version={version}
            pending={pending}
            onAllowBreaking={allowBreaking}
            onIgnore={ignore}
          />
          <RowExternalLinks row={row} />
          {trackableSourceName !== null ? (
            <button type="button" className={menuButtonClass} onClick={track} disabled={pending}>
              <RssIcon className="size-4 text-muted-foreground" aria-hidden />
              Track releases of {trackableSourceName}
            </button>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
};

/**
 * The outdated table of a project, grouped by manifest, with level / kind / ecosystem /
 * status filters (client state) and row actions.
 */
export const OutdatedTable = ({
  projectId,
  rows,
  manifests,
  minReleaseAgeDays,
  trackedFullNames,
}: {
  projectId: string;
  rows: DependencyUpdateView[];
  manifests: DependencyManifestView[];
  minReleaseAgeDays: number;
  trackedFullNames: string[];
}) => {
  const router = useRouter();
  const [filters, setFilters] = useState<UpdateTableFilters>({});
  const deferredFilters = useDeferredValue(filters);
  const tracked = new Set(trackedFullNames);
  const ecosystems = [...new Set(rows.map((r) => r.ecosystem))];
  const shown = filterUpdateRows(rows, deferredFilters);
  const byManifest = manifests
    .map((manifest) => ({
      manifest,
      rows: shown
        .filter((row) => row.manifestId === manifest.id)
        .toSorted(
          (a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || a.name.localeCompare(b.name),
        ),
    }))
    .filter((group) => group.rows.length > 0);

  const onUnauthorized = () => {
    router.push("/login");
  };
  const onTracked = () => {
    router.refresh();
  };
  const set = (patch: Partial<UpdateTableFilters>) => {
    setFilters((current) => ({ ...current, ...patch }));
  };
  const active =
    filters.level !== undefined ||
    filters.kind !== undefined ||
    filters.ecosystem !== undefined ||
    filters.status !== undefined ||
    (filters.q !== undefined && filters.q.length > 0);

  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="search"
          value={filters.q ?? ""}
          onChange={(event) => {
            set({ q: event.target.value || undefined });
          }}
          placeholder="Filter by name"
          aria-label="Filter dependencies by name"
          className="h-8 w-44 text-xs"
          maxLength={100}
        />
        <FilterSelect
          label="Levels"
          value={filters.level}
          onChange={(level) => {
            set({ level });
          }}
          options={[
            { value: "MAJOR", label: "Major" },
            { value: "MINOR", label: "Minor" },
            { value: "PATCH", label: "Patch" },
            { value: "OTHER", label: "Other" },
          ]}
        />
        <FilterSelect
          label="Kinds"
          value={filters.kind}
          onChange={(kind) => {
            set({ kind });
          }}
          options={DEPENDENCY_KINDS.map((kind) => ({ value: kind, label: KIND_LABELS[kind] }))}
        />
        {ecosystems.length > 1 ? (
          <FilterSelect
            label="Ecosystems"
            value={filters.ecosystem}
            onChange={(ecosystem) => {
              set({ ecosystem });
            }}
            options={[
              { value: "NPM", label: "npm" },
              { value: "PYPI", label: "PyPI" },
              { value: "DOCKER", label: "Docker" },
              { value: "GITHUB_ACTIONS", label: "GitHub Actions" },
            ]}
          />
        ) : null}
        <FilterSelect
          label="Statuses"
          value={filters.status}
          onChange={(status) => {
            set({ status });
          }}
          options={DEPENDENCY_UPDATE_STATUSES.map((status) => ({
            value: status,
            label: STATUS_META[status].label,
          }))}
        />
        {active ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setFilters({});
            }}
          >
            Clear
          </Button>
        ) : null}
        <span className="ml-auto text-xs text-muted-foreground" aria-live="polite">
          {shown.length} of {rows.length}
        </span>
      </div>

      {byManifest.length === 0 ? (
        <p className="rounded-md border border-dashed px-4 py-6 text-center text-sm text-muted-foreground">
          {rows.length === 0
            ? "Every dependency is up to date."
            : "No dependency matches these filters."}
        </p>
      ) : (
        byManifest.map(({ manifest, rows: manifestRows }) => (
          <div key={manifest.id} className="overflow-x-auto rounded-md border">
            <p className="border-b bg-muted/40 px-3 py-2 font-mono text-xs">{manifest.path}</p>
            <table
              className="w-full min-w-4xl text-sm"
              aria-label={`Dependency updates for ${manifest.path}`}
            >
              <thead className="text-left text-xs text-muted-foreground">
                <tr className="border-b">
                  <th className="px-3 py-2 font-medium">Name</th>
                  <th className="p-2 font-medium">Kind</th>
                  <th className="p-2 font-medium">Declared</th>
                  <th className="p-2 font-medium">Current</th>
                  <th className="p-2 font-medium">Wanted</th>
                  <th className="p-2 font-medium">Target</th>
                  <th className="p-2 font-medium">Latest</th>
                  <th className="p-2 font-medium">Level</th>
                  <th className="p-2 font-medium">Released</th>
                  <th className="p-2 font-medium">Status</th>
                  <th className="p-2">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {manifestRows.map((row) => {
                  const explanation = statusExplanation(row, minReleaseAgeDays);
                  const source = githubRepoFromUrl(row.sourceRepoUrl);
                  return (
                    <tr
                      key={row.id}
                      className="align-top [contain-intrinsic-size:auto_48px] [content-visibility:auto]"
                    >
                      <td className="px-3 py-2">
                        <a
                          href={registryUrl(row.ecosystem, row.name)}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="font-mono text-xs font-medium hover:underline"
                        >
                          {row.name}
                        </a>
                      </td>
                      <td className="p-2 text-xs text-muted-foreground">
                        {KIND_LABELS[row.kind]}
                        {row.group ? <span className="block font-mono">{row.group}</span> : null}
                      </td>
                      <td className="p-2">
                        <Version value={row.declared || null} className="text-muted-foreground" />
                      </td>
                      <td className="p-2">
                        <Version value={row.currentVersion} />
                      </td>
                      <td className="p-2">
                        <Version value={row.wantedVersion} />
                      </td>
                      <td className="p-2">
                        <Version value={row.targetVersion} className="font-semibold" />
                      </td>
                      <td className="p-2">
                        <Version value={row.latestVersion} />
                      </td>
                      <td className="p-2">{row.level ? <SemverBadge type={row.level} /> : null}</td>
                      <td className="p-2 text-xs text-muted-foreground">
                        {row.targetReleasedAt ? <RelativeTime date={row.targetReleasedAt} /> : "—"}
                      </td>
                      <td className="max-w-56 p-2 text-xs">
                        <span
                          className={STATUS_TONE[row.status]}
                          title={STATUS_META[row.status].hint}
                        >
                          {STATUS_META[row.status].label}
                        </span>
                        {explanation !== null && explanation !== "" ? (
                          <span className="block text-muted-foreground">{explanation}</span>
                        ) : null}
                      </td>
                      <td className="px-2 py-1 text-right">
                        <RowActions
                          projectId={projectId}
                          row={row}
                          tracked={!source || tracked.has(source.fullName.toLowerCase())}
                          onUnauthorized={onUnauthorized}
                          onTracked={onTracked}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ))
      )}
    </div>
  );
};
