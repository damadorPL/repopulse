import { verifyWebhookSignature } from "@repopulse/github";

/**
 * GitHub App webhooks: the logic behind `POST /api/github-app/webhook`, kept free
 * of Next.js and of concrete database / Redis clients so it can be unit-tested with fakes.
 *
 * Webhooks only speed things up: polling (the `deps-scheduler`) stays the fallback, so every failure
 * here is harmless. The handler never writes to the database; it only enqueues `deps-scan` jobs.
 * Not a `"use server"` module: nothing here is callable from the browser.
 */

/** Largest accepted delivery (GitHub caps payloads at 25 MB; a push with many commits is far smaller). */
export const WEBHOOK_MAX_BODY_BYTES = 5 * 1024 * 1024;

/** GitHub's push payload lists at most this many commits; a list this long may be truncated. */
const PUSH_MAX_LISTED_COMMITS = 2048;

/** Branch prefix of the bot's update pull requests (`repopulse/deps/<groupKey>`). */
const DEPS_BRANCH_PREFIX = "repopulse/deps/";

export class PayloadTooLargeError extends Error {
  constructor() {
    super(`The webhook payload is larger than ${WEBHOOK_MAX_BODY_BYTES} bytes.`);
    this.name = "PayloadTooLargeError";
  }
}

const cancelQuietly = async (
  cancelable: { cancel: () => Promise<void> } | null | undefined,
): Promise<void> => {
  if (!cancelable) {
    return;
  }
  try {
    await cancelable.cancel();
  } catch {
    // Stream may already be closed or errored.
  }
};

/**
 * Reads a request body into a Buffer, counting bytes as they arrive: more than `limit` bytes cancels
 * the stream and throws {@link PayloadTooLargeError}, so an oversized body is never buffered whole.
 */
export const readBodyWithLimit = async (
  body: ReadableStream<Uint8Array> | null,
  limit = WEBHOOK_MAX_BODY_BYTES,
): Promise<Buffer> => {
  if (!body) {
    return Buffer.alloc(0);
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const readNext = async (): Promise<Buffer> => {
    const { done, value } = await reader.read();
    if (done) {
      return Buffer.concat(chunks, total);
    }
    total += value.byteLength;
    if (total > limit) {
      await cancelQuietly(reader);
      throw new PayloadTooLargeError();
    }
    chunks.push(value);
    return await readNext();
  };
  return await readNext();
};

const LOCK_AND_MANIFEST_FILES: ReadonlySet<string> = new Set([
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "bun.lock",
  "bun.lockb",
  "yarn.lock",
  "pyproject.toml",
  "uv.lock",
  "poetry.lock",
]);

/**
 * A path whose change can change a dependency project's scan result: npm / Bun / Yarn / pnpm and
 * Python manifests, lockfiles and pip-tools sources. Mirrors what `@repopulse/deps` detects.
 */
export const isDependencyFilePath = (path: string): boolean => {
  const segments = path.split("/");
  const file = segments.at(-1)?.toLowerCase() ?? "";
  if (LOCK_AND_MANIFEST_FILES.has(file)) {
    return true;
  }
  if (/^(?:requirements|constraints).*\.txt$/u.test(file)) {
    return true;
  }
  if (file.endsWith(".txt") && segments.at(-2)?.toLowerCase() === "requirements") {
    return true;
  }
  if (file === "dockerfile" || file.endsWith(".dockerfile") || file.startsWith("dockerfile.")) {
    return true;
  }
  if (/^(?:docker-)?compose.*\.ya?ml$/u.test(file)) {
    return true;
  }
  if (
    segments.length >= 3 &&
    segments[0]?.toLowerCase() === ".github" &&
    segments[1]?.toLowerCase() === "workflows" &&
    /\.ya?ml$/u.test(file)
  ) {
    return true;
  }
  return file.endsWith(".in");
};

interface PushCommit {
  added?: unknown;
  modified?: unknown;
  removed?: unknown;
}

const stringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

/**
 * The files a push changed, or `null` when GitHub's list may be incomplete (no commit list, an empty
 * one for a push that moved the branch, e.g. a force-push to an older commit, or a list at GitHub's cap).
 */
export const changedPathsOfPush = (payload: { commits?: unknown }): Set<string> | null => {
  const { commits } = payload;
  if (
    !Array.isArray(commits) ||
    commits.length === 0 ||
    commits.length >= PUSH_MAX_LISTED_COMMITS
  ) {
    return null;
  }
  const paths = new Set<string>();
  for (const commit of commits as unknown[]) {
    if (typeof commit !== "object" || commit === null) {
      return null;
    }
    const c = commit as PushCommit;
    for (const path of [
      ...stringList(c.added),
      ...stringList(c.modified),
      ...stringList(c.removed),
    ]) {
      paths.add(path);
    }
  }
  return paths;
};

/** Whether a push touched a dependency file of a project (generic manifests / lockfiles, or its explicit paths). */
const pushTouchesProject = (
  changed: Set<string> | null,
  manifestPaths: readonly string[],
): boolean => {
  if (changed === null) {
    return true;
  }
  const explicit = new Set(manifestPaths);
  for (const path of changed) {
    if (isDependencyFilePath(path) || explicit.has(path)) {
      return true;
    }
  }
  return false;
};

export interface WebhookAppSettings {
  /** Admin → Dependencies switch. */
  depsEnabled: boolean;
  /** Configured GitHub Apps (`[]` when none). */
  apps: Array<{ appId: number; webhookSecret: string | null }>;
  /** App IDs whose stored webhook secret could not be decrypted. */
  unreadableAppIds?: number[];
}

export interface WebhookProject {
  id: string;
  manifestPaths: string[];
  lastScannedSha?: string | null;
}

export interface WebhookDeps {
  /** Throws `GitHubAppKeyUnreadableError` when the stored secret can't be decrypted. */
  loadSettings: () => Promise<WebhookAppSettings>;
  /** Every project (any user) of this GitHub repository whose stored default branch is `branch`. */
  findProjectsOnBranch: (githubRepoId: number, branch: string) => Promise<WebhookProject[]>;
  /** The project that owns update PRs on this repository (`DependencyPrOwner`), if any. */
  findPrOwnerProjectId: (githubRepoId: number) => Promise<string | null>;
  /** Enqueues a `deps-scan` with `trigger: "webhook"` (deduplicated via `deduplication.id`). */
  enqueueScan: (projectId: string) => Promise<void>;
  /** Claims `(deliveryId, projectId)` once; returns `false` when already claimed. */
  claimDelivery?: (deliveryId: string, projectId: string) => Promise<boolean>;
  /** Releases a claimed `(deliveryId, projectId)` pair if `enqueueScan` fails. */
  releaseDelivery?: (deliveryId: string, projectId: string) => Promise<void>;
  /** Verifies `X-Hub-Signature-256` against the raw body; defaults to `@repopulse/github`'s verifier. */
  verifySignature?: typeof verifyWebhookSignature;
}

export interface WebhookRequest {
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
}

export interface WebhookResult {
  status: number;
  /** Small JSON body (shown in GitHub's "Recent deliveries"); none for 204. */
  body?: Record<string, unknown>;
}

const noContent = (): WebhookResult => ({ status: 204 });

const positiveInt = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const asRecord = (value: unknown): Record<string, unknown> | null =>
  isRecord(value) ? value : null;

/** Project ids to rescan for a verified delivery (empty = nothing to do). */
const projectsToScan = async (
  event: string,
  payload: Record<string, unknown>,
  deps: WebhookDeps,
): Promise<string[]> => {
  const repoId = positiveInt(asRecord(payload.repository)?.id);
  if (repoId === null) {
    return [];
  }

  if (event === "push") {
    const { ref } = payload;
    if (typeof ref !== "string" || !ref.startsWith("refs/heads/") || payload.deleted === true) {
      return [];
    }
    const branch = ref.slice("refs/heads/".length);
    const projects = await deps.findProjectsOnBranch(repoId, branch);
    if (projects.length === 0) {
      return [];
    }
    const changed = changedPathsOfPush(payload);
    const afterSha =
      typeof payload.after === "string" && /^[0-9a-f]{40}$/iu.test(payload.after)
        ? payload.after
        : null;
    return projects
      .filter(
        (project) =>
          (afterSha === null || project.lastScannedSha !== afterSha) &&
          pushTouchesProject(changed, project.manifestPaths),
      )
      .map((project) => project.id);
  }

  if (event === "pull_request") {
    if (payload.action !== "closed") {
      return [];
    }
    const headRef = asRecord(asRecord(payload.pull_request)?.head)?.ref;
    if (typeof headRef !== "string" || !headRef.startsWith(DEPS_BRANCH_PREFIX)) {
      return [];
    }
    const projectId = await deps.findPrOwnerProjectId(repoId);
    return projectId !== null && projectId !== "" ? [projectId] : [];
  }

  return [];
};

/**
 * Handles one delivery. Order: size cap (413), App and secret configured (404 / 503), signature
 * (401), module enabled, then the event. Never throws for bad input; infrastructure errors (database,
 * Redis) propagate to the route, which answers 503.
 */
export const handleGitHubAppWebhook = async (
  request: WebhookRequest,
  deps: WebhookDeps,
): Promise<WebhookResult> => {
  const declaredLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > WEBHOOK_MAX_BODY_BYTES) {
    await cancelQuietly(request.body);
    return { status: 413, body: { error: "payload too large" } };
  }

  let rawBody: Buffer;
  try {
    rawBody = await readBodyWithLimit(request.body);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return { status: 413, body: { error: "payload too large" } };
    }
    throw error;
  }

  const settings = await deps.loadSettings();
  const unreadableAppIds = settings.unreadableAppIds ?? [];
  if (settings.apps.length === 0 && unreadableAppIds.length === 0) {
    return { status: 404, body: { error: "no GitHub App is configured" } };
  }
  const verifySignature = deps.verifySignature ?? verifyWebhookSignature;
  const signature = request.headers.get("x-hub-signature-256");
  const rawTargetAppId = request.headers.get("x-github-hook-installation-target-id")?.trim();
  const parsedTargetAppId =
    rawTargetAppId !== undefined && /^\d+$/u.test(rawTargetAppId)
      ? positiveInt(Number(rawTargetAppId))
      : null;

  if (parsedTargetAppId !== null) {
    if (unreadableAppIds.includes(parsedTargetAppId)) {
      return { status: 503, body: { error: "webhook secret unreadable" } };
    }
    const targetedApp = settings.apps.find((app) => app.appId === parsedTargetAppId);
    if (targetedApp) {
      const secret = targetedApp.webhookSecret;
      if (secret === null || secret === "") {
        return { status: 503, body: { error: "no webhook secret is configured" } };
      }
      if (!verifySignature(rawBody, signature, secret)) {
        return { status: 401, body: { error: "invalid signature" } };
      }
    } else {
      const secrets = settings.apps
        .map((app) => app.webhookSecret)
        .filter((s): s is string => s !== null && s !== "");
      if (secrets.length === 0) {
        return unreadableAppIds.length > 0
          ? { status: 503, body: { error: "webhook secret unreadable" } }
          : { status: 503, body: { error: "no webhook secret is configured" } };
      }
      if (!secrets.some((secret) => verifySignature(rawBody, signature, secret))) {
        return { status: 401, body: { error: "invalid signature" } };
      }
    }
  } else {
    const secrets = settings.apps
      .map((app) => app.webhookSecret)
      .filter((s): s is string => s !== null && s !== "");
    if (secrets.length === 0) {
      return unreadableAppIds.length > 0
        ? { status: 503, body: { error: "webhook secret unreadable" } }
        : { status: 503, body: { error: "no webhook secret is configured" } };
    }
    if (!secrets.some((secret) => verifySignature(rawBody, signature, secret))) {
      return { status: 401, body: { error: "invalid signature" } };
    }
  }

  if (!settings.depsEnabled) {
    return noContent();
  }
  const event = request.headers.get("x-github-event") ?? "";
  if (event !== "push" && event !== "pull_request") {
    return noContent();
  }

  let payload: Record<string, unknown> | null;
  try {
    payload = asRecord(JSON.parse(rawBody.toString("utf-8")));
  } catch {
    return { status: 400, body: { error: "the payload is not JSON" } };
  }
  if (!payload) {
    return { status: 400, body: { error: "the payload is not a JSON object" } };
  }

  const projectIds = await projectsToScan(event, payload, deps);
  if (projectIds.length === 0) {
    return noContent();
  }
  const deliveryId = request.headers.get("x-github-delivery")?.trim() ?? "";
  let projectsToEnqueue = projectIds;
  if (deliveryId !== "" && deps.claimDelivery) {
    const { claimDelivery } = deps;
    const claimedFlags = await Promise.all(
      projectIds.map(async (id) => await claimDelivery(deliveryId, id)),
    );
    projectsToEnqueue = projectIds.filter((_, index) => claimedFlags[index] === true);
    if (projectsToEnqueue.length === 0) {
      return noContent();
    }
  }
  await Promise.all(
    projectsToEnqueue.map(async (id) => {
      try {
        await deps.enqueueScan(id);
      } catch (error) {
        if (deliveryId !== "" && deps.releaseDelivery) {
          try {
            await deps.releaseDelivery(deliveryId, id);
          } catch {
            // Best-effort release; enqueue error must still propagate.
          }
        }
        throw error;
      }
    }),
  );
  return { status: 202, body: { queued: projectsToEnqueue.length } };
};
