-- Add optional per-row ecosystem override on DependencyUpdate (e.g. NPM packages installed in a Dockerfile)
ALTER TABLE "DependencyUpdate" ADD COLUMN "ecosystem" "DependencyEcosystem";
