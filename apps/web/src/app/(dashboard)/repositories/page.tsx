import {
  BellOffIcon,
  ExternalLinkIcon,
  PackageCheckIcon,
  PlusIcon,
  RssIcon,
  SearchXIcon,
  Settings2Icon,
  StarIcon,
  StickyNoteIcon,
  TriangleExclamationPointIcon,
} from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";

import { LocalDateTime, RelativeTime } from "@/components/feed/relative-time";
import { RepoAvatar } from "@/components/feed/repo-avatar";
import { SemverBadge } from "@/components/feed/semver-badge";
import { TagPill } from "@/components/feed/tag-pill";
import { AddRepoModal } from "@/components/modals/add-repo-modal";
import { AssignTagsPopover } from "@/components/repositories/assign-tags-popover";
import { HistoryStatus } from "@/components/repositories/history-status";
import { PinButton } from "@/components/repositories/pin-button";
import { RemoveSubscriptionButton } from "@/components/repositories/remove-subscription-button";
import { RepoListToolbar } from "@/components/repositories/repo-list-toolbar";
import { SyncRepoButton } from "@/components/repositories/sync-repo-button";
import { Button } from "@/components/ui/button";
import { feedHref } from "@/lib/feed-filters";
import {
  applyRepoListFilters,
  parseRepoListFilters,
  repoListHref,
  repositorySettingsHref,
} from "@/lib/repo-list-filters";
import type { RepoListFilters } from "@/lib/repo-list-filters";
import { trackingSummary } from "@/lib/track-modes";
import { formatVersionStatus } from "@/lib/version-compare";
import { getBackfillConfig } from "@/server/backfill-settings";
import { getDashboardData, getTrackedRepositories } from "@/server/queries/feed";
import type { TagPill as TagPillItem } from "@/server/queries/feed";
import { requireUser } from "@/server/session";

export const metadata: Metadata = { title: "Tracked repositories · RepoPulse" };

const compactNumber = new Intl.NumberFormat("en", {
  notation: "compact",
  maximumFractionDigits: 1,
});

const currentTimestampMs = (): number => Date.now();

type TrackedReposList = Awaited<ReturnType<typeof getTrackedRepositories>>;
type TrackedRepoEntry = TrackedReposList[number];

const RepositoryCardStatsRow = ({
  repoId,
  starsCount,
  latestRelease,
  unread,
}: {
  repoId: string;
  starsCount: number;
  latestRelease: TrackedRepoEntry["latestRelease"];
  unread: number;
}) => (
  <dl className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1">
    <div className="flex shrink-0 items-center gap-1">
      <dt className="sr-only">Stars</dt>
      <StarIcon className="size-3.5" aria-hidden />
      <dd className="tabular-nums">{compactNumber.format(starsCount)}</dd>
    </div>
    <div className="flex min-w-0 items-center gap-1.5">
      <dt className="shrink-0">Latest</dt>
      <dd className="flex min-w-0 items-center gap-1.5">
        {latestRelease ? (
          <>
            <Link
              href={feedHref({ repositoryId: repoId }, latestRelease.id)}
              prefetch={false}
              className="truncate font-mono text-foreground hover:underline"
              title={latestRelease.tagName}
            >
              {latestRelease.tagName}
            </Link>
            {latestRelease.source === "COMMIT" ? null : (
              <span className="shrink-0">
                <SemverBadge type={latestRelease.semverType} />
              </span>
            )}
          </>
        ) : (
          "—"
        )}
      </dd>
    </div>
    <div className="flex shrink-0 items-center gap-1">
      <dt>Unread</dt>
      <dd className={unread > 0 ? "font-medium text-unread tabular-nums" : "tabular-nums"}>
        {unread > 0 ? (
          <Link href={feedHref({ repositoryId: repoId, onlyUnread: true })} prefetch={false}>
            {unread}
          </Link>
        ) : (
          0
        )}
      </dd>
    </div>
  </dl>
);

const RepositoryCardSyncRow = ({
  entry,
  filters,
  now,
}: {
  entry: TrackedRepoEntry;
  filters: RepoListFilters;
  now: number;
}) => {
  const { repository: repo } = entry;
  const snoozedUntil =
    entry.snoozedUntil !== null && entry.snoozedUntil.getTime() > now ? entry.snoozedUntil : null;

  return (
    <dl className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
      <div className="flex items-center gap-1">
        <dt>Synced</dt>
        <dd>{repo.lastPolledAt ? <RelativeTime date={repo.lastPolledAt} /> : "never"}</dd>
      </div>
      {repo.pollStatus === "ERROR" ? (
        <div className="flex items-center gap-1 text-amber-700 dark:text-amber-400">
          <TriangleExclamationPointIcon className="size-3.5" aria-hidden />
          <dt className="sr-only">Status</dt>
          <dd>Last sync failed</dd>
        </div>
      ) : null}
      {snoozedUntil === null ? null : (
        <div className="flex items-center gap-1 text-amber-700 dark:text-amber-400">
          <BellOffIcon className="size-3.5" aria-hidden />
          <dt className="sr-only">Notifications</dt>
          <dd>
            Snoozed until <LocalDateTime date={snoozedUntil} pattern="PP" />
          </dd>
        </div>
      )}
      {entry.currentVersion !== null && entry.currentVersion.length > 0 ? (
        <div className="flex min-w-0 items-center gap-1">
          <dt className="sr-only">Your version</dt>
          <dd className="min-w-0">
            <Link
              href={repositorySettingsHref(repo.fullName, filters, "my-version")}
              prefetch={false}
              className="flex min-w-0 items-center gap-1 hover:text-foreground"
              title="Edit or remove your version in repository settings"
            >
              <PackageCheckIcon className="size-3.5 shrink-0" aria-hidden />
              <span className="truncate">
                Your version{" "}
                <code className="font-mono text-foreground">{entry.currentVersion}</code>
                {entry.versionStatus ? ` · ${formatVersionStatus(entry.versionStatus)}` : ""}
              </span>
            </Link>
          </dd>
        </div>
      ) : null}
    </dl>
  );
};

const RepositoryCardMeta = ({
  entry,
  unread,
  settingsHref,
  filters,
  hardCap,
  now,
}: {
  entry: TrackedRepoEntry;
  unread: number;
  settingsHref: ReturnType<typeof repositorySettingsHref>;
  filters: RepoListFilters;
  hardCap: number;
  now: number;
}) => {
  const { repository: repo, latestRelease } = entry;

  return (
    <div className="flex flex-col gap-1.5 text-xs text-muted-foreground">
      <RepositoryCardStatsRow
        repoId={repo.id}
        starsCount={repo.starsCount}
        latestRelease={latestRelease}
        unread={unread}
      />
      <RepositoryCardSyncRow entry={entry} filters={filters} now={now} />
      {/* Release history means nothing to a subscription tracking only files / folders. */}
      {entry.trackMode === "NONE" ? null : (
        <dl className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
          <HistoryStatus
            repositoryId={repo.id}
            history={repo.history}
            releaseCount={repo.releaseCount}
            canLoadOlder={
              repo.history.status === "DONE" &&
              repo.history.hasMore &&
              repo.history.target < hardCap
            }
          />
        </dl>
      )}
      <dl className="flex min-w-0 items-center">
        <dt className="sr-only">Tracking</dt>
        <dd className="min-w-0">
          <Link
            href={settingsHref}
            prefetch={false}
            className="flex min-w-0 items-center gap-1.5 hover:text-foreground"
            title={`Change what is tracked for ${repo.fullName}`}
          >
            <Settings2Icon className="size-3.5 shrink-0" aria-hidden />
            <span className="truncate">
              {trackingSummary(entry.trackMode, entry.trackPaths, entry.includePrereleases)}
            </span>
          </Link>
        </dd>
      </dl>
      {entry.note !== null && entry.note.length > 0 ? (
        <p className="flex min-w-0 items-center gap-1.5" title={entry.note}>
          <StickyNoteIcon className="size-3.5 shrink-0" aria-hidden />
          <span className="sr-only">Note: </span>
          <span className="truncate">{entry.note.split("\n")[0]}</span>
        </p>
      ) : null}
    </div>
  );
};

const RepositoryCard = ({
  entry,
  unread,
  filters,
  allTags,
  hardCap,
  now,
}: {
  entry: TrackedRepoEntry;
  unread: number;
  filters: RepoListFilters;
  allTags: TagPillItem[];
  hardCap: number;
  now: number;
}) => {
  const { repository: repo } = entry;
  const settingsHref = repositorySettingsHref(repo.fullName, filters);
  const hasDescription = repo.description !== null && repo.description.length > 0;

  return (
    <li className="flex min-w-0 flex-col gap-3 rounded-lg border bg-card p-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <RepoAvatar src={repo.avatarUrl} name={repo.name} />
        <div className="min-w-0 flex-1 basis-40">
          <div className="flex items-center gap-2">
            <Link
              href={settingsHref}
              prefetch={false}
              className="truncate font-medium hover:underline"
            >
              {repo.fullName}
            </Link>
            <Link
              href={feedHref({ repositoryId: repo.id })}
              prefetch={false}
              className="shrink-0 text-muted-foreground hover:text-foreground"
              aria-label={`${repo.fullName} in the feed`}
              title="Open in feed"
            >
              <RssIcon className="size-3.5" />
            </Link>
            <a
              href={repo.htmlUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="shrink-0 text-muted-foreground hover:text-foreground"
              aria-label={`${repo.fullName} on GitHub`}
            >
              <ExternalLinkIcon className="size-3.5" />
            </a>
          </div>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <PinButton
            subscriptionId={entry.subscriptionId}
            fullName={repo.fullName}
            isPinned={entry.isPinned}
          />
          <SyncRepoButton repositoryId={repo.id} iconOnly label={`Sync ${repo.fullName} now`} />
          <RemoveSubscriptionButton
            subscriptionId={entry.subscriptionId}
            fullName={repo.fullName}
          />
        </div>
      </div>

      {/* Always two lines tall, so every card's metadata starts at the same height. */}
      <p
        className={
          hasDescription
            ? "line-clamp-2 min-h-10 text-sm text-muted-foreground"
            : "min-h-10 text-sm text-muted-foreground/60 italic"
        }
      >
        {hasDescription ? repo.description : "No description"}
      </p>

      {/* One fixed line per group, so cards line up instead of wrapping to 2–4 lines by content length. */}
      <RepositoryCardMeta
        entry={entry}
        unread={unread}
        settingsHref={settingsHref}
        filters={filters}
        hardCap={hardCap}
        now={now}
      />

      <div className="mt-auto flex flex-wrap items-center gap-1.5 border-t pt-3">
        {entry.tags.map((tag) => (
          <Link
            key={tag.id}
            href={feedHref({ tagSlug: tag.slug })}
            prefetch={false}
            className="rounded-full hover:opacity-80"
          >
            <TagPill name={tag.name} colorHex={tag.colorHex} />
          </Link>
        ))}
        <AssignTagsPopover
          subscriptionId={entry.subscriptionId}
          repositoryName={repo.fullName}
          allTags={allTags}
          assignedTagIds={entry.tags.map((t) => t.id)}
        />
      </div>
    </li>
  );
};

const RepositoriesListContent = ({
  repositories,
  shown,
  filters,
  unreadByRepo,
  allTags,
  hardCap,
  now,
}: {
  repositories: TrackedReposList;
  shown: TrackedReposList;
  filters: RepoListFilters;
  unreadByRepo: Map<string, number>;
  allTags: TagPillItem[];
  hardCap: number;
  now: number;
}) => {
  if (repositories.length === 0) {
    return (
      <div className="rounded-lg border border-dashed px-6 py-14 text-center">
        <h2 className="font-medium">No repositories yet</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Add one with the button above to start building your release feed.
        </p>
      </div>
    );
  }

  if (shown.length === 0) {
    return (
      <div className="flex flex-col items-center rounded-lg border border-dashed px-6 py-14 text-center">
        <span className="flex size-10 items-center justify-center rounded-full bg-muted text-muted-foreground">
          <SearchXIcon className="size-5" />
        </span>
        <h2 className="mt-4 font-medium">
          {filters.q !== undefined && filters.q.length > 0 ? (
            <>
              No repositories match{" "}
              <code className="rounded-sm bg-muted px-1.5 py-0.5 font-mono text-sm">
                {filters.q}
              </code>
            </>
          ) : (
            "No repositories match these filters"
          )}
        </h2>
        <Button variant="outline" asChild className="mt-5">
          <Link href={repoListHref({ sort: filters.sort })}>Clear filters</Link>
        </Button>
      </div>
    );
  }

  return (
    <ul className="grid grid-cols-1 gap-3 lg:grid-cols-2">
      {shown.map((entry) => (
        <RepositoryCard
          key={entry.subscriptionId}
          entry={entry}
          unread={unreadByRepo.get(entry.repository.id) ?? 0}
          filters={filters}
          allTags={allTags}
          hardCap={hardCap}
          now={now}
        />
      ))}
    </ul>
  );
};

const RepositoriesPage = async ({ searchParams }: PageProps<"/repositories">) => {
  const filters = parseRepoListFilters(await searchParams);
  const user = await requireUser();
  const [repositories, dashboard, { hardCap }] = await Promise.all([
    getTrackedRepositories(user.id),
    getDashboardData(user.id),
    getBackfillConfig(),
  ]);
  const unreadByRepo = new Map(
    dashboard.unreadByRepository.map((r) => [r.repositoryId, r.unreadCount]),
  );
  const allTags = dashboard.tags.map(({ id, name, slug, colorHex }) => ({
    id,
    name,
    slug,
    colorHex,
  }));
  const shown = applyRepoListFilters(repositories, filters, unreadByRepo);
  const now = currentTimestampMs();

  return (
    <div className="mx-auto max-w-5xl space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Tracked repositories</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {repositories.length} repositor{repositories.length === 1 ? "y" : "ies"} · assign tags
            to organize your feed
          </p>
        </div>
        <AddRepoModal tags={allTags}>
          <Button size="sm">
            <PlusIcon />
            Add repository
          </Button>
        </AddRepoModal>
      </div>

      {repositories.length > 0 ? (
        <RepoListToolbar
          filters={filters}
          tags={allTags}
          shown={shown.length}
          total={repositories.length}
        />
      ) : null}

      <RepositoriesListContent
        repositories={repositories}
        shown={shown}
        filters={filters}
        unreadByRepo={unreadByRepo}
        allTags={allTags}
        hardCap={hardCap}
        now={now}
      />
    </div>
  );
};

export default RepositoriesPage;
