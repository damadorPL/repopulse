"use client";

import { createContext, useContext, useState } from "react";
import type { ReactNode } from "react";

import type { SidebarTag, UnreadByRepository } from "@/server/queries/feed";

export interface UnreadSnapshot {
  tags: SidebarTag[];
  totalUnread: number;
  unreadByRepository: UnreadByRepository[];
}

export interface UnreadTarget {
  repository: { id: string; fullName: string; avatarUrl: string | null };
  tags: readonly { id: string }[];
}

interface UnreadContextValue extends UnreadSnapshot {
  adjustUnread: (item: UnreadTarget, delta: 1 | -1) => void;
}

const UnreadContext = createContext<UnreadContextValue | null>(null);

export const UnreadProvider = ({
  tags,
  totalUnread,
  unreadByRepository,
  children,
}: UnreadSnapshot & { children: ReactNode }) => {
  const serverSource = { tags, totalUnread, unreadByRepository };
  const [prevSource, setPrevSource] = useState(serverSource);
  const [state, setState] = useState<UnreadSnapshot>(serverSource);

  // Resync whenever server props update (after navigation, router.refresh(), or markAllRead).
  if (
    prevSource.tags !== tags ||
    prevSource.totalUnread !== totalUnread ||
    prevSource.unreadByRepository !== unreadByRepository
  ) {
    setPrevSource(serverSource);
    setState(serverSource);
  }

  const adjustUnread = (item: UnreadTarget, delta: 1 | -1) => {
    const tagIds = new Set(item.tags.map((t) => t.id));
    setState((current) => {
      const nextTotal = Math.max(0, current.totalUnread + delta);
      const nextTags =
        tagIds.size === 0
          ? current.tags
          : current.tags.map((tag) =>
              tagIds.has(tag.id)
                ? { ...tag, unreadCount: Math.max(0, tag.unreadCount + delta) }
                : tag,
            );

      const repoIndex = current.unreadByRepository.findIndex(
        (r) => r.repositoryId === item.repository.id,
      );
      const existing = repoIndex === -1 ? undefined : current.unreadByRepository[repoIndex];
      let nextRepos: UnreadByRepository[];
      if (existing === undefined) {
        nextRepos =
          delta <= 0
            ? current.unreadByRepository
            : [
                ...current.unreadByRepository,
                {
                  repositoryId: item.repository.id,
                  fullName: item.repository.fullName,
                  avatarUrl: item.repository.avatarUrl,
                  unreadCount: 1,
                },
              ].toSorted(
                (a, b) => b.unreadCount - a.unreadCount || a.fullName.localeCompare(b.fullName),
              );
      } else {
        const updatedCount = existing.unreadCount + delta;
        nextRepos =
          updatedCount <= 0
            ? current.unreadByRepository.filter((_, idx) => idx !== repoIndex)
            : current.unreadByRepository
                .map((entry, idx) =>
                  idx === repoIndex ? { ...entry, unreadCount: updatedCount } : entry,
                )
                .toSorted(
                  (a, b) => b.unreadCount - a.unreadCount || a.fullName.localeCompare(b.fullName),
                );
      }

      return { tags: nextTags, totalUnread: nextTotal, unreadByRepository: nextRepos };
    });
  };

  return <UnreadContext value={{ ...state, adjustUnread }}>{children}</UnreadContext>;
};

export const useOptionalUnread = (): UnreadContextValue | null => useContext(UnreadContext);
