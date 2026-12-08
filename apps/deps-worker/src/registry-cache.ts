import { createHash } from "node:crypto";

import { MAX_MANIFEST_BYTES } from "@repopulse/deps";
import type { LockfileVersions, RegistryCache } from "@repopulse/deps";
import type { GitTreeEntry } from "@repopulse/github";
import type { Redis } from "@repopulse/queue";

import { createLogger } from "./logger.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const log = createLogger("deps-cache");

type CacheRedis = Pick<Redis, "get" | "set">;
type BlobCacheRedis = CacheRedis & Partial<Pick<Redis, "mget" | "pipeline">>;

/**
 * Redis-backed {@link RegistryCache} (`deps:reg:<eco>:<name>`, body + ETag). Freshness is decided by
 * `@repopulse/deps` from `storedAt`; Redis only expires entries after `retentionMs`, so stale ones are revalidated
 * with `If-None-Match`. Cache failures are logged and treated as misses: the registry is the source of truth.
 */
export const createRedisRegistryCache = (redis: CacheRedis): RegistryCache => ({
  async get(key) {
    try {
      const raw = await redis.get(key);
      if (raw === null || raw.length === 0) {
        return null;
      }
      const entry: unknown = JSON.parse(raw);
      if (
        !isRecord(entry) ||
        typeof entry.body !== "string" ||
        typeof entry.storedAt !== "number"
      ) {
        return null;
      }
      return {
        body: entry.body,
        storedAt: entry.storedAt,
        ...(typeof entry.etag === "string" ? { etag: entry.etag } : {}),
      };
    } catch (error) {
      log.warn(
        `registry cache read failed for ${key}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  },
  async set(key, entry, retentionMs) {
    try {
      await redis.set(key, JSON.stringify(entry), "PX", Math.max(1, Math.round(retentionMs)));
    } catch (error) {
      log.warn(
        `registry cache write failed for ${key}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  },
});

/**
 * Content-addressed text cache for small repository blobs (manifests, workspace files: ≤ `MAX_MANIFEST_BYTES`),
 * keyed by Git blob SHA (`deps:blob:<sha>`). A blob SHA never changes meaning, so an unchanged file is never
 * downloaded twice within the retention.
 */
export interface BlobCache {
  get: (sha: string) => Promise<string | null>;
  set: (sha: string, text: string) => Promise<void>;
  getMany?: (shas: readonly string[]) => Promise<Map<string, string>>;
  setMany?: (entries: readonly { sha: string; text: string }[]) => Promise<void>;
}

/**
 * Lockfile read results (`readLockfile` output) keyed by lockfile blob SHA + importer + the dependency list, so an
 * unchanged lockfile (up to 20 MiB) is neither downloaded nor parsed again.
 */
export interface LockfileCache {
  get: (key: string) => Promise<LockfileVersions | null>;
  set: (key: string, value: LockfileVersions) => Promise<void>;
}

interface CachedGitTree {
  entries: GitTreeEntry[];
  truncated: boolean;
}

/**
 * Git tree snapshot cache keyed by `(githubRepoId, commitSha)` so scans whose default branch HEAD
 * (`knownCommitSha`) has not moved skip `GET /git/trees/{sha}?recursive=1` completely.
 */
export interface TreeCache {
  get: (githubRepoId: bigint | number, commitSha: string) => Promise<CachedGitTree | null>;
  set: (githubRepoId: bigint | number, commitSha: string, value: CachedGitTree) => Promise<void>;
}

export const BLOB_CACHE_TTL_SECONDS = 7 * 24 * 3600;
export const TREE_CACHE_TTL_SECONDS = 24 * 3600;
export const MAX_TREE_CACHE_BYTES = 2 * 1024 * 1024;
const LOCKFILE_CACHE_VERSION = 3;

export const lockfileCacheKey = (
  lockfileSha: string,
  importer: string,
  dependencies: readonly { name: string; declared: string; group?: string }[],
): string => {
  const digest = createHash("sha1")
    .update(
      JSON.stringify([
        LOCKFILE_CACHE_VERSION,
        importer,
        dependencies.map((d) => [d.name, d.declared, d.group ?? ""]),
      ]),
    )
    .digest("hex");
  return `${lockfileSha}-${digest}`;
};

export const createRedisBlobCache = (redis: BlobCacheRedis): BlobCache => {
  const get = async (sha: string): Promise<string | null> => {
    try {
      return await redis.get(`deps:blob:${sha}`);
    } catch {
      return null;
    }
  };
  const set = async (sha: string, text: string): Promise<void> => {
    if (text.length > MAX_MANIFEST_BYTES) {
      return;
    }
    try {
      await redis.set(`deps:blob:${sha}`, text, "EX", BLOB_CACHE_TTL_SECONDS);
    } catch {
      // best effort
    }
  };

  return {
    get,
    set,
    async getMany(shas) {
      const unique = [...new Set(shas)];
      const hits = new Map<string, string>();
      if (unique.length === 0) {
        return hits;
      }
      try {
        if (typeof redis.mget === "function") {
          const values = await redis.mget(...unique.map((sha) => `deps:blob:${sha}`));
          for (const [index, sha] of unique.entries()) {
            const value = values[index];
            if (typeof value === "string") {
              hits.set(sha, value);
            }
          }
          return hits;
        }
        const values = await Promise.all(unique.map(async (sha) => await get(sha)));
        for (const [index, sha] of unique.entries()) {
          const value = values[index];
          if (value !== null && value !== undefined) {
            hits.set(sha, value);
          }
        }
      } catch {
        // best effort
      }
      return hits;
    },
    async setMany(entries) {
      const eligible = entries.filter((entry) => entry.text.length <= MAX_MANIFEST_BYTES);
      if (eligible.length === 0) {
        return;
      }
      try {
        if (typeof redis.pipeline === "function") {
          const pipeline = redis.pipeline();
          for (const entry of eligible) {
            pipeline.set(`deps:blob:${entry.sha}`, entry.text, "EX", BLOB_CACHE_TTL_SECONDS);
          }
          await pipeline.exec();
          return;
        }
        await Promise.all(
          eligible.map(async (entry) => {
            await set(entry.sha, entry.text);
          }),
        );
      } catch {
        // best effort
      }
    },
  };
};

const isGitTreeEntry = (value: unknown): value is GitTreeEntry =>
  isRecord(value) &&
  typeof value.path === "string" &&
  (value.type === "blob" || value.type === "tree" || value.type === "commit") &&
  typeof value.sha === "string" &&
  (value.size === null || typeof value.size === "number");

export const createRedisTreeCache = (redis: CacheRedis): TreeCache => ({
  async get(githubRepoId, commitSha) {
    try {
      const raw = await redis.get(`deps:tree:${String(githubRepoId)}:${commitSha}`);
      if (raw === null || raw.length === 0) {
        return null;
      }
      const parsed: unknown = JSON.parse(raw);
      if (
        !isRecord(parsed) ||
        !Array.isArray(parsed.entries) ||
        typeof parsed.truncated !== "boolean"
      ) {
        return null;
      }
      if (!parsed.entries.every(isGitTreeEntry)) {
        return null;
      }
      return { entries: parsed.entries, truncated: parsed.truncated };
    } catch {
      return null;
    }
  },
  async set(githubRepoId, commitSha, value) {
    try {
      const serialized = JSON.stringify(value);
      if (Buffer.byteLength(serialized, "utf-8") > MAX_TREE_CACHE_BYTES) {
        return;
      }
      await redis.set(
        `deps:tree:${String(githubRepoId)}:${commitSha}`,
        serialized,
        "EX",
        TREE_CACHE_TTL_SECONDS,
      );
    } catch {
      // best effort
    }
  },
});

export const createRedisLockfileCache = (redis: CacheRedis): LockfileCache => ({
  async get(key) {
    try {
      const raw = await redis.get(`deps:lockread:${key}`);
      if (raw === null || raw.length === 0) {
        return null;
      }
      const data: unknown = JSON.parse(raw);
      if (
        !isRecord(data) ||
        !Array.isArray(data.versions) ||
        (data.formatVersion !== null && typeof data.formatVersion !== "string") ||
        !Array.isArray(data.warnings)
      ) {
        return null;
      }
      const pairs = data.versions.filter(
        (entry): entry is [string, string] =>
          Array.isArray(entry) &&
          entry.length === 2 &&
          typeof entry[0] === "string" &&
          typeof entry[1] === "string",
      );
      const warnings = data.warnings.filter((w): w is string => typeof w === "string");
      return { versions: new Map(pairs), formatVersion: data.formatVersion, warnings };
    } catch {
      return null;
    }
  },
  async set(key, value) {
    try {
      const data = {
        versions: [...value.versions],
        formatVersion: value.formatVersion,
        warnings: value.warnings,
      };
      await redis.set(`deps:lockread:${key}`, JSON.stringify(data), "EX", BLOB_CACHE_TTL_SECONDS);
    } catch {
      // best effort
    }
  },
});
