/** Pure, browser-safe string helpers shared across `@repopulse/github`. */

/** Trims all trailing occurrences of `char` (single character) without regex backtracking. */
export const trimTrailingChar = (value: string, char: string): string => {
  let end = value.length;
  while (end > 0 && value.charAt(end - 1) === char) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
};

/** Trims all leading and trailing occurrences of `char` (single character) without regex backtracking. */
export const trimChar = (value: string, char: string): string => {
  let start = 0;
  let end = value.length;
  while (start < end && value.charAt(start) === char) {
    start += 1;
  }
  while (end > start && value.charAt(end - 1) === char) {
    end -= 1;
  }
  return start === 0 && end === value.length ? value : value.slice(start, end);
};
