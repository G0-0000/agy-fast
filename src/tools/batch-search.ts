import { isUtf8 } from "node:buffer";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  formatCorruptedArrayError,
  isPlainObject,
  parseMaybeJsonArray,
  TOOL_VALIDATION_EXAMPLES,
  withValidationExample,
  type CorruptedItem,
} from "../utils/arg-validation.js";
import {
  execBinaryAsync,
  isRipgrepAvailable,
  resolveRipgrepBinary,
  withNonInteractiveGitEnv,
  type ExecResult,
} from "../utils/exec-utils.js";
import {
  isFffDisabledForOneShotCli,
  withFffFinder,
  type FffResult,
  type FffSearchResult,
} from "../utils/fff-search.js";
import { rankFuzzyPaths } from "../utils/fuzzy-match.js";
import {
  DEFAULT_IGNORE_DIRS,
  decodeGb18030PrefixLength,
  decodeTextBuffer,
  globToRegExp,
  isLikelyBinary,
  resolvePath,
  toPosixPath,
  tryDecodeGb18030Buffer,
  walkFiles,
  type TextFileEncoding,
  type WalkDirEntry,
} from "../utils/fs-utils.js";
import type { GitignoreRule } from "../utils/gitignore.js";
import {
  computeWaterFillBudgets,
  DEFAULT_INLINE_MAX_BYTES,
  fitSectionsToByteBudget,
  sliceSafeChars,
} from "../utils/output-filter.js";
import { formatDidYouMeanSuffix, isEnoentError } from "../utils/path-suggest.js";
import { reserveSpill } from "../utils/spill.js";
import {
  getWorkspaceFileIndexGeneration,
  storeWorkspaceFileIndex,
} from "../utils/workspace-cache.js";
import {
  buildEnclosingSection,
  buildSymbolRegexPattern,
  buildSymbolSection,
  runRelatedQuery,
} from "../utils/smart-search.js";
import { extractSymbols } from "./outliners/index.js";

export type SearchQueryType = "text" | "regex" | "glob" | "fuzzy" | "git" | "symbol" | "related";

export interface SearchQuery {
  type: SearchQueryType;
  pattern: string;
  path?: string;
  cwd?: string;
  glob?: string;
  fileType?: string;
  multiline?: boolean;
  enclosing?: boolean;
  outputMode?: "content" | "files_with_matches" | "count";
  sortBy?: "path" | "mtime";
  caseSensitive?: boolean;
  contextLines?: number;
  maxResults?: number;
}

export interface BatchSearchInput {
  cwd?: string;
  queries: SearchQuery[];
  maxChars?: number;
}

export const MAX_CONTEXT_LINES = 20;
const DEFAULT_BATCH_SEARCH_CALL_TIMEOUT_MS = 60_000;
const DEFAULT_WALK_TIMEOUT_MS = 12_000;
const DEFAULT_WALK_MAX_DIRS = 20_000;

export interface BatchSearchRuntimeOptions {
  forceNodeFallback?: boolean;
  /** Wall-clock soft budget for the entire batch_search call (default 60_000 ms). */
  callTimeoutMs?: number;
  /** Soft wall-clock budget for each walkFiles scan (default 12_000 ms). */
  walkTimeoutMs?: number;
  /** Max directories visited per walkFiles scan (default 20_000). */
  walkMaxDirs?: number;
}

interface QueryBudgetContext {
  callDeadline: number;
  walkTimeoutMs: number;
  walkMaxDirs: number;
  dirCache?: Map<string, Promise<WalkDirEntry[] | null>>;
  ignoreCache?: Map<string, Promise<GitignoreRule[]>>;
}

function getRemainingMs(deadline: number): number {
  return Math.max(0, deadline - Date.now());
}

function getEffectiveWalkTimeoutMs(budget: QueryBudgetContext): number {
  return Math.min(budget.walkTimeoutMs, getRemainingMs(budget.callDeadline));
}

const READONLY_GIT_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "branch",
  "rev-parse",
  "ls-files",
  "ls-tree",
  "blame",
  "shortlog",
  "describe",
  "tag",
  "remote",
  "grep",
  "rev-list",
  "cat-file",
]);

const FORBIDDEN_GIT_GLOBAL_FLAGS = new Set([
  "-c",
  "--config",
  "--config-env",
  "--exec-path",
  "--ext-diff",
  "--textconv",
  "--output",
  "--exec",
  "--upload-pack",
  "--git-dir",
  "--work-tree",
]);

const ALLOWED_BRANCH_BOOL_FLAGS = new Set([
  "--all",
  "--remotes",
  "--verbose",
  "--list",
  "--show-current",
  "--no-abbrev",
  "--no-color",
  "--ignore-case",
  "--omit-empty",
  "--no-column",
  "--quiet",
]);

const ALLOWED_BRANCH_EQ_ONLY_OPTIONAL_FLAGS = new Set([
  "--abbrev",
  "--color",
  "--column",
]);

const ALLOWED_BRANCH_COMMIT_OPTIONAL_FLAGS = new Set([
  "--merged",
  "--no-merged",
]);

const ALLOWED_BRANCH_COMMIT_VALUE_FLAGS = new Set([
  "--contains",
  "--no-contains",
  "--points-at",
]);

const ALLOWED_BRANCH_VALUE_FLAGS = new Set([
  "--contains",
  "--no-contains",
  "--points-at",
  "--sort",
  "--format",
]);

const ALLOWED_BRANCH_SHORT_CHARS = new Set(["a", "r", "v", "l", "q", "i"]);

const ALLOWED_TAG_BOOL_FLAGS = new Set([
  "--list",
  "--no-color",
  "--ignore-case",
  "--omit-empty",
  "--no-column",
]);

const ALLOWED_TAG_EQ_ONLY_OPTIONAL_FLAGS = new Set([
  "--color",
  "--column",
]);

const ALLOWED_TAG_COMMIT_OPTIONAL_FLAGS = new Set([
  "--merged",
  "--no-merged",
]);

const ALLOWED_TAG_COMMIT_VALUE_FLAGS = new Set([
  "--contains",
  "--no-contains",
  "--points-at",
]);

const ALLOWED_TAG_VALUE_FLAGS = new Set([
  "--contains",
  "--no-contains",
  "--points-at",
  "--sort",
  "--format",
]);

const ALLOWED_TAG_SHORT_CHARS = new Set(["l", "i"]);

const ALLOWED_REMOTE_SUBCOMMANDS = new Set(["show", "get-url"]);

// Only -e and -f can legitimately take a dash-prefixed value in git grep.
const GREP_SHORT_VALUE_CHARS = new Set(["e", "f"]);
// Short numeric-value flags (`OPT_INTEGER`) in git grep; sticky tails must be decimal
// (with optional k/m/g suffix) so hex literals like `-m0xf` cannot masquerade as `-f`.
const GREP_SHORT_NUMERIC_VALUE_CHARS = new Set(["A", "B", "C", "m"]);
const GREP_LONG_NUMERIC_VALUE_FLAGS = new Set([
  "--context",
  "--before-context",
  "--after-context",
  "--max-count",
  "--max-depth",
  "--threads",
]);
// Strict allowlist of non-value short flags (and `-NUM` context digits) in git grep.
// Rejecting unknown short chars (e.g. `O`, `x`) also blocks separate negative-hex args
// like `-m -0xf` or `--max-c -0xf` from ever triggering `expectValue` on trailing `e`/`f`.
const ALLOWED_GREP_SHORT_BOOL_CHARS = new Set([
  "v", "i", "w", "a", "I", "r", "E", "G", "F", "P",
  "n", "h", "H", "l", "L", "z", "o", "c", "p", "W", "q",
  "0", "1", "2", "3", "4", "5", "6", "7", "8", "9",
]);
const GREP_NUMERIC_VALUE_RE = /^\d+[kKmMgG]?$/;
const GREP_SEPARATE_NUMERIC_VALUE_RE = /^[+-]?\d+[kKmMgG]?$/;

// Strict exact allowlist for git cat-file (no prefix abbreviations, preventing --t -> --textconv).
const ALLOWED_CAT_FILE_SHORT_FLAGS = new Set(["-t", "-s", "-p", "-e"]);
const ALLOWED_CAT_FILE_LONG_FLAGS = new Set([
  "--allow-unknown-type",
  "--use-mailmap",
  "--no-use-mailmap",
  "--mailmap",
  "--no-mailmap",
]);

export function tokenizeArgs(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escape = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }

  if (quote) {
    throw new Error("Unterminated quote in git query");
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

export function validateReadonlyGitArgs(pattern: string): string[] {
  const rawTokens = tokenizeArgs(pattern.trim());
  const tokens = rawTokens[0] === "git" ? rawTokens.slice(1) : rawTokens;
  if (tokens.length === 0) {
    throw new Error("Empty git query. Example: 'status --short' or 'log -n 5 --oneline'");
  }

  const subcmd = tokens[0]!;
  if (subcmd.startsWith("-")) {
    throw new Error(
      `Git query must start with a read-only subcommand (got '${subcmd}')`,
    );
  }
  if (!READONLY_GIT_SUBCOMMANDS.has(subcmd)) {
    throw new Error(
      `Git subcommand '${subcmd}' is not allowed in batch_search (read-only only: ${[...READONLY_GIT_SUBCOMMANDS].join(", ")})`,
    );
  }

  const rest = tokens.slice(1);
  for (const arg of rest) {
    if (arg === "&&" || arg === "||" || arg === ";" || arg === "|") {
      throw new Error(
        `Shell operator '${arg}' is not supported in git queries; split chained commands into separate batch_search queries`,
      );
    }
    const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    // `git grep` uses `-c` as `--count` (never config override, which git only parses before the subcommand),
    // so exempt `-c` and combined short flags like `-cn`/`-ci`/`-cl` here and let the grep validator inspect them.
    const isGrepCountShortFlag =
      subcmd === "grep" && arg.startsWith("-c") && !arg.includes("=");
    if (
      !isGrepCountShortFlag &&
      (FORBIDDEN_GIT_GLOBAL_FLAGS.has(flagName) ||
        arg.startsWith("--output=") ||
        flagName === "--ext" ||
        flagName.startsWith("--ext-") ||
        flagName.startsWith("--textc") ||
        (arg.startsWith("-c") && arg.length > 2))
    ) {
      throw new Error(`Flag '${arg}' is not allowed in read-only git query`);
    }
  }

  if (subcmd === "status") {
    for (const arg of rest) {
      if (arg === "--") break;
      if (arg.startsWith("--")) {
        const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
        if (flagName.startsWith("--v")) {
          throw new Error(
            `Flag '${arg}' is not allowed in read-only git status query (verbose status executes diff textconv; use 'diff' instead)`,
          );
        }
      } else if (arg.startsWith("-") && arg.length > 1) {
        for (const ch of arg.slice(1)) {
          // -u[<mode>] and -M[<n>] consume the remainder of the token as their value
          if (ch === "u" || ch === "M") break;
          if (ch === "v") {
            throw new Error(
              `Flag '${arg}' is not allowed in read-only git status query (verbose status executes diff textconv; use 'diff' instead)`,
            );
          }
        }
      }
    }
  } else if (subcmd === "branch") {
    let hasListFlag = false;
    let expectValue = false;
    let expectNonFlagCommit = false;
    for (const arg of rest) {
      if (expectValue) {
        expectValue = false;
        continue;
      }
      if (expectNonFlagCommit) {
        expectNonFlagCommit = false;
        if (arg.startsWith("-")) {
          throw new Error(
            `Expected commit ref after commit filter flag (got '${arg}')`,
          );
        }
        continue;
      }
      if (arg === "--") {
        if (!hasListFlag) {
          throw new Error(
            "Positional branch arguments are only allowed with --list in read-only mode",
          );
        }
        break;
      }
      if (arg.startsWith("--")) {
        const eqIdx = arg.indexOf("=");
        const flagName = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
        if (eqIdx !== -1) {
          if (
            !ALLOWED_BRANCH_VALUE_FLAGS.has(flagName) &&
            !ALLOWED_BRANCH_EQ_ONLY_OPTIONAL_FLAGS.has(flagName) &&
            !ALLOWED_BRANCH_COMMIT_OPTIONAL_FLAGS.has(flagName)
          ) {
            throw new Error(`Flag '${arg}' is not allowed in read-only git branch query`);
          }
        } else if (ALLOWED_BRANCH_COMMIT_VALUE_FLAGS.has(flagName)) {
          expectNonFlagCommit = true;
          hasListFlag = true;
        } else if (ALLOWED_BRANCH_COMMIT_OPTIONAL_FLAGS.has(flagName)) {
          expectNonFlagCommit = true;
          hasListFlag = true;
        } else if (ALLOWED_BRANCH_VALUE_FLAGS.has(flagName)) {
          expectValue = true;
        } else if (
          !ALLOWED_BRANCH_BOOL_FLAGS.has(flagName) &&
          !ALLOWED_BRANCH_EQ_ONLY_OPTIONAL_FLAGS.has(flagName)
        ) {
          throw new Error(`Flag '${arg}' is not allowed in read-only git branch query`);
        }
        if (
          flagName === "--list" ||
          ALLOWED_BRANCH_COMMIT_OPTIONAL_FLAGS.has(flagName) ||
          ALLOWED_BRANCH_COMMIT_VALUE_FLAGS.has(flagName)
        ) {
          hasListFlag = true;
        }
      } else if (arg.startsWith("-") && arg.length > 1) {
        for (const ch of arg.slice(1)) {
          if (!ALLOWED_BRANCH_SHORT_CHARS.has(ch)) {
            throw new Error(`Flag '${arg}' is not allowed in read-only git branch query`);
          }
          if (ch === "l") hasListFlag = true;
        }
      } else if (!hasListFlag) {
        throw new Error(
          `Positional branch argument '${arg}' is only allowed with --list in read-only mode`,
        );
      }
    }
  } else if (subcmd === "tag") {
    let allowsPositionals = false;
    let expectValue = false;
    let expectNonFlagCommit = false;
    for (const arg of rest) {
      if (expectValue) {
        expectValue = false;
        continue;
      }
      if (expectNonFlagCommit) {
        expectNonFlagCommit = false;
        if (arg.startsWith("-")) {
          throw new Error(
            `Expected commit ref after commit filter flag (got '${arg}')`,
          );
        }
        continue;
      }
      if (arg === "--") {
        if (!allowsPositionals) {
          throw new Error(
            "Positional tag arguments are only allowed with --list in read-only mode",
          );
        }
        break;
      }
      if (arg.startsWith("--")) {
        const eqIdx = arg.indexOf("=");
        const flagName = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
        if (eqIdx !== -1) {
          if (
            !ALLOWED_TAG_VALUE_FLAGS.has(flagName) &&
            !ALLOWED_TAG_EQ_ONLY_OPTIONAL_FLAGS.has(flagName) &&
            !ALLOWED_TAG_COMMIT_OPTIONAL_FLAGS.has(flagName)
          ) {
            throw new Error(`Flag '${arg}' is not allowed in read-only git tag query`);
          }
        } else if (ALLOWED_TAG_COMMIT_VALUE_FLAGS.has(flagName)) {
          expectNonFlagCommit = true;
          allowsPositionals = true;
        } else if (ALLOWED_TAG_COMMIT_OPTIONAL_FLAGS.has(flagName)) {
          expectNonFlagCommit = true;
          allowsPositionals = true;
        } else if (ALLOWED_TAG_VALUE_FLAGS.has(flagName)) {
          expectValue = true;
        } else if (
          !ALLOWED_TAG_BOOL_FLAGS.has(flagName) &&
          !ALLOWED_TAG_EQ_ONLY_OPTIONAL_FLAGS.has(flagName)
        ) {
          throw new Error(`Flag '${arg}' is not allowed in read-only git tag query`);
        }
        if (
          flagName === "--list" ||
          ALLOWED_TAG_COMMIT_OPTIONAL_FLAGS.has(flagName) ||
          ALLOWED_TAG_COMMIT_VALUE_FLAGS.has(flagName)
        ) {
          allowsPositionals = true;
        }
      } else if (arg.startsWith("-") && arg.length > 1) {
        if (/^-n\d*$/.test(arg)) {
          allowsPositionals = true;
        } else {
          for (const ch of arg.slice(1)) {
            if (!ALLOWED_TAG_SHORT_CHARS.has(ch)) {
              throw new Error(`Flag '${arg}' is not allowed in read-only git tag query`);
            }
            if (ch === "l") allowsPositionals = true;
          }
        }
      } else if (!allowsPositionals) {
        throw new Error(
          `Positional tag argument '${arg}' is only allowed with --list in read-only mode`,
        );
      }
    }
  } else if (subcmd === "remote") {
    let remoteSubcmd: string | null = null;
    for (const arg of rest) {
      if (!remoteSubcmd) {
        if (arg === "-v" || arg === "--verbose") continue;
        if (arg.startsWith("-")) {
          throw new Error(`Flag '${arg}' is not allowed in read-only git remote query`);
        }
        if (!ALLOWED_REMOTE_SUBCOMMANDS.has(arg)) {
          throw new Error(`Mutating git remote subcommand '${arg}' is not allowed`);
        }
        remoteSubcmd = arg;
      } else if (arg.startsWith("-")) {
        const okFlag =
          (remoteSubcmd === "show" && arg === "-n") ||
          (remoteSubcmd === "get-url" && (arg === "--push" || arg === "--all"));
        if (!okFlag) {
          throw new Error(
            `Flag '${arg}' is not allowed for read-only git remote ${remoteSubcmd}`,
          );
        }
      } else if (
        arg.includes("://") ||
        arg.includes(":") ||
        arg.includes("/") ||
        arg.includes("\\")
      ) {
        throw new Error(
          `Remote target '${arg}' must be a configured remote name, not a URL or path`,
        );
      }
    }
  } else if (subcmd === "grep") {
    let expectValue = false;
    let expectNumericValue = false;
    for (const arg of rest) {
      if (expectValue) {
        expectValue = false;
        continue;
      }
      if (expectNumericValue) {
        expectNumericValue = false;
        if (!GREP_SEPARATE_NUMERIC_VALUE_RE.test(arg)) {
          throw new Error(`Flag '${arg}' is not allowed in read-only git grep query`);
        }
        continue;
      }
      if (arg === "--") {
        break;
      }
      if (arg.startsWith("--")) {
        const eqIdx = arg.indexOf("=");
        const flagName = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
        if (flagName.startsWith("--op") || flagName.startsWith("--no-ind")) {
          throw new Error(`Flag '${arg}' is not allowed in read-only git grep query`);
        }
        if (eqIdx === -1 && GREP_LONG_NUMERIC_VALUE_FLAGS.has(flagName)) {
          expectNumericValue = true;
        }
      } else if (arg.startsWith("-") && arg.length > 1) {
        const chars = arg.slice(1);
        for (let i = 0; i < chars.length; i++) {
          const ch = chars[i]!;
          if (GREP_SHORT_NUMERIC_VALUE_CHARS.has(ch)) {
            const tail = chars.slice(i + 1);
            if (tail.length > 0) {
              if (!GREP_NUMERIC_VALUE_RE.test(tail)) {
                throw new Error(`Flag '${arg}' is not allowed in read-only git grep query`);
              }
            } else {
              expectNumericValue = true;
            }
            break;
          }
          if (GREP_SHORT_VALUE_CHARS.has(ch)) {
            if (i === chars.length - 1) {
              expectValue = true;
            }
            break;
          }
          if (!ALLOWED_GREP_SHORT_BOOL_CHARS.has(ch)) {
            throw new Error(`Flag '${arg}' is not allowed in read-only git grep query`);
          }
        }
      }
    }
  } else if (subcmd === "rev-list") {
    for (const arg of rest) {
      if (arg === "--") {
        break;
      }
      if (arg.startsWith("--")) {
        const eqIdx = arg.indexOf("=");
        const flagName = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
        if (flagName.startsWith("--std")) {
          throw new Error(`Flag '${arg}' is not allowed in read-only git rev-list query`);
        }
      }
    }
  } else if (subcmd === "cat-file") {
    for (const arg of rest) {
      if (arg === "--") {
        break;
      }
      if (arg.startsWith("-")) {
        if (
          !ALLOWED_CAT_FILE_SHORT_FLAGS.has(arg) &&
          !ALLOWED_CAT_FILE_LONG_FLAGS.has(arg)
        ) {
          throw new Error(`Flag '${arg}' is not allowed in read-only git cat-file query`);
        }
      }
    }
  }

  return ["--no-pager", subcmd, ...rest];
}

const FILE_TYPE_GLOBS: Record<string, string[]> = {
  ts: ["*.ts", "*.tsx", "*.mts", "*.cts"],
  typescript: ["*.ts", "*.tsx", "*.mts", "*.cts"],
  js: ["*.js", "*.jsx", "*.mjs", "*.cjs"],
  javascript: ["*.js", "*.jsx", "*.mjs", "*.cjs"],
  py: ["*.py", "*.pyi"],
  python: ["*.py", "*.pyi"],
  go: ["*.go"],
  gd: ["*.gd"],
  gdscript: ["*.gd"],
  rust: ["*.rs"],
  rs: ["*.rs"],
  java: ["*.java"],
  kt: ["*.kt", "*.kts"],
  kotlin: ["*.kt", "*.kts"],
  c: ["*.c", "*.h"],
  cpp: ["*.cc", "*.cpp", "*.cxx", "*.hpp", "*.hh", "*.hxx", "*.h"],
  cs: ["*.cs"],
  csharp: ["*.cs"],
  swift: ["*.swift"],
  rb: ["*.rb"],
  ruby: ["*.rb"],
  php: ["*.php"],
  css: ["*.css", "*.scss", "*.sass", "*.less"],
  html: ["*.html", "*.htm"],
  vue: ["*.vue"],
  svelte: ["*.svelte"],
  md: ["*.md", "*.mdx", "*.markdown"],
  markdown: ["*.md", "*.mdx", "*.markdown"],
  json: ["*.json", "*.jsonc"],
  yaml: ["*.yml", "*.yaml"],
  yml: ["*.yml", "*.yaml"],
  toml: ["*.toml"],
  xml: ["*.xml"],
  sql: ["*.sql"],
  sh: ["*.sh", "*.bash", "*.zsh"],
  shell: ["*.sh", "*.bash", "*.zsh"],
};

function resolveFileTypeGlobs(fileType?: string | null): string[] | null {
  if (fileType === undefined || fileType === null) return null;
  if (typeof fileType !== "string") throw new Error("fileType must be a string");
  const key = fileType.trim().toLowerCase().replace(/^\./, "");
  if (!key) return null;
  const mapped = FILE_TYPE_GLOBS[key];
  if (Object.hasOwn(FILE_TYPE_GLOBS, key)) return mapped!;
  if (/^[a-z0-9]+$/i.test(key)) return [`*.${key}`];
  throw new Error(`Unsupported fileType '${fileType}'`);
}

function fileTypeMatcher(fileType?: string): (file: string) => boolean {
  const matchers = (resolveFileTypeGlobs(fileType) ?? []).map(globToRegExp);
  return (file) => matchers.length === 0 || matchers.some((matcher) => matcher.test(path.basename(file)));
}

interface SearchLine {
  lineNumber: number;
  text: string;
  isMatch: boolean;
  matchStart?: number;
  matchEnd?: number;
}

interface MatchedLineInfo {
  lineIndex: number;
  matchStart?: number;
  matchEnd?: number;
}

interface FileMatches {
  file: string;
  lines: SearchLine[];
  count?: number;
  encoding?: TextFileEncoding;
}

/**
 * Keeps matched lines in line order up to `budget`, plus the context lines that
 * belong to kept matches (`contextLines` before/after each kept line).
 */
function selectKeptFileLines(
  sortedLines: SearchLine[],
  budget: number,
  contextLines: number,
): { lines: SearchLine[]; kept: number; truncated: boolean } {
  const lines: SearchLine[] = [];
  let kept = 0;
  let truncated = false;
  let lastKeptMatchLine = -1;
  for (const line of sortedLines) {
    if (line.isMatch) {
      if (kept === budget) {
        truncated = true;
        if (lastKeptMatchLine !== -1 && line.lineNumber <= lastKeptMatchLine + contextLines) {
          lines.push({ lineNumber: line.lineNumber, text: line.text, isMatch: false });
        }
        continue;
      }
      kept += 1;
      lastKeptMatchLine = line.lineNumber;
      lines.push(line);
    } else if (kept < budget || line.lineNumber <= lastKeptMatchLine + contextLines) {
      // Before the budget is spent, a context line belongs to a kept match;
      // afterwards only the after-context of the last kept match remains.
      lines.push(line);
    }
  }
  return { lines, kept, truncated };
}

function formatMatchedFileHeader(
  fm: Pick<FileMatches, "file" | "encoding">,
): string {
  return fm.encoding === "gb18030"
    ? `${fm.file} [encoding: gb18030 (read-only)]`
    : fm.file;
}

const ALWAYS_SAFE_RG_IDENTITY_ESCAPE_CHARS = new Set([
  "/",
  "!",
  '"',
  "'",
  ";",
  ",",
  "@",
  "%",
  "=",
  "`",
  "_",
]);

const OUTSIDE_CLASS_SAFE_RG_IDENTITY_ESCAPE_CHARS = new Set([
  ":",
  "~",
  "&",
]);

const ALL_SAFE_RG_IDENTITY_ESCAPE_CHARS = new Set([
  ...ALWAYS_SAFE_RG_IDENTITY_ESCAPE_CHARS,
  ...OUTSIDE_CLASS_SAFE_RG_IDENTITY_ESCAPE_CHARS,
  "#",
]);

// Standard Rust `regex` letter escapes (other ASCII letters are unrecognized in rg 13 & 14+).
const VALID_RG_LETTER_ESCAPES = new Set([
  "a",
  "b",
  "d",
  "f",
  "n",
  "r",
  "s",
  "t",
  "v",
  "w",
  "z",
  "A",
  "B",
  "D",
  "P",
  "S",
  "U",
  "W",
  "p",
  "u",
  "x",
]);

// Meta characters and word-boundary escapes (`\<`, `\>`) that carry regex semantics in Rust `regex`.
const RG_META_ESCAPE_CHARS = new Set([
  "\\",
  ".",
  "+",
  "*",
  "?",
  "(",
  ")",
  "|",
  "[",
  "]",
  "{",
  "}",
  "^",
  "$",
  "-",
  "<",
  ">",
]);

const RG_INLINE_FLAG_RE = /\(\?([imsUuRx]*)(?:-([imsUuRx]*))?([):])/y;

interface RgEscapeAnalysis {
  sanitized: string;
  hasPreservedSafeIdentityEscape: boolean;
  hasUnknownEscape: boolean;
}

/**
 * Context-aware sanitizer for unnecessary ASCII punctuation identity escapes (`\/`, `\:`, `\#`, etc.)
 * that older ripgrep (< 14.0) rejects with `error: unrecognized escape sequence`.
 *
 * Preserves semantic escapes:
 * - `\#` whenever extended `(?x)` mode is active (tracks `(?x)`, `(?-x)`, `(?x:...)`, and `(...)` scoping)
 * - `\:`, `\~`, `\&`, `\#` inside `[...]` character classes (including nested classes & leading `]` / `^]`)
 * - Unknown letter/backref escapes such as `\q` (never stripped and flagged as unknown)
 */
function analyzeRgIdentityEscapes(pattern: string): RgEscapeAnalysis {
  if (!pattern.includes("\\")) {
    return {
      sanitized: pattern,
      hasPreservedSafeIdentityEscape: false,
      hasUnknownEscape: false,
    };
  }
  let out = "";
  let xMode = false;
  const xModeStack: boolean[] = [];
  const classStack: Array<{ allowLeadingClose: boolean; allowNegation: boolean }> = [];
  let hasPreservedSafeIdentityEscape = false;
  let hasUnknownEscape = false;

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;

    // In Rust regex `(?x)` mode, `#` starts a comment up to `\n` both outside and inside `[...]`.
    if (xMode && ch === "#") {
      const nl = pattern.indexOf("\n", i);
      if (nl === -1) {
        out += pattern.slice(i);
        break;
      }
      out += pattern.slice(i, nl + 1);
      i = nl;
      continue;
    }

    if (ch === "\\" && i + 1 < pattern.length) {
      const next = pattern[i + 1]!;
      const inClass = classStack.length > 0;
      if (inClass) {
        const top = classStack[classStack.length - 1]!;
        top.allowLeadingClose = false;
        top.allowNegation = false;
      }

      const canStrip =
        ALWAYS_SAFE_RG_IDENTITY_ESCAPE_CHARS.has(next) ||
        (!inClass &&
          OUTSIDE_CLASS_SAFE_RG_IDENTITY_ESCAPE_CHARS.has(next) &&
          !(next === ":" && out.endsWith("(?"))) ||
        (!inClass && !xMode && next === "#");

      if (canStrip) {
        out += next;
        i += 1;
        continue;
      }

      if (ALL_SAFE_RG_IDENTITY_ESCAPE_CHARS.has(next)) {
        hasPreservedSafeIdentityEscape = true;
      } else if (
        !RG_META_ESCAPE_CHARS.has(next) &&
        !VALID_RG_LETTER_ESCAPES.has(next) &&
        !(xMode && /\s/.test(next))
      ) {
        hasUnknownEscape = true;
      }

      out += ch + next;
      i += 1;
      continue;
    }

    if (classStack.length > 0) {
      const top = classStack[classStack.length - 1]!;
      if (xMode && /\s/.test(ch)) {
        out += ch;
        continue;
      }
      if (ch === "^" && top.allowNegation) {
        top.allowNegation = false;
        out += ch;
        continue;
      }
      if (ch === "]" && top.allowLeadingClose) {
        top.allowLeadingClose = false;
        top.allowNegation = false;
        out += ch;
        continue;
      }
      if (ch === "[") {
        top.allowLeadingClose = false;
        top.allowNegation = false;
        classStack.push({ allowLeadingClose: true, allowNegation: true });
        out += ch;
        continue;
      }
      if (ch === "]") {
        classStack.pop();
        out += ch;
        continue;
      }
      top.allowLeadingClose = false;
      top.allowNegation = false;
      out += ch;
      continue;
    }

    if (ch === "[") {
      classStack.push({ allowLeadingClose: true, allowNegation: true });
      out += ch;
      continue;
    }

    if (ch === "(") {
      RG_INLINE_FLAG_RE.lastIndex = i;
      const flagMatch = RG_INLINE_FLAG_RE.exec(pattern);
      if (flagMatch) {
        const onFlags = flagMatch[1] ?? "";
        const offFlags = flagMatch[2] ?? "";
        const closer = flagMatch[3]!;
        if (closer === ":") {
          xModeStack.push(xMode);
          if (onFlags.includes("x")) xMode = true;
          if (offFlags.includes("x")) xMode = false;
          out += flagMatch[0];
          i += flagMatch[0].length - 1;
          continue;
        }
        if (onFlags.length > 0 || offFlags.length > 0) {
          if (onFlags.includes("x")) xMode = true;
          if (offFlags.includes("x")) xMode = false;
          out += flagMatch[0];
          i += flagMatch[0].length - 1;
          continue;
        }
      }
      xModeStack.push(xMode);
      out += ch;
      continue;
    }

    if (ch === ")") {
      if (xModeStack.length > 0) {
        xMode = xModeStack.pop()!;
      }
      out += ch;
      continue;
    }

    out += ch;
  }

  return {
    sanitized: out,
    hasPreservedSafeIdentityEscape,
    hasUnknownEscape,
  };
}

export function sanitizeRgIdentityEscapes(pattern: string): string {
  return analyzeRgIdentityEscapes(pattern).sanitized;
}

export function patternTargetsHiddenPath(raw?: string): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("!")) return false;
  const norm = trimmed.replace(/\\/g, "/");
  return /(?:^|[/{,(\s])\.(?!\.?(?:\/|$|,|\}|\)|\s))/.test(norm);
}

function shouldIncludeHidden(
  searchRoot: string,
  baseCwd: string,
  ...patterns: Array<string | undefined>
): boolean {
  const relSearchRoot = toPosixPath(path.relative(baseCwd, searchRoot));
  if (patternTargetsHiddenPath(relSearchRoot)) return true;
  return patterns.some((p) => patternTargetsHiddenPath(p));
}

export const DEFAULT_LOCKFILE_EXCLUDES = [
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "Cargo.lock",
  "uv.lock",
  "poetry.lock",
  "composer.lock",
  "Gemfile.lock",
  "Podfile.lock",
] as const;

const DEFAULT_LOCKFILE_LOWER_SET = new Set<string>(
  DEFAULT_LOCKFILE_EXCLUDES.map((name) => name.toLowerCase()),
);

export const DEFAULT_MINIFIED_EXCLUDES = [
  "*.min.js",
  "*.min.css",
  "*.min.mjs",
  "*.min.cjs",
] as const;

const DEFAULT_MINIFIED_LOWER_SUFFIXES = [
  ".min.js",
  ".min.css",
  ".min.mjs",
  ".min.cjs",
] as const;

export const DEFAULT_SOURCEMAP_EXCLUDES = ["*.map"] as const;

function globTargetsLockfiles(glob: string): boolean {
  return /(?:^|[^a-z0-9])lock(?:file|b|\b(?![/\\]))/i.test(glob);
}

function globTargetsMinified(glob: string): boolean {
  return /\.min(?:\.|[*?[{}]|,|$)|\.\{(?:[^}]*,)?min(?:\.|[*?[{]|(?=[,}]))/i.test(glob);
}

function globTargetsSourcemaps(glob: string): boolean {
  return /\.map(?:[^a-z0-9]|$)|\.\{(?:[^}]*,)?map(?:[*?[{]|(?=[,}]))/i.test(glob);
}

interface NoiseExcludeFlags {
  excludeLockfiles: boolean;
  excludeMinified: boolean;
  excludeSourcemaps: boolean;
}

function resolveNoiseExcludeFlags(
  positiveGlob: string | null,
  typeGlobs: string[] | null,
): NoiseExcludeFlags {
  const targeted = (predicate: (g: string) => boolean): boolean =>
    Boolean(
      (positiveGlob && predicate(positiveGlob)) ||
        (typeGlobs && typeGlobs.some(predicate)),
    );
  return {
    excludeLockfiles: !targeted(globTargetsLockfiles),
    excludeMinified: !targeted(globTargetsMinified),
    excludeSourcemaps: !targeted(globTargetsSourcemaps),
  };
}

function isNoiseExcludedBasename(
  basename: string,
  flags: NoiseExcludeFlags,
): boolean {
  if (!flags.excludeLockfiles && !flags.excludeMinified && !flags.excludeSourcemaps) {
    return false;
  }
  const lower = basename.toLowerCase();
  if (flags.excludeLockfiles && DEFAULT_LOCKFILE_LOWER_SET.has(lower)) {
    return true;
  }
  if (
    flags.excludeMinified &&
    DEFAULT_MINIFIED_LOWER_SUFFIXES.some((suffix) => lower.endsWith(suffix))
  ) {
    return true;
  }
  if (flags.excludeSourcemaps && lower.endsWith(".map")) {
    return true;
  }
  return false;
}

export type RgExit2Classification =
  | { kind: "empty" }
  | { kind: "recoverable"; hasPermissionDenied: boolean; hasNotFound: boolean }
  | { kind: "fatal" };

const RG_FATAL_STDERR_RE =
  /(?:regex parse error|error parsing glob|flag .+ requires|^rg:\s*(?:unrecognized|invalid\b|not a valid))/i;
const RG_ENOENT_STDERR_RE =
  /(?:\bos error (?:2|3)\b|\b(?:ENOENT|ERROR_PATH_NOT_FOUND)\b|no such file or directory|cannot find the (?:file|path))/i;
const RG_PERMISSION_STDERR_RE =
  /(?:\bos error (?:1|5|13)\b|\b(?:EACCES|EPERM|ERROR_ACCESS_DENIED)\b|permission denied|access is denied)/i;
const PERMISSION_DENIED_WARNING =
  "\n[warning: skipped unreadable file(s)/dir(s) due to permission denied]";

/**
 * Classifies ripgrep exit code 2 stderr output into empty (`--no-messages`),
 * recoverable file-level errors (ENOENT/EACCES/EPERM across locales and OS
 * error codes), or fatal errors (bad regex/glob/flags or unexpected errors).
 */
export function classifyRgExit2Stderr(stderrText: string): RgExit2Classification {
  const lines = String(stderrText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    return { kind: "empty" };
  }
  let hasPermissionDenied = false;
  let hasNotFound = false;
  for (const line of lines) {
    if (RG_FATAL_STDERR_RE.test(line)) {
      return { kind: "fatal" };
    }
    const isPerm = RG_PERMISSION_STDERR_RE.test(line);
    const isNotFound = RG_ENOENT_STDERR_RE.test(line);
    if (!isPerm && !isNotFound) {
      return { kind: "fatal" };
    }
    if (isPerm) hasPermissionDenied = true;
    if (isNotFound) hasNotFound = true;
  }
  return { kind: "recoverable", hasPermissionDenied, hasNotFound };
}

async function runTextOrRegexWithRg(
  query: SearchQuery,
  searchRoot: string,
  baseCwd: string,
  budget: QueryBudgetContext,
  patternOverride?: string,
): Promise<{ files: FileMatches[]; totalMatches: number; truncated: boolean; budgetExceeded?: boolean; permissionDenied?: boolean }> {
  const maxResults = clampInt(query.maxResults, 1, 200, 40);
  const contextLines = clampInt(query.contextLines, 0, MAX_CONTEXT_LINES, 0);
  const summary = query.outputMode === "count" || query.outputMode === "files_with_matches";
  const typeGlobs = resolveFileTypeGlobs(query.fileType);
  const matchesType = fileTypeMatcher(query.fileType);
  const fileStat = await fs.stat(searchRoot);
  const isFileTarget = fileStat.isFile();
  if (isFileTarget) {
    if (typeGlobs && !matchesType(searchRoot)) {
      return { files: [], totalMatches: 0, truncated: false };
    }
    if (fileStat.size > 2 * 1024 * 1024) {
      return { files: [], totalMatches: 0, truncated: false };
    }
    if (query.glob) {
      const negated = query.glob.startsWith("!");
      const rawGlob = negated ? query.glob.slice(1) : query.glob;
      const globRe = globToRegExp(rawGlob);
      const relPosix = relativeFile(baseCwd, searchRoot);
      const matched = globRe.test(relPosix) || globRe.test(path.basename(searchRoot));
      if (negated ? matched : !matched) {
        return { files: [], totalMatches: 0, truncated: false };
      }
    }
    const fh = await fs.open(searchRoot, "r");
    try {
      const head = Buffer.alloc(Math.min(fileStat.size, 8192));
      const { bytesRead } = await fh.read(head, 0, head.length, 0);
      if (isLikelyBinary(head.subarray(0, bytesRead))) {
        return { files: [], totalMatches: 0, truncated: false };
      }
    } finally {
      await fh.close();
    }
  }
  const perFileCap = isFileTarget ? maxResults : Math.min(maxResults, 50);

  const args = ["--no-config", "--no-messages", "--max-filesize", "2M", "--crlf"];
  if (shouldIncludeHidden(searchRoot, baseCwd, query.glob)) {
    args.push("--hidden");
  }
  if (query.multiline) args.push("--multiline", "--multiline-dotall");
  if (typeGlobs) {
    for (const glob of typeGlobs) args.push("--type-add", `agyfilter:${glob}`);
    args.push("--type", "agyfilter");
  }

  if (query.type === "text") {
    args.push("--fixed-strings");
  }
  if (query.caseSensitive === false) {
    args.push("--ignore-case");
  }
  if (query.glob) {
    args.push(`--glob=${query.glob}`);
  }
  // Always skip heavy vendor/build noise directories unless explicitly targeted
  // by searchRoot (including paths outside baseCwd) or a positive query.glob.
  // Emit default exclusions AFTER user query.glob so positive globs like `*.mjs`
  // cannot override them under ripgrep's last-match-wins precedence.
  const relNative = path.relative(baseCwd, searchRoot);
  const relRoot = toPosixPath(relNative);
  const isInsideBaseCwd =
    relRoot === "" || (relRoot !== ".." && !relRoot.startsWith("../") && !path.isAbsolute(relRoot));
  // Pass a cwd-relative search target when inside baseCwd so ripgrep matches
  // anchored globs (e.g. `dist/*.mjs`, `{dist,src}/*.mjs`, `!src/**`) even
  // when baseCwd traverses a symlink (e.g. macOS `/var` -> `/private/var`).
  const rgSearchTarget = isInsideBaseCwd
    ? !relNative
      ? "."
      : relNative === "-"
        ? `.${path.sep}-`
        : relNative
    : searchRoot;
  const rootSegments = isInsideBaseCwd
    ? (relRoot ? relRoot.split("/") : [])
    : toPosixPath(searchRoot).split("/").filter(Boolean);
  const positiveGlob =
    query.glob && !query.glob.startsWith("!") ? query.glob : null;
  for (const dir of DEFAULT_IGNORE_DIRS) {
    if (
      !rootSegments.includes(dir) &&
      !(positiveGlob && globTargetsDir(positiveGlob, dir))
    ) {
      args.push(`--glob=!**/${dir}/**`);
    }
  }
  if (!isFileTarget) {
    const noiseFlags = resolveNoiseExcludeFlags(positiveGlob, typeGlobs);
    if (noiseFlags.excludeLockfiles) {
      for (const lockfile of DEFAULT_LOCKFILE_EXCLUDES) {
        args.push(`--iglob=!${lockfile}`);
      }
    }
    if (noiseFlags.excludeMinified) {
      for (const minGlob of DEFAULT_MINIFIED_EXCLUDES) {
        args.push(`--iglob=!${minGlob}`);
      }
    }
    if (noiseFlags.excludeSourcemaps) {
      for (const mapGlob of DEFAULT_SOURCEMAP_EXCLUDES) {
        args.push(`--iglob=!${mapGlob}`);
      }
    }
  }

  const rgBin = resolveRipgrepBinary() ?? "rg";
  let rgTimedOut = false;
  let rgPermissionDenied = false;
  const rgPattern = patternOverride ?? query.pattern;
  const runRg = async (
    runArgs: string[],
    opts?: { allowPartialError?: boolean },
  ): Promise<ExecResult> => {
    const remainingMs = getRemainingMs(budget.callDeadline);
    if (remainingMs <= 0) {
      rgTimedOut = true;
      return {
        exitCode: null,
        signal: null,
        timedOut: true,
        durationMs: 0,
        stdout: "",
        stderr: "",
        truncated: false,
      };
    }
    const res = await execBinaryAsync(rgBin, runArgs, {
      cwd: baseCwd,
      timeoutMs: Math.max(250, Math.min(15_000, remainingMs)),
      maxOutputBytes: 2 * 1024 * 1024,
    });
    if (res.timedOut) {
      rgTimedOut = true;
    }
    if (res.error) {
      throw new Error(`rg spawn error: ${res.error}`);
    }
    // rg exit code 0 = matches found, 1 = no matches, 2 = error (e.g. bad regex, ENOENT, EACCES).
    // When scanning directories or explicit file lists, recoverable file-level errors
    // (empty stderr under --no-messages, or localized/OS-coded ENOENT/EACCES/EPERM) must
    // preserve valid partial stdout results instead of aborting the entire query.
    if (res.exitCode === 2) {
      const cls = classifyRgExit2Stderr(res.stderr);
      if (opts?.allowPartialError && cls.kind === "empty") {
        return res;
      }
      if (opts?.allowPartialError && cls.kind === "recoverable") {
        if (cls.hasPermissionDenied) rgPermissionDenied = true;
        return res;
      }
      throw new Error(res.stderr.trim() || `rg failed for pattern: ${query.pattern}`);
    }
    return res;
  };
  const cutShort = (res: ExecResult): boolean =>
    res.truncated || res.timedOut || res.exitCode === null;

  if (summary) {
    const res = await runRg(
      [
        ...args,
        ...(query.outputMode === "count"
          ? [query.multiline ? "--count-matches" : "--count", "--with-filename", "--null"]
          : ["--files-with-matches", "--null"]),
        "--",
        rgPattern,
        rgSearchTarget,
      ],
      { allowPartialError: !isFileTarget },
    );
    const files: FileMatches[] = [];
    const out = res.stdout;
    let pos = 0;
    while (pos < out.length) {
      const nul = out.indexOf("\0", pos);
      if (nul === -1) break;
      const rawFile = out.slice(pos, nul);
      let count = 0;
      if (query.outputMode === "count") {
        const nl = out.indexOf("\n", nul + 1);
        if (nl === -1) break;
        const rawCount = out.slice(nul + 1, nl).trim();
        count = Number(rawCount);
        pos = nl + 1;
      } else {
        pos = nul + 1;
      }
      if (!rawFile || !matchesType(rawFile)) continue;
      files.push({ file: relativeFile(baseCwd, rawFile), lines: [], count: Number.isFinite(count) ? count : 0 });
    }
    files.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
    return {
      files: files.slice(0, maxResults),
      totalMatches: 0,
      truncated: files.length > maxResults || cutShort(res),
      ...(rgTimedOut ? { budgetExceeded: true } : {}),
      ...(rgPermissionDenied ? { permissionDenied: true } : {}),
    };
  }

  // Request perFileCap + 1 so hitting the per-file cap still shows as `truncated`.
  const maxCountArgs = query.multiline ? [] : ["--max-count", String(perFileCap + 1)];
  let chosen: Array<{ rawFile: string; relFile: string; count: number }>;
  let truncated = false;

  if (isFileTarget) {
    // Single-file searches have no multi-file thread ordering nondeterminism;
    // skip the counting pass to avoid spawning rg twice.
    chosen = [
      {
        rawFile: searchRoot,
        relFile: relativeFile(baseCwd, searchRoot),
        count: Number.POSITIVE_INFINITY,
      },
    ];
  } else {
    // rg reports files in thread order, so the kept files are chosen from per-file
    // counts in path order, and only those files are searched for lines.
    const counts = await runRg(
      [
        ...args,
        ...maxCountArgs,
        "--count",
        "--with-filename",
        "--null",
        "--",
        rgPattern,
        rgSearchTarget,
      ],
      { allowPartialError: !isFileTarget },
    );
    const counted: Array<{ rawFile: string; relFile: string; count: number }> = [];
    // The text after the last newline is empty or a record cut by the output budget.
    for (const record of counts.stdout.split("\n").slice(0, -1)) {
      const sep = record.lastIndexOf("\0");
      const count = Number(record.slice(sep + 1));
      if (sep <= 0 || !Number.isInteger(count) || count <= 0) continue;
      const rawFile = record.slice(0, sep);
      if (!matchesType(rawFile)) continue;
      counted.push({ rawFile, relFile: relativeFile(baseCwd, rawFile), count });
    }
    counted.sort((a, b) => (a.relFile < b.relFile ? -1 : a.relFile > b.relFile ? 1 : 0));

    // A multiline count is a lower bound on the matched lines, so the chosen files
    // still cover maxResults.
    chosen = [];
    let coveredMatches = 0;
    for (const item of counted) {
      if (coveredMatches >= maxResults) break;
      chosen.push(item);
      coveredMatches += query.multiline ? item.count : Math.min(item.count, perFileCap);
    }
    truncated = cutShort(counts) || chosen.length < counted.length;
    if (chosen.length === 0) {
      return {
        files: [],
        totalMatches: 0,
        truncated,
        ...(rgTimedOut ? { budgetExceeded: true } : {}),
        ...(rgPermissionDenied ? { permissionDenied: true } : {}),
      };
    }
  }

  // Pass compact relative paths (when inside baseCwd) and chunk arguments so
  // large maxResults batches stay well below Windows' 32 KB CreateProcess limit.
  const toRgArgPath = (rawFile: string): string => {
    const rel = path.relative(baseCwd, path.resolve(baseCwd, rawFile));
    const chosenPath =
      rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
        ? rel
        : rawFile;
    // Never pass bare "-" as a path argument (rg interprets "-" as stdin)
    return chosenPath === "-" ? `.${path.sep}-` : chosenPath;
  };
  const rgChunks: string[][] = [];
  let currentChunk: string[] = [];
  let currentChunkChars = 0;
  const maxArgChars = 20_000;
  for (const item of chosen) {
    const argPath = toRgArgPath(item.rawFile);
    const est = argPath.length + 3;
    if (currentChunk.length > 0 && currentChunkChars + est > maxArgChars) {
      rgChunks.push(currentChunk);
      currentChunk = [];
      currentChunkChars = 0;
    }
    currentChunk.push(argPath);
    currentChunkChars += est;
  }
  if (currentChunk.length > 0) rgChunks.push(currentChunk);

  const byFile = new Map<string, Map<number, SearchLine>>();
  const fileEncodings = new Map<string, TextFileEncoding>();
  for (const chunk of rgChunks) {
    const res = await runRg(
      [
        ...args,
        ...maxCountArgs,
        "--json",
        ...(contextLines > 0 ? ["-C", String(contextLines)] : []),
        "--",
        rgPattern,
        ...chunk,
      ],
      { allowPartialError: !isFileTarget },
    );
    if (cutShort(res)) truncated = true;

    for (const rawLine of res.stdout.split("\n")) {
      if (!rawLine.trim()) continue;
      let ev: {
        type?: string;
        data?: {
          path?: { text?: string; bytes?: string };
          line_number?: number;
          lines?: { text?: string; bytes?: string };
          submatches?: Array<{ start?: number; end?: number }>;
        };
      };
      try {
        ev = JSON.parse(rawLine);
      } catch {
        continue;
      }
      if (ev.type !== "match" && ev.type !== "context") continue;
      const rawFile =
        ev.data?.path?.text ??
        (ev.data?.path?.bytes ? Buffer.from(ev.data.path.bytes, "base64").toString("utf8") : undefined);
      const lineNumber = ev.data?.line_number;
      const rawBuf = ev.data?.lines?.bytes ? Buffer.from(ev.data.lines.bytes, "base64") : null;
      let rawText: string;
      let lineEncoding: TextFileEncoding = "utf-8";
      if (ev.data?.lines?.text !== undefined) {
        rawText = ev.data.lines.text;
      } else if (rawBuf) {
        const decodedGb = tryDecodeGb18030Buffer(rawBuf);
        if (decodedGb !== null) {
          rawText = decodedGb;
          lineEncoding = "gb18030";
        } else {
          rawText = rawBuf.toString("utf8");
        }
      } else {
        rawText = "";
      }
      if (!rawFile || typeof lineNumber !== "number") continue;

      const relFile = relativeFile(baseCwd, rawFile);
      if (lineEncoding === "gb18030") {
        fileEncodings.set(relFile, "gb18030");
      }
      let lineMap = byFile.get(relFile);
      if (!lineMap) {
        lineMap = new Map<number, SearchLine>();
        byFile.set(relFile, lineMap);
      }
      const isMatch = ev.type === "match";
      const submatchRanges: Array<{ start: number; end: number }> = [];
      if (isMatch && Array.isArray(ev.data?.submatches) && ev.data.submatches.length > 0) {
        let utf8Buf = rawBuf;
        const isAsciiOnly = !utf8Buf && Buffer.byteLength(rawText, "utf8") === rawText.length;
        const byteToChar = (byteOffset: number): number => {
          if (byteOffset <= 0) return 0;
          if (lineEncoding === "gb18030" && rawBuf) {
            return decodeGb18030PrefixLength(rawBuf, byteOffset);
          }
          if (isAsciiOnly) return Math.min(byteOffset, rawText.length);
          if (!utf8Buf) utf8Buf = Buffer.from(rawText, "utf8");
          const clamped = Math.min(byteOffset, utf8Buf.length);
          return utf8Buf.subarray(0, clamped).toString("utf8").length;
        };
        for (const sm of ev.data.submatches) {
          if (typeof sm?.start !== "number") continue;
          const start = byteToChar(sm.start);
          const end = typeof sm.end === "number" ? Math.max(start, byteToChar(sm.end)) : start;
          submatchRanges.push({ start, end });
        }
      }

      const lineText = rawText.replace(/\r?\n$/, "");
      // A multiline match event spans several lines; each one counts as a match.
      const segments = isMatch && query.multiline ? lineText.split(/\r?\n/) : [lineText];
      let segStart = 0;
      for (const [offset, text] of segments.entries()) {
        const segEnd = segStart + text.length;
        const line = lineNumber + offset;
        if (!lineMap.get(line)?.isMatch) {
          let matchStart: number | undefined;
          let matchEnd: number | undefined;
          if (isMatch && submatchRanges.length > 0) {
            const hit = submatchRanges.find((r) =>
              r.start === r.end
                ? r.start >= segStart && r.start <= segEnd
                : r.start <= segEnd && r.end > segStart,
            );
            if (hit) {
              matchStart = Math.max(0, Math.min(hit.start - segStart, text.length));
              matchEnd = Math.max(matchStart, Math.min(hit.end - segStart, text.length));
            }
          }
          lineMap.set(line, {
            lineNumber: line,
            text,
            isMatch,
            ...(matchStart !== undefined ? { matchStart, matchEnd } : {}),
          });
        }
        segStart = segEnd;
        if (rawText[segStart] === "\r" && rawText[segStart + 1] === "\n") {
          segStart += 2;
        } else if (rawText[segStart] === "\n") {
          segStart += 1;
        }
      }
    }
  }

  // Keep matches in path and line order up to maxResults. Without multiline, a
  // file keeps at most its counted matches: rg searches an explicitly named
  // binary file past the NUL byte at which the counting pass stopped.
  const files: FileMatches[] = [];
  let totalMatches = 0;
  for (const { relFile, count } of chosen) {
    if (totalMatches >= maxResults) {
      truncated = true;
      break;
    }
    const fileCap = query.multiline ? maxResults : Math.min(count, perFileCap);
    const fileBudget = Math.min(fileCap, maxResults - totalMatches);
    const sorted = [...(byFile.get(relFile)?.values() ?? [])].sort(
      (a, b) => a.lineNumber - b.lineNumber,
    );
    const keptLines = selectKeptFileLines(sorted, fileBudget, contextLines);
    if (keptLines.truncated) truncated = true;
    if (keptLines.kept === 0) continue;
    const encoding = fileEncodings.get(relFile);
    files.push({
      file: relFile,
      lines: keptLines.lines,
      ...(encoding === "gb18030" ? { encoding } : {}),
    });
    totalMatches += keptLines.kept;
  }

  return {
    files,
    totalMatches,
    truncated,
    ...(rgTimedOut ? { budgetExceeded: true } : {}),
    ...(rgPermissionDenied ? { permissionDenied: true } : {}),
  };
}

function* multilineMatches(content: string, regex: RegExp): Generator<RegExpMatchArray> {
  let previousEnd = -1;
  for (const match of content.matchAll(regex)) {
    const start = match.index!;
    if (start === content.length && (content.length === 0 || content.endsWith("\n"))) break;
    if (match[0] === "") {
      // Match rg's CRLF boundaries and omit empty matches adjacent to the prior match.
      if (start === previousEnd || (content[start - 1] === "\r" && content[start] === "\n")) continue;
    }
    previousEnd = start + match[0].length;
    yield match;
  }
}

function multilineMatchLines(
  content: string,
  regex: RegExp,
  limit: number,
): MatchedLineInfo[] {
  const results: MatchedLineInfo[] = [];
  let line = 0;
  let lineStart = 0;
  let nextBreak = content.indexOf("\n");

  // Matches arrive in offset order. Track line boundaries as the matches advance.
  for (const match of multilineMatches(content, regex)) {
    const start = match.index!;
    const rawEnd = start + match[0].length;
    const end = start + Math.max(0, match[0].length - 1);
    while (nextBreak !== -1 && nextBreak < start) {
      line++;
      lineStart = nextBreak + 1;
      nextBreak = content.indexOf("\n", lineStart);
    }
    while (true) {
      if (results.at(-1)?.lineIndex !== line) {
        const rawLineEnd = nextBreak === -1 ? content.length : nextBreak;
        const lineEnd =
          rawLineEnd > lineStart && content[rawLineEnd - 1] === "\r"
            ? rawLineEnd - 1
            : rawLineEnd;
        const lineLen = lineEnd - lineStart;
        const matchStart = Math.max(0, Math.min(start - lineStart, lineLen));
        const matchEnd = Math.max(matchStart, Math.min(rawEnd - lineStart, lineLen));
        results.push({ lineIndex: line, matchStart, matchEnd });
      }
      if (results.length >= limit) return results;
      if (nextBreak === -1 || nextBreak >= end) break;
      line++;
      lineStart = nextBreak + 1;
      nextBreak = content.indexOf("\n", lineStart);
    }
  }
  return results;
}

async function runTextOrRegexWithNode(
  query: SearchQuery,
  searchRoot: string,
  baseCwd: string,
  budget: QueryBudgetContext,
): Promise<{ files: FileMatches[]; totalMatches: number; truncated: boolean; budgetExceeded?: boolean; permissionDenied?: boolean; permissionDeniedCount?: number }> {
  const maxResults = clampInt(query.maxResults, 1, 200, 40);
  const contextLines = clampInt(query.contextLines, 0, MAX_CONTEXT_LINES, 0);
  const flags = (query.caseSensitive === false ? "i" : "") + (query.multiline ? "gmsu" : "");

  let regex: RegExp;
  if (query.type === "regex") {
    try {
      regex = new RegExp(query.pattern, flags);
    } catch (err) {
      // Retry without strict Unicode 'u' mode so ripgrep-valid identity escapes
      // (e.g. `\:` or `\#`) remain compatible in multiline Node fallback.
      if (flags.includes("u")) {
        try {
          regex = new RegExp(query.pattern, flags.replace("u", ""));
        } catch {
          throw new Error(
            `Invalid regex '${query.pattern}': ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else {
        throw new Error(
          `Invalid regex '${query.pattern}': ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  } else {
    const escaped = query.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    regex = new RegExp(escaped, flags);
  }

  const summary = query.outputMode === "count" || query.outputMode === "files_with_matches";
  const typeGlobs = resolveFileTypeGlobs(query.fileType);
  const matchesType = fileTypeMatcher(query.fileType);
  let discoveryTruncated = false;
  const globNegated = Boolean(query.glob && query.glob.startsWith("!"));
  const rawGlob = query.glob ? (globNegated ? query.glob.slice(1) : query.glob) : null;
  const globRegex = rawGlob ? globToRegExp(rawGlob) : null;
  const positiveGlob = rawGlob && !globNegated ? rawGlob : null;
  const noiseFlags = resolveNoiseExcludeFlags(positiveGlob, typeGlobs);
  const globMatchesFile = (relPosix: string, isSingleFileTarget = false): boolean => {
    if (!matchesType(relPosix)) return false;
    if (!isSingleFileTarget) {
      const base = relPosix.split("/").pop() ?? relPosix;
      if (isNoiseExcludedBasename(base, noiseFlags)) return false;
    }
    if (!globRegex) return true;
    let matched = globRegex.test(relPosix);
    // Also match basename when pattern has no slash (like '*.ts' or '!*.ts')
    if (!matched && !rawGlob!.includes("/")) {
      const base = relPosix.split("/").pop() ?? relPosix;
      matched = globRegex.test(base);
    }
    return globNegated ? !matched : matched;
  };

  const stat = await fs.stat(searchRoot);
  const perFileCap = stat.isFile() ? maxResults : Math.min(maxResults, 50);
  let targetFiles: Array<{ abs: string; rel: string }>;
  let discoveryBudgetExceeded = false;
  let permissionDeniedCount = 0;
  if (stat.isFile()) {
    const relPosix =
      toPosixPath(path.relative(baseCwd, searchRoot)) || path.basename(searchRoot);
    targetFiles = globMatchesFile(relPosix, true)
      ? [{ abs: searchRoot, rel: relativeFile(baseCwd, searchRoot) }]
      : [];
  } else {
    const includeHidden = shouldIncludeHidden(searchRoot, baseCwd, query.glob);
    let ignoreDirs: Set<string> | undefined;
    if (rawGlob && !globNegated) {
      const targeted = [...DEFAULT_IGNORE_DIRS].filter((dir) =>
        globTargetsDir(rawGlob, dir),
      );
      if (targeted.length > 0) {
        ignoreDirs = new Set(DEFAULT_IGNORE_DIRS);
        for (const dir of targeted) ignoreDirs.delete(dir);
      }
    }
    const walkRemainingMs = getEffectiveWalkTimeoutMs(budget);
    if (walkRemainingMs <= 0) {
      return { files: [], totalMatches: 0, truncated: true, budgetExceeded: true };
    }
    const walked = await walkFiles(searchRoot, {
      maxFiles: 8000,
      includeHidden,
      ignoreDirs,
      fileFilter: (relPosix) => globMatchesFile(relPosix, false),
      timeoutMs: walkRemainingMs,
      maxDirs: budget.walkMaxDirs,
      dirCache: budget.dirCache,
      respectGitignore: true,
      ignoreCache: budget.ignoreCache,
      ignoreBoundaryRoot: baseCwd,
      unignoreGitignoreDir:
        rawGlob && !globNegated ? (dirName) => globTargetsDir(rawGlob, dirName) : undefined,
    });
    discoveryTruncated = walked.truncated;
    if (walked.timedOut || walked.dirsTruncated) {
      discoveryBudgetExceeded = true;
    }
    if (walked.permissionDeniedCount) {
      permissionDeniedCount += walked.permissionDeniedCount;
    }
    // Precompute relative paths once in O(N) instead of O(N log N) inside sort.
    const rootRel = toPosixPath(path.relative(baseCwd, searchRoot));
    const useFastPrefix = Boolean(
      rootRel === "" || (!rootRel.startsWith("..") && !path.isAbsolute(rootRel)),
    );
    targetFiles = walked.files.map((rel) => {
      const abs = path.join(searchRoot, rel);
      const displayRel = useFastPrefix
        ? rootRel
          ? `${rootRel}/${rel}`
          : rel
        : relativeFile(baseCwd, abs);
      return { abs, rel: displayRel };
    });
    targetFiles.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  }

  // Fast whole-buffer / whole-file prechecks skip UTF-8 decoding and line splitting
  // on non-matching files while staying 100% faithful to line-by-line matching.
  const canBufPrecheck =
    query.type === "text" &&
    query.caseSensitive !== false &&
    !query.multiline &&
    query.pattern.length > 0 &&
    !query.pattern.includes("\uFFFD");
  const patternBuf = canBufPrecheck ? Buffer.from(query.pattern, "utf8") : null;
  const patternIsAscii =
    patternBuf !== null && patternBuf.length === query.pattern.length;
  const canTextCaseInsensitivePrecheck =
    query.type === "text" &&
    query.caseSensitive === false &&
    !query.multiline &&
    query.pattern.length > 0;
  let wholeFileRegex: RegExp | null = null;
  const regexHasDollar = query.type === "regex" && query.pattern.includes("$");
  // Whole-file /m precheck can false-negative on lookarounds matching whitespace/newlines
  // across line boundaries (e.g. `foo(?!\s)` or `(?<!\s)foo`) or inline modifiers disabling
  // multiline mode (e.g. `(?-m:^foo)`), so skip precheck for them.
  const regexUnsafeForWholeFile =
    query.type === "regex" && /\(\?<?[=!]|\(\?[a-z]*-[a-z]*m/.test(query.pattern);
  if (query.type === "regex" && !query.multiline && !regexUnsafeForWholeFile) {
    try {
      wholeFileRegex = new RegExp(
        regex.source,
        `${query.caseSensitive === false ? "i" : ""}m`,
      );
    } catch {
      wholeFileRegex = null;
    }
  }

  const files: FileMatches[] = [];
  let totalMatches = 0;
  let truncated = false;

  const buildFileMatches = (
    relFile: string,
    allLines: string[],
    keptMatches: MatchedLineInfo[],
    encoding?: TextFileEncoding,
  ): FileMatches => {
    const lineMap = new Map<number, SearchLine>();
    for (const match of keptMatches) {
      const mIdx = match.lineIndex;
      const from = Math.max(0, mIdx - contextLines);
      const to = Math.min(allLines.length - 1, mIdx + contextLines);
      for (let j = from; j <= to; j++) {
        const ln = j + 1;
        const prev = lineMap.get(ln);
        if (j === mIdx) {
          if (!prev?.isMatch) {
            lineMap.set(ln, {
              lineNumber: ln,
              text: allLines[j]!,
              isMatch: true,
              ...(match.matchStart !== undefined
                ? { matchStart: match.matchStart, matchEnd: match.matchEnd }
                : {}),
            });
          }
        } else if (!prev) {
          lineMap.set(ln, {
            lineNumber: ln,
            text: allLines[j]!,
            isMatch: false,
          });
        }
      }
    }
    return {
      file: relFile,
      lines: [...lineMap.values()].sort((a, b) => a.lineNumber - b.lineNumber),
      ...(encoding === "gb18030" ? { encoding } : {}),
    };
  };

  const batchSize = 16;
  let anyFileTruncated = false;
  let scanTimedOut = false;
  for (let i = 0; i < targetFiles.length && !truncated; i += batchSize) {
    if (Date.now() >= budget.callDeadline) {
      scanTimedOut = true;
      truncated = true;
      break;
    }
    const batch = targetFiles.slice(i, i + batchSize);
    const results = await Promise.all(
      batch.map(async ({ abs: absFile, rel: relFile }): Promise<{ relFile: string; lines: string[]; matchedLines: MatchedLineInfo[]; count: number; fileTruncated: boolean; encoding: TextFileEncoding } | null> => {
        try {
          const st = await fs.stat(absFile);
          if (st.size > 2 * 1024 * 1024) return null;
          const buf = await fs.readFile(absFile);
          if (isLikelyBinary(buf)) return null;
          if (patternBuf && buf.indexOf(patternBuf) === -1) {
            if (patternIsAscii || isUtf8(buf)) return null;
          }

          const decoded = decodeTextBuffer(buf, {
            filePath: absFile,
            allowLegacyEncoding: true,
          });
          const content = decoded.content;
          if (canTextCaseInsensitivePrecheck && !regex.test(content)) return null;
          if (wholeFileRegex && (!regexHasDollar || buf.indexOf(0x0d) === -1)) {
            if (!wholeFileRegex.test(content)) return null;
          }

          let lines: string[] = [];
          let matchedLines: MatchedLineInfo[] = [];
          let count = 0;
          let fileTruncated = false;
          if (query.multiline && summary) {
            for (const _match of multilineMatches(content, regex)) {
              count++;
              if (query.outputMode === "files_with_matches") break;
            }
          } else if (query.multiline) {
            matchedLines = multilineMatchLines(content, regex, maxResults + 1);
            count = matchedLines.length;
            if (count > 0) {
              lines = content.split(/\r?\n/);
              if (lines.length > 0 && lines.at(-1) === "") lines.pop();
            }
          } else {
            lines = content.split(/\r?\n/);
            if (lines.length > 0 && lines.at(-1) === "") lines.pop();
            for (let idx = 0; idx < lines.length; idx++) {
              const line = lines[idx]!;
              const hit = summary ? (regex.test(line) ? { index: 0, length: 0 } : null) : (() => {
                const m = regex.exec(line);
                return m ? { index: m.index, length: m[0].length } : null;
              })();
              if (hit) {
                if (!summary && matchedLines.length >= perFileCap) {
                  fileTruncated = true;
                  break;
                }
                matchedLines.push({
                  lineIndex: idx,
                  matchStart: hit.index,
                  matchEnd: hit.index + hit.length,
                });
                if (query.outputMode === "files_with_matches") break;
              }
            }
            count = matchedLines.length;
          }
          if (!count) return null;
          return {
            relFile,
            lines: summary ? [] : lines,
            matchedLines,
            count,
            fileTruncated,
            encoding: decoded.encoding,
          };
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | undefined)?.code;
          if (code === "EACCES" || code === "EPERM") {
            permissionDeniedCount++;
          }
          return null;
        }
      }),
    );

    for (const item of results) {
      if (!item) continue;
      if (summary) {
        if (files.length === maxResults) {
          truncated = true;
          break;
        }
        files.push({
          file: item.relFile,
          lines: [],
          count: item.count,
          ...(item.encoding === "gb18030" ? { encoding: item.encoding } : {}),
        });
        continue;
      }
      if (item.fileTruncated) {
        anyFileTruncated = true;
      }
      if (totalMatches + item.matchedLines.length > maxResults) {
        const remaining = maxResults - totalMatches;
        if (remaining > 0) {
          const kept = item.matchedLines.slice(0, remaining);
          files.push(buildFileMatches(item.relFile, item.lines, kept, item.encoding));
          totalMatches += kept.length;
        }
        truncated = true;
        break;
      }
      files.push(buildFileMatches(item.relFile, item.lines, item.matchedLines, item.encoding));
      totalMatches += item.matchedLines.length;
    }
  }

  return {
    files,
    totalMatches,
    truncated: truncated || anyFileTruncated || discoveryTruncated,
    ...(discoveryBudgetExceeded || scanTimedOut ? { budgetExceeded: true } : {}),
    ...(permissionDeniedCount > 0 ? { permissionDenied: true, permissionDeniedCount } : {}),
  };
}

interface GlobFallbackPlan {
  match: (relPosix: string, base: string) => boolean;
  matchedNote: string;
  emptyMessage: string;
}

/** Mirrors `globToRegExp`'s normalization so every glob decision sees one spelling. */
function normalizeGlobPattern(pattern: string): string {
  return pattern
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\*{3,}/g, "**")
    .replace(/(?:\*\*\/)+/g, "**/");
}

function buildGlobFallbackPlan(pattern: string): GlobFallbackPlan | null {
  // Case 1: Regex alternation (`a|b|c`) accidentally passed to a glob query
  if (!pattern.includes("{") && pattern.includes("|")) {
    const terms = pattern
      .split("|")
      .map((part) => part.trim())
      .filter(Boolean);
    if (terms.length >= 2) {
      const termMatchers = terms.map((term) => {
        const hasGlobMeta = /[*?[\]{}]/.test(term);
        if (hasGlobMeta) {
          try {
            const re = globToRegExp(term);
            const matchBase = !term.includes("/");
            return (relPosix: string, base: string) =>
              re.test(relPosix) || (matchBase && re.test(base));
          } catch {
            // Fall through to case-insensitive substring matching
          }
        }
        const needle = term.toLowerCase();
        return (relPosix: string) => relPosix.toLowerCase().includes(needle);
      });
      const allBare = terms.every((t) => !/[*?[\]{}/]/.test(t));
      const label = allBare ? `**/*{${terms.join(",")}}*` : `{${terms.join(",")}}`;
      return {
        match: (relPosix, base) => termMatchers.some((fn) => fn(relPosix, base)),
        matchedNote: `[note: exact glob matched 0 files; auto-expanded regex '|' to "${label}" (glob uses * and {a,b}, not |)]`,
        emptyMessage: "(no files matched; hint: glob uses * and {a,b}, not regex |)",
      };
    }
  }

  // Case 2: Bare keyword without glob wildcards, slashes, or extension dot (e.g. "proxy")
  if (/^[A-Za-z0-9_-]+$/.test(pattern)) {
    const needle = pattern.toLowerCase();
    return {
      match: (relPosix) => relPosix.toLowerCase().includes(needle),
      matchedNote: `[note: exact glob "${pattern}" matched 0 files; showing case-insensitive path matches for "*${pattern}*"]`,
      emptyMessage: "(no files matched)",
    };
  }

  return null;
}

async function formatGlobWalkResult(
  walked: { files: string[]; truncated: boolean; timedOut?: boolean; dirsTruncated?: boolean },
  searchRoot: string,
  baseCwd: string,
  maxResults: number,
  sortBy: SearchQuery["sortBy"],
  notePrefix?: string,
): Promise<string> {
  const relPrefix = toPosixPath(path.relative(baseCwd, searchRoot));
  const sortedFiles = [...walked.files].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (sortBy === "mtime") {
    const mtimes = new Map<string, number>();
    for (let i = 0; i < sortedFiles.length; i += 32) {
      await Promise.all(sortedFiles.slice(i, i + 32).map(async (file) => {
        const stat = await fs.lstat(path.join(searchRoot, file)).catch(() => undefined);
        mtimes.set(file, stat?.mtimeMs ?? -Infinity);
      }));
    }
    sortedFiles.sort((a, b) => mtimes.get(b)! - mtimes.get(a)! || (a < b ? -1 : a > b ? 1 : 0));
  }
  const items = sortedFiles.slice(0, maxResults).map((f) => {
    if (!relPrefix || relPrefix === ".") return f;
    return `${relPrefix}/${f}`;
  });
  const truncated = walked.truncated || sortedFiles.length > maxResults;
  const header = notePrefix ? `${notePrefix}\n` : "";

  if (!truncated) {
    return `${header}${items.join("\n")}`;
  }

  // Summarize omitted matches by top-level directory so callers can scope follow-ups
  const omitted = sortedFiles.slice(maxResults);
  const dirCounts = new Map<string, number>();
  for (const f of omitted) {
    const slash = f.indexOf("/");
    const bucket = slash === -1 ? "(root)" : `${f.slice(0, slash)}/`;
    dirCounts.set(bucket, (dirCounts.get(bucket) ?? 0) + 1);
  }
  const topDirs = [...dirCounts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, 6)
    .map(([dir, cnt]) => `${dir} (${cnt})`);
  const totalLabel = walked.truncated
    ? `${walked.files.length}+`
    : String(walked.files.length);
  const dirSummary =
    topDirs.length > 0 ? `; omitted dirs: ${topDirs.join(", ")}` : "";
  const budgetNote =
    walked.timedOut || walked.dirsTruncated
      ? "; scan budget reached — narrow 'path' or 'glob'"
      : "";
  const suffix = `\n... [truncated at ${maxResults} of ${totalLabel} files${dirSummary}${budgetNote}]`;
  return `${header}${items.join("\n")}${suffix}`;
}

async function runGlobQuery(
  query: SearchQuery,
  searchRoot: string,
  baseCwd: string,
  isFileTarget: boolean,
  budget: QueryBudgetContext,
): Promise<string> {
  const maxResults = clampInt(query.maxResults, 1, 300, 80);
  const pattern = query.pattern.trim() || "**/*";
  const matcher = globToRegExp(pattern);
  const matchesType = fileTypeMatcher(query.fileType);
  // Basename matching follows the normalized spelling (`./readme*` is a basename glob),
  // so the auto walk and the fff fast path scope slash-less patterns identically.
  const matchBasename = !normalizeGlobPattern(pattern).includes("/");
  const includeHidden = shouldIncludeHidden(searchRoot, baseCwd, pattern);

  if (isFileTarget) {
    if (!matchesType(searchRoot)) return "(no files matched)";
    const rel = toPosixPath(path.relative(baseCwd, searchRoot)) || path.basename(searchRoot);
    const base = path.basename(searchRoot);
    const matched = matcher.test(rel) || (matchBasename && matcher.test(base));
    if (matched) return rel;
    const fallback = buildGlobFallbackPlan(pattern);
    if (fallback) {
      return fallback.match(rel, base)
        ? `${fallback.matchedNote}\n${rel}`
        : fallback.emptyMessage;
    }
    return "(no files matched)";
  }

  const walkRemainingMs = getEffectiveWalkTimeoutMs(budget);
  if (walkRemainingMs <= 0) {
    return "(no files matched before scan budget reached — narrow 'path' or 'glob')";
  }

  const scanLimit = Math.max(maxResults + 1, 2000);
  const unignoreGitignoreDir = !pattern.startsWith("!")
    ? (dirName: string) => globTargetsDir(pattern, dirName)
    : undefined;
  const walked = await walkFiles(searchRoot, {
    maxFiles: scanLimit,
    includeHidden,
    timeoutMs: walkRemainingMs,
    maxDirs: budget.walkMaxDirs,
    dirCache: budget.dirCache,
    respectGitignore: true,
    ignoreCache: budget.ignoreCache,
    ignoreBoundaryRoot: baseCwd,
    unignoreGitignoreDir,
    fileFilter: (relPosix) => {
      if (!matchesType(relPosix)) return false;
      if (matcher.test(relPosix)) return true;
      if (matchBasename) {
        const base = relPosix.split("/").pop() ?? relPosix;
        return matcher.test(base);
      }
      return false;
    },
  });

  if (walked.files.length > 0) {
    return formatGlobWalkResult(walked, searchRoot, baseCwd, maxResults, query.sortBy);
  }

  if (walked.timedOut || walked.dirsTruncated) {
    return "(no files matched before scan budget reached — narrow 'path' or 'glob')";
  }

  const fallback = buildGlobFallbackPlan(pattern);
  if (fallback) {
    const fallbackRemainingMs = getEffectiveWalkTimeoutMs(budget);
    if (fallbackRemainingMs <= 0) {
      return "(no files matched before scan budget reached — narrow 'path' or 'glob')";
    }
    const fallbackWalked = await walkFiles(searchRoot, {
      maxFiles: scanLimit,
      includeHidden,
      timeoutMs: fallbackRemainingMs,
      maxDirs: budget.walkMaxDirs,
      dirCache: budget.dirCache,
      respectGitignore: true,
      ignoreCache: budget.ignoreCache,
      ignoreBoundaryRoot: baseCwd,
      unignoreGitignoreDir,
      fileFilter: (relPosix) => {
        if (!matchesType(relPosix)) return false;
        const base = relPosix.split("/").pop() ?? relPosix;
        return fallback.match(relPosix, base);
      },
    });
    if (fallbackWalked.files.length > 0) {
      return formatGlobWalkResult(
        fallbackWalked,
        searchRoot,
        baseCwd,
        maxResults,
        query.sortBy,
        fallback.matchedNote,
      );
    }
    if (fallbackWalked.timedOut || fallbackWalked.dirsTruncated) {
      return "(no files matched before scan budget reached — narrow 'path' or 'glob')";
    }
    return fallback.emptyMessage;
  }

  return "(no files matched)";
}

function relativeFile(baseCwd: string, file: string): string {
  return toPosixPath(path.relative(baseCwd, path.resolve(baseCwd, file))) || path.basename(file);
}

async function runFuzzyQuery(
  query: SearchQuery,
  searchRoot: string,
  baseCwd: string,
  isFileTarget: boolean,
  budget: QueryBudgetContext,
): Promise<string> {
  const pattern = query.pattern.trim();
  if (!pattern) throw new Error("Fuzzy pattern must not be blank");
  const matchesType = fileTypeMatcher(query.fileType);
  const globNegated = Boolean(query.glob && query.glob.startsWith("!"));
  const rawGlob = query.glob ? (globNegated ? query.glob.slice(1) : query.glob) : null;
  const globRe = rawGlob ? globToRegExp(rawGlob) : null;
  const matchesCandidate = (relPosix: string): boolean => {
    if (!matchesType(relPosix)) return false;
    if (!globRe) return true;
    const hit =
      globRe.test(relPosix) ||
      (!rawGlob!.includes("/") && globRe.test(relPosix.split("/").pop() ?? relPosix));
    return globNegated ? !hit : hit;
  };
  const includeHidden = shouldIncludeHidden(searchRoot, baseCwd, pattern, query.glob);
  const maxResults = clampInt(query.maxResults, 1, 200, 30);
  const walkRemainingMs = getEffectiveWalkTimeoutMs(budget);
  if (!isFileTarget && walkRemainingMs <= 0) {
    return "(no files matched before scan budget reached — narrow 'path')";
  }
  const indexGen = getWorkspaceFileIndexGeneration();
  const unignoreGitignoreDir =
    rawGlob && !globNegated
      ? (dirName: string) => globTargetsDir(rawGlob, dirName)
      : undefined;
  const walked = isFileTarget
    ? { files: [searchRoot], truncated: false, timedOut: false, dirsTruncated: false }
    : await walkFiles(searchRoot, {
        maxFiles: 8000,
        includeHidden,
        fileFilter: matchesCandidate,
        timeoutMs: walkRemainingMs,
        maxDirs: budget.walkMaxDirs,
        dirCache: budget.dirCache,
        respectGitignore: true,
        ignoreCache: budget.ignoreCache,
        ignoreBoundaryRoot: baseCwd,
        unignoreGitignoreDir,
      });
  if (
    !isFileTarget &&
    !query.fileType &&
    !query.glob &&
    !walked.truncated &&
    !walked.timedOut &&
    !walked.dirsTruncated
  ) {
    const realRootDir = await fs.realpath(searchRoot).catch(() => searchRoot);
    storeWorkspaceFileIndex(
      {
        rootDir: searchRoot,
        realRootDir,
        includeHidden,
        respectGitignore: true,
        files: walked.files,
        truncated: false,
        timedOut: false,
        dirsTruncated: false,
        createdAtMs: Date.now(),
      },
      indexGen,
    );
  }
  const candidates = walked.files
    .map((file) => relativeFile(baseCwd, path.resolve(searchRoot, file)))
    .filter((rel) => !isFileTarget || matchesCandidate(rel));
  const { matches, totalMatched } = rankFuzzyPaths(pattern, candidates, maxResults);
  const budgetHit = Boolean(walked.timedOut || walked.dirsTruncated);
  if (matches.length === 0) {
    if (budgetHit) {
      return "(no files matched before scan budget reached — narrow 'path')";
    }
    return walked.truncated
      ? "(no files matched in first 8000 scanned files; narrow 'path' or 'fileType')"
      : "(no files matched)";
  }
  const body = matches.map((match) => match.path).join("\n");
  const budgetNote = budgetHit ? "; scan budget reached — narrow 'path'" : "";
  const footer =
    walked.truncated || totalMatched > maxResults
      ? `\n... [truncated; showing ${matches.length} files${budgetNote}]`
      : "";
  return body + footer;
}

const SHORTLOG_VALUE_FLAGS = new Set([
  "--group",
  "--format",
  "--since",
  "--after",
  "--until",
  "--before",
  "--author",
  "--committer",
  "--grep",
  "--max-count",
  "--skip",
]);

const SHORTLOG_REV_SELECTOR_FLAGS = new Set([
  "--all",
  "--branches",
  "--tags",
  "--remotes",
  "--glob",
  "--stdin",
]);

function hardenGitExecArgs(validatedArgs: string[]): string[] {
  // validatedArgs is ["--no-pager", subcmd, ...rest]
  const subcmd = validatedArgs[1];
  const rest = validatedArgs.slice(2);
  let subArgs = rest;

  if (subcmd === "diff" || subcmd === "log" || subcmd === "show" || subcmd === "rev-list") {
    subArgs = ["--no-ext-diff", "--no-textconv", ...rest];
  } else if (subcmd === "blame" || subcmd === "grep") {
    subArgs = ["--no-textconv", ...rest];
  } else if (subcmd === "remote") {
    const remoteSubIdx = rest.findIndex((a) => !a.startsWith("-"));
    if (remoteSubIdx !== -1 && rest[remoteSubIdx] === "show" && !rest.includes("-n")) {
      subArgs = [...rest.slice(0, remoteSubIdx + 1), "-n", ...rest.slice(remoteSubIdx + 1)];
    }
  } else if (subcmd === "shortlog") {
    // With stdin ignored (/dev/null), `git shortlog` without a revision reads empty stdin
    // unless HEAD (or an explicit rev/selector) is provided.
    let hasRev = false;
    let expectVal = false;
    let dashDashIdx = -1;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (expectVal) {
        expectVal = false;
        continue;
      }
      if (a === "--") {
        dashDashIdx = i;
        break;
      }
      if (a.startsWith("-")) {
        const flagName = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
        if (SHORTLOG_REV_SELECTOR_FLAGS.has(flagName)) {
          hasRev = true;
        } else if (!a.includes("=") && SHORTLOG_VALUE_FLAGS.has(flagName)) {
          expectVal = true;
        }
        continue;
      }
      hasRev = true;
    }
    if (!hasRev) {
      subArgs =
        dashDashIdx === -1
          ? [...rest, "HEAD"]
          : [...rest.slice(0, dashDashIdx), "HEAD", ...rest.slice(dashDashIdx)];
    }
    subArgs = ["--no-ext-diff", "--no-textconv", ...subArgs];
  }

  return [
    "--no-optional-locks",
    "-c",
    "core.alternateRefsCommand=",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.quotePath=false",
    "-c",
    "diff.external=",
    "-c",
    "gpg.program=false",
    "-c",
    "gpg.openpgp.program=false",
    "-c",
    "gpg.ssh.program=false",
    "-c",
    "gpg.x509.program=false",
    "-c",
    "grep.fallbackToNoIndex=false",
    "--no-pager",
    ...(subcmd ? [subcmd, ...subArgs] : subArgs),
  ];
}

async function runGitQuery(
  query: SearchQuery,
  searchRoot: string,
  budget: QueryBudgetContext,
): Promise<string> {
  const gitArgs = validateReadonlyGitArgs(query.pattern);
  const execArgs = hardenGitExecArgs(gitArgs);
  const remainingMs = getRemainingMs(budget.callDeadline);
  if (remainingMs <= 0) {
    throw new Error("git query timed out");
  }
  const res = await execBinaryAsync("git", execArgs, {
    cwd: searchRoot,
    timeoutMs: Math.max(250, Math.min(10_000, remainingMs)),
    maxOutputBytes: 512 * 1024,
    env: withNonInteractiveGitEnv(),
  });

  if (res.error) {
    throw new Error(`git execution error: ${res.error}`);
  }
  if (res.timedOut) {
    throw new Error("git query timed out");
  }
  if (res.exitCode !== 0) {
    if (
      gitArgs[1] === "grep" &&
      res.exitCode === 1 &&
      !res.stderr.trim() &&
      !res.stdout.trim()
    ) {
      return "(no matches)";
    }
    const msg = (res.stderr || res.stdout).trim();
    throw new Error(msg || `git exited with code ${res.exitCode}`);
  }

  const out = res.stdout.trimEnd();
  return out || "(empty output)";
}

const MAX_SEARCH_LINE_CHARS = 240;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function formatLineSnippet(line: SearchLine, maxChars = MAX_SEARCH_LINE_CHARS): string {
  const text = line.text;
  if (text.length <= maxChars) return text;
  if (!line.isMatch || line.matchStart === undefined) {
    return `${sliceSafeChars(text, maxChars)}...`;
  }

  const len = text.length;
  const mStart = clampInt(line.matchStart, 0, len);
  const mEnd =
    line.matchEnd !== undefined ? clampInt(line.matchEnd, mStart, len) : mStart;

  // Keep existing prefix truncation whenever the matched span fits inside [0, maxChars]
  const prefix = sliceSafeChars(text, maxChars);
  if (mStart < prefix.length && mEnd <= prefix.length) {
    return `${prefix}...`;
  }

  // Center a ~maxChars window around [mStart, mEnd] while keeping the match start visible
  const matchLen = mEnd - mStart;
  const lead =
    matchLen >= maxChars
      ? Math.min(Math.floor(maxChars * 0.1), mStart)
      : Math.min(
          Math.min(80, Math.floor(maxChars * 0.35)),
          Math.floor((maxChars - matchLen) / 2),
        );

  let winStart = Math.max(0, mStart - lead);
  let winEnd = Math.min(len, winStart + maxChars);
  if (winEnd === len) {
    winStart = Math.max(0, winEnd - maxChars);
  }

  // Keep both boundaries UTF-16 surrogate-pair safe
  if (winStart > 0 && winStart < len && isLowSurrogate(text.charCodeAt(winStart))) {
    if (winStart === mStart && isHighSurrogate(text.charCodeAt(winStart - 1))) {
      winStart -= 1;
    } else {
      winStart += 1;
    }
  }
  if (winEnd < len && winEnd > winStart && isHighSurrogate(text.charCodeAt(winEnd - 1))) {
    winEnd -= 1;
  }
  if (winEnd < winStart) winEnd = winStart;

  const leadEllipsis = winStart > 0 ? "..." : "";
  const trailEllipsis = winEnd < len ? "..." : "";
  return `${leadEllipsis}${text.slice(winStart, winEnd)}${trailEllipsis}`;
}

function formatFileMatches(
  files: FileMatches[],
  totalMatches: number,
  truncated: boolean,
): string {
  if (files.length === 0) {
    return "(no matches)";
  }
  const blocks: string[] = [];
  for (const fm of files) {
    const lines = fm.lines.map((l) => {
      const sep = l.isMatch ? ":" : "-";
      return `  ${l.lineNumber}${sep} ${formatLineSnippet(l)}`;
    });
    blocks.push(`${formatMatchedFileHeader(fm)}\n${lines.join("\n")}`);
  }
  const footer = truncated ? `\n... [truncated at ${totalMatches} matches]` : "";
  return `${blocks.join("\n")}${footer}`;
}

interface TextCost {
  chars: number;
  bytes: number;
}

function measureCost(text: string): TextCost {
  return { chars: text.length, bytes: Buffer.byteLength(text, "utf8") };
}

interface BudgetedLineEntry {
  lineNumber: number;
  isMatch: boolean;
  formatted: string;
  cost: TextCost;
}

interface BudgetedFileState {
  file: string;
  headerCost: TextCost;
  matchEntries: BudgetedLineEntry[];
  contextEntries: BudgetedLineEntry[];
  firstMatchLine: SearchLine;
  shownMatches: number;
  selectedContexts: BudgetedLineEntry[];
  selectedLineNums: Set<number>;
}

function fileOmissionMarker(omitted: number): string {
  if (omitted <= 0) return "";
  return `\n  ... (+${omitted} more ${omitted === 1 ? "match" : "matches"})`;
}

function buildTruncatedNotice(
  shownMatches: number,
  totalMatches: number,
  shownFiles: number,
  totalFiles: number,
  maxResultsTruncated: boolean,
  omittedContextOnly: boolean,
): string {
  const totalLabel = maxResultsTruncated ? `${totalMatches}+` : `${totalMatches}`;
  const filesLabel =
    shownFiles < totalFiles
      ? `across ${shownFiles} of ${totalFiles} files`
      : totalFiles === 1
        ? "in 1 file"
        : `across ${totalFiles} files`;
  if (omittedContextOnly) {
    return `\n... [truncated: showed all ${shownMatches} ${shownMatches === 1 ? "match" : "matches"} ${filesLabel}; omitted context lines${maxResultsTruncated ? `; capped at ${totalMatches} ${totalMatches === 1 ? "match" : "matches"}` : ""}]`;
  }
  return `\n... [truncated: showed ${shownMatches} of ${totalLabel} matches ${filesLabel}]`;
}

function fitShrunkMatchLine(
  line: SearchLine,
  maxChars: number,
  maxBytes: number,
): string | null {
  const prefix = `  ${line.lineNumber}: `;
  const prefixBytes = Buffer.byteLength(prefix, "utf8");
  const availChars = maxChars - prefix.length;
  const availBytes = maxBytes - prefixBytes;
  if (availChars < 24 || availBytes < 24) return null;

  let winBudget = Math.min(
    MAX_SEARCH_LINE_CHARS,
    Math.max(16, Math.min(availChars, availBytes) - 6),
  );
  for (let attempt = 0; attempt < 6; attempt++) {
    const snippet = formatLineSnippet(line, winBudget);
    const full = `${prefix}${snippet}`;
    const fullBytes = Buffer.byteLength(full, "utf8");
    if (full.length <= maxChars && fullBytes <= maxBytes) {
      return full;
    }
    const ratio = Math.min(
      availChars / Math.max(1, snippet.length),
      availBytes / Math.max(1, fullBytes - prefixBytes),
    );
    const nextWin = Math.floor(Math.min(winBudget, snippet.length) * ratio) - 4;
    if (nextWin < 16 || nextWin >= winBudget) break;
    winBudget = nextWin;
  }
  return null;
}

function formatBudgetedContentSection(params: {
  header: string;
  files: FileMatches[];
  totalMatches: number;
  maxResultsTruncated: boolean;
  contextLines: number;
  charBudget: number;
  byteBudget: number;
}): string | null {
  const {
    header,
    files,
    totalMatches,
    maxResultsTruncated,
    contextLines,
    charBudget,
    byteBudget,
  } = params;

  const headerCost = measureCost(header);
  if (charBudget <= headerCost.chars + 40 || byteBudget <= headerCost.bytes + 40) {
    return null;
  }

  const states: BudgetedFileState[] = [];
  let totalContextCount = 0;
  for (const fm of files) {
    const matchEntries: BudgetedLineEntry[] = [];
    const contextEntries: BudgetedLineEntry[] = [];
    let firstMatchLine: SearchLine | undefined;
    for (const l of fm.lines) {
      const sep = l.isMatch ? ":" : "-";
      const formatted = `  ${l.lineNumber}${sep} ${formatLineSnippet(l)}`;
      const entry: BudgetedLineEntry = {
        lineNumber: l.lineNumber,
        isMatch: l.isMatch,
        formatted,
        cost: {
          chars: 1 + formatted.length,
          bytes: 1 + Buffer.byteLength(formatted, "utf8"),
        },
      };
      if (l.isMatch) {
        if (!firstMatchLine) firstMatchLine = l;
        matchEntries.push(entry);
      } else {
        contextEntries.push(entry);
        totalContextCount += 1;
      }
    }
    if (matchEntries.length === 0 || !firstMatchLine) continue;
    const displayFile = formatMatchedFileHeader(fm);
    states.push({
      file: displayFile,
      headerCost: {
        chars: 1 + displayFile.length,
        bytes: 1 + Buffer.byteLength(displayFile, "utf8"),
      },
      matchEntries,
      contextEntries,
      firstMatchLine,
      shownMatches: 0,
      selectedContexts: [],
      selectedLineNums: new Set<number>(),
    });
  }

  if (states.length === 0) return null;

  const totalFiles = states.length;
  const effectiveTotalMatches = states.reduce((acc, s) => acc + s.matchEntries.length, 0);
  const actualTotalMatches = Math.max(totalMatches, effectiveTotalMatches);

  let usedChars = headerCost.chars;
  let usedBytes = headerCost.bytes;
  let shownMatches = 0;
  let shownContexts = 0;
  let shownFiles = 0;

  // Phase 1: File coverage first — ensure as many matched files as fit get header + first real match line
  let allFilesFirstChars = headerCost.chars;
  let allFilesFirstBytes = headerCost.bytes;
  for (const st of states) {
    const first = st.matchEntries[0]!;
    const markerCost = measureCost(fileOmissionMarker(st.matchEntries.length - 1));
    allFilesFirstChars += st.headerCost.chars + first.cost.chars + markerCost.chars;
    allFilesFirstBytes += st.headerCost.bytes + first.cost.bytes + markerCost.bytes;
  }
  const allShownInitialNotice = measureCost(
    buildTruncatedNotice(
      totalFiles,
      actualTotalMatches,
      totalFiles,
      totalFiles,
      maxResultsTruncated,
      totalFiles === actualTotalMatches,
    ),
  );

  if (
    allFilesFirstChars + allShownInitialNotice.chars <= charBudget &&
    allFilesFirstBytes + allShownInitialNotice.bytes <= byteBudget
  ) {
    for (const st of states) {
      const first = st.matchEntries[0]!;
      const markerCost = measureCost(fileOmissionMarker(st.matchEntries.length - 1));
      st.shownMatches = 1;
      st.selectedLineNums.add(first.lineNumber);
      usedChars += st.headerCost.chars + first.cost.chars + markerCost.chars;
      usedBytes += st.headerCost.bytes + first.cost.bytes + markerCost.bytes;
      shownMatches += 1;
      shownFiles += 1;
    }
  } else {
    const stdTruncNotice = measureCost(
      buildTruncatedNotice(
        actualTotalMatches,
        actualTotalMatches,
        totalFiles,
        totalFiles,
        maxResultsTruncated,
        false,
      ),
    );
    const ctxTruncNotice =
      totalContextCount > 0
        ? measureCost(
            buildTruncatedNotice(
              actualTotalMatches,
              actualTotalMatches,
              totalFiles,
              totalFiles,
              maxResultsTruncated,
              true,
            ),
          )
        : stdTruncNotice;
    const worstTruncNotice = {
      chars: Math.max(stdTruncNotice.chars, ctxTruncNotice.chars),
      bytes: Math.max(stdTruncNotice.bytes, ctxTruncNotice.bytes),
    };
    const minOmittedNotice =
      totalFiles > 1
        ? measureCost(
            `\n... [+${totalFiles} more files; use outputMode: "files_with_matches"]`,
          )
        : { chars: 0, bytes: 0 };
    const bodyChars = Math.max(0, charBudget - headerCost.chars - worstTruncNotice.chars);
    const bodyBytes = Math.max(0, byteBudget - headerCost.bytes - worstTruncNotice.bytes);
    const targetOmittedChars =
      totalFiles > 1
        ? Math.max(minOmittedNotice.chars, Math.min(220, Math.floor(bodyChars * 0.25)))
        : 0;
    const targetOmittedBytes =
      totalFiles > 1
        ? Math.max(minOmittedNotice.bytes, Math.min(220, Math.floor(bodyBytes * 0.25)))
        : 0;

    const tryAddFirstMatch = (
      st: BudgetedFileState,
      reserveChars: number,
      reserveBytes: number,
    ): boolean => {
      const first = st.matchEntries[0]!;
      const markerCost = measureCost(fileOmissionMarker(st.matchEntries.length - 1));
      const addChars = st.headerCost.chars + first.cost.chars + markerCost.chars;
      const addBytes = st.headerCost.bytes + first.cost.bytes + markerCost.bytes;
      if (
        usedChars + addChars + worstTruncNotice.chars + reserveChars <= charBudget &&
        usedBytes + addBytes + worstTruncNotice.bytes + reserveBytes <= byteBudget
      ) {
        st.shownMatches = 1;
        st.selectedLineNums.add(first.lineNumber);
        usedChars += addChars;
        usedBytes += addBytes;
        shownMatches += 1;
        shownFiles += 1;
        return true;
      }
      return false;
    };

    for (const st of states) {
      if (tryAddFirstMatch(st, targetOmittedChars, targetOmittedBytes)) {
        continue;
      }
      if (shownFiles === 0) {
        if (tryAddFirstMatch(st, minOmittedNotice.chars, minOmittedNotice.bytes)) {
          break;
        }
        const markerCost = measureCost(fileOmissionMarker(st.matchEntries.length - 1));
        const availLineChars =
          charBudget -
          usedChars -
          st.headerCost.chars -
          markerCost.chars -
          worstTruncNotice.chars -
          minOmittedNotice.chars -
          1;
        const availLineBytes =
          byteBudget -
          usedBytes -
          st.headerCost.bytes -
          markerCost.bytes -
          worstTruncNotice.bytes -
          minOmittedNotice.bytes -
          1;
        const shrunk = fitShrunkMatchLine(st.firstMatchLine, availLineChars, availLineBytes);
        if (shrunk) {
          const shrunkCost: TextCost = {
            chars: 1 + shrunk.length,
            bytes: 1 + Buffer.byteLength(shrunk, "utf8"),
          };
          st.matchEntries[0] = {
            ...st.matchEntries[0]!,
            formatted: shrunk,
            cost: shrunkCost,
          };
          st.shownMatches = 1;
          st.selectedLineNums.add(st.matchEntries[0]!.lineNumber);
          usedChars += st.headerCost.chars + shrunkCost.chars + markerCost.chars;
          usedBytes += st.headerCost.bytes + shrunkCost.bytes + markerCost.bytes;
          shownMatches += 1;
          shownFiles += 1;
        }
      }
      break;
    }

    if (shownFiles === 0) {
      const minimalTruncNotice = measureCost("\n... [truncated]");
      const canOmitNoticeForSingleExactMatch =
        totalFiles === 1 &&
        states[0]!.matchEntries.length === 1 &&
        !maxResultsTruncated &&
        totalContextCount > 0;
      const fallbackReserves: TextCost[] = [];
      if (
        stdTruncNotice.chars < worstTruncNotice.chars ||
        stdTruncNotice.bytes < worstTruncNotice.bytes
      ) {
        fallbackReserves.push(stdTruncNotice);
      }
      if (
        minimalTruncNotice.chars < stdTruncNotice.chars ||
        minimalTruncNotice.bytes < stdTruncNotice.bytes
      ) {
        fallbackReserves.push(minimalTruncNotice);
      }
      if (canOmitNoticeForSingleExactMatch) {
        fallbackReserves.push({ chars: 0, bytes: 0 });
      }
      const st = states[0]!;
      const first = st.matchEntries[0]!;
      const markerCost = measureCost(fileOmissionMarker(st.matchEntries.length - 1));
      const omitReserves: TextCost[] =
        totalFiles > 1
          ? [minOmittedNotice, { chars: 0, bytes: 0 }]
          : [{ chars: 0, bytes: 0 }];

      outer: for (const truncRes of fallbackReserves) {
        for (const omitRes of omitReserves) {
          const addChars = st.headerCost.chars + first.cost.chars + markerCost.chars;
          const addBytes = st.headerCost.bytes + first.cost.bytes + markerCost.bytes;
          if (
            usedChars + addChars + truncRes.chars + omitRes.chars <= charBudget &&
            usedBytes + addBytes + truncRes.bytes + omitRes.bytes <= byteBudget
          ) {
            st.shownMatches = 1;
            st.selectedLineNums.add(first.lineNumber);
            usedChars += addChars;
            usedBytes += addBytes;
            shownMatches += 1;
            shownFiles += 1;
            break outer;
          }
          const availLineChars =
            charBudget -
            usedChars -
            st.headerCost.chars -
            markerCost.chars -
            truncRes.chars -
            omitRes.chars -
            1;
          const availLineBytes =
            byteBudget -
            usedBytes -
            st.headerCost.bytes -
            markerCost.bytes -
            truncRes.bytes -
            omitRes.bytes -
            1;
          const shrunk = fitShrunkMatchLine(
            st.firstMatchLine,
            availLineChars,
            availLineBytes,
          );
          if (shrunk) {
            const shrunkCost: TextCost = {
              chars: 1 + shrunk.length,
              bytes: 1 + Buffer.byteLength(shrunk, "utf8"),
            };
            st.matchEntries[0] = {
              ...st.matchEntries[0]!,
              formatted: shrunk,
              cost: shrunkCost,
            };
            st.shownMatches = 1;
            st.selectedLineNums.add(st.matchEntries[0]!.lineNumber);
            usedChars += st.headerCost.chars + shrunkCost.chars + markerCost.chars;
            usedBytes += st.headerCost.bytes + shrunkCost.bytes + markerCost.bytes;
            shownMatches += 1;
            shownFiles += 1;
            break outer;
          }
        }
      }
    }

    if (shownFiles === 0) {
      return null;
    }
  }

  // Phase 2: Fair expansion when all matched files are covered (additional match lines first, then adjacent context)
  if (shownFiles === totalFiles) {
    const matchExhausted = new Array<boolean>(totalFiles).fill(false);
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (let f = 0; f < totalFiles; f++) {
        if (matchExhausted[f]) continue;
        const st = states[f]!;
        if (st.shownMatches >= st.matchEntries.length) {
          matchExhausted[f] = true;
          continue;
        }
        const entry = st.matchEntries[st.shownMatches]!;
        const prevMarkerCost = measureCost(
          fileOmissionMarker(st.matchEntries.length - st.shownMatches),
        );
        const nextMarkerCost = measureCost(
          fileOmissionMarker(st.matchEntries.length - (st.shownMatches + 1)),
        );
        const deltaChars = entry.cost.chars + nextMarkerCost.chars - prevMarkerCost.chars;
        const deltaBytes = entry.cost.bytes + nextMarkerCost.bytes - prevMarkerCost.bytes;
        const nextShownMatches = shownMatches + 1;
        const nextNoticeCost = measureCost(
          buildTruncatedNotice(
            nextShownMatches,
            actualTotalMatches,
            shownFiles,
            totalFiles,
            maxResultsTruncated,
            nextShownMatches === actualTotalMatches,
          ),
        );
        if (
          usedChars + deltaChars + nextNoticeCost.chars <= charBudget &&
          usedBytes + deltaBytes + nextNoticeCost.bytes <= byteBudget
        ) {
          st.shownMatches += 1;
          st.selectedLineNums.add(entry.lineNumber);
          usedChars += deltaChars;
          usedBytes += deltaBytes;
          shownMatches = nextShownMatches;
          progressed = true;
        } else {
          matchExhausted[f] = true;
        }
      }
    }

    if (contextLines > 0 && totalContextCount > 0) {
      const eligibleByFile: BudgetedLineEntry[][] = states.map((st) => {
        if (st.contextEntries.length === 0) return [];
        const renderedMatches = st.matchEntries.slice(0, st.shownMatches).map((m) => m.lineNumber);
        const unrenderedSet = new Set(
          st.matchEntries.slice(st.shownMatches).map((m) => m.lineNumber),
        );
        const eligible: Array<{ entry: BudgetedLineEntry; dist: number }> = [];
        for (const ctx of st.contextEntries) {
          let bestDist = Number.POSITIVE_INFINITY;
          for (const mLn of renderedMatches) {
            const dist = Math.abs(ctx.lineNumber - mLn);
            if (dist > contextLines || dist >= bestDist) continue;
            const lo = Math.min(ctx.lineNumber, mLn);
            const hi = Math.max(ctx.lineNumber, mLn);
            let blocked = false;
            for (let ln = lo + 1; ln < hi; ln++) {
              if (unrenderedSet.has(ln)) {
                blocked = true;
                break;
              }
            }
            if (!blocked) {
              bestDist = dist;
            }
          }
          if (bestDist <= contextLines) {
            eligible.push({ entry: ctx, dist: bestDist });
          }
        }
        eligible.sort((a, b) => a.dist - b.dist || a.entry.lineNumber - b.entry.lineNumber);
        return eligible.map((e) => e.entry);
      });

      const noticeCost = measureCost(
        buildTruncatedNotice(
          shownMatches,
          actualTotalMatches,
          shownFiles,
          totalFiles,
          maxResultsTruncated,
          shownMatches === actualTotalMatches,
        ),
      );
      const pickedCtxIdx = states.map(() => new Set<number>());
      let ctxProgressed = true;
      while (ctxProgressed) {
        ctxProgressed = false;
        for (let f = 0; f < totalFiles; f++) {
          const candidates = eligibleByFile[f]!;
          if (candidates.length === 0) continue;
          const st = states[f]!;
          const picked = pickedCtxIdx[f]!;
          for (let cIdx = 0; cIdx < candidates.length; cIdx++) {
            if (picked.has(cIdx)) continue;
            const ctx = candidates[cIdx]!;
            if (
              !st.selectedLineNums.has(ctx.lineNumber - 1) &&
              !st.selectedLineNums.has(ctx.lineNumber + 1)
            ) {
              continue;
            }
            if (
              usedChars + ctx.cost.chars + noticeCost.chars <= charBudget &&
              usedBytes + ctx.cost.bytes + noticeCost.bytes <= byteBudget
            ) {
              picked.add(cIdx);
              st.selectedContexts.push(ctx);
              st.selectedLineNums.add(ctx.lineNumber);
              usedChars += ctx.cost.chars;
              usedBytes += ctx.cost.bytes;
              shownContexts += 1;
              ctxProgressed = true;
              break;
            }
          }
        }
      }
    }
  }

  // Phase 3: Render chosen lines, per-file omission markers, remaining-files summary, and truncated notice
  const parts: string[] = [header];
  for (let f = 0; f < shownFiles; f++) {
    const st = states[f]!;
    parts.push(`\n${st.file}`);
    const chosenLines = [
      ...st.matchEntries.slice(0, st.shownMatches),
      ...st.selectedContexts,
    ].sort((a, b) => a.lineNumber - b.lineNumber);
    for (const line of chosenLines) {
      parts.push(`\n${line.formatted}`);
    }
    const omittedInFile = st.matchEntries.length - st.shownMatches;
    if (omittedInFile > 0) {
      parts.push(fileOmissionMarker(omittedInFile));
    }
  }

  const omittedContextOnly =
    shownFiles === totalFiles &&
    shownMatches === actualTotalMatches &&
    shownContexts < totalContextCount;
  const truncLine =
    shownFiles < totalFiles ||
    shownMatches < actualTotalMatches ||
    shownContexts < totalContextCount
      ? buildTruncatedNotice(
          shownMatches,
          actualTotalMatches,
          shownFiles,
          totalFiles,
          maxResultsTruncated,
          omittedContextOnly,
        )
      : maxResultsTruncated
        ? `\n... [truncated at ${totalMatches} matches]`
        : "";

  let omittedFilesLine = "";
  if (shownFiles < totalFiles) {
    const bodySoFar = parts.join("");
    const truncCost = measureCost(truncLine);
    const remChars = charBudget - bodySoFar.length - truncCost.chars;
    const remBytes = byteBudget - Buffer.byteLength(bodySoFar, "utf8") - truncCost.bytes;
    const unshown = states.slice(shownFiles);

    const allItems = unshown.map((st) => `${st.file} (${st.matchEntries.length})`);
    const allLine = `\n... [more files: ${allItems.join(", ")}]`;
    if (
      allLine.length <= remChars &&
      Buffer.byteLength(allLine, "utf8") <= remBytes
    ) {
      omittedFilesLine = allLine;
    } else {
      const named: string[] = [];
      let bestLine = "";
      for (let i = 0; i < unshown.length; i++) {
        const item = allItems[i]!;
        const leftAfter = unshown.length - (i + 1);
        const list = named.length === 0 ? item : `${named.join(", ")}, ${item}`;
        const suffix =
          leftAfter > 0
            ? `, +${leftAfter} more ${leftAfter === 1 ? "file" : "files"}; use outputMode: "files_with_matches"]`
            : "]";
        const candidate = `\n... [more files: ${list}${suffix}`;
        if (
          candidate.length <= remChars &&
          Buffer.byteLength(candidate, "utf8") <= remBytes
        ) {
          named.push(item);
          bestLine = candidate;
        } else {
          break;
        }
      }
      if (bestLine) {
        omittedFilesLine = bestLine;
      } else {
        const fallback = `\n... [+${unshown.length} more ${unshown.length === 1 ? "file" : "files"}; use outputMode: "files_with_matches"]`;
        const shortFallback = `\n... [+${unshown.length} more ${unshown.length === 1 ? "file" : "files"}]`;
        if (
          fallback.length <= remChars &&
          Buffer.byteLength(fallback, "utf8") <= remBytes
        ) {
          omittedFilesLine = fallback;
        } else if (
          shortFallback.length <= remChars &&
          Buffer.byteLength(shortFallback, "utf8") <= remBytes
        ) {
          omittedFilesLine = shortFallback;
        }
      }
    }
  }

  const bodyText = parts.join("");
  const fitsBudget = (candidate: string): boolean =>
    candidate.length <= charBudget &&
    Buffer.byteLength(candidate, "utf8") <= byteBudget;

  const result = `${bodyText}${omittedFilesLine}${truncLine}`;
  if (fitsBudget(result)) {
    return result;
  }
  if (omittedContextOnly) {
    const compactTrunc = buildTruncatedNotice(
      shownMatches,
      actualTotalMatches,
      shownFiles,
      totalFiles,
      maxResultsTruncated,
      false,
    );
    const compactResult = `${bodyText}${omittedFilesLine}${compactTrunc}`;
    if (fitsBudget(compactResult)) {
      return compactResult;
    }
  }
  if (truncLine) {
    const minimalTrunc = "\n... [truncated]";
    const withOmitted = `${bodyText}${omittedFilesLine}${minimalTrunc}`;
    if (fitsBudget(withOmitted)) {
      return withOmitted;
    }
    if (omittedFilesLine) {
      const withoutOmitted = `${bodyText}${minimalTrunc}`;
      if (fitsBudget(withoutOmitted)) {
        return withoutOmitted;
      }
    }
  }
  if (omittedContextOnly && !maxResultsTruncated && fitsBudget(bodyText)) {
    return bodyText;
  }
  return null;
}

const VALID_SEARCH_QUERY_TYPES = new Set<string>([
  "text",
  "regex",
  "glob",
  "fuzzy",
  "git",
  "symbol",
  "related",
]);

class QuerySchemaError extends Error {}

interface ExecutedQuerySection {
  text: string;
  header: string;
  schemaError?: boolean;
  customFit?: (charBudget: number, byteBudget: number) => string | null;
  /** Sanitized fff-fallback diagnostic line, re-appended by every fitted branch. */
  fitNote?: string;
  contentResult?: {
    files: FileMatches[];
    totalMatches: number;
    truncated: boolean;
    contextLines: number;
    permissionDenied?: boolean;
  };
}

function wrapCustomFitWithPermNote(
  customFit: ExecutedQuerySection["customFit"],
  permNote: string,
): ExecutedQuerySection["customFit"] {
  if (!customFit || !permNote) return customFit;
  const noteBytes = Buffer.byteLength(permNote, "utf8");
  return (charBudget, byteBudget) => {
    if (charBudget <= permNote.length || byteBudget <= noteBytes) {
      return customFit(charBudget, byteBudget);
    }
    const fitted = customFit(charBudget - permNote.length, byteBudget - noteBytes);
    return fitted !== null ? `${fitted}${permNote}` : null;
  };
}

const FFF_MAX_FILE_BYTES = 2 * 1024 * 1024;
const FFF_GLOB_PAGE_SIZE = 500;
const FFF_GLOB_MAX_PAGES = 40;
/** Hard cap on native content pages fetched for one text/regex query. */
const FFF_CONTENT_MAX_PAGES = 4;
const FFF_SCAN_WAIT_TIMEOUT_MS = 15_000;

type FffQueryOutcome<T> = { ok: true; value: T } | { ok: false; reason: string };

/** SDK timeout/abort/deadline signal: a spent native budget, not a broken SDK. */
const FFF_TIMEOUT_ERROR_PATTERN = /time[d ]?\s?out|aborted|deadline/i;

function fffErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** First path segment that fff's index is not guaranteed to contain (dotfile or default-ignored dir). */
function findFffExcludedSegment(relPosix: string): string | null {
  for (const segment of relPosix.split("/")) {
    if (!segment || segment === "." || segment === "..") continue;
    if (segment.startsWith(".") || DEFAULT_IGNORE_DIRS.has(segment)) return segment;
  }
  return null;
}

/** Mirrors the rg/Node candidate filter for paths below an fff index root. */
function isFffExcludedRelPath(relPosix: string): boolean {
  const segments = relPosix.split("/");
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    if (!segment || segment === "." || segment === "..") continue;
    if (segment.startsWith(".")) return true;
    if (i < segments.length - 1 && DEFAULT_IGNORE_DIRS.has(segment)) return true;
  }
  return false;
}

function byteOffsetToCharIndex(text: string, byteOffset: number): number {
  if (byteOffset <= 0) return 0;
  const buf = Buffer.from(text, "utf8");
  return buf.subarray(0, Math.min(byteOffset, buf.length)).toString("utf8").length;
}

// fff returns decoded line text; GB18030 (and other legacy encodings) would lose
// the `[encoding: gb18030 (read-only)]` marker and mojibake the line. Validate the
// whole file (never a head slice, which would miss legacy bytes past the first
// 8 KiB) and re-run the query on the auto engine whenever a displayed file is not
// valid UTF-8; fff's 2 MiB maxFileSize bound keeps each read small. The checks run
// under the call deadline with bounded concurrency, so a long display list can
// never stall the batch with unbounded sequential stat/read awaits.
const FFF_ENCODING_CHECK_CONCURRENCY = 8;

async function detectFffEncodingMismatch(
  files: FileMatches[],
  displayToAbs: Map<string, string>,
  budget: QueryBudgetContext,
): Promise<string | null> {
  const checkDeadline = (fm: FileMatches): string =>
    `could not verify the encoding of ${fm.file} before the call deadline`;
  const checkOne = async (fm: FileMatches): Promise<string> => {
    if (Date.now() >= budget.callDeadline) return checkDeadline(fm);
    const abs = displayToAbs.get(fm.file);
    if (!abs) return `could not verify the encoding of ${fm.file}`;
    try {
      const stat = await fs.stat(abs);
      if (stat.size > FFF_MAX_FILE_BYTES) {
        return `${fm.file} is larger than the ${FFF_MAX_FILE_BYTES}-byte fff index limit`;
      }
      if (Date.now() >= budget.callDeadline) return checkDeadline(fm);
      // Never pull the whole file into memory and never trust the earlier stat: read
      // at most one byte past the fff index limit so a file that grew mid-check
      // still cannot blow up the batch.
      const limit = Math.min(stat.size, FFF_MAX_FILE_BYTES) + 1;
      const handle = await fs.open(abs, "r");
      let buf: Buffer;
      try {
        const chunk = Buffer.allocUnsafe(limit);
        const { bytesRead } = await handle.read(chunk, 0, limit, 0);
        buf = chunk.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
      if (buf.length > FFF_MAX_FILE_BYTES) {
        return `${fm.file} is larger than the ${FFF_MAX_FILE_BYTES}-byte fff index limit`;
      }
      if (isLikelyBinary(buf)) return `${fm.file} is a binary file`;
      if (!isUtf8(buf)) return `${fm.file} is not valid UTF-8`;
      return "";
    } catch {
      return `could not read ${fm.file} to verify its encoding`;
    }
  };
  let next = 0;
  let issue: string | null = null;
  const worker = async (): Promise<void> => {
    for (;;) {
      if (issue !== null) return;
      const index = next++;
      if (index >= files.length) return;
      const found = await checkOne(files[index]!);
      if (found && issue === null) issue = found;
    }
  };
  const workerCount = Math.min(FFF_ENCODING_CHECK_CONCURRENCY, files.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return issue;
}

function fffScanWaitMs(budget: QueryBudgetContext): number {
  return Math.max(1, Math.min(FFF_SCAN_WAIT_TIMEOUT_MS, getRemainingMs(budget.callDeadline)));
}

// fff 0.11.0 parses inline query tokens: a whitespace-delimited token starting
// with `*.` (e.g. `*.json`) or ending with `/` (e.g. `test/`) is applied as a
// file constraint in both plain and regex mode, silently narrowing the result
// set. `!important` and `git:modified` were verified to stay literal on the same
// SDK build and are deliberately not gated.
const FFF_INLINE_CONSTRAINT_RE = /(?:^|\s)(?:\*\.\S*|\S*\/)(?=\s|$)/;

/**
 * Conservative gate: fff may only run a text/regex query when the produced
 * `FileMatches` contract would be byte-identical to the auto engine's.
 */
function getFffContentFallbackReason(
  query: SearchQuery,
  searchRoot: string,
  baseCwd: string,
  isFileTarget: boolean,
  useRg: boolean,
): string | null {
  if (query.multiline) return "multiline queries need the line-oriented auto engine";
  if (!query.pattern.trim()) return "blank patterns need the auto engine";
  if (FFF_INLINE_CONSTRAINT_RE.test(query.pattern)) {
    return "inline '*.ext' / 'dir/' tokens are parsed as fff file constraints";
  }
  if (query.outputMode === "count") return 'outputMode "count" is not exposed by the fff index';
  if (query.caseSensitive === false) {
    return "case-insensitive queries are not exposed by the fff index";
  }
  if (shouldIncludeHidden(searchRoot, baseCwd, query.glob)) {
    return "hidden paths are not searched by the fff index";
  }
  const excludedRoot = findFffExcludedSegment(toPosixPath(path.relative(baseCwd, searchRoot)));
  if (excludedRoot) return `path segment '${excludedRoot}' is not indexed by fff`;
  if (!useRg && /[^\x00-\x7F]/.test(query.pattern)) {
    return "non-ASCII patterns need the Node decoder when ripgrep is unavailable";
  }
  // The fff maintainer asked single-file text/regex targets to stay on the auto
  // engine; per-file semantics on a lone file are already exact there.
  if (isFileTarget) return "single-file text/regex targets use the auto engine";
  const positiveGlob = query.glob && !query.glob.startsWith("!") ? query.glob : null;
  if (positiveGlob) {
    // The auto content engine un-ignores a default-ignored directory when the
    // glob targets it; the fff index never contains those paths.
    for (const dir of DEFAULT_IGNORE_DIRS) {
      if (globTargetsDir(positiveGlob, dir)) {
        return `glob '${positiveGlob}' targets the '${dir}' directory, which fff does not index`;
      }
    }
  }
  const noiseFlags = resolveNoiseExcludeFlags(positiveGlob, resolveFileTypeGlobs(query.fileType));
  if (!noiseFlags.excludeLockfiles || !noiseFlags.excludeMinified || !noiseFlags.excludeSourcemaps) {
    return "explicitly targeted noise files are not indexed by fff";
  }
  return null;
}

interface FffContentResult {
  files: FileMatches[];
  totalMatches: number;
  truncated: boolean;
  budgetExceeded?: boolean;
}

async function runTextOrRegexWithFff(
  query: SearchQuery,
  searchRoot: string,
  baseCwd: string,
  isFileTarget: boolean,
  useRg: boolean,
  budget: QueryBudgetContext,
): Promise<FffQueryOutcome<FffContentResult>> {
  const fallbackReason = getFffContentFallbackReason(query, searchRoot, baseCwd, isFileTarget, useRg);
  if (fallbackReason) return { ok: false, reason: fallbackReason };

  const maxResults = clampInt(query.maxResults, 1, 200, 40);
  const contextLines = clampInt(query.contextLines, 0, MAX_CONTEXT_LINES, 0);
  const summary = query.outputMode === "files_with_matches";
  const typeGlobs = resolveFileTypeGlobs(query.fileType);
  const matchesType = fileTypeMatcher(query.fileType);
  const globNegated = Boolean(query.glob && query.glob.startsWith("!"));
  const rawGlob = query.glob ? (globNegated ? query.glob.slice(1) : query.glob) : null;
  const globRegex = rawGlob ? globToRegExp(rawGlob) : null;
  const positiveGlob = rawGlob && !globNegated ? rawGlob : null;
  const noiseFlags = resolveNoiseExcludeFlags(positiveGlob, typeGlobs);
  // One finder per baseCwd serves every directory target below it: a batch of nested
  // queries would otherwise create (and LRU-evict) one index per subdirectory. Items
  // are scoped back to the requested target and display paths stay baseCwd-relative,
  // exactly as the auto engine reports them. Targets outside baseCwd keep their own
  // isolated finder rooted at the target itself.
  const rootRel = toPosixPath(path.relative(baseCwd, searchRoot));
  const insideBaseCwd =
    rootRel === "" ||
    (rootRel !== ".." && !rootRel.startsWith("../") && !path.isAbsolute(rootRel));
  const finderRoot = insideBaseCwd ? baseCwd : searchRoot;
  const targetRel = insideBaseCwd ? rootRel : "";
  const scopeToTarget = (relFromFinder: string): { rel: string; display: string } | null => {
    if (targetRel) {
      const prefix = `${targetRel}/`;
      if (!relFromFinder.startsWith(prefix)) return null;
      return { rel: relFromFinder.slice(prefix.length), display: relFromFinder };
    }
    return {
      rel: relFromFinder,
      display: insideBaseCwd
        ? relFromFinder
        : relativeFile(baseCwd, path.join(searchRoot, relFromFinder)),
    };
  };
  const passesFilters = (relPosix: string, display: string): boolean => {
    if (!matchesType(display)) return false;
    if (isFffExcludedRelPath(relPosix)) return false;
    if (isNoiseExcludedBasename(relPosix.split("/").pop() ?? relPosix, noiseFlags)) return false;
    if (!globRegex) return true;
    let matched = globRegex.test(display);
    if (!matched && !rawGlob!.includes("/")) {
      matched = globRegex.test(display.split("/").pop() ?? display);
    }
    return globNegated ? !matched : matched;
  };

  const perFileCap = Math.min(maxResults, 50);
  const matchCapPerFile = summary ? 1 : perFileCap + 1;
  // Native-order pages are fetched one at a time, each sized from the query's own
  // truncation window (`maxResults + 1`, i.e. 2..201 items), and never materialized
  // together. A broad unfiltered query stops after the first page because that page
  // already yields `maxResults` visible results. agy-fast drops page items the fff
  // index still returns (default-ignored dirs, noise files, glob/type filters), so a
  // fully filtered page cannot answer the query; only then is `nextCursor` followed,
  // and never past FFF_CONTENT_MAX_PAGES.
  const pageSize = Math.max(1, maxResults + 1);

  const leased = await withFffFinder<FffQueryOutcome<FffContentResult>>(
    finderRoot,
    fffScanWaitMs(budget),
    async (finder, ctx) => {
      const byFile = new Map<string, Map<number, SearchLine>>();
      const displayToAbs = new Map<string, string>();
      const matchesByFile = new Map<string, number>();
      let budgetExceeded = !ctx.scanCompleted;
      let visibleMatches = 0;
      let morePages = false;
      let lastPageItems = 0;
      let cursor: unknown;
      if (Date.now() >= budget.callDeadline) {
        // The call budget is already spent: report an empty, truncated page instead
        // of starting a native grep that only the SDK could interrupt.
        return {
          ok: true,
          value: { files: [], totalMatches: 0, truncated: true, budgetExceeded: true },
        };
      }
      try {
        for (let pageIndex = 0; pageIndex < FFF_CONTENT_MAX_PAGES; pageIndex++) {
          if (pageIndex > 0 && Date.now() >= budget.callDeadline) {
            // The budget ran out between pages: keep what the earlier pages proved and
            // never start a native grep that only the SDK could interrupt.
            budgetExceeded = true;
            morePages = true;
            break;
          }
          const page = finder.grep(query.pattern, {
            mode: query.type === "text" ? "plain" : "regex",
            smartCase: false,
            maxFileSize: FFF_MAX_FILE_BYTES,
            maxMatchesPerFile: matchCapPerFile,
            pageSize,
            // The SDK treats 0 as unlimited and exposes no separate timeout signal,
            // so never pass 0: clamp to the remaining call budget and cap one native
            // call at 5s so a single page cannot swallow the whole batch.
            timeBudgetMs: Math.max(1, Math.min(5000, getRemainingMs(budget.callDeadline))),
            // Without this the native grep scans every candidate file on a zero-match
            // query and cannot be interrupted, unlike the rg exec timeout and the Node
            // walk timeout.
            enforceTimeBudget: true,
            ...(cursor === undefined ? {} : { cursor }),
            ...(summary || contextLines === 0
              ? {}
              : { beforeContext: contextLines, afterContext: contextLines }),
          });
          if (!page.ok) {
            if (FFF_TIMEOUT_ERROR_PATTERN.test(page.error)) {
              // The native scan hit its wall-clock budget mid-query: the earlier pages
              // hold real partial results, so report them as truncated instead of
              // falling back to auto and claiming an exhaustive answer.
              budgetExceeded = true;
              morePages = true;
              break;
            }
            return { ok: false, reason: `fff grep failed: ${page.error}` };
          }
          if (page.value.regexFallbackError && query.type === "regex") {
            return {
              ok: false,
              reason: `fff regex engine rejected the pattern (${page.value.regexFallbackError})`,
            };
          }
          // fff order is its own relevance/frecency order: the first-appearance Map
          // insertion order is kept across pages and only the line order inside one
          // file is normalized.
          morePages = page.value.nextCursor !== null && page.value.nextCursor !== undefined;
          lastPageItems = page.value.items.length;
          // The native result carries no timeout flag: a spent call deadline right
          // after the call means this page may be partial even when nextCursor is null.
          if (Date.now() >= budget.callDeadline) budgetExceeded = true;
          for (const item of page.value.items) {
            // The SDK's per-item isBinary flag is unreliable (0.11.0 layout drift) and
            // dropped real ASCII matches; actual file bytes are validated below.
            const scoped = scopeToTarget(toPosixPath(item.relativePath));
            if (!scoped) continue;
            const rel = scoped.rel;
            if (!passesFilters(rel, scoped.display)) continue;
            const lineNumber = item.lineNumber;
            if (!Number.isInteger(lineNumber) || lineNumber < 1) continue;
            const display = scoped.display;
            displayToAbs.set(display, path.resolve(searchRoot, rel));
            let lineMap = byFile.get(display);
            if (!lineMap) {
              lineMap = new Map<number, SearchLine>();
              byFile.set(display, lineMap);
            }
            const lineText = String(item.lineContent ?? "").replace(/\r?\n$/, "");
            const existing = lineMap.get(lineNumber);
            if (!existing?.isMatch) {
              const range = item.matchRanges?.[0];
              const matchStart = range ? byteOffsetToCharIndex(lineText, range[0]) : undefined;
              const matchEnd = range
                ? Math.max(matchStart ?? 0, byteOffsetToCharIndex(lineText, range[1]))
                : undefined;
              lineMap.set(lineNumber, {
                lineNumber,
                text: lineText,
                isMatch: true,
                ...(matchStart !== undefined ? { matchStart, matchEnd } : {}),
              });
              // The renderer keeps at most perFileCap matches per file, so the
              // pagination decision must not count the perFileCap+1 probe match:
              // an over-cap file used to fill maxResults on its own and stop one
              // page too early (maxResults > 50 queries lost a match that way).
              const fileMatches = matchesByFile.get(display) ?? 0;
              matchesByFile.set(display, fileMatches + 1);
              if (fileMatches < perFileCap) visibleMatches += 1;
            }
            const before = item.contextBefore ?? [];
            for (let i = 0; i < before.length; i++) {
              const ln = lineNumber - before.length + i;
              if (ln >= 1 && !lineMap.has(ln)) {
                lineMap.set(ln, {
                  lineNumber: ln,
                  text: String(before[i] ?? "").replace(/\r?\n$/, ""),
                  isMatch: false,
                });
              }
            }
            const after = item.contextAfter ?? [];
            for (let i = 0; i < after.length; i++) {
              const ln = lineNumber + 1 + i;
              if (!lineMap.has(ln)) {
                lineMap.set(ln, {
                  lineNumber: ln,
                  text: String(after[i] ?? "").replace(/\r?\n$/, ""),
                  isMatch: false,
                });
              }
            }
          }
          // Stop as soon as the visible results already fill the request: a broad
          // unfiltered query needs exactly one page, and only pages consumed by the
          // agy-fast filters trigger a continuation.
          if (!morePages) break;
          if ((summary ? byFile.size : visibleMatches) >= maxResults) break;
          cursor = page.value.nextCursor;
        }
      } catch (err) {
        const message = fffErrorMessage(err);
        if (!FFF_TIMEOUT_ERROR_PATTERN.test(message)) {
          return { ok: false, reason: `fff grep failed: ${message}` };
        }
        // The native scan threw instead of returning `ok: false` when its wall-clock
        // budget ran out: the pages already collected are real partial results, so
        // report them as truncated instead of falling back to auto.
        budgetExceeded = true;
        morePages = true;
      }

      // Recheck after the final allowed page: a spent deadline means the collected
      // matches are partial, never an exhaustive result.
      if (Date.now() >= budget.callDeadline) budgetExceeded = true;

      // A page that came back at its full native size was consumed by agy-fast filters
      // while the native result was still incomplete (more pages remain, or the SDK
      // ended the cursor on a full page): the collected items cannot answer the query,
      // so the auto fallback runs. A short page is a genuine end-of-result and is
      // returned as is, even when it holds only a few matches.
      if (
        !budgetExceeded &&
        (summary ? byFile.size : visibleMatches) < maxResults &&
        (morePages || lastPageItems >= pageSize)
      ) {
        const visibleSummary = summary
          ? `${byFile.size} of ${maxResults} visible files`
          : `${visibleMatches} of ${maxResults} visible matches`;
        return {
          ok: false,
          reason:
            "fff pages were exhausted by agy-fast filtered results: the " +
            `${FFF_CONTENT_MAX_PAGES}-page budget x ${pageSize} items yielded ` +
            `${visibleSummary} and more native matches may remain`,
        };
      }

      const files: FileMatches[] = [];
      let totalMatches = 0;
      const truncatedByPage = morePages || budgetExceeded;
      let truncated = false;

      // fff never indexes .gitignore'd paths, while the auto content engine still
      // un-ignores a directory an explicit positive glob targets. A zero-result
      // positive glob is therefore verified through auto instead of reported empty.
      const zeroGlobMatchReason = (): string =>
        `fff returned no matches for glob '${positiveGlob}'; verifying with auto because fff omits gitignored paths`;

      if (summary) {
        // Map insertion order = fff's own first-appearance order, kept unsorted.
        for (const display of byFile.keys()) {
          if (files.length === maxResults) {
            truncated = true;
            break;
          }
          files.push({ file: display, lines: [], count: byFile.get(display)!.size });
        }
        if (!budgetExceeded && positiveGlob && files.length === 0) {
          return { ok: false, reason: zeroGlobMatchReason() };
        }
        const encodingIssue = await detectFffEncodingMismatch(files, displayToAbs, budget);
        if (encodingIssue) return { ok: false, reason: encodingIssue };
        return {
          ok: true,
          value: {
            files,
            totalMatches: 0,
            truncated: truncated || truncatedByPage,
            ...(budgetExceeded ? { budgetExceeded: true } : {}),
          },
        };
      }

      // Iteration order stays fff's native first-appearance order; only the line
      // order inside one file is normalized.
      for (const [file, lineMap] of byFile) {
        if (totalMatches >= maxResults) {
          truncated = true;
          break;
        }
        const count = lineMap.size;
        const fileCap = Math.min(count, perFileCap);
        const fileBudget = Math.min(fileCap, maxResults - totalMatches);
        const sortedLines = [...lineMap.values()].sort((a, b) => a.lineNumber - b.lineNumber);
        const keptLines = selectKeptFileLines(sortedLines, fileBudget, contextLines);
        if (keptLines.truncated) truncated = true;
        if (keptLines.kept === 0) continue;
        files.push({ file, lines: keptLines.lines });
        totalMatches += keptLines.kept;
      }
      if (!budgetExceeded && positiveGlob && totalMatches === 0) {
        return { ok: false, reason: zeroGlobMatchReason() };
      }
      const encodingIssue = await detectFffEncodingMismatch(files, displayToAbs, budget);
      if (encodingIssue) return { ok: false, reason: encodingIssue };
      return {
        ok: true,
        value: {
          files,
          totalMatches,
          truncated: truncated || truncatedByPage,
          ...(budgetExceeded ? { budgetExceeded: true } : {}),
        },
      };
    },
  );
  if (!leased.ok) return { ok: false, reason: leased.error };
  return leased.value;
}

async function runGlobQueryWithFff(
  query: SearchQuery,
  searchRoot: string,
  baseCwd: string,
  isFileTarget: boolean,
  budget: QueryBudgetContext,
): Promise<FffQueryOutcome<string>> {
  if (query.sortBy === "mtime") {
    return { ok: false, reason: 'sortBy "mtime" requires the auto file walk' };
  }
  const pattern = query.pattern.trim() || "**/*";
  if (buildGlobFallbackPlan(pattern)) {
    return { ok: false, reason: `non-standard glob '${pattern}' is handled by the auto engine` };
  }
  let globMatcher: RegExp;
  try {
    globMatcher = globToRegExp(pattern);
  } catch {
    return { ok: false, reason: `glob '${pattern}' is validated by the auto engine` };
  }
  // Mirror globToRegExp's normalization so fff sees the same pattern the auto matcher uses.
  const normalizedPattern = normalizeGlobPattern(pattern);
  if (isFileTarget) {
    return { ok: false, reason: "single-file glob targets use the auto engine" };
  }
  if (shouldIncludeHidden(searchRoot, baseCwd, pattern)) {
    return { ok: false, reason: "hidden paths are not searched by the fff index" };
  }
  const excludedRoot = findFffExcludedSegment(toPosixPath(path.relative(baseCwd, searchRoot)));
  if (excludedRoot) return { ok: false, reason: `path segment '${excludedRoot}' is not indexed by fff` };

  const maxResults = clampInt(query.maxResults, 1, 300, 80);
  const matchesType = fileTypeMatcher(query.fileType);
  // `globMatcher` is the auto engine's own matcher: every fff hit must also pass
  // it, so a glob-semantics difference can never surface a file the auto engine
  // rejects. Basename matching follows the normalized spelling, so `./readme*` is a
  // basename glob on both engines.
  const matchBasename = !normalizedPattern.includes("/");
  // fff applies npm-glob semantics; the auto engine also matches slash-less
  // patterns against basenames at any depth, so expand them to `**/<pattern>`.
  const fffPattern = normalizedPattern.includes("/") ? normalizedPattern : `**/${normalizedPattern}`;
  const scanLimit = Math.max(maxResults + 1, 2000);

  // Same baseCwd finder sharing as content queries: the SDK pattern is scoped to the
  // target directory and every hit is validated against its target-relative path.
  const rootRel = toPosixPath(path.relative(baseCwd, searchRoot));
  const insideBaseCwd =
    rootRel === "" ||
    (rootRel !== ".." && !rootRel.startsWith("../") && !path.isAbsolute(rootRel));
  const finderRoot = insideBaseCwd ? baseCwd : searchRoot;
  const targetRel = insideBaseCwd ? rootRel : "";
  // A literal backslash is a glob escape to fff, so it belongs with the other
  // metacharacters that keep the target on the auto walk. On Windows the separator
  // was already folded into `/` above, so only a POSIX-literal backslash can land here.
  if (targetRel && /[*?[\]{}()!|\\]/.test(targetRel)) {
    return {
      ok: false,
      reason: "target path contains glob metacharacters; the auto walk scopes it literally",
    };
  }
  const scopedPattern = targetRel ? `${targetRel}/${fffPattern}` : fffPattern;

  const leased = await withFffFinder<FffQueryOutcome<string>>(
    finderRoot,
    fffScanWaitMs(budget),
    async (finder, ctx) => {
      const files: string[] = [];
      let truncated = false;
      let budgetExceeded = !ctx.scanCompleted;
      let rawSeen = 0;
      let totalMatched = Number.POSITIVE_INFINITY;
      try {
        for (let pageIndex = 0; pageIndex < FFF_GLOB_MAX_PAGES; pageIndex++) {
          if (Date.now() >= budget.callDeadline) {
            truncated = true;
            budgetExceeded = true;
            break;
          }
          const page = finder.glob(scopedPattern, { pageIndex, pageSize: FFF_GLOB_PAGE_SIZE });
          if (!page.ok) return { ok: false, reason: `fff glob failed: ${page.error}` };
          totalMatched = page.value.totalMatched;
          for (const item of page.value.items) {
            const relFromFinder = toPosixPath(item.relativePath);
            let rel = relFromFinder;
            if (targetRel) {
              const prefix = `${targetRel}/`;
              if (!relFromFinder.startsWith(prefix)) continue;
              rel = relFromFinder.slice(prefix.length);
            }
            if (isFffExcludedRelPath(rel) || !matchesType(rel)) continue;
            const base = rel.split("/").pop() ?? rel;
            if (!globMatcher.test(rel) && !(matchBasename && globMatcher.test(base))) continue;
            files.push(rel);
            if (files.length >= scanLimit) {
              truncated = true;
              break;
            }
          }
          if (truncated) break;
          rawSeen += page.value.items.length;
          if (page.value.items.length < FFF_GLOB_PAGE_SIZE) break;
          if (rawSeen >= totalMatched) break;
        }
      } catch (err) {
        return { ok: false, reason: `fff glob failed: ${fffErrorMessage(err)}` };
      }
      if (files.length === 0) {
        if (budgetExceeded) {
          return {
            ok: true,
            value: "(no files matched before scan budget reached — narrow 'path' or 'glob')",
          };
        }
        // fff never indexes .gitignore'd paths, so a zero result may hide an explicit
        // positive glob that the auto walk un-ignores. Verify through auto instead of
        // reporting "(no files matched)".
        return {
          ok: false,
          reason: `fff glob '${pattern}' returned no files; verifying with the auto walk (it also checks .gitignore'd targets)`,
        };
      }
      // After the 40-page budget an incomplete set must never look complete: an
      // under-filled set falls back to auto, and a full scan-limit set is truncated.
      if (!truncated && !budgetExceeded && Number.isFinite(totalMatched) && rawSeen < totalMatched) {
        if (files.length < scanLimit) {
          return {
            ok: false,
            reason: "fff glob pages were exhausted before the result set was complete (40-page budget)",
          };
        }
        truncated = true;
      }
      return {
        ok: true,
        value: await formatGlobWalkResult(
          { files, truncated, timedOut: budgetExceeded, dirsTruncated: false },
          searchRoot,
          baseCwd,
          maxResults,
          query.sortBy,
        ),
      };
    },
  );
  if (!leased.ok) return { ok: false, reason: leased.error };
  return leased.value;
}

async function runFuzzyQueryWithFff(
  query: SearchQuery,
  searchRoot: string,
  baseCwd: string,
  isFileTarget: boolean,
  budget: QueryBudgetContext,
): Promise<FffQueryOutcome<string>> {
  const pattern = query.pattern.trim();
  if (!pattern) return { ok: false, reason: "blank fuzzy patterns are handled by the auto engine" };
  if (isFileTarget) return { ok: false, reason: "single-file fuzzy targets use the auto engine" };
  // fileSearch ranks a single page inside the index root; a subdirectory target would
  // need the whole baseCwd page plus post-filtering that cannot refill it, so the
  // target stays on the auto engine (outside-base targets included).
  const rootRel = toPosixPath(path.relative(baseCwd, searchRoot));
  if (rootRel !== "") return { ok: false, reason: "subdirectory fuzzy targets use the auto engine" };
  if (query.glob) return { ok: false, reason: "glob-filtered fuzzy queries use the auto engine" };
  // fileSearch returns one page of ranked paths, so type filtering after the page
  // under-fills against auto's filter-then-rank order; stay on the auto engine.
  if (query.fileType) return { ok: false, reason: "fileType-filtered fuzzy queries use the auto engine" };
  if (shouldIncludeHidden(searchRoot, baseCwd, pattern)) {
    return { ok: false, reason: "hidden paths are not searched by the fff index" };
  }

  const maxResults = clampInt(query.maxResults, 1, 200, 30);

  const leased = await withFffFinder<FffQueryOutcome<string>>(
    searchRoot,
    fffScanWaitMs(budget),
    (finder, ctx) => {
      let result: FffResult<FffSearchResult>;
      try {
        result = finder.fileSearch(pattern.replace(/\\/g, "/"), { pageSize: maxResults });
      } catch (err) {
        return { ok: false, reason: `fff fileSearch failed: ${fffErrorMessage(err)}` };
      }
      if (!result.ok) return { ok: false, reason: `fff fileSearch failed: ${result.error}` };
      const rootRelName = toPosixPath(path.relative(baseCwd, searchRoot));
      const prefix = rootRelName && rootRelName !== "." ? `${rootRelName}/` : "";
      const candidates = result.value.items
        .map((item) => `${prefix}${toPosixPath(item.relativePath)}`)
        .filter((rel) => !isFffExcludedRelPath(rel));
      // The page is sized to maxResults, so a page item dropped by the agy-fast path
      // filters can never be refilled from a later page: fall back to auto instead of
      // answering with a silently underfilled ranking.
      const filteredOut = result.value.items.length - candidates.length;
      const shown = candidates.slice(0, maxResults);
      if (filteredOut > 0 && shown.length < maxResults) {
        return {
          ok: false,
          reason: `fff fileSearch page lost ${filteredOut} default-ignored path(s); the auto ranking refills the page`,
        };
      }
      if (shown.length === 0) {
        return {
          ok: true,
          value: ctx.scanCompleted
            ? "(no files matched)"
            : "(no files matched before scan budget reached — narrow 'path')",
        };
      }
      const budgetNote = ctx.scanCompleted ? "" : "; scan budget reached — narrow 'path'";
      const truncated = result.value.totalMatched > shown.length || !ctx.scanCompleted;
      const footer = truncated
        ? `\n... [truncated; showing ${shown.length} files${budgetNote}]`
        : "";
      return { ok: true, value: shown.join("\n") + footer };
    },
  );
  if (!leased.ok) return { ok: false, reason: leased.error };
  return leased.value;
}

async function executeSingleQuery(
  rawQuery: SearchQuery,
  index: number,
  baseCwd: string,
  useRg: boolean,
  budget: QueryBudgetContext,
  engine: "auto" | "fff",
): Promise<ExecutedQuerySection> {
  // Normalize null optional fields emitted by OpenAI strict-schema hosts (e.g. Codex / Pi)
  const rawRecord = rawQuery as unknown as Record<string, unknown>;
  const query: SearchQuery = {
    ...rawQuery,
    ...(rawRecord.path === null ? { path: undefined } : {}),
    ...(rawRecord.cwd === null ? { cwd: undefined } : {}),
    ...(rawRecord.glob === null ? { glob: undefined } : {}),
    ...(rawRecord.fileType === null ? { fileType: undefined } : {}),
    ...(rawRecord.multiline === null ? { multiline: undefined } : {}),
    ...(rawRecord.enclosing === null ? { enclosing: undefined } : {}),
    ...(rawRecord.caseSensitive === null ? { caseSensitive: undefined } : {}),
    ...(rawRecord.outputMode === null || rawRecord.outputMode === ""
      ? { outputMode: undefined }
      : {}),
    ...(rawRecord.sortBy === null || rawRecord.sortBy === "" ? { sortBy: undefined } : {}),
    ...(rawRecord.contextLines === null ? { contextLines: undefined } : {}),
    ...(rawRecord.maxResults === null ? { maxResults: undefined } : {}),
  };
  const pathStr = typeof query.path === "string" && query.path.trim() ? query.path.trim() : "";
  const cwdStr = typeof query.cwd === "string" && query.cwd.trim() ? query.cwd.trim() : "";
  const effectivePath = pathStr || cwdStr || undefined;
  const header = `## Query ${index + 1} [${query.type}] ${query.pattern}${effectivePath ? ` (in ${effectivePath})` : ""}`;
  let fallbackNote: string | null = null;
  // One short line per fallback: a raw SDK error can carry newlines and whole module
  // paths, which would let a single note eat the shared output budget. The whole note
  // line stays at ~160 characters.
  const FFF_NOTE_PREFIX = "[note: fff fallback -> auto: ";
  const noteSuffix = (): string => {
    if (!fallbackNote) return "";
    const oneLine = fallbackNote.replace(/\s+/g, " ").trim();
    if (!oneLine) return "";
    const maxMessage = 160 - FFF_NOTE_PREFIX.length - 1;
    const message =
      oneLine.length > maxMessage ? oneLine.slice(0, maxMessage) : oneLine;
    return `\n${FFF_NOTE_PREFIX}${message}]`;
  };
  const noteFit = (): { fitNote?: string } =>
    fallbackNote ? { fitNote: noteSuffix() } : {};
  try {
    if (!query.pattern || typeof query.pattern !== "string") {
      throw new QuerySchemaError(
        withValidationExample(
          "Query 'pattern' must be a non-empty string",
          TOOL_VALIDATION_EXAMPLES.batch_search,
        ),
      );
    }
    if (query.path !== undefined && typeof query.path !== "string") {
      throw new QuerySchemaError(
        withValidationExample(
          "Query 'path' must be a string path",
          TOOL_VALIDATION_EXAMPLES.batch_search,
        ),
      );
    }
    if (query.cwd !== undefined && typeof query.cwd !== "string") {
      throw new QuerySchemaError(
        withValidationExample(
          "Query 'cwd' must be a string path",
          TOOL_VALIDATION_EXAMPLES.batch_search,
        ),
      );
    }
    if (query.glob !== undefined && typeof query.glob !== "string") {
      throw new QuerySchemaError(
        withValidationExample(
          "Query 'glob' must be a string",
          TOOL_VALIDATION_EXAMPLES.batch_search,
        ),
      );
    }
    if (query.fileType !== undefined && typeof query.fileType !== "string") {
      throw new QuerySchemaError(
        withValidationExample(
          "fileType must be a string",
          TOOL_VALIDATION_EXAMPLES.batch_search,
        ),
      );
    }
    if (query.multiline !== undefined && typeof query.multiline !== "boolean") {
      throw new QuerySchemaError(
        withValidationExample(
          "multiline must be a boolean",
          TOOL_VALIDATION_EXAMPLES.batch_search,
        ),
      );
    }
    if (query.enclosing !== undefined && typeof query.enclosing !== "boolean") {
      throw new QuerySchemaError(
        withValidationExample(
          "enclosing must be a boolean",
          TOOL_VALIDATION_EXAMPLES.batch_search,
        ),
      );
    }
    if (query.caseSensitive !== undefined && typeof query.caseSensitive !== "boolean") {
      throw new QuerySchemaError(
        withValidationExample(
          "caseSensitive must be a boolean",
          TOOL_VALIDATION_EXAMPLES.batch_search,
        ),
      );
    }
    if (query.outputMode !== undefined && !["content", "files_with_matches", "count"].includes(query.outputMode)) {
      throw new QuerySchemaError(
        withValidationExample(
          "Invalid outputMode",
          TOOL_VALIDATION_EXAMPLES.batch_search,
        ),
      );
    }
    if (query.sortBy !== undefined && !["path", "mtime"].includes(query.sortBy)) {
      throw new QuerySchemaError(
        withValidationExample(
          "Invalid sortBy",
          TOOL_VALIDATION_EXAMPLES.batch_search,
        ),
      );
    }
    if (typeof query.type !== "string" || !VALID_SEARCH_QUERY_TYPES.has(query.type)) {
      throw new QuerySchemaError(
        withValidationExample(
          `Unsupported query type: ${String(query.type)}`,
          TOOL_VALIDATION_EXAMPLES.batch_search,
        ),
      );
    }
    if (query.type === "symbol" && !query.pattern.trim()) {
      throw new QuerySchemaError(
        withValidationExample(
          "Symbol 'pattern' must be a non-empty identifier",
          TOOL_VALIDATION_EXAMPLES.batch_search,
        ),
      );
    }
    const searchRoot = effectivePath ? resolvePath(effectivePath, baseCwd) : baseCwd;
    let targetStat;
    try {
      targetStat = await fs.stat(searchRoot);
    } catch (err) {
      const hint = isEnoentError(err)
        ? await formatDidYouMeanSuffix(searchRoot, baseCwd, { allowDirs: true })
        : "";
      throw new Error(`Path does not exist: ${effectivePath || baseCwd}${hint}`);
    }

    if (query.type === "git") {
      const gitCwd = targetStat.isFile() ? path.dirname(searchRoot) : searchRoot;
      const out = await runGitQuery(query, gitCwd, budget);
      return { header, text: `${header}\n${out}` };
    }

    if (query.type === "glob") {
      if (engine === "fff") {
        const fffGlob = await runGlobQueryWithFff(
          query,
          searchRoot,
          baseCwd,
          targetStat.isFile(),
          budget,
        );
        if (fffGlob.ok) {
          return { header, text: `${header}\n${fffGlob.value}` };
        }
        fallbackNote = fffGlob.reason;
      }
      const out = await runGlobQuery(query, searchRoot, baseCwd, targetStat.isFile(), budget);
      return { header, text: `${header}\n${out}${noteSuffix()}`, ...noteFit() };
    }

    if (query.type === "fuzzy") {
      if (engine === "fff") {
        const fffFuzzy = await runFuzzyQueryWithFff(
          query,
          searchRoot,
          baseCwd,
          targetStat.isFile(),
          budget,
        );
        if (fffFuzzy.ok) {
          return { header, text: `${header}\n${fffFuzzy.value}` };
        }
        fallbackNote = fffFuzzy.reason;
      }
      const out = await runFuzzyQuery(query, searchRoot, baseCwd, targetStat.isFile(), budget);
      return { header, text: `${header}\n${out}${noteSuffix()}`, ...noteFit() };
    }

    const runContentSearch = async (
      q: SearchQuery,
      root: string,
      allowFff = true,
    ): Promise<{
      files: FileMatches[];
      totalMatches: number;
      truncated: boolean;
      budgetExceeded?: boolean;
      permissionDenied?: boolean;
    }> => {
      if (engine === "fff" && allowFff) {
        const fffRes = await runTextOrRegexWithFff(
          q,
          root,
          baseCwd,
          targetStat.isFile(),
          useRg,
          budget,
        );
        if (fffRes.ok) return fffRes.value;
        fallbackNote = fffRes.reason;
      }
      if (useRg) {
        try {
          return await runTextOrRegexWithRg(q, root, baseCwd, budget);
        } catch (err) {
          if (err instanceof Error && err.message.startsWith("rg spawn error:")) {
            return await runTextOrRegexWithNode(q, root, baseCwd, budget);
          } else if (
            err instanceof Error &&
            q.type === "regex" &&
            /unrecognized escape sequence/i.test(err.message)
          ) {
            // Older ripgrep (< 14.0) rejects harmless ASCII punctuation identity escapes (`\/`, `\:`, etc.).
            // Retry rg with context-aware sanitization first; only fall back to Node if rg still rejects
            // preserved safe identity escapes and the pattern has no genuinely invalid escapes (e.g. `\q`).
            const analysis = analyzeRgIdentityEscapes(q.pattern);
            if (analysis.sanitized !== q.pattern) {
              try {
                return await runTextOrRegexWithRg(
                  q,
                  root,
                  baseCwd,
                  budget,
                  analysis.sanitized,
                );
              } catch (retryErr) {
                if (retryErr instanceof Error && retryErr.message.startsWith("rg spawn error:")) {
                  return await runTextOrRegexWithNode(q, root, baseCwd, budget);
                } else if (
                  retryErr instanceof Error &&
                  /unrecognized escape sequence/i.test(retryErr.message) &&
                  analysis.hasPreservedSafeIdentityEscape &&
                  !analysis.hasUnknownEscape
                ) {
                  return await runTextOrRegexWithNode(
                    { ...q, pattern: analysis.sanitized },
                    root,
                    baseCwd,
                    budget,
                  );
                } else {
                  throw retryErr;
                }
              }
            } else if (
              analysis.hasPreservedSafeIdentityEscape &&
              !analysis.hasUnknownEscape
            ) {
              return await runTextOrRegexWithNode(q, root, baseCwd, budget);
            } else {
              throw err;
            }
          } else {
            throw err;
          }
        }
      }
      return await runTextOrRegexWithNode(q, root, baseCwd, budget);
    };

    if (query.type === "related") {
      const related = await runRelatedQuery({
        header,
        pattern: query.pattern,
        baseCwd,
        searchRoot: targetStat.isDirectory() ? searchRoot : baseCwd,
        remainingMs: getRemainingMs(budget.callDeadline),
        searchText: async (needle, root, maxResults) => {
          const res = await runContentSearch(
            { type: "text", pattern: needle, maxResults, contextLines: 0 },
            root,
            false,
          );
          return res.files;
        },
      });
      return { header, text: related.text, customFit: related.customFit };
    }

    if (query.type === "symbol" || query.type === "text" || query.type === "regex") {
      const isSymbol = query.type === "symbol";
      const symName = isSymbol ? query.pattern.trim() : "";
      if (isSymbol && !symName) {
        throw new Error(
          withValidationExample(
            "Symbol 'pattern' must be a non-empty identifier",
            TOOL_VALIDATION_EXAMPLES.batch_search,
          ),
        );
      }
      const summaryMode =
        query.outputMode === "count" || query.outputMode === "files_with_matches";
      const requestedMax = clampInt(query.maxResults, 1, 200, 40);
      const execQuery: SearchQuery = isSymbol
        ? {
            ...query,
            type: "regex",
            pattern: buildSymbolRegexPattern(symName),
            multiline: false,
            maxResults: summaryMode ? requestedMax : Math.max(requestedMax, 200),
            contextLines: 0,
          }
        : query.enclosing && !summaryMode
          ? { ...query, contextLines: 0 }
          : query;
      const res = await runContentSearch(execQuery, searchRoot, !isSymbol);
      const budgetNote = res.budgetExceeded ? "; scan budget reached — narrow 'path' or 'glob'" : "";
      const permNote = res.permissionDenied ? PERMISSION_DENIED_WARNING : "";
      if (summaryMode) {
        const body = res.files.map((fm) => {
          const displayFile = formatMatchedFileHeader(fm);
          return query.outputMode === "count"
            ? `${displayFile}: ${fm.count} ${!isSymbol && query.multiline ? "matches" : "matching lines"}`
            : displayFile;
        }).join("\n") || (res.budgetExceeded ? "(no matches before scan budget reached — narrow 'path' or 'glob')" : "(no matches)");
        const footer = res.truncated && res.files.length > 0
          ? `\n... [truncated; showing ${res.files.length} files${budgetNote}]`
          : "";
        return { header, text: `${header}\n${body}${footer}${permNote}${noteSuffix()}`, ...noteFit() };
      }
      if (query.enclosing) {
        const sec = await buildEnclosingSection({
          header,
          baseCwd,
          files: res.files,
          extractSymbols,
          ...(isSymbol
            ? {
                symbolMode: {
                  symbol: symName,
                  caseSensitive: query.caseSensitive !== false,
                  maxResults: requestedMax,
                },
              }
            : {}),
          scanTruncated: res.truncated,
          budgetExceeded: res.budgetExceeded,
          useOutlineCache: true,
        });
        return {
          header,
          text: `${sec.text}${permNote}${noteSuffix()}`,
          customFit: wrapCustomFitWithPermNote(sec.customFit, permNote),
          ...noteFit(),
        };
      }
      if (isSymbol) {
        const sec = buildSymbolSection({
          header,
          files: res.files,
          symbol: symName,
          caseSensitive: query.caseSensitive !== false,
          maxResults: requestedMax,
          scanTruncated: res.truncated,
          budgetExceeded: res.budgetExceeded,
          formatSnippet: formatLineSnippet,
        });
        return {
          header,
          text: `${sec.text}${permNote}`,
          customFit: wrapCustomFitWithPermNote(sec.customFit, permNote),
        };
      }
      const formattedBody =
        res.files.length === 0 && res.budgetExceeded
          ? "(no matches before scan budget reached — narrow 'path' or 'glob')"
          : formatFileMatches(res.files, res.totalMatches, res.truncated) +
            (res.budgetExceeded && res.files.length > 0
              ? "\n... [scan budget reached — narrow 'path' or 'glob']"
              : "");
      const text = `${header}\n${formattedBody}${permNote}${noteSuffix()}`;
      return {
        header,
        text,
        ...noteFit(),
        contentResult:
          res.files.length > 0
            ? {
                files: res.files,
                totalMatches: res.totalMatches,
                truncated: res.truncated,
                contextLines: clampInt(query.contextLines, 0, MAX_CONTEXT_LINES, 0),
                ...(res.permissionDenied ? { permissionDenied: true } : {}),
              }
            : undefined,
      };
    }

    throw new QuerySchemaError(
      withValidationExample(
        `Unsupported query type: ${String(query.type)}`,
        TOOL_VALIDATION_EXAMPLES.batch_search,
      ),
    );
  } catch (err) {
    return {
      header,
      text: `${header}\nERROR: ${err instanceof Error ? err.message : String(err)}`,
      ...(err instanceof QuerySchemaError ? { schemaError: true } : {}),
    };
  }
}

export type SearchEngineMode = "auto" | "rg" | "node" | "fff";

/**
 * Normalizes `AGY_FAST_SEARCH_ENGINE` (`auto` | `rg` | `node` | `fff`).
 * Unset or unrecognized values fail open to `"auto"`.
 */
export function parseSearchEngineMode(raw: string | undefined): SearchEngineMode {
  const norm = (raw ?? "").trim().toLowerCase();
  if (norm === "node" || norm === "rg" || norm === "auto" || norm === "fff") {
    return norm;
  }
  return "auto";
}

export async function runBatchSearch(
  input: BatchSearchInput,
  options: BatchSearchRuntimeOptions = {},
): Promise<{ text: string; isError: boolean }> {
  const parsedQueries = parseMaybeJsonArray(input?.queries);
  if (!parsedQueries.ok) {
    if (
      parsedQueries.kind === "corrupted_literal" ||
      (parsedQueries.kind === "wrong_type" &&
        (typeof input?.queries === "boolean" || input?.queries === null))
    ) {
      return {
        text: formatCorruptedArrayError({
          header: "Validation failed",
          toolName: "batch_search",
          items: [
            {
              label: "queries",
              value:
                parsedQueries.kind === "corrupted_literal" ? parsedQueries.value : input.queries,
              expected: "an array of query objects",
            },
          ],
          fallbackAdvice:
            "split into smaller queries or use a single compound read-only run_command.",
        }),
        isError: true,
      };
    }
    return {
      text: withValidationExample(
        "Error: 'queries' must be a non-empty array of search queries.",
        TOOL_VALIDATION_EXAMPLES.batch_search,
      ),
      isError: true,
    };
  }
  const rawQueries = parsedQueries.value;
  if (rawQueries.length === 0) {
    return {
      text: withValidationExample(
        "Error: 'queries' must be a non-empty array of search queries.",
        TOOL_VALIDATION_EXAMPLES.batch_search,
      ),
      isError: true,
    };
  }
  if (rawQueries.length > 20) {
    return {
      text: "Error: 'queries' supports at most 20 queries per call.",
      isError: true,
    };
  }

  const corruptedQueries: CorruptedItem[] = [];
  for (let i = 0; i < rawQueries.length; i++) {
    if (!isPlainObject(rawQueries[i])) {
      corruptedQueries.push({
        label: `queries[${i}]`,
        value: rawQueries[i],
        expected: "a query object ({ type, pattern, ... })",
      });
    }
  }
  if (corruptedQueries.length > 0) {
    return {
      text: formatCorruptedArrayError({
        header: "Validation failed",
        toolName: "batch_search",
        items: corruptedQueries,
        fallbackAdvice:
          "split into smaller queries or use a single compound read-only run_command.",
      }),
      isError: true,
    };
  }
  const queries = rawQueries as unknown as SearchQuery[];

  const baseCwd = resolvePath(input.cwd || process.cwd());
  try {
    const st = await fs.stat(baseCwd);
    if (!st.isDirectory()) {
      return { text: `Error: cwd is not a directory: ${baseCwd}`, isError: true };
    }
  } catch {
    return { text: `Error: cwd does not exist: ${baseCwd}`, isError: true };
  }

  const maxChars = clampInt(input.maxChars, 500, DEFAULT_INLINE_MAX_BYTES, 8_500);
  const maxBytes = DEFAULT_INLINE_MAX_BYTES;
  const needsTextSearch = queries.some(
    (q) =>
      q.type === "text" ||
      q.type === "regex" ||
      q.type === "symbol" ||
      q.type === "related",
  );
  const engineMode = parseSearchEngineMode(process.env.AGY_FAST_SEARCH_ENGINE);
  const useFff =
    engineMode === "fff" && !isFffDisabledForOneShotCli() && !options.forceNodeFallback;
  const useRg =
    engineMode !== "node" &&
    needsTextSearch &&
    !options.forceNodeFallback &&
    (await isRipgrepAvailable());

  const callTimeoutMs =
    options.callTimeoutMs !== undefined &&
    Number.isFinite(options.callTimeoutMs) &&
    options.callTimeoutMs > 0
      ? Math.max(1, Math.trunc(options.callTimeoutMs))
      : DEFAULT_BATCH_SEARCH_CALL_TIMEOUT_MS;
  const walkTimeoutMs =
    options.walkTimeoutMs !== undefined &&
    Number.isFinite(options.walkTimeoutMs) &&
    options.walkTimeoutMs > 0
      ? Math.max(1, Math.trunc(options.walkTimeoutMs))
      : DEFAULT_WALK_TIMEOUT_MS;
  const walkMaxDirs =
    options.walkMaxDirs !== undefined &&
    Number.isFinite(options.walkMaxDirs) &&
    options.walkMaxDirs > 0
      ? Math.max(1, Math.trunc(options.walkMaxDirs))
      : DEFAULT_WALK_MAX_DIRS;
  const walkQueryCount = queries.reduce((count, q) => {
    if (q.type === "glob" || q.type === "fuzzy") return count + 1;
    if (
      !useRg &&
      (q.type === "text" || q.type === "regex" || q.type === "symbol" || q.type === "related")
    ) {
      return count + 1;
    }
    return count;
  }, 0);
  const hasGlobFallbackCandidate =
    walkQueryCount === 1 &&
    queries.some(
      (q) =>
        q.type === "glob" &&
        typeof q.pattern === "string" &&
        buildGlobFallbackPlan(q.pattern.trim() || "**/*") !== null,
    );
  const budget: QueryBudgetContext = {
    callDeadline: Date.now() + callTimeoutMs,
    walkTimeoutMs,
    walkMaxDirs,
    ...(walkQueryCount >= 2 || hasGlobFallbackCandidate
      ? { dirCache: new Map<string, Promise<WalkDirEntry[] | null>>() }
      : {}),
    ...(walkQueryCount >= 1
      ? { ignoreCache: new Map<string, Promise<GitignoreRule[]>>() }
      : {}),
  };

  const executed = await Promise.all(
    queries.map((q, idx) =>
      executeSingleQuery(q, idx, baseCwd, useRg, budget, useFff ? "fff" : "auto"),
    ),
  );

  const separator = "\n\n";
  const rawSections = executed.map((e) => e.text);
  const joined = rawSections.join(separator);
  const joinedBytes = Buffer.byteLength(joined, "utf8");
  const sepChars = separator.length * Math.max(0, rawSections.length - 1);
  const sepBytes = Buffer.byteLength(separator, "utf8") * Math.max(0, rawSections.length - 1);
  const rawCharLens = rawSections.map((s) => s.length);
  const rawByteLens = rawSections.map((s) => Buffer.byteLength(s, "utf8"));

  const broadScanTip =
    '\n... [tip: for broad scans, use outputMode: "files_with_matches" or "count"]';
  const broadScanTipBytes = Buffer.byteLength(broadScanTip, "utf8");
  const overBaseChars = joined.length > maxChars;
  const overBaseBytes = joinedBytes > maxBytes;
  const hasBroadContentTruncation = executed.some(
    (ex) =>
      Boolean(ex.contentResult) &&
      ((ex.contentResult!.truncated && ex.contentResult!.totalMatches >= 40) ||
        ((overBaseChars || overBaseBytes) &&
          (ex.contentResult!.totalMatches >= 10 ||
            (ex.contentResult!.totalMatches >= 4 && ex.text.length >= 1200)))),
  );

  const renderFittedSections = (targetMaxChars: number, targetMaxBytes: number): string => {
    const overChars = joined.length > targetMaxChars;
    const overBytes = joinedBytes > targetMaxBytes;

    let finalSections = rawSections;
    if (overChars || overBytes) {
      const byteBudgets = overBytes
        ? computeWaterFillBudgets(rawByteLens, Math.max(0, targetMaxBytes - sepBytes))
        : rawByteLens.map(() => targetMaxBytes);
      const charBudgets = overChars
        ? computeWaterFillBudgets(rawCharLens, Math.max(0, targetMaxChars - sepChars))
        : computeWaterFillBudgets(
            rawCharLens.map((len, idx) =>
              rawByteLens[idx]! > byteBudgets[idx]! ? targetMaxChars : len,
            ),
            Math.max(0, targetMaxChars - sepChars),
          );

      finalSections = executed.map((ex, idx) => {
        const charBudget = charBudgets[idx] ?? 0;
        const byteBudget = byteBudgets[idx] ?? 0;
        if (rawCharLens[idx]! <= charBudget && rawByteLens[idx]! <= byteBudget) {
          return ex.text;
        }
        // The fff fallback diagnostic is one short sanitized line and must survive every
        // fitted branch under the shared output cap.
        const note = ex.fitNote ?? "";
        const noteChars = note.length;
        const noteBytes = Buffer.byteLength(note, "utf8");
        const hasRoomForNote = charBudget > noteChars && byteBudget > noteBytes;
        const fittedChars = hasRoomForNote ? charBudget - noteChars : charBudget;
        const fittedBytes = hasRoomForNote ? byteBudget - noteBytes : byteBudget;
        if (ex.customFit) {
          const fitted = ex.customFit(fittedChars, fittedBytes);
          if (fitted === null) return ex.text;
          return hasRoomForNote ? `${fitted}${note}` : fitted;
        }
        if (!ex.contentResult) {
          return ex.text;
        }
        const permNote = ex.contentResult.permissionDenied ? PERMISSION_DENIED_WARNING : "";
        const permNoteBytes = permNote ? Buffer.byteLength(permNote, "utf8") : 0;
        const reservePerm = Boolean(
          permNote && fittedChars > permNote.length && fittedBytes > permNoteBytes,
        );
        const budgeted = formatBudgetedContentSection({
          header: ex.header,
          files: ex.contentResult.files,
          totalMatches: ex.contentResult.totalMatches,
          maxResultsTruncated: ex.contentResult.truncated,
          contextLines: ex.contentResult.contextLines,
          charBudget: reservePerm ? fittedChars - permNote.length : fittedChars,
          byteBudget: reservePerm ? fittedBytes - permNoteBytes : fittedBytes,
        });
        const suffix = `${reservePerm ? permNote : ""}${hasRoomForNote ? note : ""}`;
        if (budgeted !== null) return `${budgeted}${suffix}`;
        if (ex.contentResult.contextLines > 0) {
          const matchOnlyFiles: FileMatches[] = ex.contentResult.files
            .map((fm) => ({
              ...fm,
              lines: fm.lines.filter((l) => l.isMatch),
            }))
            .filter((fm) => fm.lines.length > 0);
          if (matchOnlyFiles.length > 0) {
            return `${ex.header}\n${formatFileMatches(
              matchOnlyFiles,
              ex.contentResult.totalMatches,
              ex.contentResult.truncated,
            )}${suffix}`;
          }
        }
        return ex.text;
      });
    }

    // Allocate budget fairly across queries via water-filling within targetMaxChars & UTF-8 byte ceiling
    return fitSectionsToByteBudget(finalSections, targetMaxChars, targetMaxBytes, separator);
  };

  const hasInlineFilesModeHint = (text: string): boolean =>
    text.includes('use outputMode: "files_with_matches"]');

  const renderWithOptionalTip = (
    targetMaxChars: number,
    targetMaxBytes: number,
    allowShrinkForTip: boolean,
  ): string => {
    if (!allowShrinkForTip) {
      if (
        hasBroadContentTruncation &&
        !hasInlineFilesModeHint(initialFitted) &&
        initialFitted.length + broadScanTip.length <= targetMaxChars &&
        Buffer.byteLength(initialFitted, "utf8") + broadScanTipBytes <= targetMaxBytes
      ) {
        return `${initialFitted}${broadScanTip}`;
      }
      return initialFitted;
    }
    if (
      hasBroadContentTruncation &&
      targetMaxChars >= 400 + broadScanTip.length &&
      targetMaxBytes >= 400 + broadScanTipBytes
    ) {
      const fitted = renderFittedSections(
        targetMaxChars - broadScanTip.length,
        targetMaxBytes - broadScanTipBytes,
      );
      if (
        !hasInlineFilesModeHint(fitted) &&
        fitted.length + broadScanTip.length <= targetMaxChars &&
        Buffer.byteLength(fitted, "utf8") + broadScanTipBytes <= targetMaxBytes
      ) {
        return `${fitted}${broadScanTip}`;
      }
    }
    return renderFittedSections(targetMaxChars, targetMaxBytes);
  };

  const allSchemaErrors =
    executed.length > 0 && executed.every((ex) => ex.schemaError === true);

  const initialFitted = renderFittedSections(maxChars, maxBytes);
  const wasTruncated = overBaseChars || overBaseBytes || initialFitted !== joined;

  if (wasTruncated) {
    const spillContent = joined.endsWith("\n") ? joined : `${joined}\n`;
    const reservation = reserveSpill({
      tool: "batch_search",
      rawContent: spillContent,
      totalMaxChars: maxChars,
      totalMaxBytes: maxBytes,
      availableBodyChars: Math.max(0, maxChars - sepChars),
      availableBodyBytes: Math.max(0, maxBytes - sepBytes),
    });
    if (reservation) {
      const footer = reservation.commit();
      if (footer) {
        const reducedText = renderWithOptionalTip(
          maxChars - reservation.footerChars,
          maxBytes - reservation.footerBytes,
          true,
        );
        const withFooter = `${reducedText}${footer}`;
        if (
          withFooter.length <= maxChars &&
          Buffer.byteLength(withFooter, "utf8") <= maxBytes
        ) {
          return { text: withFooter, isError: allSchemaErrors };
        }
      }
    }
  }

  return {
    text: renderWithOptionalTip(maxChars, maxBytes, wasTruncated),
    isError: allSchemaErrors,
  };
}

function globTargetsDir(glob: string, dir: string): boolean {
  const normalized = glob
    .replace(/\\/g, "/")
    .replace(/(^|[,{])(?:\.\/)+/g, "$1");
  const escaped = dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[/,{])${escaped}(?:$|[/},])`).test(normalized);
}

function clampInt(val: unknown, min: number, max: number, fallback = min): number {
  const num =
    typeof val === "number"
      ? val
      : typeof val === "string" && val.trim() !== ""
        ? Number(val)
        : NaN;
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(num)));
}
