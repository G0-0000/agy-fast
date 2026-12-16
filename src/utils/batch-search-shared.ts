import { promises as fs } from "node:fs";
import path from "node:path";
import {
  globToRegExp,
  toPosixPath,
  type TextFileEncoding,
  type WalkDirEntry,
} from "./fs-utils.js";
import type { GitignoreRule } from "./gitignore.js";

/**
 * Neutral helpers shared by every `batch_search` engine: the `auto` path
 * (ripgrep / Node walk) in the `batch_search` tool and the fff adapters in
 * `utils/fff-adapter.ts`.
 *
 * Nothing here may import from the `tools/` layer: the import graph stays acyclic —
 * node → gitignore → fs-utils → {batch-search-shared, fff-search} →
 * fff-adapter → batch-search → {mcp-server, cli-runner}.
 */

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

export const MAX_CONTEXT_LINES = 20;

export interface QueryBudgetContext {
  callDeadline: number;
  walkTimeoutMs: number;
  walkMaxDirs: number;
  dirCache?: Map<string, Promise<WalkDirEntry[] | null>>;
  ignoreCache?: Map<string, Promise<GitignoreRule[]>>;
}

export function getRemainingMs(deadline: number): number {
  return Math.max(0, deadline - Date.now());
}

export const FILE_TYPE_GLOBS: Record<string, string[]> = {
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

export function resolveFileTypeGlobs(fileType?: string | null): string[] | null {
  if (fileType === undefined || fileType === null) return null;
  if (typeof fileType !== "string") throw new Error("fileType must be a string");
  const key = fileType.trim().toLowerCase().replace(/^\./, "");
  if (!key) return null;
  const mapped = FILE_TYPE_GLOBS[key];
  if (Object.hasOwn(FILE_TYPE_GLOBS, key)) return mapped!;
  if (/^[a-z0-9]+$/i.test(key)) return [`*.${key}`];
  throw new Error(`Unsupported fileType '${fileType}'`);
}

export function fileTypeMatcher(fileType?: string): (file: string) => boolean {
  const matchers = (resolveFileTypeGlobs(fileType) ?? []).map(globToRegExp);
  return (file) => matchers.length === 0 || matchers.some((matcher) => matcher.test(path.basename(file)));
}

export interface SearchLine {
  lineNumber: number;
  text: string;
  isMatch: boolean;
  matchStart?: number;
  matchEnd?: number;
}

export interface FileMatches {
  file: string;
  lines: SearchLine[];
  count?: number;
  encoding?: TextFileEncoding;
}

/**
 * Keeps matched lines in line order up to `budget`, plus the context lines that
 * belong to kept matches (`contextLines` before/after each kept line).
 */
export function selectKeptFileLines(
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

export function patternTargetsHiddenPath(raw?: string): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("!")) return false;
  const norm = trimmed.replace(/\\/g, "/");
  return /(?:^|[/{,(\s])\.(?!\.?(?:\/|$|,|\}|\)|\s))/.test(norm);
}

export function shouldIncludeHidden(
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

export function globTargetsLockfiles(glob: string): boolean {
  return /(?:^|[^a-z0-9])lock(?:file|b|\b(?![/\\]))/i.test(glob);
}

export function globTargetsMinified(glob: string): boolean {
  return /\.min(?:\.|[*?[{}]|,|$)|\.\{(?:[^}]*,)?min(?:\.|[*?[{]|(?=[,}]))/i.test(glob);
}

export function globTargetsSourcemaps(glob: string): boolean {
  return /\.map(?:[^a-z0-9]|$)|\.\{(?:[^}]*,)?map(?:[*?[{]|(?=[,}]))/i.test(glob);
}

export interface NoiseExcludeFlags {
  excludeLockfiles: boolean;
  excludeMinified: boolean;
  excludeSourcemaps: boolean;
}

export function resolveNoiseExcludeFlags(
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

export function isNoiseExcludedBasename(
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

export interface GlobFallbackPlan {
  match: (relPosix: string, base: string) => boolean;
  matchedNote: string;
  emptyMessage: string;
}

/** Mirrors `globToRegExp`'s normalization so every glob decision sees one spelling. */
export function normalizeGlobPattern(pattern: string): string {
  return pattern
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\*{3,}/g, "**")
    .replace(/(?:\*\*\/)+/g, "**/");
}

export function buildGlobFallbackPlan(pattern: string): GlobFallbackPlan | null {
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

export async function formatGlobWalkResult(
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

export function relativeFile(baseCwd: string, file: string): string {
  return toPosixPath(path.relative(baseCwd, path.resolve(baseCwd, file))) || path.basename(file);
}

export function globTargetsDir(glob: string, dir: string): boolean {
  const normalized = glob
    .replace(/\\/g, "/")
    .replace(/(^|[,{])(?:\.\/)+/g, "$1");
  const escaped = dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[/,{])${escaped}(?:$|[/},])`).test(normalized);
}

export function clampInt(val: unknown, min: number, max: number, fallback = min): number {
  const num =
    typeof val === "number"
      ? val
      : typeof val === "string" && val.trim() !== ""
        ? Number(val)
        : NaN;
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(num)));
}