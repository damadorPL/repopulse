-- CreateEnum
CREATE TYPE "NotificationDeliveryStatus" AS ENUM ('SENDING', 'SENT');

-- CreateTable
CREATE TABLE "ReleaseNotificationOutbox" (
    "id" TEXT NOT NULL,
    "repositoryId" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReleaseNotificationOutbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "NotificationDelivery" (
    "id" TEXT NOT NULL,
    "status" "NotificationDeliveryStatus" NOT NULL DEFAULT 'SENDING',
    "claimedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMPTZ(3),

    CONSTRAINT "NotificationDelivery_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ReleaseNotificationOutbox_createdAt_id_idx" ON "ReleaseNotificationOutbox"("createdAt", "id");

-- CreateIndex
CREATE INDEX "ReleaseNotificationOutbox_repositoryId_idx" ON "ReleaseNotificationOutbox"("repositoryId");

-- CreateIndex
CREATE INDEX "NotificationDelivery_sentAt_idx" ON "NotificationDelivery"("sentAt");

-- CreateIndex
CREATE INDEX "NotificationDelivery_claimedAt_idx" ON "NotificationDelivery"("claimedAt");

-- AddForeignKey
ALTER TABLE "ReleaseNotificationOutbox"
  ADD CONSTRAINT "ReleaseNotificationOutbox_repositoryId_fkey"
  FOREIGN KEY ("repositoryId") REFERENCES "Repository"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Outbox autovacuum & CHECK constraint
ALTER TABLE "ReleaseNotificationOutbox" SET (autovacuum_vacuum_scale_factor = 0.05, autovacuum_vacuum_threshold = 50);

ALTER TABLE "ReleaseNotificationOutbox"
  ADD CONSTRAINT "ReleaseNotificationOutbox_payload_check" CHECK (jsonb_typeof("payload") = 'object');

-- Defensive dedup: remove stale TAG rows shadowed by a RELEASE with the same (repositoryId, tagName)
DELETE FROM "Release" t
WHERE t."source" = 'TAG'
  AND EXISTS (
    SELECT 1 FROM "Release" r
    WHERE r."repositoryId" = t."repositoryId"
      AND r."tagName" = t."tagName"
      AND r."source" = 'RELEASE'
  );

-- Cross-source uniqueness between RELEASE and TAG rows per repository/tagName
CREATE UNIQUE INDEX "Release_repositoryId_tagName_release_or_tag_key"
  ON "Release" ("repositoryId", "tagName")
  WHERE "source" IN ('RELEASE', 'TAG');

-- Prevent duplicate provider accounts per user (disables implicit multi-account linking)
CREATE UNIQUE INDEX "Account_userId_providerId_key" ON "Account"("userId", "providerId");

-- Prevent two distinct groupKey rows from pointing to the same PR number on a project
CREATE UNIQUE INDEX "DependencyPullRequest_projectId_number_key" ON "DependencyPullRequest"("projectId", "number");
