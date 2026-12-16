import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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
  closeLibrary?: () => void;
}

/** Handed to `withFffFinder` callbacks: normalized root plus warmup snapshot. */
export interface FffFinderLeaseContext {
  root: string;
  /** `false` when the filename scan was still running at hand-out time. */
  scanCompleted: boolean;
}

const DEFAULT_FFF_MODULE = "@ff-labs/fff-node";
const MAX_CACHED_FINDERS = 3;
const INDEX_READY_TIMEOUT_MS = 15_000;
/** Queries fall back to `auto` for this long after a write under their root. */
export const FFF_WRITE_DIRTY_MS = 500;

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

const requireFromHere = createRequire(import.meta.url);
const URL_SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*):/;

let moduleAnchor: string | null = null;

/**
 * Directory of the nearest `package.json` above this module. Relative
 * `AGY_FAST_FFF_MODULE` paths resolve against it, so `src/utils` (dev) and the
 * `dist/mcp-server.mjs` bundle share the plugin root instead of depending on
 * the host-chosen `process.cwd()`.
 */
function fffModuleAnchor(): string {
  if (moduleAnchor !== null) return moduleAnchor;
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  let dir = moduleDir;
  for (;;) {
    if (existsSync(path.join(dir, "package.json"))) {
      moduleAnchor = dir;
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      moduleAnchor = moduleDir;
      return moduleDir;
    }
    dir = parent;
  }
}

function toImportSpecifier(specifier: string): string {
  // A `file:` URL is already a valid import target.
  if (/^file:/i.test(specifier)) return specifier;

  const scheme = URL_SCHEME.exec(specifier)?.[1];
  // Single-letter schemes are Windows drive letters (`C:\ffi\fff.mjs`), not URLs.
  if (scheme && scheme.length >= 2) {
    throw new Error(`unsupported fff module URL scheme '${scheme.toLowerCase()}:'`);
  }

  if (
    path.isAbsolute(specifier) ||
    specifier.startsWith("./") ||
    specifier.startsWith("../") ||
    specifier.startsWith(".\\") ||
    specifier.startsWith("..\\")
  ) {
    const absolute = path.isAbsolute(specifier)
      ? specifier
      : path.resolve(fffModuleAnchor(), specifier);
    let resolved = absolute;
    try {
      // Directories resolve through their package.json (`main`/`exports`);
      // explicit files come back unchanged.
      resolved = requireFromHere.resolve(absolute);
    } catch {
      // Let import() report the missing path with its own error text.
    }
    return pathToFileURL(resolved).href;
  }

  // Bare package name (e.g. `@ff-labs/fff-node`): normal Node ESM resolution.
  return specifier;
}

// Failed loads are cached per specifier so a missing or misconfigured SDK is
// imported at most once per process instead of retried on every query. Fixing
// the module on disk therefore requires a new process (or a new specifier).
const sdkLoads = new Map<string, Promise<FffSdk>>();
// Distinct `closeLibrary` implementations of successfully loaded SDKs; shutdown
// closes each one at most once.
const loadedCloseFunctions = new Set<() => void>();

interface FffModuleNamespace {
  FileFinder?: { create?: unknown };
  closeLibrary?: unknown;
  default?: { FileFinder?: { create?: unknown }; closeLibrary?: unknown };
}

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
      // CJS packages (`module.exports`/`export =`) surface FileFinder under `default`.
      const ns = (mod ?? {}) as FffModuleNamespace;
      const fileFinder = ns.FileFinder ?? ns.default?.FileFinder;
      if (!fileFinder || typeof fileFinder.create !== "function") {
        throw new Error(`module '${specifier}' does not export FileFinder.create()`);
      }
      const sdk: FffSdk = { FileFinder: fileFinder as FffSdk["FileFinder"] };
      const closeLibrary = ns.closeLibrary ?? ns.default?.closeLibrary;
      if (typeof closeLibrary === "function") {
        const close = closeLibrary as () => void;
        sdk.closeLibrary = close;
        loadedCloseFunctions.add(close);
      }
      return sdk;
    })();
    sdkLoads.set(specifier, load);
  }
  return load;
}

interface FinderEntry {
  root: string;
  realRoot: string | null;
  finder: FffFinder;
  /** Number of scoped leases currently holding this finder. */
  inUse: number;
  /** Removed from the cache; destroyed when the last lease releases. */
  retired: boolean;
}

interface PendingCreation {
  waiters: number;
  promise: Promise<FffLeaseAcquisition>;
  /**
   * Realpath spelling of the root, resolved when the record was registered, so a
   * write during the warmup window matches even before the finder exists.
   */
  realRoot: string | null;
  /** Set synchronously when the finder is cached, before the promise resolves. */
  entry?: FinderEntry;
}

type FffLeaseAcquisition =
  | { ok: true; entry: FinderEntry }
  | { ok: false; error: string };

// Map iteration order doubles as the LRU order (least recently used first).
const finderCache = new Map<string, FinderEntry>();
// Retired finders still on lease: destroyed on the final release, never earlier.
const retiring = new Set<FinderEntry>();
const pendingCreations = new Map<string, PendingCreation>();
// Roots written since their finder was cached: queries fall back to auto until expiry.
const dirtyRoots = new Map<string, number>();
// Per-root write generation; guards creations that started before a write.
const rootWriteEpoch = new Map<string, number>();
let cacheGeneration = 0;

export function normalizeFffRoot(rootDir: string): string {
  const resolved = path.normalize(path.resolve(rootDir));
  // Windows paths are case-insensitive: one spelling per root keeps the LRU and
  // the dirty bookkeeping from splitting one directory into several entries.
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Resolves the realpath spelling of a root synchronously, at registration time.
 * The SDK's async `realpath` was too late: writes landing during the warmup
 * window must find the pending root through its realpath spelling as well.
 * `null` means the root itself cannot be resolved (write targets then only match
 * the caller's spelling, which is the pre-existing behaviour for such roots).
 */
function resolveRealRootSync(root: string): string | null {
  try {
    return normalizeFffRoot(realpathSync(root));
  } catch {
    return null;
  }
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

function isPathUnderRoot(normTarget: string, normRoot: string): boolean {
  return (
    normTarget === normRoot ||
    normTarget.startsWith(normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`)
  );
}

function dirtyReason(root: string): string {
  return `fff index for '${root}' is refreshing after a recent write; using auto`;
}

function retireEntry(root: string, entry: FinderEntry): void {
  finderCache.delete(root);
  if (entry.inUse === 0) {
    destroyFinder(entry.finder);
    return;
  }
  entry.retired = true;
  retiring.add(entry);
}

function releaseLease(entry: FinderEntry): void {
  if (entry.inUse > 0) entry.inUse -= 1;
  if (entry.retired && entry.inUse === 0) {
    destroyFinder(entry.finder);
    retiring.delete(entry);
  }
}

function evictLeastRecentlyUsed(): void {
  while (finderCache.size >= MAX_CACHED_FINDERS) {
    const oldestKey = finderCache.keys().next().value as string | undefined;
    if (oldestKey === undefined) return;
    const evicted = finderCache.get(oldestKey);
    if (!evicted) {
      finderCache.delete(oldestKey);
      continue;
    }
    // A leased finder is retired, not destroyed: the query holding it keeps a
    // live native object and the destroy happens on its final release.
    retireEntry(oldestKey, evicted);
  }
}

function acquireLease(root: string, waitForReadyMs: number): Promise<FffLeaseAcquisition> {
  const cached = finderCache.get(root);
  if (cached) {
    if (!cached.finder.isDestroyed) {
      cached.inUse += 1;
      finderCache.delete(root);
      finderCache.set(root, cached);
      return Promise.resolve({ ok: true, entry: cached });
    }
    finderCache.delete(root);
  }
  const pending = pendingCreations.get(root);
  if (pending) {
    const pendingEntry = pending.entry;
    if (pendingEntry) {
      // The creation already cached its finder but the pending record is still
      // visible: count this late joiner synchronously as a lease and refresh the
      // LRU position the join just used.
      pendingEntry.inUse += 1;
      if (finderCache.get(root) === pendingEntry) {
        finderCache.delete(root);
        finderCache.set(root, pendingEntry);
      }
      return Promise.resolve({ ok: true, entry: pendingEntry });
    }
    pending.waiters += 1;
    return pending.promise;
  }
  const generation = cacheGeneration;
  const writeEpoch = rootWriteEpoch.get(root) ?? 0;
  // Resolved before the record is registered: every waiter coalesced onto this
  // record reuses this value, and invalidation sees it immediately.
  const realRoot = resolveRealRootSync(root);
  const creation = createFinder(root, generation, writeEpoch, waitForReadyMs, realRoot);
  const record: PendingCreation = { waiters: 1, promise: creation, realRoot };
  pendingCreations.set(root, record);
  const clearRecord = (): void => {
    if (pendingCreations.get(root) === record) pendingCreations.delete(root);
  };
  void creation.then(clearRecord, clearRecord);
  return creation;
}

/**
 * Runs `fn` while holding a scoped lease on the cached `FileFinder` for
 * `rootDir`. Exactly one reference is held for the callback's duration: LRU
 * eviction and cache teardown retire the finder instead of destroying it
 * synchronously, and the final release performs the deferred destroy.
 *
 * `ok: false` means the caller must fall back to the `auto` engine (dirty write
 * window, missing SDK, create/readiness failure, or a cache-reset race); the
 * error string is the diagnostic reason.
 */
export async function withFffFinder<T>(
  rootDir: string,
  waitForReadyMs: number,
  fn: (finder: FffFinder, ctx: FffFinderLeaseContext) => Promise<T> | T,
): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  const root = normalizeFffRoot(rootDir);
  const dirtyUntil = dirtyRoots.get(root);
  if (dirtyUntil !== undefined) {
    if (Date.now() < dirtyUntil) return { ok: false, error: dirtyReason(root) };
    // The window expired: the next finder indexes the post-write files.
    dirtyRoots.delete(root);
  }
  const acquired = await acquireLease(root, waitForReadyMs);
  if (!acquired.ok) return { ok: false, error: acquired.error };
  const entry = acquired.entry;
  try {
    // Snapshot at hand-out time: a scan still running means the native pages may
    // be incomplete even though the content index reported ready.
    const scanCompleted = !scanInProgress(entry.finder);
    const value = await fn(entry.finder, { root, scanCompleted });
    return { ok: true, value };
  } finally {
    releaseLease(entry);
  }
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
  writeEpoch: number,
  waitForReadyMs: number,
  // One realpath per root, already resolved at registration time: apply_edits
  // passes realpath'd write targets, so the dirty check must know both spellings.
  realRoot: string | null,
): Promise<FffLeaseAcquisition> {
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
  if ((rootWriteEpoch.get(root) ?? 0) !== writeEpoch) {
    // A write landed under this root while the index was warming up: the finder
    // may hold the pre-write index, so never cache it.
    destroyFinder(finder);
    return { ok: false, error: dirtyReason(root) };
  }
  const pending = pendingCreations.get(root);
  // Count every registered waiter up front: they hold a reference before their
  // microtask resumes, so an immediate eviction cannot destroy this finder.
  const waiters = pending?.waiters ?? 1;
  evictLeastRecentlyUsed();
  const entry: FinderEntry = { root, realRoot, finder, inUse: waiters, retired: false };
  finderCache.set(root, entry);
  if (pending) pending.entry = entry;
  return { ok: true, entry };
}

/**
 * Marks every cached/pending fff root that contains one of the written paths as
 * dirty: its finder is retired immediately (destroyed once its last lease ends)
 * and queries fall back to `auto` until `dirtyMs` elapses. The next acquisition
 * after the window creates a fresh finder, which indexes the post-write files —
 * invalidation never rebuilds or rescans eagerly.
 *
 * `absPaths` are expected in realpath spelling: `apply_edits` canonicalizes write
 * targets with `fs.realpath` before calling this, so a root reached through a
 * symlink still matches through its stored realpath.
 */
export function invalidateFffRootsForPaths(
  absPaths: readonly string[],
  dirtyMs: number = FFF_WRITE_DIRTY_MS,
): void {
  if (absPaths.length === 0) return;
  const targets = absPaths.map((absPath) => normalizeFffRoot(absPath));
  const isUnderAnyTarget = (root: string, realRoot: string | null): boolean =>
    targets.some(
      (target) =>
        isPathUnderRoot(target, root) ||
        (realRoot !== null && isPathUnderRoot(target, realRoot)),
    );
  const hits: string[] = [];
  for (const [root, entry] of finderCache) {
    if (isUnderAnyTarget(root, entry.realRoot)) hits.push(root);
  }
  for (const [root, record] of pendingCreations) {
    if (!hits.includes(root) && isUnderAnyTarget(root, record.realRoot)) hits.push(root);
  }
  if (hits.length === 0) return;
  const expiresAt = Date.now() + Math.max(0, dirtyMs);
  for (const root of hits) {
    rootWriteEpoch.set(root, (rootWriteEpoch.get(root) ?? 0) + 1);
    dirtyRoots.set(root, expiresAt);
    const entry = finderCache.get(root);
    if (entry) retireEntry(root, entry);
  }
}

/**
 * Retires every cached fff finder and clears the dirty/epoch state. Idle finders
 * are destroyed synchronously; leased ones when their final lease releases.
 * Creations in flight fail their generation check instead of re-entering the
 * cache. Never closes the native library — see `shutdownFffFinders`.
 */
export function destroyAllFffFinders(): void {
  cacheGeneration += 1;
  for (const [root, entry] of finderCache) {
    retireEntry(root, entry);
  }
  pendingCreations.clear();
  dirtyRoots.clear();
  rootWriteEpoch.clear();
}

/** Test-only: deterministic reset of the one-shot flag, cache, leases and dirty windows. */
export function resetFffStateForTests(): void {
  destroyAllFffFinders();
  oneShotCliDisabled = false;
}

/**
 * MCP exit funnel: retires all finders and closes the native library only when
 * nothing is leased or being created. Closing while a query still runs would
 * release memory the native finder is using, so those processes let the OS
 * reclaim it on exit instead.
 */
export function shutdownFffFinders(): void {
  const creationsInFlight = pendingCreations.size;
  destroyAllFffFinders();
  if (retiring.size > 0 || creationsInFlight > 0) return;
  for (const close of loadedCloseFunctions) {
    try {
      close();
    } catch {
      // Best effort: a failing native close must not block process exit.
    }
  }
  loadedCloseFunctions.clear();
}