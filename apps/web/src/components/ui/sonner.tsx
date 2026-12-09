"use client";

import type { CSSProperties } from "react";
import { Toaster as Sonner } from "sonner";
import type { ToasterProps } from "sonner";

import { useTheme } from "@/components/theme/theme-provider";

type ToasterStyle = CSSProperties & Record<`--${string}`, string>;

const TOASTER_STYLE: ToasterStyle = {
  "--normal-bg": "var(--popover)",
  "--normal-text": "var(--popover-foreground)",
  "--normal-border": "var(--border)",
};

export const DEFAULT_TOAST_DURATION_MS = 10_000;

const Toaster = ({ duration = DEFAULT_TOAST_DURATION_MS, ...props }: ToasterProps) => {
  const { theme } = useTheme();
  return (
    <Sonner theme={theme} className="group" style={TOASTER_STYLE} duration={duration} {...props} />
  );
};

export { Toaster };
