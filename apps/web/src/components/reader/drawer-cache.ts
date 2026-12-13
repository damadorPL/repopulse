"use client";

import type { ReactNode } from "react";
import { toast } from "sonner";

import type { ActionResult } from "@/server/action-result";
import { getReleaseDrawerAction } from "@/server/actions/feed";
import type { FeedItem } from "@/server/queries/feed";

const MAX_CLIENT_DRAWER_CACHE = 30;

export interface DrawerEntry {
  detail: FeedItem;
  content: ReactNode;
}

const drawerPromiseCache = new Map<string, Promise<ActionResult<DrawerEntry>>>();
const resolvedDrawerDetails = new Map<string, FeedItem>();

export const getOrFetchDrawerEntry = (releaseId: string): Promise<ActionResult<DrawerEntry>> => {
  const existing = drawerPromiseCache.get(releaseId);
  if (existing) {
    return existing;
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
  return promise;
};

export const getResolvedDrawerDetail = (releaseId: string): FeedItem | undefined =>
  resolvedDrawerDetails.get(releaseId);

export const clearDrawerEntryCache = (): void => {
  drawerPromiseCache.clear();
  resolvedDrawerDetails.clear();
};
