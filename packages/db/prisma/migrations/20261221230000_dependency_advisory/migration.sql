-- CreateEnum
CREATE TYPE "AdvisorySeverity" AS ENUM ('CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'UNKNOWN');

-- CreateTable
CREATE TABLE "DependencyAdvisory" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "manifestId" TEXT NOT NULL,
    "ecosystem" "DependencyEcosystem" NOT NULL,
    "packageName" TEXT NOT NULL,
    "installedVersion" TEXT NOT NULL,
    "isDirect" BOOLEAN NOT NULL DEFAULT false,
    "advisoryId" TEXT NOT NULL,
    "aliases" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "severity" "AdvisorySeverity" NOT NULL DEFAULT 'UNKNOWN',
    "cvssScore" DOUBLE PRECISION,
    "summary" TEXT NOT NULL,
    "advisoryUrl" TEXT,
    "fixedVersion" TEXT,
    "firstSeenAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "notifiedAt" TIMESTAMPTZ(3),
    "dismissedAt" TIMESTAMPTZ(3),

    CONSTRAINT "DependencyAdvisory_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DependencyAdvisory_projectId_severity_dismissedAt_idx" ON "DependencyAdvisory"("projectId", "severity", "dismissedAt");

-- CreateIndex
CREATE UNIQUE INDEX "DependencyAdvisory_manifestId_ecosystem_packageName_installedVersion_advisoryId_key" ON "DependencyAdvisory"("manifestId", "ecosystem", "packageName", "installedVersion", "advisoryId");

-- AddForeignKey
ALTER TABLE "DependencyAdvisory" ADD CONSTRAINT "DependencyAdvisory_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "DependencyProject"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DependencyAdvisory" ADD CONSTRAINT "DependencyAdvisory_manifestId_fkey" FOREIGN KEY ("manifestId") REFERENCES "DependencyManifest"("id") ON DELETE CASCADE ON UPDATE CASCADE;
