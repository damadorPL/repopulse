"use client";

import { LoaderCircleIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { useFormStatus } from "react-dom";

import { Button } from "@/components/ui/button";

/** Submit button that reflects its enclosing `<form>`'s pending state via `useFormStatus`. */
export const SubmitButton = ({
  children,
  pendingLabel,
  idleIcon,
  disabled,
  ...props
}: Omit<ComponentProps<typeof Button>, "type"> & {
  pendingLabel?: string;
  idleIcon?: ReactNode;
}) => {
  const { pending } = useFormStatus();
  return (
    <Button
      type="submit"
      disabled={(disabled ?? false) || pending}
      aria-busy={pending ? true : undefined}
      {...props}
    >
      {pending ? <LoaderCircleIcon className="motion-safe:animate-spin" aria-hidden /> : idleIcon}
      {pending && pendingLabel !== undefined && pendingLabel !== "" ? pendingLabel : children}
    </Button>
  );
};
