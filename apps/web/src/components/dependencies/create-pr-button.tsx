"use client";

import { GitPullRequestIcon, LoaderCircleIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useTransition } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { createDependencyPullRequestAction } from "@/server/actions/dependencies";
import type { PlannedPullRequest } from "@/server/queries/dependencies";

export const CreatePrButton = ({
  projectId,
  plan,
}: {
  projectId: string;
  plan: PlannedPullRequest;
}) => {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const update = plan.pullRequest?.state === "OPEN";

  const create = () => {
    startTransition(async () => {
      const result = await createDependencyPullRequestAction({
        projectId,
        groupKey: plan.groupKey,
      });
      if (!result.ok) {
        if (result.error.code === "UNAUTHORIZED") {
          router.push("/login");
        }
        toast.error(result.error.message);
        return;
      }
      toast.info(update ? "Updating the pull request…" : "Opening a pull request…", {
        description:
          plan.lockfiles.length > 0
            ? "Regenerating the lockfile can take a few minutes."
            : "This takes a moment.",
      });
    });
  };

  return (
    <Button
      size="sm"
      variant={update ? "outline" : "default"}
      onClick={create}
      disabled={pending || plan.disabledReason !== null}
    >
      {pending ? <LoaderCircleIcon className="motion-safe:animate-spin" /> : <GitPullRequestIcon />}
      {update ? "Update PR" : "Create PR"}
    </Button>
  );
};
