/** Tag helpers shared by Server Actions and client forms. */

export const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/u;
export const TAG_NAME_MAX_LENGTH = 40;
export const DEFAULT_TAG_COLOR = "#3B82F6";

/** Tailwind 500 shades — quick picks in the tag editor (any `#RRGGBB` is accepted). */
export const TAG_COLOR_PRESETS = [
  "#EF4444",
  "#F97316",
  "#F59E0B",
  "#84CC16",
  "#10B981",
  "#06B6D4",
  "#3B82F6",
  "#6366F1",
  "#8B5CF6",
  "#EC4899",
  "#64748B",
] as const;

/**
 * URL-safe slug: `Self-Hosted` → `self-hosted`, `UI Libraries` → `ui-libraries`,
 * `Café & Co.` → `cafe-co`. Returns "" when nothing slug-able remains.
 */
export const slugify = (name: string): string =>
  name
    .normalize("NFKD")
    .replaceAll(/\p{M}/gu, "")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-+|-+$/gu, "")
    .slice(0, 64)
    .replaceAll(/-+$/gu, "");

/**
 * Slug for a tag name. Names without any Latin letters or digits (`Фронтенд`, `前端`, `🚀`)
 * fall back to a stable hash, so they still get a unique, URL-safe slug (and duplicates of the
 * same name still collide on the `(userId, slug)` unique index).
 */
export const tagSlug = (name: string): string => {
  const slug = slugify(name);
  if (slug) {
    return slug;
  }
  // FNV-1a, 32-bit
  let hash = 0x81_1c_9d_c5;
  for (const char of name.trim().normalize("NFKC").toLowerCase()) {
    const code = char.codePointAt(0) ?? 0;
    // oxlint-disable-next-line eslint/no-bitwise -- FNV-1a 32-bit hash requires bitwise XOR and unsigned 32-bit coercion.
    hash = Math.imul(hash ^ code, 0x01_00_01_93) >>> 0;
  }
  return `tag-${hash.toString(36)}`;
};

export const isHexColor = (value: string): boolean => HEX_COLOR_RE.test(value);
