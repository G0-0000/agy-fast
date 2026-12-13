import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Lifecycle and dynamic-loading helpers for the experimental fff search engine.
 *
 * `@ff-labs/fff-node` is never imported statically and never becomes a runtime
 * dependency: the SDK is imported on first use only, after
 * `AGY_FAST_SEARCH_ENGINE=fff` selected the engine. The structural types below
 * mirror the small part of the SDK surface used by `batch_search` so this
 * project keeps compiling with zero installed dependencies.
 */

export interface FffFileItem {
  relativePath: string;
  fileName: string;
  size: number;
  modified: number;
}

export interface FffSearchResult {
  items: FffFileItem[];
  totalMatched: number;
  totalFiles: number;
}

export interface FffGrepMatch {
  relativePath: string;
  lineNumber: number;
  col: number;
  lineContent: string;
  matchRanges: Array<[number, number]>;
  contextBefore?: string[];
  contextAfter?: string[];
  isBinary: boolean;
}

export interface FffGrepResult {
  items: FffGrepMatch[];
  totalMatched: number;
  nextCursor: unknown;
  regexFallbackError?: string;
}

export interface FffGrepOptions {
  mode?: "plain" | "regex";
  smartCase?: boolean;
  maxFileSize?: number;
  maxMatchesPerFile?: number;
  pageSize?: number;
  beforeContext?: number;
  afterContext?: number;
  timeBudgetMs?: number;
  enforceTimeBudget?: boolean;
  cursor?: unknown;
}

export interface FffPageOptions {
  pageIndex?: number;
  pageSize?: number;
}

export type FffResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

export interface FffFinder {
  readonly isDestroyed: boolean;
  grep(query: string, options?: FffGrepOptions): FffResult<FffGrepResult>;
  glob(pattern: string, options?: FffPageOptions): FffResult<FffSearchResult>;
  fileSearch(query: string, options?: FffPageOptions): FffResult<FffSearchResult>;
  isScanning(): boolean;
  /** Filename-scan phase only. Never a content-readiness gate — see below. */
  waitForScan(timeoutMs?: number): Promise<FffResult<boolean>>;
  /**
   * Resolves `true` once the scan finished **and** the warmup (content indexing /
   * bigram) phase completed; `false` means the timeout expired first. `grep` only
   * searches indexed contents, so content queries are exact after this gate —
   * `waitForScan` alone can hand out a post-scan/pre-warmup finder that silently
   * misses matches.
   */
  waitForIndexReady(timeoutMs?: number): Promise<FffResult<boolean>>;
  destroy(): void;
}

interface FffSdk {
  FileFinder: {
    create(options: { basePath: string; aiMode?: boolean }): FffResult<FffFinder>;
  };
}

export type FffAcquireResult =
  | { ok: true; finder: FffFinder; root: string; scanCompleted: boolean }
  | { ok: false; error: string };

const DEFAULT_FFF_MODULE = "@ff-labs/fff-node";
const MAX_CACHED_FINDERS = 3;
const INDEX_READY_TIMEOUT_MS = 15_000;

// One-shot `--cli` runs must not keep an indexing watcher alive after the CLI
// result is printed. The flag is process-local and never touches
// AGY_FAST_SEARCH_ENGINE or any saved configuration.
let oneShotCliDisabled = false;

export function disableFffForOneShotCli(): void {
  oneShotCliDisabled = true;
}

export function isFffDisabledForOneShotCli(): boolean {
  return oneShotCliDisabled;
}

export function resolveFffModuleSpecifier(): string {
  const explicit = (process.env.AGY_FAST_FFF_MODULE ?? "").trim();
  return explicit || DEFAULT_FFF_MODULE;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function toImportSpecifier(specifier: string): string {
  // Absolute/relative filesystem paths become file URLs. Checked before the URL
  // scheme test so a Windows drive letter (`C:\ffi\fff.mjs`) is not read as a URL.
  if (
    path.isAbsolute(specifier) ||
    specifier.startsWith("./") ||
    specifier.startsWith("../") ||
    specifier.startsWith(".\\") ||
    specifier.startsWith("..\\")
  ) {
    return pathToFileURL(path.resolve(specifier)).href;
  }
  return specifier;
}

// Failed loads are cached per specifier so a missing or misconfigured SDK is
// imported at most once per process instead of retried on every query.
const sdkLoads = new Map<string, Promise<FffSdk>>();

async function loadFffSdk(specifier: string): Promise<FffSdk> {
  let load = sdkLoads.get(specifier);
  if (!load) {
    load = (async () => {
      let mod: unknown;
      try {
        mod = await import(toImportSpecifier(specifier));
      } catch (err) {
        throw new Error(`cannot import '${specifier}': ${errorMessage(err)}`);
      }
      const finder = (mod as { FileFinder?: { create?: unknown } } | null)?.FileFinder;
      if (!finder || typeof finder.create !== "function") {
        throw new Error(`module '${specifier}' does not export FileFinder.create()`);
      }
      return mod as FffSdk;
    })();
    sdkLoads.set(specifier, load);
  }
  return load;
}

interface FinderEntry {
  root: string;
  finder: FffFinder;
}

// Map iteration order doubles as the LRU order (least recently used first).
const finderCache = new Map<string, FinderEntry>();
const pendingCreations = new Map<string, Promise<FffAcquireResult>>();
let cacheGeneration = 0;

export function normalizeFffRoot(rootDir: string): string {
  return path.normalize(path.resolve(rootDir));
}

function destroyFinder(finder: FffFinder): void {
  try {
    if (!finder.isDestroyed) finder.destroy();
  } catch {
    // Best effort: the native side may already be released.
  }
}

function scanInProgress(finder: FffFinder): boolean {
  try {
    return finder.isScanning();
  } catch {
    return false;
  }
}

function evictLeastRecentlyUsed(): void {
  while (finderCache.size >= MAX_CACHED_FINDERS) {
    const oldestKey = finderCache.keys().next().value as string | undefined;
    if (oldestKey === undefined) return;
    const evicted = finderCache.get(oldestKey);
    finderCache.delete(oldestKey);
    if (evicted) destroyFinder(evicted.finder);
  }
}

/**
 * Returns a cached FileFinder for `rootDir`, coalescing concurrent creations for
 * the same normalized root so the directory index is built exactly once. Only a
 * finder whose index finished warming up is ever cached or handed out.
 */
export async function acquireFffFinder(
  rootDir: string,
  waitForReadyMs: number,
): Promise<FffAcquireResult> {
  const root = normalizeFffRoot(rootDir);
  const cached = finderCache.get(root);
  if (cached) {
    if (!cached.finder.isDestroyed) {
      finderCache.delete(root);
      finderCache.set(root, cached);
      return { ok: true, finder: cached.finder, root, scanCompleted: !scanInProgress(cached.finder) };
    }
    finderCache.delete(root);
  }
  const pending = pendingCreations.get(root);
  if (pending) return pending;
  const generation = cacheGeneration;
  const creation: Promise<FffAcquireResult> = createFinder(root, generation, waitForReadyMs).finally(
    () => {
      if (pendingCreations.get(root) === creation) pendingCreations.delete(root);
    },
  );
  pendingCreations.set(root, creation);
  return creation;
}

/**
 * Awaits full index readiness. Deliberately has no `waitForScan` fallback: a
 * finder whose index is not warm produces incomplete text/regex results, so an
 * unready SDK must fall back to `auto` instead of answering from a partial index.
 */
async function awaitIndexReady(
  finder: FffFinder,
  timeoutMs: number,
): Promise<FffResult<boolean>> {
  if (typeof finder.waitForIndexReady !== "function") {
    return { ok: false, error: "waitForIndexReady() is not exposed by the loaded SDK" };
  }
  try {
    const ready = await finder.waitForIndexReady(timeoutMs);
    if (!ready.ok) return { ok: false, error: ready.error };
    return { ok: true, value: ready.value === true };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

async function createFinder(
  root: string,
  generation: number,
  waitForReadyMs: number,
): Promise<FffAcquireResult> {
  const specifier = resolveFffModuleSpecifier();
  let sdk: FffSdk;
  try {
    sdk = await loadFffSdk(specifier);
  } catch (err) {
    return { ok: false, error: `fff SDK unavailable (${specifier}): ${errorMessage(err)}` };
  }
  if (generation !== cacheGeneration) {
    return { ok: false, error: "fff cache was destroyed while the SDK was loading" };
  }
  let created: FffResult<FffFinder>;
  try {
    created = sdk.FileFinder.create({ basePath: root, aiMode: true });
  } catch (err) {
    return { ok: false, error: `fff FileFinder.create() failed for ${root}: ${errorMessage(err)}` };
  }
  if (!created.ok) {
    return { ok: false, error: `fff FileFinder.create() failed for ${root}: ${created.error}` };
  }
  const finder = created.value;
  const readyTimeoutMs = Math.max(1, Math.min(INDEX_READY_TIMEOUT_MS, waitForReadyMs));
  const readiness = await awaitIndexReady(finder, readyTimeoutMs);
  if (generation !== cacheGeneration) {
    destroyFinder(finder);
    return { ok: false, error: "fff cache was destroyed while the index was warming up" };
  }
  if (!readiness.ok) {
    // Never cached and never queried: the per-query path falls back to `auto`.
    destroyFinder(finder);
    return { ok: false, error: `fff index readiness failed for ${root}: ${readiness.error}` };
  }
  if (!readiness.value) {
    destroyFinder(finder);
    return { ok: false, error: `fff index did not become ready for ${root} within ${readyTimeoutMs}ms` };
  }
  evictLeastRecentlyUsed();
  finderCache.set(root, { root, finder });
  return { ok: true, finder, root, scanCompleted: true };
}

/**
 * Synchronously destroy every cached fff finder (MCP signal/stdout/failsafe
 * funnels call this right before `process.exit`). Creations that are still
 * in flight destroy their finder when they finish instead of re-entering the
 * cache.
 */
export function destroyAllFffFinders(): void {
  cacheGeneration += 1;
  for (const entry of finderCache.values()) {
    destroyFinder(entry.finder);
  }
  finderCache.clear();
  pendingCreations.clear();
}