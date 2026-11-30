import type { Route } from "next";

import { toRoute } from "./route";

/** Only allow same-origin relative paths as a post-login destination. */
export const safeCallbackUrl = (value: string | undefined): Route => {
  if (
    value === undefined ||
    value.length === 0 ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.includes("\\")
  ) {
    return "/";
  }
  try {
    const parsed = new URL(value, "http://repopulse.local");
    return parsed.origin === "http://repopulse.local"
      ? toRoute(`${parsed.pathname}${parsed.search}${parsed.hash}`)
      : "/";
  } catch {
    return "/";
  }
};
