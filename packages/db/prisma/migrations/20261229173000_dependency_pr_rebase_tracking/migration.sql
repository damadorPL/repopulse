-- Track the default-branch base commit and touched base file blobs for conflict-aware PR rebasing
ALTER TABLE "DependencyPullRequest"
ADD COLUMN "baseSha" TEXT,
ADD COLUMN "baseFiles" TEXT[] DEFAULT ARRAY[]::TEXT[];
