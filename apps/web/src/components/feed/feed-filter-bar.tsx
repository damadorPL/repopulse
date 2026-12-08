"use client";

import { CheckCheckIcon, XIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTransition } from "react";
import type { ReactNode } from "react";
import { toast } from "sonner";

import { useReaderList } from "@/components/reader/reader-context";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { feedHref, SEMVER_TYPES } from "@/lib/feed-filters";
import type { FeedFilters, FeedSort, SemverTypeValue } from "@/lib/feed-filters";
import { SEMVER_META } from "@/lib/semver-meta";
import { cn } from "@/lib/utils";
import { markAllReadAction } from "@/server/actions/release-state";

import { TagDot } from "./tag-pill";

const ALL = "all";

const toSemverType = (value: string): SemverTypeValue | undefined => {
  switch (value) {
    case "MAJOR":
    case "MINOR":
    case "PATCH":
    case "PRERELEASE":
    case "OTHER": {
      return value;
    }
    default: {
      return undefined;
    }
  }
};

const toFeedSort = (value: string): FeedSort | undefined =>
  value === "newest" || value === "oldest" ? value : undefined;

interface FilterChip {
  key: string;
  label: ReactNode;
  clear: Partial<FeedFilters>;
}

const buildFilterChips = (
  filters: FeedFilters,
  tag: { name: string; colorHex: string } | null,
  repositoryName: string | null,
): FilterChip[] => {
  const chips: FilterChip[] = [];
  if (filters.tagSlug !== undefined && filters.tagSlug !== "") {
    chips.push({
      key: "tag",
      label: (
        <>
          {tag ? <TagDot color={tag.colorHex} /> : null}
          Tag: {tag?.name ?? filters.tagSlug}
        </>
      ),
      clear: { tagSlug: undefined },
    });
  }
  if (filters.repositoryId !== undefined && filters.repositoryId !== "") {
    chips.push({
      key: "repo",
      label: <>Repo: {repositoryName ?? "unknown"}</>,
      clear: { repositoryId: undefined },
    });
  }
  if (filters.searchQuery !== undefined && filters.searchQuery !== "") {
    chips.push({
      key: "q",
      label: <>Search: “{filters.searchQuery}”</>,
      clear: { searchQuery: undefined },
    });
  }
  return chips;
};

const ActiveFilterChips = ({
  filters,
  tag,
  repositoryName,
}: {
  filters: FeedFilters;
  tag: { name: string; colorHex: string } | null;
  repositoryName: string | null;
}) => {
  const chips = buildFilterChips(filters, tag, repositoryName);
  if (chips.length === 0) {
    return null;
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      {chips.map((chip) => (
        <Link
          key={chip.key}
          href={feedHref({ ...filters, ...chip.clear })}
          prefetch={false}
          scroll={false}
          className="inline-flex max-w-full items-center gap-1.5 rounded-full border bg-secondary/60 py-0.5 pr-1.5 pl-2.5 text-xs hover:bg-secondary"
        >
          <span className="flex min-w-0 items-center gap-1.5 truncate">{chip.label}</span>
          <XIcon className="size-3 shrink-0" aria-hidden />
          <span className="sr-only">Remove filter</span>
        </Link>
      ))}
      {chips.length > 1 ? (
        <Link
          href={feedHref({ onlyUnread: filters.onlyUnread, sort: filters.sort })}
          prefetch={false}
          scroll={false}
          className="text-xs text-muted-foreground hover:text-foreground hover:underline"
        >
          Clear all
        </Link>
      ) : null}
    </div>
  );
};

export const FeedFilterBar = ({
  filters,
  tag,
  repositoryName,
  unreadInView,
}: {
  filters: FeedFilters;
  /** Resolved active tag (for the chip), if `filters.tagSlug` matches one. */
  tag: { name: string; colorHex: string } | null;
  repositoryName: string | null;
  /** Whether the current view has anything to mark read (disables the button otherwise). */
  unreadInView: boolean;
}) => {
  const router = useRouter();
  const { resetReadOverrides } = useReaderList();
  const [marking, startMarking] = useTransition();
  const [navigating, startNavigating] = useTransition();

  const go = (next: Partial<FeedFilters>) => {
    startNavigating(() => {
      router.push(feedHref({ ...filters, ...next }), { scroll: false });
    });
  };

  const markAllRead = () => {
    startMarking(async () => {
      const result = await markAllReadAction({
        tagSlug: filters.tagSlug,
        repositoryId: filters.repositoryId,
        semverType: filters.semverType,
        searchQuery: filters.searchQuery,
      });
      if (!result.ok) {
        toast.error(result.error.message);
        return;
      }
      resetReadOverrides();
      toast.success(
        result.data.count === 0
          ? "Nothing to mark — already caught up."
          : `Marked ${result.data.count} release${result.data.count === 1 ? "" : "s"} as read`,
      );
    });
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2" aria-busy={navigating || undefined}>
        <div
          role="group"
          aria-label="Read status"
          className="inline-flex h-8 rounded-md border p-0.5"
        >
          {[
            { label: "All", unread: false },
            { label: "Unread", unread: true },
          ].map((option) => (
            <Link
              key={option.label}
              href={feedHref({ ...filters, onlyUnread: option.unread })}
              prefetch={false}
              scroll={false}
              aria-current={filters.onlyUnread === option.unread ? "true" : undefined}
              className={cn(
                "inline-flex items-center rounded-sm px-3 text-sm text-muted-foreground transition-colors hover:text-foreground",
                filters.onlyUnread === option.unread &&
                  "bg-secondary font-medium text-foreground shadow-xs",
              )}
            >
              {option.label}
            </Link>
          ))}
        </div>

        <Select
          value={filters.semverType ?? ALL}
          onValueChange={(value) => {
            go({ semverType: value === ALL ? undefined : toSemverType(value) });
          }}
        >
          <SelectTrigger
            aria-label="Release type"
            className={cn("min-w-36", navigating && "opacity-70")}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All release types</SelectItem>
            {SEMVER_TYPES.map((type) => (
              <SelectItem key={type} value={type}>
                {SEMVER_META[type].label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select
          value={filters.sort}
          onValueChange={(value) => {
            const sort = toFeedSort(value);
            if (sort) {
              go({ sort });
            }
          }}
        >
          <SelectTrigger
            aria-label="Sort order"
            className={cn("min-w-32", navigating && "opacity-70")}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="newest">Newest first</SelectItem>
            <SelectItem value="oldest">Oldest first</SelectItem>
          </SelectContent>
        </Select>

        <Button
          variant="ghost"
          size="sm"
          className="ml-auto"
          onClick={markAllRead}
          disabled={marking || !unreadInView}
        >
          <CheckCheckIcon />
          {marking ? "Marking…" : "Mark all as read"}
        </Button>
      </div>

      <ActiveFilterChips filters={filters} tag={tag} repositoryName={repositoryName} />
    </div>
  );
};
