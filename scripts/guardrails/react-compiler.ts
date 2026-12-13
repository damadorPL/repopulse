import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import type { GuardrailRuleId, GuardrailViolation } from "./types.ts";

interface CompilerLoc {
  start?: { line?: number };
}

interface CompilerDetailOptions {
  category?: string;
  reason?: string;
  details?: readonly { loc?: CompilerLoc }[];
}

interface CompilerDetail {
  options?: CompilerDetailOptions;
  category?: string;
  reason?: string;
  loc?: CompilerLoc;
  details?: readonly { loc?: CompilerLoc }[];
}

interface CompilerLoggerEvent {
  kind: string;
  fnLoc?: CompilerLoc;
  loc?: CompilerLoc;
  detail?: CompilerDetail;
}

type CompilerPlugin = unknown;

interface BabelCore {
  transformSync: (
    code: string,
    options: {
      filename: string;
      babelrc: boolean;
      configFile: boolean;
      parserOpts: { plugins: string[] };
      plugins: [
        [
          CompilerPlugin,
          {
            target: string;
            logger: { logEvent: (filename: string, event: CompilerLoggerEvent) => void };
          },
        ],
      ];
    },
  ) => unknown;
}

interface LoadedCompilerTools {
  babel: BabelCore;
  compilerPlugin: CompilerPlugin;
}

const TOOL_CACHE = new Map<string, LoadedCompilerTools>();
const TS_REACT_SIGNAL_RE =
  /\buse[A-Z]\w*\s*\(|["']use (?:no )?memo["']|\bimport\s+[^;]*\buse\b[^;]*from\s+["']react["']/u;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const resolveAnchorPkg = (repoRoot: string): string => {
  const candidate = path.join(repoRoot, "apps/web/package.json");
  if (existsSync(candidate) && existsSync(path.join(repoRoot, "apps/web/node_modules"))) {
    return candidate;
  }
  return path.resolve(import.meta.dirname, "../../apps/web/package.json");
};

const loadCompilerTools = (repoRoot: string): LoadedCompilerTools => {
  const anchorPkg = resolveAnchorPkg(repoRoot);
  const cached = TOOL_CACHE.get(anchorPkg);
  if (cached) {
    return cached;
  }

  const req = createRequire(anchorPkg);
  const loadedBabel: unknown = req("next/dist/compiled/babel/core");
  const loadedPluginModule: unknown = req("babel-plugin-react-compiler");

  if (!isRecord(loadedBabel) || typeof loadedBabel.transformSync !== "function") {
    throw new Error("Could not load Babel core from apps/web.");
  }
  const compilerPlugin =
    isRecord(loadedPluginModule) && "default" in loadedPluginModule
      ? loadedPluginModule.default
      : loadedPluginModule;
  if (compilerPlugin === undefined || compilerPlugin === null) {
    throw new Error("Could not load babel-plugin-react-compiler from apps/web.");
  }

  const tools: LoadedCompilerTools = {
    babel: loadedBabel as unknown as BabelCore,
    compilerPlugin,
  };
  TOOL_CACHE.set(anchorPkg, tools);
  return tools;
};

const extractDiagnosticInfo = (event: CompilerLoggerEvent): { line: number; message: string } => {
  const detail = event.detail;
  const options = detail?.options ?? detail;
  const category = options?.category;
  const reason = options?.reason ?? "React Compiler could not optimize this function";
  const line =
    options?.details?.[0]?.loc?.start?.line ??
    detail?.loc?.start?.line ??
    event.fnLoc?.start?.line ??
    1;
  const categorySuffix =
    typeof category === "string" && category.length > 0 ? ` (${category})` : "";
  return {
    line,
    message: `React Compiler bailout${categorySuffix}: ${reason}`,
  };
};

/**
 * Rule 8: `react/compiler-clean`
 * Enforce that `apps/web/src` components and hooks compile under `babel-plugin-react-compiler`
 * without bailouts or `"use no memo"` skips.
 */
export const checkReactCompilerClean = (input: {
  repoRoot: string;
  relPath: string;
  content: string;
  lines: readonly string[];
  isLineIgnored: (lines: readonly string[], lineIndex: number, ruleId: GuardrailRuleId) => boolean;
}): GuardrailViolation[] => {
  const { repoRoot, relPath, content, lines, isLineIgnored } = input;
  if (!relPath.startsWith("apps/web/src/") || relPath.endsWith(".d.ts")) {
    return [];
  }
  if (!/\.(?:ts|tsx)$/u.test(relPath)) {
    return [];
  }
  if (relPath.endsWith(".ts") && !TS_REACT_SIGNAL_RE.test(content)) {
    return [];
  }

  const { babel, compilerPlugin } = loadCompilerTools(repoRoot);
  const violations: GuardrailViolation[] = [];

  try {
    babel.transformSync(content, {
      filename: path.resolve(repoRoot, relPath),
      babelrc: false,
      configFile: false,
      parserOpts: { plugins: ["typescript", "jsx"] },
      plugins: [
        [
          compilerPlugin,
          {
            target: "19",
            logger: {
              logEvent(_filename, event) {
                if (event.kind === "CompileSkip") {
                  const line = event.loc?.start?.line ?? event.fnLoc?.start?.line ?? 1;
                  if (!isLineIgnored(lines, Math.max(0, line - 1), "react/compiler-clean")) {
                    violations.push({
                      ruleId: "react/compiler-clean",
                      severity: "error",
                      filePath: relPath,
                      line,
                      message:
                        'React Compiler skipped this function (e.g., "use no memo" directive).',
                      remediation:
                        'Remove the opt-out directive and follow the Rules of React, or add "// guardrail-ignore: react/compiler-clean — <reason>".',
                    });
                  }
                  return;
                }

                if (event.kind === "CompileError" || event.kind === "CompileDiagnostic") {
                  const { line, message } = extractDiagnosticInfo(event);
                  if (!isLineIgnored(lines, Math.max(0, line - 1), "react/compiler-clean")) {
                    violations.push({
                      ruleId: "react/compiler-clean",
                      severity: "error",
                      filePath: relPath,
                      line,
                      message,
                      remediation:
                        'Fix the Rules of React violation so React Compiler can optimize this function, or add "// guardrail-ignore: react/compiler-clean — <reason>".',
                    });
                  }
                }
              },
            },
          },
        ],
      ],
    });
  } catch (error: unknown) {
    // Partial snippets in guardrail unit tests (and real syntax errors caught by tsc/oxlint)
    // should not be reported as React Compiler bailouts.
    if (
      error instanceof SyntaxError ||
      (isRecord(error) && error.code === "BABEL_PARSER_SYNTAX_ERROR")
    ) {
      return violations;
    }
    const message = error instanceof Error ? error.message : String(error);
    violations.push({
      ruleId: "react/compiler-clean",
      severity: "error",
      filePath: relPath,
      line: 1,
      message: `React Compiler failed to parse/compile file: ${message}`,
      remediation: "Fix the syntax or compiler error in this file.",
    });
  }

  return violations;
};
