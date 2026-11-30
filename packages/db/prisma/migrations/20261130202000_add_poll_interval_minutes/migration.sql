ALTER TABLE "InstanceSettings" ADD COLUMN "pollIntervalMinutes" INTEGER;

ALTER TABLE "InstanceSettings"
  ADD CONSTRAINT "InstanceSettings_pollIntervalMinutes_check"
  CHECK ("pollIntervalMinutes" IS NULL OR ("pollIntervalMinutes" BETWEEN 5 AND 1440));
