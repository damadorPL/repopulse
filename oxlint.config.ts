import { defineConfig } from "oxlint";
import core from "ultracite/oxlint/core";
import next from "ultracite/oxlint/next";
import react from "ultracite/oxlint/react";
import vitest from "ultracite/oxlint/vitest";

export default defineConfig({
  env: {
    ...core.env,
    es2026: true,
    node: true,
  },
  extends: [core, react, next, vitest],
  ignorePatterns: [
    ...core.ignorePatterns,
    "**/node_modules/**",
    "**/dist/**",
    "**/.next/**",
    "**/.turbo/**",
    "**/coverage/**",
    "packages/db/src/generated/**",
    "**/next-env.d.ts",
  ],
  settings: {
    next: {
      rootDir: ["apps/web/"],
    },
    react: {
      version: "19.3",
    },
    "better-tailwindcss": {
      cwd: "apps/web",
      entryPoint: "src/app/globals.css",
    },
  },
  plugins: ["eslint", "typescript", "import", "promise", "oxc", "unicorn", "node", "react", "jsx-a11y", "nextjs"],
  options: {
    typeAware: true,
    denyWarnings: true,
    reportUnusedDisableDirectives: "error",
    respectEslintDisableDirectives: false,
  },
  categories: {
    correctness: "error",
    suspicious: "error",
    perf: "error",
  },
  rules: {
    "no-unused-vars": [
      "error",
      {
        argsIgnorePattern: "^_",
        varsIgnorePattern: "^_",
        caughtErrorsIgnorePattern: "^_",
      },
    ],
    "eslint/no-await-in-loop": "off",
    "eslint/no-underscore-dangle": "off",
    "eslint/array-callback-return": "error",
    "eslint/default-case-last": "error",
    "eslint/no-new-func": "error",
    "eslint/no-object-constructor": "error",
    "eslint/no-promise-executor-return": "error",
    "eslint/no-script-url": "error",
    "eslint/no-self-compare": "error",
    "eslint/no-shadow": "error",
    "eslint/no-template-curly-in-string": "error",
    "eslint/no-unmodified-loop-condition": "error",
    "eslint/no-unneeded-ternary": "error",
    "eslint/no-unreachable-loop": "error",
    "eslint/no-useless-assignment": "error",
    "eslint/no-useless-concat": "error",
    "eslint/preserve-caught-error": "error",
    "eslint/radix": "error",
    "no-console": [
      "error",
      {
        allow: ["warn", "error"],
      },
    ],
    "prefer-const": "error",
    "no-var": "error",
    eqeqeq: [
      "error",
      "always",
      {
        null: "ignore",
      },
    ],
    "oxc/approx-constant": "error",
    "oxc/branches-sharing-code": "error",
    "oxc/misrefactored-assign-op": "error",
    "oxc/no-accumulating-spread": "error",
    "oxc/no-const-enum": "error",
    "oxc/no-map-spread": "error",
    "oxc/no-this-in-exported-function": "error",
    "unicorn/consistent-function-scoping": "error",
    "unicorn/no-abusive-eslint-disable": "error",
    "unicorn/no-array-fill-with-reference-type": "error",
    "unicorn/no-array-reverse": "error",
    "unicorn/no-array-sort": "error",
    "unicorn/no-document-cookie": "error",
    "unicorn/no-instanceof-builtins": "error",
    "unicorn/no-negation-in-equality-check": "error",
    "unicorn/no-typeof-undefined": "error",
    "unicorn/no-useless-promise-resolve-reject": "error",
    "unicorn/prefer-array-find": "error",
    "unicorn/prefer-array-flat-map": "error",
    "unicorn/prefer-at": "error",
    "unicorn/prefer-date-now": "error",
    "unicorn/prefer-node-protocol": "error",
    "unicorn/prefer-regexp-test": "error",
    "unicorn/prefer-set-has": "error",
    "unicorn/prefer-structured-clone": "error",
    "typescript/ban-ts-comment": "error",
    "typescript/consistent-return": "off",
    "typescript/consistent-type-exports": "error",
    "typescript/consistent-type-imports": "error",
    "typescript/no-confusing-non-null-assertion": "error",
    "typescript/no-deprecated": "error",
    "typescript/no-empty-object-type": "error",
    "typescript/no-explicit-any": "error",
    "typescript/no-import-type-side-effects": "error",
    "typescript/no-misused-promises": [
      "error",
      {
        checksVoidReturn: {
          attributes: false,
        },
      },
    ],
    "typescript/no-non-null-asserted-nullish-coalescing": "error",
    "typescript/no-require-imports": "error",
    "typescript/no-unnecessary-boolean-literal-compare": "error",
    "typescript/no-unnecessary-condition": "error",
    "typescript/no-unnecessary-template-expression": "error",
    "typescript/no-unnecessary-type-arguments": "error",
    "typescript/no-unnecessary-type-assertion": "error",
    "typescript/no-unnecessary-type-parameters": "error",
    "typescript/no-unsafe-argument": "error",
    "typescript/no-unsafe-assignment": "error",
    "typescript/no-unsafe-call": "error",
    "typescript/no-unsafe-class-instance-assignment": "error",
    "typescript/no-unsafe-enum-assignment": "error",
    "typescript/no-unsafe-enum-comparison": "error",
    "typescript/no-unsafe-member-access": "error",
    "typescript/no-unsafe-return": "error",
    "typescript/only-throw-error": "error",
    "typescript/prefer-nullish-coalescing": "error",
    "typescript/prefer-optional-chain": "error",
    "typescript/prefer-promise-reject-errors": "error",
    "typescript/restrict-plus-operands": "error",
    "typescript/strict-void-return": "error",
    "typescript/switch-exhaustiveness-check": "error",
    "typescript/use-unknown-in-catch-callback-variable": "error",
    "import/first": "error",
    "import/no-commonjs": "error",
    "import/no-cycle": "error",
    "import/no-duplicates": "error",
    "import/no-empty-named-blocks": "error",
    "import/no-mutable-exports": "error",
    "import/no-named-as-default-member": "error",
    "import/no-self-import": "error",
    "import/no-unassigned-import": [
      "error",
      {
        allow: ["**/*.css"],
      },
    ],
    "promise/always-return": "error",
    "promise/no-multiple-resolved": "error",
    "promise/no-nesting": "error",
    "promise/no-return-in-finally": "error",
    "node/no-exports-assign": "error",
    "node/no-new-require": "error",
    "node/no-path-concat": "error",
    "react/react-in-jsx-scope": "off",
    "react/rules-of-hooks": "off",
    "react/exhaustive-deps": "off",
    "react/hooks": "error",
    "react/exhaustive-effect-dependencies": "error",
    "react/memo-dependencies": "error",
    "react/unsupported-syntax": "error",
    "react/capitalized-calls": "error",
    "react/rule-suppression": "error",
    "react/no-deriving-state-in-effects": "error",
    "react/no-unstable-nested-components": "error",
    "react/no-array-index-key": "error",
    "react/no-object-type-as-default-prop": "error",
    "react/button-has-type": "error",
    "react/iframe-missing-sandbox": "error",
    "react/jsx-no-comment-textnodes": "error",
    "react/jsx-no-constructed-context-values": "off",
    "react/jsx-no-script-url": "error",
    "react/jsx-no-target-blank": "error",
    "react/jsx-no-useless-fragment": "error",
    "react/no-danger": "error",
    "react/no-clone-element": "error",
    "react/checked-requires-onchange-or-readonly": "error",
    "react/only-export-components": "error",
    "react/self-closing-comp": "error",
    "react/style-prop-object": "error",
    "jsx-a11y/anchor-ambiguous-text": "error",
    "jsx-a11y/control-has-associated-label": "error",
    "jsx-a11y/no-noninteractive-element-to-interactive-role": "off",
    "jsx-a11y/prefer-tag-over-role": "off",
    "nextjs/no-before-interactive-script-outside-document": "off",
    "nextjs/no-document-import-in-page": "off",
    "nextjs/no-duplicate-head": "off",
    "nextjs/no-head-import-in-document": "off",
    "nextjs/no-page-custom-font": "off",
    "nextjs/no-script-component-in-head": "off",
    "nextjs/no-styled-jsx-in-document": "off",
    "nextjs/no-title-in-document-head": "off",
    "nextjs/no-typos": "off",
  },
  overrides: [
    {
      files: ["apps/web/**/*.{ts,tsx,js,jsx,mjs,cjs}"],
      jsPlugins: ["eslint-plugin-better-tailwindcss"],
      env: {
        browser: true,
      },
      rules: {
        "eslint/no-await-in-loop": "error",
        "better-tailwindcss/no-duplicate-classes": "error",
        "better-tailwindcss/no-conflicting-classes": "error",
        "better-tailwindcss/no-unnecessary-whitespace": "error",
        "better-tailwindcss/no-deprecated-classes": "error",
        "better-tailwindcss/no-unknown-classes": [
          "error",
          {
            ignore: ["^changelog$", "^hljs(?:-.*)?$"],
          },
        ],
        "better-tailwindcss/enforce-canonical-classes": "error",
        "better-tailwindcss/enforce-shorthand-classes": "error",
        "better-tailwindcss/no-concatenated-classes": "error",
        "better-tailwindcss/enforce-consistent-variable-syntax": "error",
        "better-tailwindcss/enforce-consistent-important-position": "error",
      },
    },
    {
      files: [
        "apps/web/src/app/**/layout.tsx",
        "apps/web/src/app/**/page.tsx",
        "apps/web/src/app/**/error.tsx",
        "apps/web/src/app/**/loading.tsx",
        "apps/web/src/app/**/not-found.tsx",
        "apps/web/src/components/**/*-context.tsx",
        "apps/web/src/components/**/*-provider.tsx",
      ],
      rules: {
        "react/only-export-components": "off",
      },
    },
    {
      files: [
        "packages/*/src/**/*.ts",
        "apps/worker/src/**/*.ts",
        "apps/deps-worker/src/**/*.ts",
        "apps/deps-sandbox/src/**/*.ts",
      ],
      rules: {
        "import/extensions": ["error", "ignorePackages"],
      },
    },
    {
      files: ["scripts/**/*.{ts,mjs}"],
      rules: {
        "no-console": "off",
      },
    },
    {
      files: ["scripts/**/*.mjs"],
      rules: {
        "typescript/no-unsafe-assignment": "off",
        "typescript/no-unsafe-member-access": "off",
        "typescript/no-unsafe-call": "off",
        "typescript/no-unsafe-return": "off",
        "typescript/no-unsafe-argument": "off",
        "typescript/strict-boolean-expressions": "off",
      },
    },
    {
      files: ["packages/db/src/bootstrap-app-role.ts"],
      rules: {
        "no-console": [
          "error",
          {
            allow: ["info", "warn", "error"],
          },
        ],
      },
    },
    {
      files: ["apps/worker/src/**/*.ts", "apps/deps-worker/src/**/*.ts", "apps/deps-sandbox/src/**/*.ts"],
      rules: {
        "no-console": "error",
      },
    },
    {
      files: ["**/*.test.{ts,tsx}", "scripts/tests/**/*.ts", "apps/deps-worker/src/testing/**/*.ts"],
      plugins: ["vitest"],
      rules: {
        "unicorn/consistent-function-scoping": "off",
        "react/only-export-components": "off",
        "eslint/require-await": "off",
        "vitest/prefer-import-in-mock": "off",
        "vitest/require-mock-type-parameters": "off",
        "vitest/no-conditional-expect": "off",
        "vitest/no-identical-title": "error",
        "vitest/no-duplicate-hooks": "error",
        "vitest/no-commented-out-tests": "error",
        "vitest/prefer-hooks-in-order": "error",
        "vitest/prefer-hooks-on-top": "error",
        "vitest/no-test-return-statement": "error",
        "vitest/no-alias-methods": "error",
        "vitest/no-unneeded-async-expect-function": "error",
        "vitest/prefer-to-be": "error",
        "vitest/prefer-to-have-length": "error",
        "vitest/prefer-mock-return-shorthand": "error",
        "vitest/no-import-node-test": "error",
        "vitest/prefer-expect-resolves": "error",
        "vitest/prefer-mock-promise-shorthand": "error",
        "vitest/prefer-spy-on": "error",
        "vitest/no-mocks-import": "error",
        "vitest/consistent-test-it": [
          "error",
          {
            fn: "it",
          },
        ],
        "eslint/no-script-url": "off",
        "typescript/no-explicit-any": "off",
        "typescript/no-unsafe-assignment": "off",
        "typescript/no-unsafe-member-access": "off",
        "typescript/no-unsafe-call": "off",
        "typescript/no-unsafe-return": "off",
        "typescript/no-unsafe-argument": "off",
        "typescript/no-unsafe-class-instance-assignment": "off",
        "typescript/no-unsafe-type-assertion": "off",
        "typescript/no-unnecessary-type-assertion": "off",
        "typescript/unbound-method": "off",
      },
    },
    {
      files: ["apps/web/src/components/**/*.{ts,tsx}"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              {
                name: "@repopulse/db",
                message:
                  "UI components must not import @repopulse/db directly; pass serialized data from Server Components or call Server Actions.",
              },
              {
                name: "zod",
                message: "Keep Zod schemas in server-only src/lib/*-schema.ts modules away from UI components.",
              },
            ],
            patterns: [
              {
                group: ["**/lib/*-schema", "**/lib/*-schema.*", "@/lib/*-schema"],
                message: "Keep *-schema modules server-only; do not import them into UI components.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["packages/*/src/**/*.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              {
                name: "@repopulse/web",
                message: "Packages must never import apps.",
              },
              {
                name: "@repopulse/worker",
                message: "Packages must never import apps.",
              },
              {
                name: "@repopulse/deps-worker",
                message: "Packages must never import apps.",
              },
              {
                name: "@repopulse/deps-sandbox",
                message: "Packages must never import apps.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["packages/notifications/src/**/*.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              {
                name: "@repopulse/db",
                message: "@repopulse/notifications must remain decoupled from @repopulse/db.",
              },
              {
                name: "@repopulse/web",
                message: "Packages must never import apps.",
              },
              {
                name: "@repopulse/worker",
                message: "Packages must never import apps.",
              },
              {
                name: "@repopulse/deps-worker",
                message: "Packages must never import apps.",
              },
              {
                name: "@repopulse/deps-sandbox",
                message: "Packages must never import apps.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["packages/deps/src/**/*.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              {
                name: "@repopulse/db",
                message: "@repopulse/deps must remain decoupled from @repopulse/db.",
              },
              {
                name: "@repopulse/web",
                message: "Packages must never import apps.",
              },
              {
                name: "@repopulse/worker",
                message: "Packages must never import apps.",
              },
              {
                name: "@repopulse/deps-worker",
                message: "Packages must never import apps.",
              },
              {
                name: "@repopulse/deps-sandbox",
                message: "Packages must never import apps.",
              },
            ],
            patterns: [
              {
                group: ["@octokit/*"],
                message: "@repopulse/deps must not depend on Octokit.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["apps/worker/src/**/*.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              {
                name: "@repopulse/deps-worker",
                message: "apps/worker and apps/deps-worker must never import each other.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["apps/deps-worker/src/**/*.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              {
                name: "@repopulse/worker",
                message: "apps/worker and apps/deps-worker must never import each other.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["apps/deps-sandbox/src/**/*.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              {
                name: "@repopulse/db",
                message: "apps/deps-sandbox must stay isolated from @repopulse/db.",
              },
              {
                name: "@repopulse/github",
                message: "apps/deps-sandbox must stay isolated from @repopulse/github.",
              },
              {
                name: "@repopulse/notifications",
                message: "apps/deps-sandbox must stay isolated from @repopulse/notifications.",
              },
            ],
          },
        ],
      },
    },
    {
      files: [
        "packages/queue/src/events.ts",
        "packages/notifications/src/channels.ts",
        "packages/github/src/watched-paths.ts",
        "packages/deps/src/limits.ts",
        "packages/deps/src/sandbox-contract.ts",
      ],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              {
                name: "ioredis",
                message: "Browser-safe subpaths must not import server dependencies.",
              },
              {
                name: "bullmq",
                message: "Browser-safe subpaths must not import server dependencies.",
              },
              {
                name: "nodemailer",
                message: "Browser-safe subpaths must not import server dependencies.",
              },
              {
                name: "@repopulse/db",
                message: "Browser-safe subpaths must not import @repopulse/db.",
              },
            ],
            patterns: [
              {
                group: ["node:*"],
                message: "Browser-safe subpaths must not import Node.js built-in modules.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["packages/*/src/index.ts"],
      rules: {
        "oxc/no-barrel-file": "off",
      },
    },
  ],
});
