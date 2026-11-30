/** Toast id shared with `SyncRepoButton`, so the outcome replaces the "Syncing…" toast. */
export const syncToastId = (repositoryId: string): string => `sync-${repositoryId}`;

/** Toast id of a dependency check, so a "Check now" button's loading toast is replaced by the outcome. */
export const depsScanToastId = (projectId: string): string => `deps-scan-${projectId}`;
