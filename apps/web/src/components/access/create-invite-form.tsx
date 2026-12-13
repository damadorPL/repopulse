"use client";

import { CheckIcon, CopyIcon, LinkIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useActionState, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { SubmitButton } from "@/components/ui/submit-button";
import { INVITE_EXPIRY_DAYS, INVITE_NOTE_MAX_LENGTH } from "@/lib/invites";
import { createInviteAction } from "@/server/actions/access";

const expiryLabel = (days: number): string => (days === 1 ? "1 day" : `${days} days`);

interface InviteFormState {
  error: string | null;
  link: string | null;
  note: string;
}

export const CreateInviteForm = () => {
  const router = useRouter();
  const [expiresInDays, setExpiresInDays] = useState<string>("7");
  const [copiedLink, setCopiedLink] = useState<string | null>(null);

  const [state, formAction] = useActionState(
    async (prev: InviteFormState, formData: FormData): Promise<InviteFormState> => {
      const rawNote = formData.get("note");
      const note = typeof rawNote === "string" ? rawNote : "";
      const result = await createInviteAction({ note, expiresInDays: Number(expiresInDays) });
      if (!result.ok) {
        if (result.error.code === "UNAUTHORIZED") {
          router.push("/login");
        }
        toast.error(result.error.message);
        return { ...prev, error: result.error.message, note };
      }
      toast.success("Invite link created");
      return {
        error: null,
        link: `${window.location.origin}/invite/${result.data.token}`,
        note: "",
      };
    },
    { error: null, link: null, note: "" },
  );

  const copied = copiedLink !== null && copiedLink === state.link;

  const copy = async () => {
    if (state.link === null || state.link === "") {
      return;
    }
    try {
      await navigator.clipboard.writeText(state.link);
      setCopiedLink(state.link);
      toast.success("Invite link copied");
    } catch {
      toast.error("Couldn't copy. Select the link and copy it manually.");
    }
  };

  return (
    <form
      action={formAction}
      className="grid gap-4 rounded-lg border bg-card p-4 sm:p-5"
      aria-labelledby="create-invite-heading"
    >
      <div>
        <h2 id="create-invite-heading" className="font-medium">
          Create invite link
        </h2>
        <p className="mt-0.5 text-sm text-muted-foreground">
          Each link creates one account, then stops working.
        </p>
      </div>

      <div className="grid items-start gap-4 sm:grid-cols-[1fr_12rem]">
        <div className="grid gap-2">
          <Label htmlFor="invite-note">
            Note <span className="font-normal text-muted-foreground">(optional)</span>
          </Label>
          <Input
            id="invite-note"
            name="note"
            defaultValue={state.note}
            placeholder="Who is this for?"
            maxLength={INVITE_NOTE_MAX_LENGTH}
            autoComplete="off"
          />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="invite-expiry">Expires after</Label>
          <Select value={expiresInDays} onValueChange={setExpiresInDays}>
            <SelectTrigger id="invite-expiry" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {INVITE_EXPIRY_DAYS.map((days) => (
                <SelectItem key={days} value={String(days)}>
                  {expiryLabel(days)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      {state.error !== null && state.error !== "" ? (
        <p role="alert" className="text-sm text-destructive">
          {state.error}
        </p>
      ) : null}

      <div>
        <SubmitButton idleIcon={<LinkIcon />} pendingLabel="Creating…">
          Create link
        </SubmitButton>
      </div>

      {state.link !== null && state.link !== "" ? (
        <div className="grid gap-2 rounded-md border border-dashed bg-muted/30 p-3">
          <Label htmlFor="invite-link">New invite link</Label>
          <div className="flex gap-2">
            <Input
              id="invite-link"
              value={state.link}
              readOnly
              onFocus={(e) => {
                e.currentTarget.select();
              }}
              className="font-mono text-[13px]"
              spellCheck={false}
            />
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                copy().catch(() => {
                  // copy() already surfaces clipboard failures via toast.
                });
              }}
            >
              {copied ? <CheckIcon /> : <CopyIcon />}
              {copied ? "Copied" : "Copy"}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            Copy it now. For security only a hash is stored, so this link can&apos;t be shown again.
          </p>
        </div>
      ) : null}
    </form>
  );
};
