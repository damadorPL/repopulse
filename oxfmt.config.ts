import { defineConfig } from "oxfmt";

export default defineConfig({
  arrowParens: "always",
  bracketSameLine: false,
  bracketSpacing: true,
  endOfLine: "lf",
  jsxSingleQuote: false,
  proseWrap: "never",
  quoteProps: "as-needed",
  printWidth: 120,
  tabWidth: 2,
  useTabs: false,
  semi: true,
  singleQuote: false,
  trailingComma: "all",
  sortPackageJson: false,
  sortImports: {
    customGroups: [
      {
        groupName: "workspace",
        elementNamePattern: ["@repopulse/**"],
      },
    ],
    groups: [
      "builtin",
      "external",
      "workspace",
      ["internal", "subpath"],
      ["parent", "sibling", "index"],
      "style",
      "unknown",
    ],
  },
  sortTailwindcss: {
    stylesheet: "apps/web/src/app/globals.css",
    functions: ["cn", "cva", "clsx"],
  },
  ignorePatterns: [
    "**/node_modules/**",
    "**/dist/**",
    "**/build/**",
    "**/out/**",
    "**/.next/**",
    "**/.turbo/**",
    "**/coverage/**",
    "packages/db/src/generated/**",
    "**/next-env.d.ts",
    "pnpm-lock.yaml",
    "CHANGELOG.md",
    "docs/**",
  ],
});
