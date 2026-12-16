import { isUtf8 } from "node:buffer";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  buildGlobFallbackPlan,
  clampInt,
  type FileMatches,
  fileTypeMatcher,
  formatGlobWalkResult,
  getRemainingMs,
  globTargetsDir,
  isNoiseExcludedBasename,
  MAX_CONTEXT_LINES,
  normalizeGlobPattern,
  type QueryBudgetContext,
  relativeFile,
  resolveFileTypeGlobs,
  resolveNoiseExcludeFlags,
  type SearchLine,
  type SearchQuery,
  selectKeptFileLines,
  shouldIncludeHidden,
} from "./batch-search-shared.js";
import { withFffFinder, type FffResult, type FffSearchResult } from "./fff-search.js";
import { DEFAULT_IGNORE_DIRS, globToRegExp, isLikelyBinary, toPosixPath } from "./fs-utils.js";

/**
 * fff query adapters for `batch_search`.
 *
 * Every adapter maps an agy-fast query onto one native `FileFinder` call and
 * returns either the rendered result or a short reason for the caller to fall
 * back to the `auto` engine. Nothing here throws: a failure is always
 * `{ ok: false, reason }`.
 */

const FFF_MAX_FILE_BYTES = 2 * 1024 * 1024;
const FFF_GLOB_PAGE_SIZE = 500;
const FFF_GLOB_MAX_PAGES = 40;
/** Hard cap on native content pages fetched for one text/regex query. */
const FFF_CONTENT_MAX_PAGES = 4;
const FFF_SCAN_WAIT_TIMEOUT_MS = 15_000;

export type FffQueryOutcome<T> = { ok: true; value: T } | { ok: false; reason: string };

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

export async function runTextOrRegexWithFff(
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

export async function runGlobQueryWithFff(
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

export async function runFuzzyQueryWithFff(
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