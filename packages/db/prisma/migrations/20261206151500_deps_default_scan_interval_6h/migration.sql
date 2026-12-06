ALTER TABLE "InstanceSettings" ADD COLUMN "depsDefaultScanIntervalHours" INTEGER;

ALTER TABLE "InstanceSettings"
  ADD CONSTRAINT "InstanceSettings_depsDefaultScanIntervalHours_check"
  CHECK ("depsDefaultScanIntervalHours" IS NULL OR ("depsDefaultScanIntervalHours" IN (6, 12, 24, 48)));

UPDATE "DependencyProject"
  SET "scanIntervalHours" = 48
  WHERE "scanIntervalHours" = 168;

ALTER TABLE "DependencyProject"
  DROP CONSTRAINT "DependencyProject_scanIntervalHours_check",
  ADD CONSTRAINT "DependencyProject_scanIntervalHours_check"
    CHECK ("scanIntervalHours" IN (6, 12, 24, 48)),
  ALTER COLUMN "scanIntervalHours" SET DEFAULT 6;
