"use client";

import type { Route } from "next";
import { useSearchParams } from "next/navigation";
import { createContext, useContext, useState } from "react";
import type { ReactNode } from "react";
import { toast } from "sonner";

import { useOptionalUnread } from "@/components/layout/unread-context";
import { PARAM } from "@/lib/feed-filters";
import { toRoute } from "@/lib/route";
import { versionTagCandidates } from "@/lib/version-compare";
import type { ActionResult } from "@/server/action-result";
import { getReleaseDrawerAction } from "@/server/actions/feed";
import { toggleReleaseReadAction } from "@/server/actions/release-state";
import type { FeedItem } from "@/server/queries/feed";

const MAX_CLIENT_DRAWER_CACHE = 30;

export interface DrawerEntry {
  detail: FeedItem;
  content: ReactNode;
}

const drawerPromiseCache = new Map<string, Promise<ActionResult<DrawerEntry>>>();
const resolvedDrawerDetails = new Map<string, FeedItem>();

const getOrFetchDrawerEntry = async (releaseId: string): Promise<ActionResult<DrawerEntry>> => {
  const existing = drawerPromiseCache.get(releaseId);
  if (existing) {
    drawerPromiseCache.delete(releaseId);
    drawerPromiseCache.set(releaseId, existing);
    return await existing;
  }

  const promise = (async (): Promise<ActionResult<DrawerEntry>> => {
    try {
      const result = await getReleaseDrawerAction({ releaseId });
      if (result.ok) {
        resolvedDrawerDetails.set(releaseId, result.data.detail);
      } else if (result.error.code !== "NOT_FOUND") {
        toast.error(result.error.message);
      }
      return result;
    } catch {
      const message = "Could not load release notes.";
      toast.error(message);
      return { ok: false, error: { code: "INTERNAL", message } };
    }
  })();

  drawerPromiseCache.set(releaseId, promise);
  if (drawerPromiseCache.size > MAX_CLIENT_DRAWER_CACHE) {
    const oldest = drawerPromiseCache.keys().next().value;
    if (oldest !== undefined) {
      drawerPromiseCache.delete(oldest);
      resolvedDrawerDetails.delete(oldest);
    }
  }
  return await promise;
};

const currentHrefWithRelease = (releaseId: string | null): Route => {
  const params = new URLSearchParams(window.location.search);
  if (releaseId !== null && releaseId !== "") {
    params.set(PARAM.release, releaseId);
  } else {
    params.delete(PARAM.release);
  }
  const query = params.toString();
  return toRoute(query ? `${window.location.pathname}?${query}` : window.location.pathname);
};

const closeRelease = () => {
  window.history.pushState(null, "", currentHrefWithRelease(null));
};

/**
 * Client state shared by the feed list and the changelog drawer, split into list vs drawer slices so
 * async drawer state does not re-render `ReleaseFeedList` or unrelated `ReleaseCard` rows.
 */
interface ReaderListContextValue {
  selectedId: string | null;
  openRelease: (item: FeedItem) => void;
  isRead: (item: { id: string; isRead: boolean }) => boolean;
  resetReadOverrides: () => void;
  /** Bumped by `resetReadOverrides` (bulk read change) so lists can drop stale appended pages. */
  readEpoch: number;
}

interface ReaderDrawerContextValue {
  preview: FeedItem | null;
  getEntryPromise: (releaseId: string) => Promise<ActionResult<DrawerEntry>>;
  closeRelease: () => void;
  setRead: (releaseId: string, isRead: boolean, item?: FeedItem) => Promise<boolean>;
  clearDrawerCache: (patch?: { repositoryId: string; currentVersion: string | null }) => void;
}

const ReaderListContext = createContext<ReaderListContextValue | null>(null);
const ReaderDrawerContext = createContext<ReaderDrawerContextValue | null>(null);

export const ReaderProvider = ({
  children,
  initialDetail = null,
}: {
  children: ReactNode;
  initialDetail?: FeedItem | null;
}) => {
  const searchParams = useSearchParams();
  const urlReleaseId = searchParams.get(PARAM.release);
  const unread = useOptionalUnread();

  const [preview, setPreview] = useState<FeedItem | null>(null);
  const [readOverrides, setReadOverrides] = useState<Record<string, boolean>>({});
  const [readEpoch, setReadEpoch] = useState(0);

  const selectedId = urlReleaseId;

  const openRelease = (item: FeedItem) => {
    void getOrFetchDrawerEntry(item.id);
    setPreview(item);
    window.history.pushState(null, "", currentHrefWithRelease(item.id));
  };

  const isRead = (item: { id: string; isRead: boolean }) => readOverrides[item.id] ?? item.isRead;

  const setRead = async (releaseId: string, nextIsRead: boolean, item?: FeedItem) => {
    const targetItem =
      item ??
      (preview?.id === releaseId ? preview : undefined) ??
      resolvedDrawerDetails.get(releaseId) ??
      (initialDetail?.id === releaseId ? initialDetail : undefined);

    const previous = readOverrides[releaseId];
    const wasRead = previous ?? targetItem?.isRead ?? nextIsRead;
    const changed = wasRead !== nextIsRead;
    setReadOverrides((current) => ({ ...current, [releaseId]: nextIsRead }));

    if (targetItem && changed) {
      unread?.adjustUnread(targetItem, nextIsRead ? -1 : 1);
    }

    const result = await toggleReleaseReadAction({
      releaseId,
      isRead: nextIsRead,
      skipRevalidate: true,
    });
    if (!result.ok) {
      setReadOverrides((current) => {
        if (previous === undefined) {
          return Object.fromEntries(Object.entries(current).filter(([key]) => key !== releaseId));
        }
        return { ...current, [releaseId]: previous };
      });
      if (targetItem && changed) {
        unread?.adjustUnread(targetItem, nextIsRead ? 1 : -1);
      }
      toast.error(result.error.message);
      return false;
    }
    return true;
  };

  const clearDrawerCache = (patch?: { repositoryId: string; currentVersion: string | null }) => {
    drawerPromiseCache.clear();
    resolvedDrawerDetails.clear();
    if (!patch) {
      return;
    }
    setPreview((current) => {
      if (!current || current.repository.id !== patch.repositoryId) {
        return current;
      }
      const candidates =
        patch.currentVersion !== null && patch.currentVersion !== ""
          ? versionTagCandidates(patch.currentVersion)
          : [];
      const isMyVersion = current.source !== "COMMIT" && candidates.includes(current.tagName);
      return {
        ...current,
        isMyVersion,
        newerThanMine: isMyVersion || patch.currentVersion === null ? false : current.newerThanMine,
      };
    });
  };

  const resetReadOverrides = () => {
    clearDrawerCache();
    setReadOverrides({});
    setReadEpoch((epoch) => epoch + 1);
  };

  const listValue: ReaderListContextValue = {
    selectedId,
    openRelease,
    isRead,
    resetReadOverrides,
    readEpoch,
  };

  const drawerValue: ReaderDrawerContextValue = {
    preview,
    getEntryPromise: getOrFetchDrawerEntry,
    closeRelease,
    setRead,
    clearDrawerCache,
  };

  return (
    <ReaderListContext value={listValue}>
      <ReaderDrawerContext value={drawerValue}>{children}</ReaderDrawerContext>
    </ReaderListContext>
  );
};

export const useReaderList = (): ReaderListContextValue => {
  const value = useContext(ReaderListContext);
  if (!value) {
    throw new Error("useReaderList must be used inside <ReaderProvider>");
  }
  return value;
};

export const useReaderDrawer = (): ReaderDrawerContextValue => {
  const value = useContext(ReaderDrawerContext);
  if (!value) {
    throw new Error("useReaderDrawer must be used inside <ReaderProvider>");
  }
  return value;
};
