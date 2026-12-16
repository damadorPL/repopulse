-- Add DOCKER and GITHUB_ACTIONS values to DependencyEcosystem
ALTER TYPE "DependencyEcosystem" ADD VALUE IF NOT EXISTS 'DOCKER';
ALTER TYPE "DependencyEcosystem" ADD VALUE IF NOT EXISTS 'GITHUB_ACTIONS';
