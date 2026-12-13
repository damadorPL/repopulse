"use client";

import { TagsIcon } from "lucide-react";
import { useState } from "react";
import { useFormStatus } from "react-dom";
import { toast } from "sonner";

import { TagDot } from "@/components/feed/tag-pill";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SubmitButton } from "@/components/ui/submit-button";
import { assignTagsAction } from "@/server/actions/tags";
import type { TagPill } from "@/server/queries/feed";

const AssignTagsFooter = ({ changed, onCancel }: { changed: boolean; onCancel: () => void }) => {
  const { pending } = useFormStatus();
  return (
    <div className="mt-3 flex justify-end gap-2">
      <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={pending}>
        Cancel
      </Button>
      <SubmitButton size="sm" disabled={!changed} pendingLabel="Saving…">
        Save
      </SubmitButton>
    </div>
  );
};

export const AssignTagsPopover = ({
  subscriptionId,
  repositoryName,
  allTags,
  assignedTagIds,
}: {
  subscriptionId: string;
  repositoryName: string;
  allTags: TagPill[];
  assignedTagIds: string[];
}) => {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string[]>(assignedTagIds);

  const assignedTagIdSet = new Set(assignedTagIds);
  const changed =
    selected.length !== assignedTagIds.length || selected.some((id) => !assignedTagIdSet.has(id));
  const selectedSet = new Set(selected);

  const toggle = (id: string, checked: boolean) => {
    setSelected((current) => (checked ? [...current, id] : current.filter((t) => t !== id)));
  };

  const saveAction = async () => {
    const result = await assignTagsAction({ subscriptionId, tagIds: selected });
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    toast.success(`Updated tags for ${repositoryName}`);
    setOpen(false);
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          // start from the server state each time
          setSelected(assignedTagIds);
        }
      }}
    >
      <PopoverTrigger asChild>
        <Button variant="ghost" size="sm" className="h-7 px-2 text-xs text-muted-foreground">
          <TagsIcon className="size-3.5" />
          Edit tags
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-3">
        <p className="mb-2 text-xs font-medium text-muted-foreground">Tags for {repositoryName}</p>
        {allTags.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Create a tag from the sidebar (“New Tag”) first.
          </p>
        ) : (
          <form action={saveAction}>
            <div className="grid max-h-64 gap-1 overflow-y-auto">
              {allTags.map((tag) => {
                const id = `assign-${subscriptionId}-${tag.id}`;
                return (
                  <Label
                    key={tag.id}
                    htmlFor={id}
                    className="rounded-md p-1.5 font-normal hover:bg-accent"
                  >
                    <Checkbox
                      id={id}
                      checked={selectedSet.has(tag.id)}
                      onCheckedChange={(checked) => {
                        toggle(tag.id, checked === true);
                      }}
                    />
                    <TagDot color={tag.colorHex} />
                    <span className="truncate">{tag.name}</span>
                  </Label>
                );
              })}
            </div>
            <AssignTagsFooter
              changed={changed}
              onCancel={() => {
                setOpen(false);
              }}
            />
          </form>
        )}
      </PopoverContent>
    </Popover>
  );
};
