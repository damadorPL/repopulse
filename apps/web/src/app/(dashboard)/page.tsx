import { InboxIcon, PlusIcon, SearchXIcon } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { Suspense, ViewTransition } from "react";
import type { ReactNode } from "react";

import { FeedFilterBar } from "@/components/feed/feed-filter-bar";
import { ReleaseFeedList } from "@/components/feed/release-feed-list";
import { TagDot } from "@/components/feed/tag-pill";
import { AddRepoModal } from "@/components/modals/add-repo-modal";
import { ChangelogDrawer } from "@/components/reader/changelog-drawer";
import { ChangelogMarkdown } from "@/components/reader/changelog-markdown";
import { ReaderProvider } from "@/components/reader/reader-context";
import { Button } from "@/components/ui/button";
import { feedFiltersKey, feedHref, parseFeedFilters, parseReleaseParam } from "@/lib/feed-filters";
import type { FeedFilters } from "@/lib/feed-filters";
import {
  countUnread,
  getDashboardData,
  getReleaseDetail,
  getReleaseFeed,
  getUserFeedContext,
} from "@/server/queries/feed";
import type { FeedItem, ReleaseDetail, TagPill, UserFeedContext } from "@/server/queries/feed";
import { requireUser } from "@/server/session";

export const metadata: Metadata = { title: "Releases · RepoPulse" };

const hasText = (value: string | undefined): value is string =>
  value !== undefined && value.length > 0;

const resolveViewUnreadCount = async (
  userId: string,
  filters: FeedFilters,
  context: UserFeedContext,
  tag: UserFeedContext["tags"][number] | null,
  repository: UserFeedContext["subscriptions"][number] | null,
): Promise<number> => {
  const hasTagFilter = hasText(filters.tagSlug);
  const hasRepoFilter = hasText(filters.repositoryId);
  const filtered = filters.semverType !== undefined || hasText(filters.searchQuery);
  if (filtered || (hasTagFilter && hasRepoFilter)) {
    return await countUnread(userId, filters, context.subscriptionVisibility);
  }
  if (!tag && !repository && (hasTagFilter || hasRepoFilter)) {
    // Unknown tag or untracked repo.
    return 0;
  }
  const dashboard = await getDashboardData(userId);
  if (tag) {
    return dashboard.tags.find((t) => t.id === tag.id)?.unreadCount ?? 0;
  }
  if (repository) {
    return (
      dashboard.unreadByRepository.find((r) => r.repositoryId === repository.repositoryId)
        ?.unreadCount ?? 0
    );
  }
  return dashboard.totalUnread;
};

const feedHeading = (
  tag: { name: string } | null,
  repository: { fullName: string } | null,
  onlyUnread: boolean,
): string => {
  if (tag) {
    return tag.name;
  }
  if (repository) {
    return repository.fullName;
  }
  return onlyUnread ? "Unread releases" : "All releases";
};

const feedSubtitle = (viewUnread: number, repoCount: number): string => {
  const unreadText = viewUnread > 0 ? `${viewUnread} unread` : "All caught up";
  if (repoCount === 0) {
    return unreadText;
  }
  return `${unreadText} · ${repoCount} tracked repositor${repoCount === 1 ? "y" : "ies"}`;
};

const FeedEmptyState = ({
  hasSubscriptions,
  onlyUnread,
  filtered,
  hasScope,
  tags,
}: {
  hasSubscriptions: boolean;
  onlyUnread: boolean;
  filtered: boolean;
  hasScope: boolean;
  tags: TagPill[];
}) => {
  if (!hasSubscriptions) {
    return (
      <EmptyState
        icon={<PlusIcon />}
        title="Track your first repository"
        description="Add a GitHub repository and its latest releases show up here, with changelogs and SemVer badges."
        action={
          <AddRepoModal tags={tags}>
            <Button>
              <PlusIcon />
              Add repository
            </Button>
          </AddRepoModal>
        }
      />
    );
  }
  if (onlyUnread && !filtered && !hasScope) {
    return (
      <EmptyState
        icon={<InboxIcon />}
        title="Inbox zero"
        description="No unread releases. New ones appear here as they are published."
      />
    );
  }
  return (
    <EmptyState
      icon={<SearchXIcon />}
      title="No releases match"
      description="Try another filter, or clear them to see everything."
      action={
        <Button variant="outline" asChild>
          <Link href={feedHref()}>Clear filters</Link>
        </Button>
      }
    />
  );
};

const ReleaseFeedPage = async ({ searchParams }: PageProps<"/">) => {
  const params = await searchParams;
  const filters = parseFeedFilters(params);
  const releaseId = parseReleaseParam(params);
  const user = await requireUser();

  const [context, detail] = await Promise.all([
    getUserFeedContext(user.id),
    hasText(releaseId) ? getReleaseDetail(user.id, releaseId) : Promise.resolve(null),
  ]);

  const tag = hasText(filters.tagSlug)
    ? (context.tags.find((t) => t.slug === filters.tagSlug) ?? null)
    : null;
  const repository = hasText(filters.repositoryId)
    ? (context.subscriptions.find((s) => s.repositoryId === filters.repositoryId) ?? null)
    : null;

  const heading = feedHeading(tag, repository, filters.onlyUnread);
  const filtered =
    filters.semverType !== undefined ||
    (filters.searchQuery !== undefined && filters.searchQuery.length > 0);
  const [page, viewUnread] = await Promise.all([
    getReleaseFeed({
      userId: user.id,
      ...filters,
      subscriptions: context.subscriptionVisibility,
      repoContextById: context.repoContextById,
    }),
    resolveViewUnreadCount(user.id, filters, context, tag, repository),
  ]);
  const key = feedFiltersKey(filters);
  const drawerItem = detail ? toDrawerItem(detail) : null;

  return (
    <Suspense fallback={null}>
      <ReaderProvider initialDetail={drawerItem}>
        <div className="mx-auto max-w-4xl space-y-5">
          <div>
            <h1 className="flex items-center gap-2.5 text-xl font-semibold tracking-tight">
              {tag ? <TagDot color={tag.colorHex} className="size-3" /> : null}
              {heading}
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              {feedSubtitle(viewUnread, context.subscriptions.length)}
            </p>
          </div>

          <FeedFilterBar
            filters={filters}
            tag={tag}
            repositoryName={repository?.fullName ?? null}
            unreadInView={viewUnread > 0}
          />

          <ViewTransition key={key} name="release-feed" share="auto" enter="auto" default="none">
            <ReleaseFeedList
              initialPage={page}
              query={key}
              emptyState={
                <FeedEmptyState
                  hasSubscriptions={context.subscriptions.length > 0}
                  onlyUnread={filters.onlyUnread}
                  filtered={filtered}
                  hasScope={tag !== null || repository !== null}
                  tags={context.tags.map(({ id, name, slug, colorHex }) => ({
                    id,
                    name,
                    slug,
                    colorHex,
                  }))}
                />
              }
            />
          </ViewTransition>
        </div>

        {/* Only the rendered markdown crosses to the client; the raw body stays on the server. */}
        <ChangelogDrawer detail={drawerItem}>
          {detail ? <ChangelogMarkdown markdown={detail.bodyMarkdown} /> : null}
        </ChangelogDrawer>
      </ReaderProvider>
    </Suspense>
  );
};

export default ReleaseFeedPage;

const toDrawerItem = ({
  bodyMarkdown: _body,
  repositoryLastPolledAt: _polled,
  ...item
}: ReleaseDetail): FeedItem => item;

const EmptyState = ({
  icon,
  title,
  description,
  action,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  action?: ReactNode;
}) => (
  <div className="flex flex-col items-center rounded-lg border border-dashed px-6 py-14 text-center">
    <span className="flex size-10 items-center justify-center rounded-full bg-muted text-muted-foreground [&_svg]:size-5">
      {icon}
    </span>
    <h2 className="mt-4 font-medium">{title}</h2>
    <p className="mt-1 max-w-sm text-sm text-muted-foreground">{description}</p>
    {action !== undefined && action !== null ? <div className="mt-5">{action}</div> : null}
  </div>
);
