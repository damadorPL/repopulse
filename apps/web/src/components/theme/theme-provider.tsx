"use client";

import { createContext, useContext, useState } from "react";
import type { ReactNode } from "react";

import { themeAttribute, themeCookieString } from "@/lib/theme";
import type { ThemePreference } from "@/lib/theme";

interface ThemeContextValue {
  theme: ThemePreference;
  setTheme: (theme: ThemePreference) => void;
}

const noopSetTheme = (): void => {
  // Default context fallback when rendered outside ThemeProvider.
};

const ThemeContext = createContext<ThemeContextValue>({ theme: "system", setTheme: noopSetTheme });

/**
 * Holds the theme preference. The root layout renders `data-theme` on `<html>` from the cookie;
 * switching updates the attribute and the cookie directly, with no server round trip.
 */
export const ThemeProvider = ({
  initialTheme,
  children,
}: {
  initialTheme: ThemePreference;
  children: ReactNode;
}) => {
  const [theme, setTheme] = useState(initialTheme);

  const applyTheme = (next: ThemePreference) => {
    setTheme(next);
    const attribute = themeAttribute(next);
    if (attribute === undefined) {
      delete document.documentElement.dataset.theme;
    } else {
      document.documentElement.dataset.theme = attribute;
    }
    // oxlint-disable-next-line unicorn/no-document-cookie -- Synchronous SSR theme cookie persistence
    document.cookie = themeCookieString(next);
  };

  return <ThemeContext value={{ theme, setTheme: applyTheme }}>{children}</ThemeContext>;
};

export const useTheme = (): ThemeContextValue => useContext(ThemeContext);
