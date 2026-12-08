import { describe, expect, it } from "vitest";

import {
  parseThemePreference,
  THEME_COOKIE_MAX_AGE,
  themeAttribute,
  themeCookieString,
} from "./theme";

describe(parseThemePreference, () => {
  it("accepts light and dark", () => {
    expect(parseThemePreference("light")).toBe("light");
    expect(parseThemePreference("dark")).toBe("dark");
  });

  it.each([undefined, null, "", "system", "DARK", "<script>"])(
    "falls back to system for missing or unknown value %j",
    (input) => {
      expect(parseThemePreference(input)).toBe("system");
    },
  );
});

describe(themeAttribute, () => {
  it("omits the attribute for system", () => {
    expect(themeAttribute("system")).toBeUndefined();
    expect(themeAttribute("light")).toBe("light");
    expect(themeAttribute("dark")).toBe("dark");
  });
});

describe(themeCookieString, () => {
  it("stores explicit themes for a year", () => {
    expect(themeCookieString("dark")).toBe(
      `theme=dark; Path=/; Max-Age=${THEME_COOKIE_MAX_AGE}; SameSite=Lax`,
    );
  });

  it("clears the cookie for system", () => {
    expect(themeCookieString("system")).toBe("theme=; Path=/; Max-Age=0; SameSite=Lax");
  });
});
