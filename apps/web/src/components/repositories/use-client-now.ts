"use client";

import { useSyncExternalStore } from "react";

const noop = (): void => {
  // Intentionally empty unsubscribe for a static client snapshot.
};
const emptySubscribe = (): (() => void) => noop;
let cachedClientNow: Date | null = null;
export const getClientNow = (): Date => (cachedClientNow ??= new Date());
const getServerNow = () => null;

/**
 * The current time on the client. `null` during the server render and hydration: bucketing by
 * local day needs the browser's time zone, so nothing date-dependent is rendered on the server.
 */
export const useClientNow = (): Date | null =>
  useSyncExternalStore(emptySubscribe, getClientNow, getServerNow);
