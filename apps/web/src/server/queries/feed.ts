import { cache } from "react";

import { Prisma, prisma } from "@repopulse/db";
import type {
  BackfillStatus,
  NotificationLevel,
  ReleaseSource,
  SemverType,
  TrackMode,
} from "@repopulse/db";

import { FEED_PAGE_SIZE } from "@/lib/feed-filters";
import type { FeedFilters } from "@/lib/feed-filters";
import {
  computeVersionStatus,
  isNewerThanVersion,
  versionTagCandidates,
} from "@/lib/version-compare";
import type { VersionStatus } from "@/lib/version-compare";

/**
 * Typed, user-scoped read queries for the dashboard. Every query goes through
 * {@link visibleReleasesWhere} so the feed, the reader and every unread counter agree on
 * which releases a user can see.
 */

// ---------------------------------------------------------------------------
// Types (plain objects — safe to pass to Client Components)
// ---------------------------------------------------------------------------

export interface TagPill {
  id: string;
  name: string;
  slug: string;
  colorHex: string;
}

interface FeedRepository {
  id: string;
  owner: string;
  name: string;
  fullName: string;
  avatarUrl: string | null;
  htmlUrl: string;
}

export interface FeedItem {
  id: string;
  /**
   * `TAG`: a Git tag without a GitHub Release ("Releases + tags" subscriptions). `COMMIT`: a commit
   * touching a watched path ("Files / folders" subscriptions); `tagName` is its short SHA.
   */
  source: ReleaseSource;
  tagName: string;
  title: string;
  htmlUrl: string;
  isPrerelease: boolean;
  semverType: SemverType;
  publishedAt: Date;
  repository: FeedRepository;
  subscriptionId: string | null;
  tags: TagPill[];
  /** No `UserReleaseState` row means the release predates the subscription → treated as read. */
  isRead: boolean;
  /** A release / tag newer than the version the user set as theirs ("Newer than yours"). */
  newerThanMine: boolean;
  /** This release / tag is the version the user set as theirs. */
  isMyVersion: boolean;
}

export interface ReleaseDetail extends FeedItem {
  bodyMarkdown: string;
  repositoryLastPolledAt: Date | null;
}

export interface FeedPage {
  items: FeedItem[];
  nextCursor: string | null;
}

export interface FeedRepoContext {
  repository: FeedRepository;
  subscriptionId: string;
  currentVersion: string | null;
  tags: TagPill[];
}

export interface GetReleaseFeedParams extends Partial<FeedFilters> {
  userId: string;
  cursor?: string | null;
  limit?: number;
  subscriptions?: readonly SubscriptionVisibility[];
  repoContextById?: ReadonlyMap<string, FeedRepoContext>;
}

export interface SubscriptionVisibility {
  repositoryId: string;
  includePrereleases: boolean;
  trackMode: TrackMode;
  trackPaths: boolean;
  tagSlugs: string[];
  fullName?: string;
  tagNames?: string[];
}

// ---------------------------------------------------------------------------
// Where builders
// ---------------------------------------------------------------------------

/**
 * Releases the user can see: non-draft rows of repositories they subscribe to, minus pre-releases
 * for subscriptions with `includePrereleases = false`, and depending on the tracking mode:
 *
 * - GitHub Releases in "Releases only" and "Releases + tags",
 * - tag rows in "Releases + tags" (`TAGS_AND_COMMITS`),
 * - commit rows with "Files / folders" on (`trackPaths`, whatever the release mode), and only those
 *   with a `UserReleaseState` row for the user: commit rows are shared by everyone watching paths
 *   of the repository, and the state row is what says a commit matched this user's own paths.
 *
 * `subscriptionFilter` narrows the subscription (e.g. by tag).
 */
export const visibleReleasesWhere = (
  userId: string,
  subscriptionFilter: Prisma.UserSubscriptionWhereInput = {},
): Prisma.ReleaseWhereInput => {
  const subscribed = (where: Prisma.UserSubscriptionWhereInput): Prisma.ReleaseWhereInput => ({
    repository: { subscriptions: { some: { ...where, userId } } },
  });
  return {
    isDraft: false,
    repository: { subscriptions: { some: { ...subscriptionFilter, userId } } },
    AND: [
      {
        OR: [
          { isPrerelease: false },
          { repository: { subscriptions: { some: { userId, includePrereleases: true } } } },
        ],
      },
      {
        OR: [
          {
            source: "RELEASE",
            ...subscribed({ trackMode: { in: ["RELEASES", "TAGS_AND_COMMITS"] } }),
          },
          { source: "TAG", ...subscribed({ trackMode: "TAGS_AND_COMMITS" }) },
          {
            source: "COMMIT",
            ...subscribed({ trackPaths: true }),
            userStates: { some: { userId } },
          },
        ],
      },
    ],
  };
};

/** Full feed filter → Prisma where. */
export const buildFeedWhere = (
  userId: string,
  filters: Partial<FeedFilters>,
): Prisma.ReleaseWhereInput => {
  const { tagSlug } = filters;
  const and: Prisma.ReleaseWhereInput[] = [
    visibleReleasesWhere(
      userId,
      tagSlug !== undefined && tagSlug !== "" ? { tags: { some: { tag: { slug: tagSlug } } } } : {},
    ),
  ];

  if (filters.repositoryId !== undefined && filters.repositoryId !== "") {
    and.push({ repositoryId: filters.repositoryId });
  }
  if (filters.onlyUnread === true) {
    and.push({ userStates: { some: { userId, isRead: false } } });
  }
  if (filters.semverType !== undefined) {
    and.push({ semverType: filters.semverType });
  }

  const q = filters.searchQuery?.trim();
  if (q !== undefined && q !== "") {
    const contains = { contains: q, mode: "insensitive" } as const;
    and.push({
      OR: [
        { tagName: contains },
        { title: contains },
        { bodyMarkdown: contains },
        { repository: { fullName: contains } },
        {
          repository: {
            subscriptions: { some: { userId, tags: { some: { tag: { name: contains } } } } },
          },
        },
      ],
    });
  }

  return { AND: and };
};

export interface VisibleReleasesOptions {
  assumeUserStateExists?: boolean;
}

export interface BuildFeedWhereOptions extends VisibleReleasesOptions {
  omitOnlyUnread?: boolean;
}

const bucketSubscriptions = (subscriptions: readonly SubscriptionVisibility[]) => {
  const releaseStable: string[] = [];
  const releaseAll: string[] = [];
  const tagStable: string[] = [];
  const tagAll: string[] = [];
  const commitStable: string[] = [];
  const commitAll: string[] = [];

  for (const sub of subscriptions) {
    if (sub.trackMode === "RELEASES" || sub.trackMode === "TAGS_AND_COMMITS") {
      if (sub.includePrereleases) {
        releaseAll.push(sub.repositoryId);
      } else {
        releaseStable.push(sub.repositoryId);
      }
    }
    if (sub.trackMode === "TAGS_AND_COMMITS") {
      if (sub.includePrereleases) {
        tagAll.push(sub.repositoryId);
      } else {
        tagStable.push(sub.repositoryId);
      }
    }
    if (sub.trackPaths) {
      if (sub.includePrereleases) {
        commitAll.push(sub.repositoryId);
      } else {
        commitStable.push(sub.repositoryId);
      }
    }
  }

  return { releaseStable, releaseAll, tagStable, tagAll, commitStable, commitAll };
};

/**
 * Subscription-resolved equivalent of {@link visibleReleasesWhere}: buckets the user's already-loaded
 * subscriptions into flat `repositoryId IN (...)` lists so PostgreSQL avoids 5 correlated `EXISTS`
 * subqueries per row. Returns `null` when no subscription can match any visible row.
 */
export const visibleReleasesWhereForSubscriptions = (
  userId: string,
  subscriptions: readonly SubscriptionVisibility[],
  options?: VisibleReleasesOptions,
): Prisma.ReleaseWhereInput | null => {
  const { releaseStable, releaseAll, tagStable, tagAll, commitStable, commitAll } =
    bucketSubscriptions(subscriptions);
  const assumeUserStateExists = options?.assumeUserStateExists === true;

  const branches: Prisma.ReleaseWhereInput[] = [];
  if (releaseStable.length > 0) {
    branches.push({ source: "RELEASE", isPrerelease: false, repositoryId: { in: releaseStable } });
  }
  if (releaseAll.length > 0) {
    branches.push({ source: "RELEASE", repositoryId: { in: releaseAll } });
  }
  if (tagStable.length > 0) {
    branches.push({ source: "TAG", isPrerelease: false, repositoryId: { in: tagStable } });
  }
  if (tagAll.length > 0) {
    branches.push({ source: "TAG", repositoryId: { in: tagAll } });
  }
  if (commitStable.length > 0) {
    branches.push({
      source: "COMMIT",
      isPrerelease: false,
      repositoryId: { in: commitStable },
      ...(assumeUserStateExists ? {} : { userStates: { some: { userId } } }),
    });
  }
  if (commitAll.length > 0) {
    branches.push({
      source: "COMMIT",
      repositoryId: { in: commitAll },
      ...(assumeUserStateExists ? {} : { userStates: { some: { userId } } }),
    });
  }

  if (branches.length === 0) {
    return null;
  }
  return branches.length === 1
    ? { isDraft: false, ...branches[0] }
    : { isDraft: false, OR: branches };
};

type SearchableSubscription = SubscriptionVisibility & { fullName: string; tagNames: string[] };

const hasSearchableMetadata = (sub: SubscriptionVisibility): sub is SearchableSubscription =>
  typeof sub.fullName === "string" && Array.isArray(sub.tagNames);

/**
 * Subscription-resolved equivalent of {@link buildFeedWhere}. Returns `null` when no subscription matches
 * the requested `tagSlug` / `repositoryId` or tracking visibility.
 */
export const buildFeedWhereForSubscriptions = (
  userId: string,
  filters: Partial<FeedFilters>,
  subscriptions: readonly SubscriptionVisibility[],
  options?: BuildFeedWhereOptions,
): Prisma.ReleaseWhereInput | null => {
  let matching = subscriptions;
  const { tagSlug, repositoryId } = filters;
  if (tagSlug !== undefined && tagSlug !== "") {
    matching = matching.filter((sub) => sub.tagSlugs.includes(tagSlug));
  }
  if (repositoryId !== undefined && repositoryId !== "") {
    matching = matching.filter((sub) => sub.repositoryId === repositoryId);
  }
  const visibility = visibleReleasesWhereForSubscriptions(userId, matching, options);
  if (!visibility) {
    return null;
  }

  const and: Prisma.ReleaseWhereInput[] = [visibility];
  if (repositoryId !== undefined && repositoryId !== "") {
    and.push({ repositoryId });
  }
  if (filters.onlyUnread === true && options?.omitOnlyUnread !== true) {
    and.push({ userStates: { some: { userId, isRead: false } } });
  }
  if (filters.semverType !== undefined) {
    and.push({ semverType: filters.semverType });
  }

  const q = filters.searchQuery?.trim();
  if (q !== undefined && q !== "") {
    const contains = { contains: q, mode: "insensitive" } as const;
    if (matching.every(hasSearchableMetadata)) {
      const qLower = q.toLowerCase();
      const matchedRepoIds = matching
        .filter(
          (sub) =>
            sub.fullName.toLowerCase().includes(qLower) ||
            sub.tagNames.some((tagName) => tagName.toLowerCase().includes(qLower)),
        )
        .map((sub) => sub.repositoryId);
      and.push({
        OR: [
          { tagName: contains },
          { title: contains },
          { bodyMarkdown: contains },
          ...(matchedRepoIds.length > 0 ? [{ repositoryId: { in: matchedRepoIds } }] : []),
        ],
      });
    } else {
      and.push({
        OR: [
          { tagName: contains },
          { title: contains },
          { bodyMarkdown: contains },
          { repository: { fullName: contains } },
          {
            repository: {
              subscriptions: { some: { userId, tags: { some: { tag: { name: contains } } } } },
            },
          },
        ],
      });
    }
  }

  return { AND: and };
};

// ---------------------------------------------------------------------------
// Selects & mapping
// ---------------------------------------------------------------------------

const feedItemSelect = (userId: string) =>
  ({
    id: true,
    source: true,
    tagName: true,
    title: true,
    htmlUrl: true,
    isPrerelease: true,
    semverType: true,
    publishedAt: true,
    repository: {
      select: {
        id: true,
        owner: true,
        name: true,
        fullName: true,
        avatarUrl: true,
        htmlUrl: true,
        subscriptions: {
          where: { userId },
          select: {
            id: true,
            currentVersion: true,
            tags: {
              select: { tag: { select: { id: true, name: true, slug: true, colorHex: true } } },
            },
          },
        },
      },
    },
    userStates: { where: { userId }, select: { isRead: true } },
  }) satisfies Prisma.ReleaseSelect;

const flatFeedItemSelect = (userId: string, includeUserStates: boolean) =>
  ({
    id: true,
    repositoryId: true,
    source: true,
    tagName: true,
    title: true,
    htmlUrl: true,
    isPrerelease: true,
    semverType: true,
    publishedAt: true,
    ...(includeUserStates ? { userStates: { where: { userId }, select: { isRead: true } } } : {}),
  }) satisfies Prisma.ReleaseSelect;

type FeedRow = Prisma.ReleaseGetPayload<{ select: ReturnType<typeof feedItemSelect> }>;
interface FlatFeedRow {
  id: string;
  repositoryId: string;
  source: ReleaseSource;
  tagName: string;
  title: string;
  htmlUrl: string;
  isPrerelease: boolean;
  semverType: SemverType;
  publishedAt: Date;
  userStates?: { isRead: boolean }[];
}

const byName = (a: { name: string }, b: { name: string }): number =>
  a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

const toFeedItem = (row: FeedRow, isReadOverride?: boolean): FeedItem => {
  const { subscriptions, ...repository } = row.repository;
  const [subscription] = subscriptions;
  const currentVersion = subscription?.currentVersion;
  return {
    id: row.id,
    source: row.source,
    tagName: row.tagName,
    title: row.title,
    htmlUrl: row.htmlUrl,
    isPrerelease: row.isPrerelease,
    semverType: row.semverType,
    publishedAt: row.publishedAt,
    repository,
    subscriptionId: subscription?.id ?? null,
    tags: (subscription?.tags.map((t) => t.tag) ?? []).toSorted(byName),
    isRead: isReadOverride ?? row.userStates[0]?.isRead ?? true,
    newerThanMine: false,
    isMyVersion:
      row.source !== "COMMIT" &&
      currentVersion !== undefined &&
      currentVersion !== null &&
      currentVersion !== "" &&
      versionTagCandidates(currentVersion).includes(row.tagName),
  };
};

const toFeedItemFromContext = (
  row: FlatFeedRow,
  ctx: FeedRepoContext,
  isReadOverride?: boolean,
): FeedItem => ({
  id: row.id,
  source: row.source,
  tagName: row.tagName,
  title: row.title,
  htmlUrl: row.htmlUrl,
  isPrerelease: row.isPrerelease,
  semverType: row.semverType,
  publishedAt: row.publishedAt,
  repository: ctx.repository,
  subscriptionId: ctx.subscriptionId,
  tags: ctx.tags,
  isRead: isReadOverride ?? row.userStates?.[0]?.isRead ?? true,
  newerThanMine: false,
  isMyVersion:
    row.source !== "COMMIT" &&
    ctx.currentVersion !== null &&
    ctx.currentVersion !== "" &&
    versionTagCandidates(ctx.currentVersion).includes(row.tagName),
});

/**
 * Sets `newerThanMine` on the release / tag rows of repositories where the user set "my version":
 * newer than the stored row matching that version, or by SemVer when none matches. One query for
 * the anchor rows of the page, none when no version is set.
 */
const markNewerThanMine = async <T extends FeedItem>(
  items: T[],
  rowsOrVersions: FeedRow[] | ReadonlyMap<string, string>,
): Promise<T[]> => {
  let versions: Map<string, string>;
  if (Array.isArray(rowsOrVersions)) {
    versions = new Map<string, string>();
    for (const row of rowsOrVersions) {
      const version = row.repository.subscriptions[0]?.currentVersion;
      if (version !== undefined && version !== null && version !== "") {
        versions.set(row.repository.id, version);
      }
    }
  } else {
    versions = new Map(rowsOrVersions);
  }
  if (versions.size === 0) {
    return items;
  }
  const candidates = [...new Set([...versions.values()].flatMap(versionTagCandidates))];
  const anchors = await prisma.release.findMany({
    where: {
      repositoryId: { in: [...versions.keys()] },
      source: { in: ["RELEASE" as const, "TAG" as const] },
      tagName: { in: candidates },
    },
    select: { repositoryId: true, tagName: true, publishedAt: true },
  });
  const anchorAt = new Map<string, Date>();
  for (const [repositoryId, version] of versions) {
    // Same preference as `findVersionRow`: the exact text first, then a `v`-prefix variant.
    for (const candidate of versionTagCandidates(version)) {
      const anchor = anchors.find(
        (a) => a.repositoryId === repositoryId && a.tagName === candidate,
      );
      if (anchor) {
        anchorAt.set(repositoryId, anchor.publishedAt);
        break;
      }
    }
  }
  return items.map((item) => {
    const version = versions.get(item.repository.id);
    if (version === undefined || version === "" || item.source === "COMMIT") {
      return item;
    }
    return {
      ...item,
      newerThanMine: isNewerThanVersion(item, version, anchorAt.get(item.repository.id) ?? null),
    };
  });
};

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/**
 * Keyset cursor `<publishedAt ms>.<id>`. Unlike Prisma's `cursor` + `skip: 1`, it stays correct
 * when the cursor row itself no longer matches the filter (e.g. it was just marked read in the
 * Unread view, or its repository was unsubscribed).
 */
export const encodeFeedCursor = (row: { publishedAt: Date; id: string }): string =>
  `${row.publishedAt.getTime()}.${row.id}`;

export const decodeFeedCursor = (cursor: string): { publishedAt: Date; id: string } | null => {
  const match = /^(?<timestampMs>\d{1,15})\.(?<id>[A-Za-z0-9_-]{1,64})$/u.exec(cursor);
  const timestampMs = match?.groups?.timestampMs;
  const id = match?.groups?.id;
  if (timestampMs === undefined || id === undefined) {
    return null;
  }
  const publishedAt = new Date(Number(timestampMs));
  return Number.isNaN(publishedAt.getTime()) ? null : { publishedAt, id };
};

/** Rows strictly after the cursor in `(publishedAt, id)` order. */
export const afterCursorWhere = (
  cursor: { publishedAt: Date; id: string },
  direction: "asc" | "desc",
): Prisma.ReleaseWhereInput => {
  const op = direction === "desc" ? "lt" : "gt";
  const boundOp = direction === "desc" ? "lte" : "gte";
  return {
    publishedAt: { [boundOp]: cursor.publishedAt },
    OR: [
      { publishedAt: { [op]: cursor.publishedAt } },
      { publishedAt: cursor.publishedAt, id: { [op]: cursor.id } },
    ],
  };
};

const hasRawSqlSupport = (): boolean =>
  typeof prisma.$queryRaw === "function" &&
  typeof (Prisma as typeof Prisma | undefined)?.sql === "function";

const escapeLike = (value: string): string =>
  value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");

const buildSqlVisibilityBranches = (
  userId: string,
  subscriptions: readonly SubscriptionVisibility[],
  options?: VisibleReleasesOptions,
): Prisma.Sql[] => {
  const { releaseStable, releaseAll, tagStable, tagAll, commitStable, commitAll } =
    bucketSubscriptions(subscriptions);
  const commitStateGuard =
    options?.assumeUserStateExists === true
      ? Prisma.empty
      : Prisma.sql` AND EXISTS (SELECT 1 FROM "UserReleaseState" urs WHERE urs."releaseId" = r."id" AND urs."userId" = ${userId})`;

  const sqlBranches: Prisma.Sql[] = [];
  if (releaseStable.length > 0) {
    sqlBranches.push(
      Prisma.sql`(r."source" = 'RELEASE' AND r."isPrerelease" = false AND r."repositoryId" = ANY(${releaseStable}::text[]))`,
    );
  }
  if (releaseAll.length > 0) {
    sqlBranches.push(
      Prisma.sql`(r."source" = 'RELEASE' AND r."repositoryId" = ANY(${releaseAll}::text[]))`,
    );
  }
  if (tagStable.length > 0) {
    sqlBranches.push(
      Prisma.sql`(r."source" = 'TAG' AND r."isPrerelease" = false AND r."repositoryId" = ANY(${tagStable}::text[]))`,
    );
  }
  if (tagAll.length > 0) {
    sqlBranches.push(
      Prisma.sql`(r."source" = 'TAG' AND r."repositoryId" = ANY(${tagAll}::text[]))`,
    );
  }
  if (commitStable.length > 0) {
    sqlBranches.push(
      Prisma.sql`(r."source" = 'COMMIT' AND r."isPrerelease" = false AND r."repositoryId" = ANY(${commitStable}::text[])${commitStateGuard})`,
    );
  }
  if (commitAll.length > 0) {
    sqlBranches.push(
      Prisma.sql`(r."source" = 'COMMIT' AND r."repositoryId" = ANY(${commitAll}::text[])${commitStateGuard})`,
    );
  }
  return sqlBranches;
};

const buildTextSearchCondition = (
  userId: string,
  q: string,
  likePattern: string,
): Prisma.Sql => Prisma.sql`(
  r."searchVector" @@ (websearch_to_tsquery('english', ${q}) || websearch_to_tsquery('simple', ${q}))
  OR r."tagName" ILIKE ${likePattern}
  OR r."title" ILIKE ${likePattern}
  OR EXISTS (
    SELECT 1 FROM "Repository" repo
    WHERE repo."id" = r."repositoryId"
      AND repo."fullName" ILIKE ${likePattern}
  )
  OR EXISTS (
    SELECT 1 FROM "UserSubscription" us
    INNER JOIN "SubscriptionTag" st ON st."subscriptionId" = us."id"
    INNER JOIN "Tag" t ON t."id" = st."tagId"
    WHERE us."repositoryId" = r."repositoryId"
      AND us."userId" = ${userId}
      AND t."name" ILIKE ${likePattern}
  )
)`;

const buildUnscopedSearchConditions = (
  userId: string,
  q: string,
  likePattern: string,
  tagSlug: string | undefined,
  assumeUserStateExists: boolean,
): Prisma.Sql[] => {
  const tagClause =
    tagSlug !== undefined && tagSlug !== ""
      ? Prisma.sql`AND EXISTS (
          SELECT 1 FROM "SubscriptionTag" st
          INNER JOIN "Tag" t ON t."id" = st."tagId"
          WHERE st."subscriptionId" = us."id"
            AND t."slug" = ${tagSlug}
        )`
      : Prisma.empty;
  const commitStateGuard = assumeUserStateExists
    ? Prisma.empty
    : Prisma.sql` AND EXISTS (SELECT 1 FROM "UserReleaseState" urs WHERE urs."releaseId" = r."id" AND urs."userId" = ${userId})`;

  return [
    Prisma.sql`EXISTS (
      SELECT 1 FROM "UserSubscription" us
      WHERE us."repositoryId" = r."repositoryId"
        AND us."userId" = ${userId}
        ${tagClause}
        AND (r."isPrerelease" = false OR us."includePrereleases" = true)
        AND (
          (r."source" = 'RELEASE' AND us."trackMode" IN ('RELEASES', 'TAGS_AND_COMMITS'))
          OR (r."source" = 'TAG' AND us."trackMode" = 'TAGS_AND_COMMITS')
          OR (r."source" = 'COMMIT' AND us."trackPaths" = true${commitStateGuard})
        )
    )`,
    buildTextSearchCondition(userId, q, likePattern),
  ];
};

const buildScopedSearchConditions = (
  userId: string,
  q: string,
  likePattern: string,
  subscriptions: readonly SubscriptionVisibility[],
  filters: Partial<FeedFilters>,
  assumeUserStateExists: boolean,
): Prisma.Sql[] | null => {
  let matching = subscriptions;
  const { tagSlug, repositoryId } = filters;
  if (tagSlug !== undefined && tagSlug !== "") {
    matching = matching.filter((sub) => sub.tagSlugs.includes(tagSlug));
  }
  if (repositoryId !== undefined && repositoryId !== "") {
    matching = matching.filter((sub) => sub.repositoryId === repositoryId);
  }
  const visibilityBranches = buildSqlVisibilityBranches(userId, matching, {
    assumeUserStateExists,
  });
  if (visibilityBranches.length === 0) {
    return null;
  }
  const conditions: Prisma.Sql[] = [Prisma.sql`(${Prisma.join(visibilityBranches, " OR ")})`];

  if (matching.every(hasSearchableMetadata)) {
    const qLower = q.toLowerCase();
    const matchedRepoIds = matching
      .filter(
        (sub) =>
          sub.fullName.toLowerCase().includes(qLower) ||
          sub.tagNames.some((tagName) => tagName.toLowerCase().includes(qLower)),
      )
      .map((sub) => sub.repositoryId);
    conditions.push(
      Prisma.sql`(
        r."searchVector" @@ (websearch_to_tsquery('english', ${q}) || websearch_to_tsquery('simple', ${q}))
        OR r."tagName" ILIKE ${likePattern}
        OR r."title" ILIKE ${likePattern}
        OR r."repositoryId" = ANY(${matchedRepoIds}::text[])
      )`,
    );
  } else {
    conditions.push(buildTextSearchCondition(userId, q, likePattern));
  }
  return conditions;
};

const buildSearchConditions = (
  userId: string,
  filters: Partial<FeedFilters>,
  subscriptions?: readonly SubscriptionVisibility[],
  options?: {
    assumeUserStateExists?: boolean;
    after?: { publishedAt: Date; id: string } | null;
    direction?: "asc" | "desc";
  },
): Prisma.Sql[] | null => {
  const q = filters.searchQuery?.trim();
  if (q === undefined || q === "") {
    return null;
  }
  const likePattern = `%${escapeLike(q)}%`;
  const assumeUserStateExists = options?.assumeUserStateExists === true;
  const scoped =
    subscriptions === undefined
      ? buildUnscopedSearchConditions(
          userId,
          q,
          likePattern,
          filters.tagSlug,
          assumeUserStateExists,
        )
      : buildScopedSearchConditions(
          userId,
          q,
          likePattern,
          subscriptions,
          filters,
          assumeUserStateExists,
        );
  if (!scoped) {
    return null;
  }
  const conditions: Prisma.Sql[] = [Prisma.sql`r."isDraft" = false`, ...scoped];

  if (filters.repositoryId !== undefined && filters.repositoryId !== "") {
    conditions.push(Prisma.sql`r."repositoryId" = ${filters.repositoryId}`);
  }
  if (filters.semverType !== undefined) {
    conditions.push(Prisma.sql`r."semverType" = ${filters.semverType}::"SemverType"`);
  }
  if (options?.after) {
    const cmp = options.direction === "asc" ? Prisma.sql`>` : Prisma.sql`<`;
    conditions.push(
      Prisma.sql`(r."publishedAt", r."id") ${cmp} (${options.after.publishedAt}::timestamptz, ${options.after.id})`,
    );
  }

  return conditions;
};

const hydrateFlatFeedRows = async (
  page: readonly FlatFeedRow[],
  hasMore: boolean,
  repoContextById: ReadonlyMap<string, FeedRepoContext>,
  isReadOverride?: boolean,
): Promise<FeedPage> => {
  const last = page.at(-1);
  const versionByRepo = new Map<string, string>();
  const items = page.map((row) => {
    const ctx = repoContextById.get(row.repositoryId);
    if (!ctx) {
      throw new Error(`Missing repoContextById entry for repository ${row.repositoryId}`);
    }
    if (ctx.currentVersion !== null && ctx.currentVersion !== "") {
      versionByRepo.set(row.repositoryId, ctx.currentVersion);
    }
    return toFeedItemFromContext(row, ctx, isReadOverride);
  });
  return {
    items: await markNewerThanMine(items, versionByRepo),
    nextCursor: hasMore && last ? encodeFeedCursor(last) : null,
  };
};

const hydrateFeedRows = async (
  page: FeedRow[],
  hasMore: boolean,
  isReadOverride?: boolean,
): Promise<FeedPage> => {
  const last = page.at(-1);
  return {
    items: await markNewerThanMine(
      page.map((row) => toFeedItem(row, isReadOverride)),
      page,
    ),
    nextCursor: hasMore && last ? encodeFeedCursor(last) : null,
  };
};

const getSearchFeedPage = async (params: {
  userId: string;
  filters: Partial<FeedFilters>;
  subscriptions?: readonly SubscriptionVisibility[] | undefined;
  repoContextById?: ReadonlyMap<string, FeedRepoContext> | undefined;
  after: { publishedAt: Date; id: string } | null;
  direction: "asc" | "desc";
  take: number;
  omitOnlyUnread: boolean;
}): Promise<FeedPage> => {
  const {
    userId,
    filters,
    subscriptions,
    repoContextById,
    after,
    direction,
    take,
    omitOnlyUnread,
  } = params;
  const conditions = buildSearchConditions(userId, filters, subscriptions, {
    assumeUserStateExists: omitOnlyUnread,
    after,
    direction,
  });
  if (!conditions) {
    return { items: [], nextCursor: null };
  }

  const joinSql = omitOnlyUnread
    ? Prisma.sql`INNER JOIN "UserReleaseState" urs ON urs."releaseId" = r."id" AND urs."userId" = ${userId} AND urs."isRead" = false`
    : Prisma.empty;
  const orderSql =
    direction === "asc"
      ? Prisma.sql`ORDER BY r."publishedAt" ASC, r."id" ASC`
      : Prisma.sql`ORDER BY r."publishedAt" DESC, r."id" DESC`;
  const matchedRows = await prisma.$queryRaw<{ id: string }[]>(
    Prisma.sql`SELECT r."id"
      FROM "Release" r
      ${joinSql}
      WHERE ${Prisma.join(conditions, " AND ")}
      ${orderSql}
      LIMIT ${take + 1}`,
  );
  const hasMore = matchedRows.length > take;
  const pageIds = (hasMore ? matchedRows.slice(0, take) : matchedRows).map((r) => r.id);
  if (pageIds.length === 0) {
    return { items: [], nextCursor: null };
  }

  const isReadOverride = omitOnlyUnread ? false : undefined;
  if (repoContextById && repoContextById.size > 0) {
    const rows = (await prisma.release.findMany({
      where: { id: { in: pageIds } },
      select: flatFeedItemSelect(userId, !omitOnlyUnread),
    })) as FlatFeedRow[];
    const byId = new Map(rows.map((r) => [r.id, r]));
    const page = pageIds.flatMap((id) => {
      const row = byId.get(id);
      return row ? [row] : [];
    });
    return await hydrateFlatFeedRows(page, hasMore, repoContextById, isReadOverride);
  }

  const rows = await prisma.release.findMany({
    where: { id: { in: pageIds } },
    select: feedItemSelect(userId),
  });
  const byId = new Map(rows.map((r) => [r.id, r]));
  const page = pageIds.flatMap((id) => {
    const row = byId.get(id);
    return row ? [row] : [];
  });
  return await hydrateFeedRows(page, hasMore, isReadOverride);
};

const getUnreadFeedPage = async (params: {
  userId: string;
  releaseWhere: Prisma.ReleaseWhereInput;
  direction: "asc" | "desc";
  take: number;
  repoContextById?: ReadonlyMap<string, FeedRepoContext> | undefined;
}): Promise<FeedPage> => {
  const { userId, releaseWhere, direction, take, repoContextById } = params;
  if (repoContextById && repoContextById.size > 0) {
    const stateRows = await prisma.userReleaseState.findMany({
      where: { userId, isRead: false, release: releaseWhere },
      orderBy: [{ release: { publishedAt: direction } }, { release: { id: direction } }],
      take: take + 1,
      select: { release: { select: flatFeedItemSelect(userId, false) } },
    });
    const hasMore = stateRows.length > take;
    const page = (hasMore ? stateRows.slice(0, take) : stateRows).map((row) => row.release);
    return await hydrateFlatFeedRows(page, hasMore, repoContextById, false);
  }

  const stateRows = await prisma.userReleaseState.findMany({
    where: { userId, isRead: false, release: releaseWhere },
    orderBy: [{ release: { publishedAt: direction } }, { release: { id: direction } }],
    take: take + 1,
    select: { release: { select: feedItemSelect(userId) } },
  });
  const hasMore = stateRows.length > take;
  const page = (hasMore ? stateRows.slice(0, take) : stateRows).map((row) => row.release);
  return await hydrateFeedRows(page, hasMore, false);
};

const getAllFeedPage = async (params: {
  userId: string;
  releaseWhere: Prisma.ReleaseWhereInput;
  direction: "asc" | "desc";
  take: number;
  repoContextById?: ReadonlyMap<string, FeedRepoContext> | undefined;
}): Promise<FeedPage> => {
  const { userId, releaseWhere, direction, take, repoContextById } = params;
  if (repoContextById && repoContextById.size > 0) {
    const rows = await prisma.release.findMany({
      where: releaseWhere,
      // `id` breaks ties between releases published in the same millisecond (keeps cursors stable).
      orderBy: [{ publishedAt: direction }, { id: direction }],
      take: take + 1,
      select: flatFeedItemSelect(userId, true),
    });
    const hasMore = rows.length > take;
    return await hydrateFlatFeedRows(
      hasMore ? rows.slice(0, take) : rows,
      hasMore,
      repoContextById,
    );
  }

  const rows = await prisma.release.findMany({
    where: releaseWhere,
    // `id` breaks ties between releases published in the same millisecond (keeps cursors stable).
    orderBy: [{ publishedAt: direction }, { id: direction }],
    take: take + 1,
    select: feedItemSelect(userId),
  });
  const hasMore = rows.length > take;
  return await hydrateFeedRows(hasMore ? rows.slice(0, take) : rows, hasMore);
};

/** Cursor-paginated release feed, newest first by default. */
export const getReleaseFeed = async (params: GetReleaseFeedParams): Promise<FeedPage> => {
  const {
    userId,
    cursor,
    limit = FEED_PAGE_SIZE,
    subscriptions,
    repoContextById,
    ...filters
  } = params;
  const take = Math.min(Math.max(limit, 1), 100);
  const direction = filters.sort === "oldest" ? "asc" : "desc";
  const hasCursor = cursor !== undefined && cursor !== null && cursor !== "";
  const after = hasCursor ? decodeFeedCursor(cursor) : null;
  if (hasCursor && !after) {
    return { items: [], nextCursor: null };
  }

  const omitOnlyUnread = filters.onlyUnread === true;
  const searchTerm = filters.searchQuery?.trim();

  if (searchTerm !== undefined && searchTerm !== "" && hasRawSqlSupport()) {
    return await getSearchFeedPage({
      userId,
      filters,
      subscriptions,
      repoContextById,
      after,
      direction,
      take,
      omitOnlyUnread,
    });
  }

  const where = subscriptions
    ? buildFeedWhereForSubscriptions(userId, filters, subscriptions, {
        omitOnlyUnread,
        assumeUserStateExists: omitOnlyUnread,
      })
    : buildFeedWhere(userId, omitOnlyUnread ? { ...filters, onlyUnread: false } : filters);
  if (!where) {
    return { items: [], nextCursor: null };
  }

  const releaseWhere = after ? { AND: [where, afterCursorWhere(after, direction)] } : where;
  const pageLoader = omitOnlyUnread ? getUnreadFeedPage : getAllFeedPage;
  return await pageLoader({ userId, releaseWhere, direction, take, repoContextById });
};

/** Unread releases matching a filter (for views narrowed by SemVer type or search). */
export const countUnread = async (
  userId: string,
  filters: Partial<FeedFilters>,
  subscriptions?: readonly SubscriptionVisibility[],
): Promise<number> => {
  const searchTerm = filters.searchQuery?.trim();
  if (searchTerm !== undefined && searchTerm !== "" && hasRawSqlSupport()) {
    const conditions = buildSearchConditions(userId, filters, subscriptions, {
      assumeUserStateExists: true,
    });
    if (!conditions) {
      return 0;
    }
    const rows = await prisma.$queryRaw<{ count: number }[]>(
      Prisma.sql`SELECT COUNT(*)::int AS "count"
        FROM "UserReleaseState" urs
        INNER JOIN "Release" r ON r."id" = urs."releaseId"
        WHERE urs."userId" = ${userId}
          AND urs."isRead" = false
          AND ${Prisma.join(conditions, " AND ")}`,
    );
    return rows[0]?.count ?? 0;
  }

  const releaseWhere = subscriptions
    ? buildFeedWhereForSubscriptions(userId, filters, subscriptions, {
        omitOnlyUnread: true,
        assumeUserStateExists: true,
      })
    : buildFeedWhere(userId, { ...filters, onlyUnread: false });
  if (!releaseWhere) {
    return 0;
  }
  return await prisma.userReleaseState.count({
    where: { userId, isRead: false, release: releaseWhere },
  });
};

/**
 * Unread release ids matching a search query via the FTS `searchVector` path, or `null` when
 * there is no search query or `$queryRaw` is unavailable (caller falls back to Prisma `updateMany`).
 */
export const findSearchUnreadReleaseIds = async (
  userId: string,
  filters: Partial<FeedFilters>,
  subscriptions?: readonly SubscriptionVisibility[],
): Promise<string[] | null> => {
  const searchTerm = filters.searchQuery?.trim();
  if (searchTerm === undefined || searchTerm === "" || !hasRawSqlSupport()) {
    return null;
  }
  const conditions = buildSearchConditions(userId, filters, subscriptions, {
    assumeUserStateExists: true,
  });
  if (!conditions) {
    return [];
  }
  const rows = await prisma.$queryRaw<{ id: string }[]>(
    Prisma.sql`SELECT r."id"
      FROM "UserReleaseState" urs
      INNER JOIN "Release" r ON r."id" = urs."releaseId"
      WHERE urs."userId" = ${userId}
        AND urs."isRead" = false
        AND ${Prisma.join(conditions, " AND ")}`,
  );
  return rows.map((row) => row.id);
};

/** A single release with its changelog, or null if the user can't see it. */
export const getReleaseDetail = async (
  userId: string,
  releaseId: string,
): Promise<ReleaseDetail | null> => {
  const row = await prisma.release.findFirst({
    where: { AND: [{ id: releaseId }, visibleReleasesWhere(userId)] },
    select: {
      ...feedItemSelect(userId),
      bodyMarkdown: true,
      repository: { select: { ...feedItemSelect(userId).repository.select, lastPolledAt: true } },
    },
  });
  if (!row) {
    return null;
  }
  const { lastPolledAt, ...repository } = row.repository;
  const [item] = await markNewerThanMine(
    [toFeedItem({ ...row, repository })],
    [{ ...row, repository }],
  );
  if (!item) {
    return null;
  }
  return {
    ...item,
    bodyMarkdown: row.bodyMarkdown,
    repositoryLastPolledAt: lastPolledAt,
  };
};

export interface SidebarTag extends TagPill {
  repositoryCount: number;
  unreadCount: number;
}

export interface UnreadByRepository {
  repositoryId: string;
  fullName: string;
  avatarUrl: string | null;
  unreadCount: number;
}

interface SubscriptionSummary {
  id: string;
  repositoryId: string;
  fullName: string;
  tagIds: string[];
}

export interface DashboardData {
  tags: SidebarTag[];
  subscriptions: SubscriptionSummary[];
  subscriptionVisibility: SubscriptionVisibility[];
  totalUnread: number;
  /** Repositories with unread releases, most unread first. */
  unreadByRepository: UnreadByRepository[];
}

interface UserFeedTagSummary extends TagPill {
  repositoryCount: number;
  subscriptionIds: string[];
}

export interface UserFeedContext {
  tags: UserFeedTagSummary[];
  subscriptions: SubscriptionSummary[];
  subscriptionVisibility: SubscriptionVisibility[];
  hasVisibilityFields: boolean;
  repoContextById: Map<string, FeedRepoContext>;
  unreadByRepositoryBase: { repositoryId: string; fullName: string; avatarUrl: string | null }[];
}

/**
 * Loads the user's tags and subscriptions once per request (`React.cache`), providing the
 * metadata needed by `getReleaseFeed`, `getDashboardData`, `loadMoreReleasesAction`, and `markAllReadAction`.
 */
export const getUserFeedContext = cache(async (userId: string): Promise<UserFeedContext> => {
  const [rawTags, rawSubscriptions] = await Promise.all([
    prisma.tag.findMany({
      where: { userId },
      select: {
        id: true,
        name: true,
        slug: true,
        colorHex: true,
        subscriptions: { select: { subscriptionId: true } },
      },
    }),
    prisma.userSubscription.findMany({
      where: { userId },
      select: {
        id: true,
        repositoryId: true,
        includePrereleases: true,
        trackMode: true,
        trackPaths: true,
        currentVersion: true,
        repository: {
          select: {
            id: true,
            owner: true,
            name: true,
            fullName: true,
            avatarUrl: true,
            htmlUrl: true,
          },
        },
        tags: { select: { tagId: true } },
      },
    }),
  ]);

  const tagById = new Map<string, TagPill>();
  const tags: UserFeedTagSummary[] = rawTags
    .map((row) => {
      const tag: TagPill = { id: row.id, name: row.name, slug: row.slug, colorHex: row.colorHex };
      tagById.set(row.id, tag);
      return {
        id: row.id,
        name: row.name,
        slug: row.slug,
        colorHex: row.colorHex,
        repositoryCount: row.subscriptions.length,
        subscriptionIds: row.subscriptions.map((link) => link.subscriptionId),
      };
    })
    .toSorted(byName);

  const hasVisibilityFields = rawSubscriptions.every(
    (s) =>
      typeof s.trackMode === "string" &&
      typeof s.includePrereleases === "boolean" &&
      typeof s.trackPaths === "boolean",
  );

  const subscriptionVisibility: SubscriptionVisibility[] = [];
  const repoContextById = new Map<string, FeedRepoContext>();
  const subscriptions: SubscriptionSummary[] = [];
  const unreadByRepositoryBase: UserFeedContext["unreadByRepositoryBase"] = [];

  for (const s of rawSubscriptions) {
    const resolvedTags = s.tags
      .flatMap((t) => {
        const pill = tagById.get(t.tagId);
        return pill ? [pill] : [];
      })
      .toSorted(byName);

    subscriptions.push({
      id: s.id,
      repositoryId: s.repositoryId,
      fullName: s.repository.fullName,
      tagIds: s.tags.map((t) => t.tagId),
    });

    unreadByRepositoryBase.push({
      repositoryId: s.repositoryId,
      fullName: s.repository.fullName,
      avatarUrl: s.repository.avatarUrl,
    });

    if (hasVisibilityFields) {
      subscriptionVisibility.push({
        repositoryId: s.repositoryId,
        includePrereleases: s.includePrereleases,
        trackMode: s.trackMode,
        trackPaths: s.trackPaths,
        tagSlugs: resolvedTags.map((t) => t.slug),
        fullName: s.repository.fullName,
        tagNames: resolvedTags.map((t) => t.name),
      });
    }

    const repo = s.repository;
    if (
      typeof repo.id === "string" &&
      typeof repo.owner === "string" &&
      typeof repo.name === "string" &&
      typeof repo.htmlUrl === "string"
    ) {
      repoContextById.set(s.repositoryId, {
        repository: {
          id: repo.id,
          owner: repo.owner,
          name: repo.name,
          fullName: repo.fullName,
          avatarUrl: repo.avatarUrl,
          htmlUrl: repo.htmlUrl,
        },
        subscriptionId: s.id,
        currentVersion: s.currentVersion ?? null,
        tags: resolvedTags,
      });
    }
  }

  subscriptions.sort((a, b) => a.fullName.localeCompare(b.fullName));

  return {
    tags,
    subscriptions,
    subscriptionVisibility,
    hasVisibilityFields,
    repoContextById,
    unreadByRepositoryBase,
  };
});

/**
 * Sidebar / navbar data: tags with per-tag unread counts, subscriptions and unread totals.
 * Shares {@link getUserFeedContext} with the feed page via React `cache()` and counts unread
 * items from the partial unread index on `UserReleaseState`.
 */
export const getDashboardData = cache(async (userId: string): Promise<DashboardData> => {
  const ctx = await getUserFeedContext(userId);

  const hasSqlBuckets = ctx.hasVisibilityFields && hasRawSqlSupport();
  let unreadByRepoId: Map<string, number>;

  if (ctx.subscriptions.length === 0) {
    unreadByRepoId = new Map();
  } else if (hasSqlBuckets) {
    const sqlBranches = buildSqlVisibilityBranches(userId, ctx.subscriptionVisibility, {
      assumeUserStateExists: true,
    });

    if (sqlBranches.length === 0) {
      unreadByRepoId = new Map();
    } else {
      const grouped = await prisma.$queryRaw<{ repositoryId: string; count: number }[]>(
        Prisma.sql`SELECT r."repositoryId" AS "repositoryId", COUNT(*)::int AS "count"
          FROM "UserReleaseState" urs
          INNER JOIN "Release" r ON r."id" = urs."releaseId"
          WHERE urs."userId" = ${userId}
            AND urs."isRead" = false
            AND r."isDraft" = false
            AND (${Prisma.join(sqlBranches, " OR ")})
          GROUP BY r."repositoryId"`,
      );
      unreadByRepoId = new Map(grouped.map((row) => [row.repositoryId, row.count]));
    }
  } else {
    const visibilityWhere = ctx.hasVisibilityFields
      ? visibleReleasesWhereForSubscriptions(userId, ctx.subscriptionVisibility, {
          assumeUserStateExists: true,
        })
      : visibleReleasesWhere(userId);
    const unreadStates = visibilityWhere
      ? await prisma.userReleaseState.findMany({
          where: { userId, isRead: false, release: visibilityWhere },
          select: { release: { select: { repositoryId: true } } },
        })
      : [];
    unreadByRepoId = new Map<string, number>();
    for (const row of unreadStates) {
      const repoId = row.release.repositoryId;
      unreadByRepoId.set(repoId, (unreadByRepoId.get(repoId) ?? 0) + 1);
    }
  }
  const unreadBySubscriptionId = new Map(
    ctx.subscriptions.map((s) => [s.id, unreadByRepoId.get(s.repositoryId) ?? 0]),
  );

  const sidebarTags: SidebarTag[] = ctx.tags.map(({ subscriptionIds, ...tag }) => ({
    ...tag,
    unreadCount: subscriptionIds.reduce(
      (sum, subId) => sum + (unreadBySubscriptionId.get(subId) ?? 0),
      0,
    ),
  }));

  const unreadByRepository: UnreadByRepository[] = ctx.unreadByRepositoryBase
    .map((r) => ({
      ...r,
      unreadCount: unreadByRepoId.get(r.repositoryId) ?? 0,
    }))
    .filter((r) => r.unreadCount > 0)
    .toSorted((a, b) => b.unreadCount - a.unreadCount || a.fullName.localeCompare(b.fullName));

  return {
    tags: sidebarTags,
    subscriptions: ctx.subscriptions,
    subscriptionVisibility: ctx.subscriptionVisibility,
    totalUnread: unreadByRepository.reduce((sum, r) => sum + r.unreadCount, 0),
    unreadByRepository,
  };
});

export interface TrackedRepository {
  subscriptionId: string;
  includePrereleases: boolean;
  /** Release tracking: "Releases only", "Releases + tags" or `NONE`. */
  trackMode: TrackMode;
  /** "Files / folders": commits touching `watchedPaths`, alongside the release mode. */
  trackPaths: boolean;
  /** Watched file or folder paths; kept while `trackPaths` is off. */
  watchedPaths: string[];
  subscribedAt: Date;
  tags: TagPill[];
  /** Pinned repositories sort first on `/repositories`. */
  isPinned: boolean;
  /** The user's plain-text note. */
  note: string | null;
  /** Per-repository notification override (enforced by the worker fan-out). */
  notificationLevel: NotificationLevel;
  /** External notifications are skipped until then. */
  snoozedUntil: Date | null;
  /** The version the user runs. */
  currentVersion: string | null;
  /** How far `currentVersion` is behind the visible releases / tags; `null` when unset or not comparable. */
  versionStatus: VersionStatus | null;
  repository: FeedRepository & {
    description: string | null;
    starsCount: number;
    lastPolledAt: Date | null;
    pollStatus: "IDLE" | "POLLING" | "ERROR";
    releaseCount: number;
    history: RepositoryHistory;
  };
  latestRelease: {
    id: string;
    source: ReleaseSource;
    tagName: string;
    semverType: SemverType;
    publishedAt: Date;
  } | null;
  /** `publishedAt` of the newest item visible to the user (release, tag or commit); `null` when there is none. */
  latestActivityAt: Date | null;
}

/** Release-history backfill state of a repository. */
export interface RepositoryHistory {
  status: BackfillStatus;
  /** GitHub has older releases that "Load older releases" could import. */
  hasMore: boolean;
  target: number;
  /** Publication date of the oldest stored release. */
  oldestAt: Date | null;
}

const TRACKED_REPOSITORY_SELECT = {
  id: true,
  includePrereleases: true,
  trackMode: true,
  trackPaths: true,
  watchedPaths: true,
  isPinned: true,
  note: true,
  notificationLevel: true,
  snoozedUntil: true,
  currentVersion: true,
  createdAt: true,
  tags: { select: { tag: { select: { id: true, name: true, slug: true, colorHex: true } } } },
  repository: {
    select: {
      id: true,
      owner: true,
      name: true,
      fullName: true,
      avatarUrl: true,
      htmlUrl: true,
      description: true,
      starsCount: true,
      lastPolledAt: true,
      pollStatus: true,
      backfillStatus: true,
      backfillNextPage: true,
      backfillTarget: true,
    },
  },
} satisfies Prisma.UserSubscriptionSelect;

const FALLBACK_LATEST_RELEASE_SELECT = {
  id: true,
  tagName: true,
  semverType: true,
  publishedAt: true,
  isPrerelease: true,
  source: true,
} satisfies Prisma.ReleaseSelect;

type TrackedRepositoryRow = Prisma.UserSubscriptionGetPayload<{
  select: typeof TRACKED_REPOSITORY_SELECT;
}>;
type FallbackReleaseRow = Prisma.ReleaseGetPayload<{
  select: typeof FALLBACK_LATEST_RELEASE_SELECT;
}>;
interface LatestRow {
  id: string;
  source: ReleaseSource;
  tagName: string;
  semverType: SemverType;
  publishedAt: Date;
}
type LatestRepoRow = LatestRow & { repositoryId: string };

/** Most visible release / tag rows read per list to compute "N releases behind". */
const VERSION_ROWS_CAP = 5000;

/**
 * Maps a subscription row (+ the per-list lookups) to the view type shared by `/repositories` and
 * the repository settings page.
 */
const toTrackedRepository = (
  row: TrackedRepositoryRow & { repository: { releases?: FallbackReleaseRow[] } },
  extras: {
    oldestAt: Date | null;
    releaseCount: number;
    latestRelease?: LatestRow | undefined;
    latestCommit: LatestRow | undefined;
    versionStatus: VersionStatus | null;
  },
): TrackedRepository => {
  const { releases, backfillStatus, backfillNextPage, backfillTarget, ...repository } =
    row.repository;
  // The latest release when releases are tracked, else (or when none matches yet) the latest matching commit.
  const latestRelease =
    row.trackMode === "NONE"
      ? undefined
      : (extras.latestRelease ??
        releases?.find(
          (r) =>
            (row.includePrereleases || !r.isPrerelease) &&
            (r.source === "RELEASE" || row.trackMode === "TAGS_AND_COMMITS"),
        ));
  const latestCommit = row.trackPaths ? extras.latestCommit : undefined;
  const latest = latestRelease ?? latestCommit;
  // The newest visible item of any kind ("Latest update" sort): a commit may be newer than the latest release.
  const activityTimes = [latestRelease?.publishedAt, latestCommit?.publishedAt].filter(
    (d): d is Date => d instanceof Date,
  );
  const latestActivityAt =
    activityTimes.length > 0 ? new Date(Math.max(...activityTimes.map((d) => d.getTime()))) : null;
  return {
    subscriptionId: row.id,
    includePrereleases: row.includePrereleases,
    trackMode: row.trackMode,
    trackPaths: row.trackPaths,
    watchedPaths: row.watchedPaths,
    subscribedAt: row.createdAt,
    tags: row.tags.map((t) => t.tag).toSorted(byName),
    isPinned: row.isPinned,
    note: row.note,
    notificationLevel: row.notificationLevel,
    snoozedUntil: row.snoozedUntil,
    currentVersion: row.currentVersion,
    versionStatus: extras.versionStatus,
    repository: {
      ...repository,
      releaseCount: extras.releaseCount,
      history: {
        status: backfillStatus,
        hasMore: backfillNextPage !== null,
        target: backfillTarget,
        oldestAt: extras.oldestAt,
      },
    },
    latestRelease: latest
      ? {
          id: latest.id,
          source: latest.source,
          tagName: latest.tagName,
          semverType: latest.semverType,
          publishedAt: latest.publishedAt,
        }
      : null,
    latestActivityAt,
  };
};

const loadLatestCommitsForPaths = async (
  userId: string,
  pathRepositoryIds: string[],
  canUseRawSql: boolean,
): Promise<LatestRepoRow[]> => {
  if (pathRepositoryIds.length === 0) {
    return [];
  }
  if (canUseRawSql) {
    // "Files / folders": one top-1 indexed LATERAL probe per repo instead of loading every commit into Node.
    return await prisma.$queryRaw<LatestRepoRow[]>(
      Prisma.sql`SELECT latest."id", latest."repositoryId", latest."source", latest."tagName", latest."semverType", latest."publishedAt"
        FROM unnest(${pathRepositoryIds}::text[]) AS repo("id")
        CROSS JOIN LATERAL (
          SELECT r."id", r."repositoryId", r."source", r."tagName", r."semverType", r."publishedAt"
          FROM "Release" r
          INNER JOIN "UserReleaseState" urs ON urs."releaseId" = r."id" AND urs."userId" = ${userId}
          WHERE r."isDraft" = false
            AND r."repositoryId" = repo."id"
            AND r."source" = 'COMMIT'
          ORDER BY r."publishedAt" DESC, r."id" DESC
          LIMIT 1
        ) latest`,
    );
  }
  return await prisma.release.findMany({
    where: {
      repositoryId: { in: pathRepositoryIds },
      isDraft: false,
      source: "COMMIT",
      userStates: { some: { userId } },
    },
    orderBy: [{ publishedAt: "desc" }, { id: "desc" }],
    distinct: ["repositoryId"],
    select: {
      id: true,
      repositoryId: true,
      source: true,
      tagName: true,
      semverType: true,
      publishedAt: true,
    },
  });
};

/**
 * Tracked repositories of a user matching `where` (always scoped to `userId`, which `where` cannot
 * override), with the lookups that take one query per list rather than per row: oldest stored
 * release, release count, latest visible release/commit and the "my version" status.
 */
export const loadTrackedRepositories = async (
  userId: string,
  where: Prisma.UserSubscriptionWhereInput = {},
): Promise<TrackedRepository[]> => {
  const canUseRawSql = hasRawSqlSupport();
  const rows = (await prisma.userSubscription.findMany({
    where: { ...where, userId },
    select: canUseRawSql
      ? TRACKED_REPOSITORY_SELECT
      : {
          ...TRACKED_REPOSITORY_SELECT,
          repository: {
            select: {
              ...TRACKED_REPOSITORY_SELECT.repository.select,
              releases: {
                // Filter before take: excluded tags/prereleases must never crowd out
                // the latest visible release, however many newer rows exist.
                where: {
                  AND: [visibleReleasesWhere(userId), { source: { in: ["RELEASE", "TAG"] } }],
                },
                orderBy: [{ publishedAt: "desc" }, { id: "desc" }],
                take: 1,
                select: FALLBACK_LATEST_RELEASE_SELECT,
              },
            },
          },
        },
  })) as (TrackedRepositoryRow & { repository: { releases?: FallbackReleaseRow[] } })[];
  if (rows.length === 0) {
    return [];
  }

  const allRepositoryIds = rows.map((row) => row.repository.id);
  const releaseSubs = rows.filter((row) => row.trackMode !== "NONE");
  const pathRepositoryIds = rows.filter((row) => row.trackPaths).map((row) => row.repository.id);
  const versionSubs = rows.filter(
    (row) => row.currentVersion !== null && row.currentVersion !== "" && row.trackMode !== "NONE",
  );
  const versionRepositoryIds = versionSubs.map((row) => row.repository.id);
  const versionVisibilityWhere =
    versionSubs.length > 0
      ? visibleReleasesWhereForSubscriptions(
          userId,
          versionSubs.map((row) => ({
            repositoryId: row.repository.id,
            includePrereleases: row.includePrereleases,
            trackMode: row.trackMode,
            trackPaths: false,
            tagSlugs: [],
          })),
        )
      : null;

  const [releaseSummary, latestReleases, latestCommits, versionRows] = await Promise.all([
    prisma.release.groupBy({
      by: ["repositoryId"],
      where: { repositoryId: { in: allRepositoryIds }, isDraft: false, source: "RELEASE" },
      _min: { publishedAt: true },
      _count: { _all: true },
    }),
    canUseRawSql && releaseSubs.length > 0
      ? prisma.$queryRaw<LatestRepoRow[]>(
          Prisma.sql`SELECT latest."id", latest."repositoryId", latest."source", latest."tagName", latest."semverType", latest."publishedAt"
            FROM unnest(
              ${releaseSubs.map((row) => row.repository.id)}::text[],
              ${releaseSubs.map((row) => row.includePrereleases)}::boolean[],
              ${releaseSubs.map((row) => row.trackMode)}::text[]
            ) AS s("repoId", "includePrereleases", "trackMode")
            CROSS JOIN LATERAL (
              SELECT r."id", r."repositoryId", r."source", r."tagName", r."semverType", r."publishedAt"
              FROM "Release" r
              WHERE r."isDraft" = false
                AND r."repositoryId" = s."repoId"
                AND (r."source" = 'RELEASE' OR (s."trackMode" = 'TAGS_AND_COMMITS' AND r."source" = 'TAG'))
                AND (s."includePrereleases" OR r."isPrerelease" = false)
              ORDER BY r."publishedAt" DESC, r."id" DESC
              LIMIT 1
            ) latest`,
        )
      : ([] as LatestRepoRow[]),
    loadLatestCommitsForPaths(userId, pathRepositoryIds, canUseRawSql),
    // "My version": the visible releases / tags of the repositories that have one set.
    versionVisibilityWhere
      ? prisma.release.findMany({
          where: {
            AND: [
              versionVisibilityWhere,
              { repositoryId: { in: versionRepositoryIds }, source: { in: ["RELEASE", "TAG"] } },
            ],
          },
          orderBy: [{ publishedAt: "desc" }, { id: "desc" }],
          take: VERSION_ROWS_CAP,
          select: { repositoryId: true, tagName: true, publishedAt: true, semverType: true },
        })
      : [],
  ]);

  const oldestByRepo = new Map(releaseSummary.map((r) => [r.repositoryId, r._min.publishedAt]));
  const releaseCountByRepo = new Map(releaseSummary.map((r) => [r.repositoryId, r._count._all]));
  const latestReleaseByRepo = new Map(latestReleases.map((r) => [r.repositoryId, r]));
  const latestCommitByRepo = new Map(latestCommits.map((r) => [r.repositoryId, r]));
  const versionRowsByRepo = new Map<
    string,
    { tagName: string; publishedAt: Date; semverType: SemverType }[]
  >();
  for (const row of versionRows) {
    const list = versionRowsByRepo.get(row.repositoryId);
    if (list) {
      list.push(row);
    } else {
      versionRowsByRepo.set(row.repositoryId, [row]);
    }
  }

  return rows.map((row) =>
    toTrackedRepository(row, {
      oldestAt: oldestByRepo.get(row.repository.id) ?? null,
      releaseCount: releaseCountByRepo.get(row.repository.id) ?? 0,
      latestRelease: canUseRawSql ? latestReleaseByRepo.get(row.repository.id) : undefined,
      latestCommit: latestCommitByRepo.get(row.repository.id),
      versionStatus:
        row.currentVersion !== null && row.currentVersion !== "" && row.trackMode !== "NONE"
          ? computeVersionStatus(versionRowsByRepo.get(row.repository.id) ?? [], row.currentVersion)
          : null,
    }),
  );
};

/** Subscriptions for the "Tracked Repositories" page, alphabetical (the page re-sorts with `applyRepoListFilters`). */
export const getTrackedRepositories = async (userId: string): Promise<TrackedRepository[]> => {
  const repositories = await loadTrackedRepositories(userId);
  return repositories.toSorted((a, b) =>
    a.repository.fullName.localeCompare(b.repository.fullName),
  );
};
