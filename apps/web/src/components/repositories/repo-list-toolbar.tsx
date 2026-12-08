"use client";

import { LoaderCircleIcon, SearchIcon, XIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useTransition } from "react";

import { TagDot } from "@/components/feed/tag-pill";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  hasActiveRepoListFilters,
  REPO_LIST_SORT_OPTIONS,
  REPO_LIST_STATUS_OPTIONS,
  repoListHref,
} from "@/lib/repo-list-filters";
import type { RepoListFilters, RepoListStatus } from "@/lib/repo-list-filters";
import { useUrlSearchSync } from "@/lib/use-url-search-sync";
import { cn } from "@/lib/utils";
import type { TagPill } from "@/server/queries/feed";

const ALL_TAGS = "__all__";
const SEARCH_DEBOUNCE_MS = 250;

const isTypingTarget = (target: EventTarget | null): boolean => {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  return target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
};

/**
 * Search, sort and quick filters of `/repositories`. The state lives in the URL
 * (`lib/repo-list-filters.ts`); the server filters and sorts, this only rewrites the URL. Search
 * is debounced; `/` focuses it.
 */
export const RepoListToolbar = ({
  filters,
  tags,
  shown,
  total,
}: {
  filters: RepoListFilters;
  tags: TagPill[];
  shown: number;
  total: number;
}) => {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const urlQuery = filters.q ?? "";
  const {
    value: query,
    setValue: setQuery,
    recordPush,
    schedulePush,
    cancelPush,
  } = useUrlSearchSync(urlQuery);
  const inputRef = useRef<HTMLInputElement>(null);
  const active = hasActiveRepoListFilters(filters);

  const navigate = (next: Partial<RepoListFilters>) => {
    // Flush the draft search when changing a filter, and cancel its old URL write
    // immediately, even if the new server-rendered filters have not arrived yet.
    cancelPush();
    const nextQuery = next.q ?? query;
    recordPush(nextQuery);
    startTransition(() => {
      router.replace(repoListHref({ ...filters, q: query, ...next }), { scroll: false });
    });
  };

  const handleQueryChange = (next: string) => {
    setQuery(next);
    if (next.trim() === urlQuery) {
      cancelPush();
      return;
    }
    schedulePush(SEARCH_DEBOUNCE_MS, () => {
      navigate({ q: next });
    });
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "/" ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        isTypingTarget(event.target)
      ) {
        return;
      }
      event.preventDefault();
      inputRef.current?.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  const toggleStatus = (status: RepoListStatus) => {
    const statuses = filters.statuses.includes(status)
      ? filters.statuses.filter((s) => s !== status)
      : [...filters.statuses, status];
    navigate({ statuses });
  };

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-48 flex-1">
          <SearchIcon
            className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <Input
            ref={inputRef}
            type="search"
            value={query}
            onChange={(event) => {
              handleQueryChange(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape" && query) {
                event.preventDefault();
                handleQueryChange("");
              }
            }}
            placeholder="Search repositories, notes, versions, tags or paths"
            aria-label="Search tracked repositories"
            maxLength={200}
            className="pr-14 pl-8 [&::-webkit-search-cancel-button]:hidden"
          />
          <div className="absolute top-1/2 right-2 flex -translate-y-1/2 items-center gap-1">
            {pending ? (
              <LoaderCircleIcon
                className="size-3.5 text-muted-foreground motion-safe:animate-spin"
                aria-hidden
              />
            ) : null}
            {query ? (
              <button
                type="button"
                onClick={() => {
                  setQuery("");
                  cancelPush();
                  if (urlQuery !== "") {
                    navigate({ q: "" });
                  }
                  inputRef.current?.focus();
                }}
                className="rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
                aria-label="Clear search"
              >
                <XIcon className="size-3.5" />
              </button>
            ) : (
              <kbd
                className="hidden rounded-sm border px-1.5 font-mono text-[10px] text-muted-foreground sm:inline"
                aria-hidden
              >
                /
              </kbd>
            )}
          </div>
        </div>

        <Select
          value={filters.sort}
          onValueChange={(value) => {
            const match = REPO_LIST_SORT_OPTIONS.find((opt) => opt.value === value);
            if (match) {
              navigate({ sort: match.value });
            }
          }}
        >
          <SelectTrigger className="w-44" aria-label="Sort repositories">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {REPO_LIST_SORT_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        {tags.length > 0 ? (
          <Select
            value={filters.tagSlug ?? ALL_TAGS}
            onValueChange={(value) => {
              navigate({ tagSlug: value === ALL_TAGS ? undefined : value });
            }}
          >
            <SelectTrigger className="w-40" aria-label="Filter by tag">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL_TAGS}>All tags</SelectItem>
              {tags.map((tag) => (
                <SelectItem key={tag.id} value={tag.slug}>
                  <TagDot color={tag.colorHex} />
                  {tag.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        {REPO_LIST_STATUS_OPTIONS.map((option) => {
          const selected = filters.statuses.includes(option.value);
          return (
            <button
              key={option.value}
              type="button"
              aria-pressed={selected}
              onClick={() => {
                toggleStatus(option.value);
              }}
              className={cn(
                "rounded-full border px-2.5 py-1 transition-colors",
                selected
                  ? "border-foreground/40 bg-secondary font-medium"
                  : "text-muted-foreground hover:bg-accent",
              )}
            >
              {option.label}
            </button>
          );
        })}
        <span className="ml-auto flex items-center gap-3 text-muted-foreground">
          {active ? (
            <>
              <span aria-live="polite">
                {shown} of {total} repositor{total === 1 ? "y" : "ies"}
              </span>
              <Link
                href={repoListHref({ sort: filters.sort })}
                className="font-medium text-foreground hover:underline"
                scroll={false}
              >
                Clear filters
              </Link>
            </>
          ) : null}
        </span>
      </div>
    </div>
  );
};
