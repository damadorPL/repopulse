-- Add per-project allowBreakingRules JSON column on DependencyProject
ALTER TABLE "DependencyProject" ADD COLUMN "allowBreakingRules" JSONB NOT NULL DEFAULT '[]';
