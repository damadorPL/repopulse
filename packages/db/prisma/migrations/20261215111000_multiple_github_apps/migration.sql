-- CreateTable
CREATE TABLE "GitHubApp" (
    "id" TEXT NOT NULL,
    "appId" INTEGER NOT NULL,
    "slug" TEXT NOT NULL,
    "clientId" TEXT,
    "owner" TEXT,
    "privateKeyEncrypted" TEXT NOT NULL,
    "webhookSecretEncrypted" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "GitHubApp_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "GitHubApp_appId_key" ON "GitHubApp"("appId");

-- CreateIndex
CREATE INDEX "GitHubApp_slug_idx" ON "GitHubApp"("slug");

-- CreateIndex
CREATE INDEX "GitHubApp_createdAt_idx" ON "GitHubApp"("createdAt");

-- CheckConstraint
ALTER TABLE "GitHubApp"
  ADD CONSTRAINT "GitHubApp_appId_check" CHECK ("appId" > 0);

-- Migrate any existing configured GitHub App from InstanceSettings
INSERT INTO "GitHubApp" (
    "id",
    "appId",
    "slug",
    "clientId",
    "owner",
    "privateKeyEncrypted",
    "webhookSecretEncrypted",
    "createdAt",
    "updatedAt"
)
SELECT
    'migrated_app_' || "githubAppId"::text,
    "githubAppId",
    "githubAppSlug",
    "githubAppClientId",
    "githubAppOwner",
    "githubAppPrivateKeyEncrypted",
    "githubAppWebhookSecretEncrypted",
    CURRENT_TIMESTAMP,
    CURRENT_TIMESTAMP
FROM "InstanceSettings"
WHERE "id" = 1
  AND "githubAppId" IS NOT NULL
  AND "githubAppId" > 0
  AND "githubAppSlug" IS NOT NULL
  AND "githubAppSlug" <> ''
  AND "githubAppPrivateKeyEncrypted" IS NOT NULL
  AND "githubAppPrivateKeyEncrypted" <> '';

-- AlterTable InstanceSettings
ALTER TABLE "InstanceSettings"
  DROP COLUMN "githubAppId",
  DROP COLUMN "githubAppSlug",
  DROP COLUMN "githubAppClientId",
  DROP COLUMN "githubAppPrivateKeyEncrypted",
  DROP COLUMN "githubAppWebhookSecretEncrypted",
  DROP COLUMN "githubAppOwner";

-- AlterTable DependencyProject
ALTER TABLE "DependencyProject" ADD COLUMN "githubAppId" INTEGER;

-- CreateIndex
CREATE INDEX "DependencyProject_githubAppId_idx" ON "DependencyProject"("githubAppId");

-- AddForeignKey
ALTER TABLE "DependencyProject"
  ADD CONSTRAINT "DependencyProject_githubAppId_fkey"
  FOREIGN KEY ("githubAppId") REFERENCES "GitHubApp"("appId") ON DELETE SET NULL ON UPDATE CASCADE;
