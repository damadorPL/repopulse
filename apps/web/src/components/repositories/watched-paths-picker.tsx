"use client";

import {
  ChevronRightIcon,
  CornerLeftUpIcon,
  FileIcon,
  FolderIcon,
  FolderTreeIcon,
  LoaderCircleIcon,
  PlusIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import {
  Component,
  Suspense,
  startTransition,
  use,
  useDeferredValue,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import type { KeyboardEvent, MouseEvent, ReactNode, Ref } from "react";
import { browser } from "react-dom";

import type { RepoTree } from "@repopulse/github";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  addCoveringPath,
  buildRepoPathIndex,
  coveringPath,
  looksLikeRepository,
  rootLabel,
  searchRepoPaths,
} from "@/lib/repo-paths";
import type { PathSuggestion, RepoPathEntry, RepoPathIndex, RepoPathKind } from "@/lib/repo-paths";
import { cn } from "@/lib/utils";
import {
  MAX_WATCHED_PATHS,
  normalizeWatchedPath,
  WATCHED_PATHS_PLACEHOLDER,
} from "@/lib/watched-paths";
import { listRepositoryPathsAction } from "@/server/actions/repositories";

const SUGGESTION_LIMIT = 8;
/** Rows rendered per folder in the browser; larger folders are searched instead. */
const BROWSER_ROW_LIMIT = 300;
const TREE_CACHE_TTL_MS = 5 * 60_000;

const CLIENT_TREE_FETCH = browser("Repository file tree loads in the browser");

// ---- Repository tree loading -------------------------------------------------------------

class TreeFetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TreeFetchError";
  }
}

const treeCache = new Map<string, { at: number; promise: Promise<TreeState> }>();

const trimTrailingSlash = (value: string): string => {
  let end = value.length;
  while (end > 0 && value.charAt(end - 1) === "/") {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
};

const treeKey = (repo: string): string =>
  trimTrailingSlash(
    repo
      .trim()
      .toLowerCase()
      .replace(/\.git$/u, ""),
  );

type TreeState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; tree: RepoTree; index: RepoPathIndex }
  | { status: "error"; message: string };

/** One request per repository per few minutes, shared by every picker on the page. Failures aren't cached. */
const getTreePromise = (repo: string): Promise<TreeState> => {
  const key = treeKey(repo);
  const cached = treeCache.get(key);
  if (cached && Date.now() - cached.at < TREE_CACHE_TTL_MS) {
    return cached.promise;
  }
  const promise = (async (): Promise<TreeState> => {
    try {
      const result = await listRepositoryPathsAction({ repoUrlOrSlug: repo });
      if (!result.ok) {
        treeCache.delete(key);
        throw new TreeFetchError(result.error.message);
      }
      return {
        status: "ready",
        tree: result.data,
        index: buildRepoPathIndex(result.data),
      };
    } catch (error: unknown) {
      treeCache.delete(key);
      if (error instanceof TreeFetchError) {
        throw error;
      }
      throw new TreeFetchError("Could not reach the server.");
    }
  })();
  treeCache.set(key, { at: Date.now(), promise });
  return promise;
};

const useDebouncedRepo = (repo: string | null, debounceMs: number): string | null => {
  const normalized = repo !== null && repo !== "" && looksLikeRepository(repo) ? repo : null;
  const [debounced, setDebounced] = useState<string | null>(null);

  useEffect(() => {
    if (debounceMs <= 0 || normalized === null) {
      return;
    }
    const timer = setTimeout(() => {
      startTransition(() => {
        setDebounced(normalized);
      });
    }, debounceMs);
    return () => {
      clearTimeout(timer);
    };
  }, [normalized, debounceMs]);

  if (debounceMs <= 0) {
    return normalized;
  }
  if (normalized === null || debounced === null) {
    return null;
  }
  return treeKey(debounced) === treeKey(normalized) ? normalized : null;
};

// ---- Picker helpers & subcomponents ------------------------------------------------------

const KindIcon = ({ kind, className }: { kind: RepoPathKind | undefined; className?: string }) => {
  const Icon = kind === "file" ? FileIcon : FolderIcon;
  return <Icon className={cn("size-3.5 shrink-0 text-muted-foreground", className)} aria-hidden />;
};

const Highlighted = ({ text, start, length }: { text: string; start: number; length: number }) => {
  if (start < 0 || length <= 0) {
    return text;
  }
  const end = Math.min(text.length, start + length);
  return (
    <>
      {text.slice(0, start)}
      <mark className="rounded-[2px] bg-unread/20 text-foreground">{text.slice(start, end)}</mark>
      {text.slice(end)}
    </>
  );
};

type Option =
  | { type: "entry"; suggestion: PathSuggestion; covered: string | null }
  | { type: "raw"; path: string };

/** Adds one path; returns an error message instead when it can't be added. */
const addWatchedPath = (
  current: string[],
  raw: string,
): { paths: string[] } | { error: string } => {
  const path = normalizeWatchedPath(raw);
  if (path === null || path === "") {
    return {
      error: `"${raw.trim()}" is not a valid path. Use a path relative to the repository root, like packages/cli.`,
    };
  }
  const covering = coveringPath(path, current);
  if (covering !== null && covering !== "") {
    return { paths: current };
  }
  const next = addCoveringPath(current, path);
  if (next.length > MAX_WATCHED_PATHS) {
    return { error: `Watch at most ${MAX_WATCHED_PATHS} paths.` };
  }
  return { paths: next };
};

const buildPathOptions = (
  index: RepoPathIndex | null,
  query: string,
  normalizedDraft: string | null,
  paths: string[],
): Option[] => {
  if (!index) {
    return [];
  }
  const entries: Option[] = searchRepoPaths(index, query, SUGGESTION_LIMIT).map((suggestion) => ({
    type: "entry",
    suggestion,
    covered: coveringPath(suggestion.path, paths),
  }));
  // Offer the typed text as-is when it isn't an exact match: a path not on the default branch yet.
  const exact = entries.some(
    (option) => option.type === "entry" && option.suggestion.path === normalizedDraft,
  );
  if (
    normalizedDraft !== null &&
    normalizedDraft !== "" &&
    !exact &&
    coveringPath(normalizedDraft, paths) === null
  ) {
    entries.push({ type: "raw", path: normalizedDraft });
  }
  return entries;
};

const commitWatchedPathsText = (
  paths: string[],
  text: string,
): { nextPaths: string[]; rejectedText: string; message: string | null } => {
  let nextPaths = paths;
  const rejected: string[] = [];
  let message: string | null = null;
  for (const entry of text.split(/[\n,]/u)) {
    if (!entry.trim()) {
      continue;
    }
    const result = addWatchedPath(nextPaths, entry);
    if ("error" in result) {
      rejected.push(entry.trim());
      message ??= result.error;
    } else {
      nextPaths = result.paths;
    }
  }
  return { nextPaths, rejectedText: rejected.join(", "), message };
};

const pickerPlaceholder = (atMax: boolean, pathCount: number): string => {
  if (atMax) {
    return `${MAX_WATCHED_PATHS} paths watched`;
  }
  return pathCount > 0 ? "Add another file or folder…" : WATCHED_PATHS_PLACEHOLDER;
};

const handleComboboxKeyDown = (
  event: KeyboardEvent<HTMLInputElement>,
  ctx: {
    optionsCount: number;
    activeOption: Option | undefined;
    showList: boolean;
    draft: string;
    paths: string[];
    setListOpen: (open: boolean) => void;
    setActive: (updater: (current: number) => number) => void;
    choose: (option: Option) => void;
    commitText: (text: string) => void;
    changeDraft: (next: string) => void;
    changePaths: (next: string[]) => void;
  },
) => {
  switch (event.key) {
    case "ArrowDown":
    case "ArrowUp": {
      if (ctx.optionsCount === 0) {
        return;
      }
      event.preventDefault();
      ctx.setListOpen(true);
      const step = event.key === "ArrowDown" ? 1 : -1;
      const count = ctx.optionsCount;
      ctx.setActive((current) => {
        if (current < 0) {
          return step === 1 ? 0 : count - 1;
        }
        return (current + step + count) % count;
      });
      return;
    }
    case "Enter": {
      if (ctx.activeOption) {
        event.preventDefault();
        ctx.choose(ctx.activeOption);
      } else if (ctx.draft.trim()) {
        event.preventDefault();
        ctx.commitText(ctx.draft);
      }
      return;
    }
    case "Tab": {
      if (
        !event.shiftKey &&
        ctx.activeOption?.type === "entry" &&
        ctx.activeOption.suggestion.kind === "dir"
      ) {
        const next = `${ctx.activeOption.suggestion.path}/`;
        if (ctx.draft !== next) {
          event.preventDefault();
          ctx.changeDraft(next);
        }
      }
      return;
    }
    case ",": {
      event.preventDefault();
      ctx.commitText(ctx.draft);
      return;
    }
    case "Backspace": {
      if (ctx.draft === "" && ctx.paths.length > 0) {
        ctx.changePaths(ctx.paths.slice(0, -1));
      }
      return;
    }
    case "Escape": {
      if (ctx.showList) {
        event.preventDefault();
        event.stopPropagation();
        ctx.setListOpen(false);
      }
      break;
    }
    default: {
      break;
    }
  }
};

const WatchedPathChips = ({
  paths,
  tree,
  onRemove,
}: {
  paths: string[];
  tree: TreeState;
  onRemove: (path: string) => void;
}) => {
  if (paths.length === 0) {
    return null;
  }
  const index = tree.status === "ready" ? tree.index : null;
  const checkMissing = index !== null && tree.status === "ready" && !tree.tree.truncated;

  return (
    <ul className="flex flex-wrap gap-1.5" aria-label="Watched paths">
      {paths.map((path) => {
        const kind = index?.kinds.get(path);
        const missing = checkMissing && kind === undefined;
        return (
          <li key={path}>
            <span
              className={cn(
                "inline-flex max-w-full items-center gap-1 rounded-md border bg-secondary py-0.5 pr-0.5 pl-1.5 font-mono text-xs",
                missing && "border-amber-500/40 bg-amber-500/10",
              )}
              title={
                missing ? `${path} is not on the default branch yet. It is still watched.` : path
              }
            >
              <KindIcon kind={kind} />
              <span className="truncate">{path}</span>
              <button
                type="button"
                onClick={() => {
                  onRemove(path);
                }}
                className="rounded-sm p-0.5 text-muted-foreground hover:bg-background hover:text-foreground"
                aria-label={`Stop watching ${path}`}
              >
                <XIcon className="size-3" />
              </button>
            </span>
          </li>
        );
      })}
    </ul>
  );
};

const suggestionRightHint = (
  covered: string | null,
  suggestion: PathSuggestion,
  highlighted: boolean,
): string | null => {
  if (covered !== null && covered !== "") {
    return covered === suggestion.path ? "Watched" : `In ${covered}/`;
  }
  if (highlighted && suggestion.kind === "dir") {
    return "Tab to open";
  }
  return null;
};

const PathSuggestionsList = ({
  listId,
  options,
  active,
  query,
  onSetActive,
  onChoose,
}: {
  listId: string;
  options: Option[];
  active: number;
  query: string;
  onSetActive: (index: number) => void;
  onChoose: (option: Option) => void;
}) => (
  <ul
    id={listId}
    role="listbox"
    aria-label="Matching files and folders"
    className="max-h-56 overflow-y-auto rounded-md border bg-popover p-1 text-xs shadow-sm"
  >
    {options.map((option, position) => {
      const highlighted = position === active;
      const common = {
        id: `${listId}-${position}`,
        onMouseDown: (event: MouseEvent) => {
          event.preventDefault();
        },
        onMouseMove: () => {
          onSetActive(position);
        },
        onClick: () => {
          onChoose(option);
        },
      };
      if (option.type === "raw") {
        return (
          <li
            key="raw"
            role="option"
            aria-selected={highlighted}
            {...common}
            className={cn(
              "flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5",
              highlighted && "bg-accent",
            )}
          >
            <PlusIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="min-w-0 truncate">
              Watch <span className="font-mono">{option.path}</span>
            </span>
            <span className="ml-auto shrink-0 text-muted-foreground">
              not on the default branch
            </span>
          </li>
        );
      }
      const { suggestion, covered } = option;
      const isCovered = covered !== null && covered !== "";
      return (
        <li
          key={suggestion.path}
          role="option"
          aria-selected={highlighted}
          {...common}
          aria-disabled={isCovered ? true : undefined}
          className={cn(
            "flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5",
            highlighted && "bg-accent",
            isCovered && "cursor-default opacity-60",
          )}
        >
          <KindIcon kind={suggestion.kind} />
          <span className="min-w-0 truncate font-mono">
            <Highlighted
              text={suggestion.path}
              start={suggestion.matchStart}
              length={query.length}
            />
            {suggestion.kind === "dir" ? "/" : null}
          </span>
          <span className="ml-auto shrink-0 text-muted-foreground">
            {suggestionRightHint(covered, suggestion, highlighted)}
          </span>
        </li>
      );
    })}
  </ul>
);

const FolderEntryRow = ({
  entry,
  selected,
  covered,
  atMax,
  onToggle,
  onOpenFolder,
}: {
  entry: RepoPathEntry;
  selected: boolean;
  covered: string | null;
  atMax: boolean;
  onToggle: (entry: RepoPathEntry) => void;
  onOpenFolder: (path: string) => void;
}) => {
  const isCovered = covered !== null && covered !== "";
  return (
    <li className="flex items-center gap-2 rounded-sm px-1.5 py-1 hover:bg-accent">
      <Checkbox
        checked={selected || isCovered}
        disabled={isCovered || (!selected && atMax)}
        onCheckedChange={() => {
          onToggle(entry);
        }}
        aria-label={`Watch ${entry.path}`}
        title={isCovered ? `Included in ${covered}/` : undefined}
      />
      {entry.kind === "dir" ? (
        <button
          type="button"
          onClick={() => {
            onOpenFolder(entry.path);
          }}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          aria-label={`Open ${entry.path}`}
        >
          <KindIcon kind="dir" />
          <span className="truncate font-mono">{entry.name}</span>
          <ChevronRightIcon
            className="ml-auto size-3.5 shrink-0 text-muted-foreground"
            aria-hidden
          />
        </button>
      ) : (
        <button
          type="button"
          onClick={() => {
            if (!isCovered && (selected || !atMax)) {
              onToggle(entry);
            }
          }}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          tabIndex={-1}
        >
          <KindIcon kind="file" />
          <span className="truncate font-mono">{entry.name}</span>
        </button>
      )}
    </li>
  );
};

const RepoFolderBrowser = ({
  browserId,
  repo,
  folder,
  index,
  paths,
  atMax,
  onSetFolder,
  onToggleEntry,
}: {
  browserId: string;
  repo: string | null;
  folder: string;
  index: RepoPathIndex;
  paths: string[];
  atMax: boolean;
  onSetFolder: (folder: string) => void;
  onToggleEntry: (entry: RepoPathEntry) => void;
}) => {
  const children = index.children.get(folder) ?? [];
  const folderSegments = folder ? folder.split("/") : [];
  const pathSet = new Set(paths);

  return (
    <div id={browserId} className="rounded-md border text-xs">
      <nav aria-label="Folder" className="flex flex-wrap items-center gap-0.5 border-b px-2 py-1.5">
        <button
          type="button"
          onClick={() => {
            onSetFolder("");
          }}
          className={cn("rounded-sm px-1 hover:bg-accent", folder === "" && "font-medium")}
        >
          {rootLabel(repo)}
        </button>
        {folderSegments.map((segment, position) => {
          const path = folderSegments.slice(0, position + 1).join("/");
          return (
            <span key={path} className="flex items-center gap-0.5">
              <ChevronRightIcon className="size-3 text-muted-foreground" aria-hidden />
              <button
                type="button"
                onClick={() => {
                  onSetFolder(path);
                }}
                className={cn(
                  "rounded-sm px-1 font-mono hover:bg-accent",
                  path === folder && "font-medium",
                )}
                aria-current={path === folder ? "location" : undefined}
              >
                {segment}
              </button>
            </span>
          );
        })}
      </nav>
      <ul className="max-h-60 overflow-y-auto p-1">
        {folder === "" ? null : (
          <li>
            <button
              type="button"
              onClick={() => {
                onSetFolder(folder.includes("/") ? folder.slice(0, folder.lastIndexOf("/")) : "");
              }}
              className="flex w-full items-center gap-2 rounded-sm px-1.5 py-1 text-muted-foreground hover:bg-accent"
            >
              <CornerLeftUpIcon className="size-3.5" aria-hidden />
              Up
            </button>
          </li>
        )}
        {children.slice(0, BROWSER_ROW_LIMIT).map((entry) => {
          const selected = pathSet.has(entry.path);
          const covered = selected ? null : coveringPath(entry.path, paths);
          return (
            <FolderEntryRow
              key={entry.path}
              entry={entry}
              selected={selected}
              covered={covered}
              atMax={atMax}
              onToggle={onToggleEntry}
              onOpenFolder={onSetFolder}
            />
          );
        })}
        {children.length > BROWSER_ROW_LIMIT ? (
          <li className="px-1.5 py-1 text-muted-foreground">
            …and {children.length - BROWSER_ROW_LIMIT} more. Type a name above to find them.
          </li>
        ) : null}
        {children.length === 0 ? (
          <li className="px-1.5 py-1 text-muted-foreground">Empty folder.</li>
        ) : null}
      </ul>
    </div>
  );
};

const TreeStatusMessage = ({ tree }: { tree: TreeState }) => {
  if (tree.status === "idle") {
    return "Enter the repository to browse its files.";
  }
  if (tree.status === "loading") {
    return (
      <span className="inline-flex items-center gap-1.5">
        <LoaderCircleIcon className="size-3 motion-safe:animate-spin" aria-hidden />
        Loading files…
      </span>
    );
  }
  if (tree.status === "error") {
    return `Couldn't list the files: ${tree.message.replace(/\.$/u, "")}. You can still type paths.`;
  }
  return `${tree.tree.dirs.length.toLocaleString("en")} folders, ${tree.tree.files.length.toLocaleString("en")} files on ${tree.tree.defaultBranch}.${
    tree.tree.truncated ? " Large repository: not every file is listed, type any path." : ""
  }`;
};

const PickerStatusBar = ({
  statusId,
  tree,
  pathCount,
  atMax,
}: {
  statusId: string;
  tree: TreeState;
  pathCount: number;
  atMax: boolean;
}) => (
  <p id={statusId} className="flex items-start justify-between gap-3 text-xs text-muted-foreground">
    <span className="min-w-0">
      <TreeStatusMessage tree={tree} />
    </span>
    <span className={cn("shrink-0 tabular-nums", atMax && "text-foreground")}>
      {pathCount}/{MAX_WATCHED_PATHS}
    </span>
  </p>
);

const getActiveOption = (
  showList: boolean,
  active: number,
  options: readonly Option[],
): Option | undefined =>
  showList && active >= 0 && active < options.length ? options[active] : undefined;

const resolveShownError = (
  localError: string | null,
  error?: string | null,
): { shownError: string | null; hasError: boolean } => {
  const shownError = localError ?? error ?? null;
  return { shownError, hasError: shownError !== null && shownError !== "" };
};

const PathComboboxRow = ({
  id,
  inputRef,
  draft,
  showList,
  listId,
  active,
  activeOption,
  hasError,
  statusId,
  errorId,
  describedBy,
  browsing,
  browserId,
  canBrowse,
  placeholder,
  onChangeDraft,
  onKeyDown,
  onFocus,
  onBlur,
  onPasteText,
  onToggleBrowse,
}: {
  id: string;
  inputRef: Ref<HTMLInputElement>;
  draft: string;
  showList: boolean;
  listId: string;
  active: number;
  activeOption: Option | undefined;
  hasError: boolean;
  statusId: string;
  errorId: string;
  describedBy?: string | undefined;
  browsing: boolean;
  browserId: string;
  canBrowse: boolean;
  placeholder: string;
  onChangeDraft: (next: string) => void;
  onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
  onFocus: () => void;
  onBlur: () => void;
  onPasteText: (text: string) => void;
  onToggleBrowse: () => void;
}) => (
  <div className="flex gap-2">
    <div className="relative min-w-0 flex-1">
      <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
      <Input
        ref={inputRef}
        id={id}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={showList}
        aria-controls={listId}
        aria-activedescendant={activeOption ? `${listId}-${active}` : undefined}
        aria-invalid={hasError ? true : undefined}
        aria-describedby={[statusId, hasError ? errorId : null, describedBy]
          .filter(Boolean)
          .join(" ")}
        value={draft}
        onChange={(event) => {
          onChangeDraft(event.target.value);
        }}
        onKeyDown={onKeyDown}
        onFocus={onFocus}
        onBlur={onBlur}
        onPaste={(event) => {
          const text = event.clipboardData.getData("text");
          if (!/[\n,]/u.test(text)) {
            return;
          }
          event.preventDefault();
          onPasteText(`${draft}${text}`);
        }}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
        className="h-8 pl-8 font-mono text-xs"
      />
    </div>
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="h-8 text-xs"
      aria-expanded={browsing}
      aria-controls={browserId}
      disabled={!canBrowse}
      onClick={onToggleBrowse}
    >
      <FolderTreeIcon />
      Browse
    </Button>
  </div>
);

type WatchedPathsPickerContentProps = {
  id: string;
  repo: string | null;
  paths: string[];
  draft: string;
  deferredQuery: string;
  error?: string | null | undefined;
  describedBy?: string | undefined;
  listId: string;
  browserId: string;
  statusId: string;
  errorId: string;
  tree: TreeState;
  listOpen: boolean;
  active: number;
  browsing: boolean;
  folder: string;
  localError: string | null;
  inputRef: Ref<HTMLInputElement>;
  onSetListOpen: (open: boolean) => void;
  onSetActive: (updater: number | ((current: number) => number)) => void;
  onSetBrowsing: (updater: (open: boolean) => boolean) => void;
  onSetFolder: (folder: string) => void;
  onSetLocalError: (error: string | null) => void;
  onPathsChange: (paths: string[]) => void;
  onDraftChange: (draft: string) => void;
};

const WatchedPathsPickerContent = ({
  id,
  repo,
  paths,
  draft,
  deferredQuery,
  error,
  describedBy,
  listId,
  browserId,
  statusId,
  errorId,
  tree,
  listOpen,
  active,
  browsing,
  folder,
  localError,
  inputRef,
  onSetListOpen,
  onSetActive,
  onSetBrowsing,
  onSetFolder,
  onSetLocalError,
  onPathsChange,
  onDraftChange,
}: WatchedPathsPickerContentProps) => {
  const index = tree.status === "ready" ? tree.index : null;
  const atMax = paths.length >= MAX_WATCHED_PATHS;
  const options = buildPathOptions(index, deferredQuery, normalizeWatchedPath(draft), paths);
  const showList = listOpen && options.length > 0;
  const activeOption = getActiveOption(showList, active, options);

  const changePaths = (next: string[]) => {
    onSetLocalError(null);
    onPathsChange(next);
  };

  const changeDraft = (next: string) => {
    onSetLocalError(null);
    onDraftChange(next);
    onSetListOpen(true);
    // Highlight the best match while typing; nothing for an empty query (Enter submits the form).
    onSetActive(next.trim() ? 0 : -1);
  };

  /** Commits typed or pasted text (comma- or newline-separated). Invalid entries stay in the field. */
  const commitText = (text: string): void => {
    const { nextPaths, rejectedText, message } = commitWatchedPathsText(paths, text);
    if (nextPaths !== paths) {
      onPathsChange(nextPaths);
    }
    onDraftChange(rejectedText);
    onSetLocalError(message);
    onSetActive(-1);
  };

  const choose = (option: Option) => {
    if (option.type === "raw") {
      commitText(option.path);
      return;
    }
    if (option.covered === null || option.covered === "") {
      commitText(option.suggestion.path);
    }
  };

  const toggleEntry = (entry: RepoPathEntry) => {
    if (paths.includes(entry.path)) {
      changePaths(paths.filter((path) => path !== entry.path));
      return;
    }
    const result = addWatchedPath(paths, entry.path);
    if ("error" in result) {
      onSetLocalError(result.error);
    } else {
      changePaths(result.paths);
    }
  };

  const { shownError, hasError } = resolveShownError(localError, error);

  return (
    <div className="grid gap-2">
      <WatchedPathChips
        paths={paths}
        tree={tree}
        onRemove={(path) => {
          changePaths(paths.filter((p) => p !== path));
        }}
      />

      <PathComboboxRow
        id={id}
        inputRef={inputRef}
        draft={draft}
        showList={showList}
        listId={listId}
        active={active}
        activeOption={activeOption}
        hasError={hasError}
        statusId={statusId}
        errorId={errorId}
        describedBy={describedBy}
        browsing={browsing}
        browserId={browserId}
        canBrowse={index !== null}
        placeholder={pickerPlaceholder(atMax, paths.length)}
        onChangeDraft={changeDraft}
        onKeyDown={(event) => {
          handleComboboxKeyDown(event, {
            optionsCount: options.length,
            activeOption,
            showList,
            draft,
            paths,
            setListOpen: onSetListOpen,
            setActive: onSetActive,
            choose,
            commitText,
            changeDraft,
            changePaths,
          });
        }}
        onFocus={() => {
          onSetListOpen(true);
        }}
        onBlur={() => {
          onSetListOpen(false);
        }}
        onPasteText={commitText}
        onToggleBrowse={() => {
          onSetBrowsing((open) => !open);
        }}
      />

      {showList ? (
        <PathSuggestionsList
          listId={listId}
          options={options}
          active={active}
          query={deferredQuery}
          onSetActive={onSetActive}
          onChoose={choose}
        />
      ) : null}

      {browsing && index ? (
        <RepoFolderBrowser
          browserId={browserId}
          repo={repo}
          folder={folder}
          index={index}
          paths={paths}
          atMax={atMax}
          onSetFolder={onSetFolder}
          onToggleEntry={toggleEntry}
        />
      ) : null}

      <PickerStatusBar statusId={statusId} tree={tree} pathCount={paths.length} atMax={atMax} />

      {hasError ? (
        <p id={errorId} role="alert" className="text-xs text-destructive">
          {shownError}
        </p>
      ) : null}
    </div>
  );
};

interface TreeErrorBoundaryProps {
  resetKey: string;
  renderFallback: (message: string) => ReactNode;
  children: ReactNode;
}

interface TreeErrorBoundaryState {
  resetKey: string;
  errorMessage: string | null;
}

class TreeErrorBoundary extends Component<TreeErrorBoundaryProps, TreeErrorBoundaryState> {
  constructor(props: TreeErrorBoundaryProps) {
    super(props);
    this.state = { resetKey: props.resetKey, errorMessage: null };
  }

  static getDerivedStateFromProps(
    props: TreeErrorBoundaryProps,
    state: TreeErrorBoundaryState,
  ): Partial<TreeErrorBoundaryState> | null {
    return props.resetKey !== state.resetKey
      ? { resetKey: props.resetKey, errorMessage: null }
      : null;
  }

  static getDerivedStateFromError(error: unknown): Partial<TreeErrorBoundaryState> {
    return {
      errorMessage: error instanceof Error ? error.message : "Could not reach the server.",
    };
  }

  override render(): ReactNode {
    if (this.state.errorMessage !== null) {
      return this.props.renderFallback(this.state.errorMessage);
    }
    return this.props.children;
  }
}

const ClientTreePicker = ({
  normalizedRepo,
  activeRepo,
  ...contentProps
}: Omit<WatchedPathsPickerContentProps, "tree"> & {
  normalizedRepo: string | null;
  activeRepo: string | null;
}) => {
  if (normalizedRepo === null) {
    return <WatchedPathsPickerContent {...contentProps} tree={{ status: "idle" }} />;
  }
  if (activeRepo === null) {
    return <WatchedPathsPickerContent {...contentProps} tree={{ status: "loading" }} />;
  }
  use(CLIENT_TREE_FETCH);
  const tree = use(getTreePromise(activeRepo));
  return <WatchedPathsPickerContent {...contentProps} tree={tree} />;
};

/**
 * Chips + autocomplete input + folder browser for the watched paths of "Files / folders" tracking.
 * Suggestions come from the repository's default branch (`listRepositoryPathsAction`); any valid
 * path can still be typed, so a missing tree, a GitHub error or a path that doesn't exist yet never
 * blocks the form. `draft` is the uncommitted text: forms should include it when submitting.
 */
export const WatchedPathsPicker = ({
  id,
  repo,
  paths,
  onPathsChange,
  draft,
  onDraftChange,
  error,
  autoFocus = false,
  debounceMs = 0,
  describedBy,
}: {
  /** Id of the text input, for the `<Label htmlFor>`. */
  id: string;
  /** `owner/repo` or a GitHub URL; `null` while unknown. */
  repo: string | null;
  paths: string[];
  onPathsChange: (paths: string[]) => void;
  draft: string;
  onDraftChange: (draft: string) => void;
  /** An error from the parent (e.g. the Server Action); shown when the picker has none of its own. */
  error?: string | null;
  autoFocus?: boolean;
  /** Wait this long after `repo` changes before loading its tree (typing in the repository field). */
  debounceMs?: number;
  /** Ids of extra help text for the input. */
  describedBy?: string;
}) => {
  const uid = useId();
  const [listOpen, setListOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [browsing, setBrowsing] = useState(false);
  const [folder, setFolder] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const focusRestoreRef = useRef<{ start: number | null; end: number | null } | null>(null);

  const query = draft.trim().replace(/^(?:\.\/|\/)+/u, "");
  const deferredQuery = useDeferredValue(query);
  const normalizedRepo = repo !== null && repo !== "" && looksLikeRepository(repo) ? repo : null;
  const activeRepo = useDebouncedRepo(repo, debounceMs);

  const setInputRef = (node: HTMLInputElement | null): (() => void) | undefined => {
    if (node === null) {
      return undefined;
    }
    const restore = focusRestoreRef.current;
    if (restore !== null) {
      focusRestoreRef.current = null;
      node.focus();
      if (restore.start !== null && restore.end !== null) {
        node.setSelectionRange(restore.start, restore.end);
      }
    } else if (autoFocus) {
      node.focus();
    }
    return () => {
      if (document.activeElement === node) {
        focusRestoreRef.current = { start: node.selectionStart, end: node.selectionEnd };
      }
    };
  };

  const sharedProps: Omit<WatchedPathsPickerContentProps, "tree"> = {
    id,
    repo,
    paths,
    draft,
    deferredQuery,
    error,
    describedBy,
    listId: `${uid}-suggestions`,
    browserId: `${uid}-browser`,
    statusId: `${uid}-status`,
    errorId: `${uid}-error`,
    listOpen,
    active,
    browsing,
    folder,
    localError,
    inputRef: setInputRef,
    onSetListOpen: setListOpen,
    onSetActive: setActive,
    onSetBrowsing: setBrowsing,
    onSetFolder: setFolder,
    onSetLocalError: setLocalError,
    onPathsChange,
    onDraftChange,
  };

  return (
    <TreeErrorBoundary
      resetKey={activeRepo === null ? "" : treeKey(activeRepo)}
      renderFallback={(message) => (
        <WatchedPathsPickerContent {...sharedProps} tree={{ status: "error", message }} />
      )}
    >
      <Suspense
        fallback={<WatchedPathsPickerContent {...sharedProps} tree={{ status: "loading" }} />}
      >
        <ClientTreePicker
          {...sharedProps}
          normalizedRepo={normalizedRepo}
          activeRepo={activeRepo}
        />
      </Suspense>
    </TreeErrorBoundary>
  );
};
