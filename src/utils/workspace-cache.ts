import { promises as fs, type Stats } from "node:fs";
import path from "node:path";
import type { SymbolEntry } from "../tools/outliners/types.js";
import { invalidateFffRootsForPaths } from "./fff-search.js";
import { walkFiles, type TextFileEncoding } from "./fs-utils.js";

export const OUTLINE_CACHE_MAX_ENTRIES = 256;
export const FILE_INDEX_CACHE_MAX_WORKSPACES = 4;
export const FILE_INDEX_CACHE_TTL_MS = 5_000;
export const FILE_INDEX_MAX_FILES = 15_000;
export const FILE_INDEX_MAX_DIRS = 2_000;

export interface CachedOutlineEntry {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ino: number;
  dev: number;
  lineCount: number;
  encoding: TextFileEncoding;
  symbols: SymbolEntry[];
}

export interface CachedFileIndex {
  rootDir: string;
  realRootDir?: string;
  includeHidden: boolean;
  respectGitignore?: boolean;
  files: string[];
  truncated: boolean;
  timedOut: boolean;
  dirsTruncated: boolean;
  createdAtMs: number;
}

const outlineCache = new Map<string, CachedOutlineEntry>();
const fileIndexCache = new Map<string, CachedFileIndex>();
const inFlightFileIndex = new Map<string, Promise<CachedFileIndex>>();
let fileIndexGeneration = 0;

function normalizeCachePath(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function normalizeInvalidationPath(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" || process.platform === "darwin"
    ? resolved.toLowerCase()
    : resolved;
}

export function getWorkspaceFileIndexGeneration(): number {
  return fileIndexGeneration;
}

function fileIndexKey(
  rootDir: string,
  includeHidden: boolean,
  respectGitignore = false,
): string {
  return `${normalizeCachePath(rootDir)}\0${includeHidden ? "1" : "0"}\0${respectGitignore ? "1" : "0"}`;
}

function statMatchesOutline(stat: Stats, entry: CachedOutlineEntry): boolean {
  if (
    stat.mtimeMs !== entry.mtimeMs ||
    stat.ctimeMs !== entry.ctimeMs ||
    stat.size !== entry.size
  ) {
    return false;
  }
  if (entry.ino !== 0 && stat.ino !== entry.ino) return false;
  if (entry.dev !== 0 && stat.dev !== entry.dev) return false;
  return true;
}

/**
 * Looks up a cached symbol outline validated strictly against the file's live
 * `fs.Stats` fingerprint (`mtimeMs`, `ctimeMs`, `size`, `ino`, `dev`).
 */
export function getCachedOutline(
  absPath: string,
  stat: Stats,
): CachedOutlineEntry | null {
  const key = normalizeCachePath(absPath);
  const entry = outlineCache.get(key);
  if (!entry) return null;
  if (!statMatchesOutline(stat, entry)) {
    outlineCache.delete(key);
    return null;
  }
  // Refresh LRU recency
  outlineCache.delete(key);
  outlineCache.set(key, entry);
  return entry;
}

/**
 * Stores a lightweight outline (symbol entries + line count + encoding; never full text)
 * in the bounded LRU cache.
 */
export function setCachedOutline(
  absPath: string,
  stat: Stats,
  data: {
    lineCount: number;
    encoding: TextFileEncoding;
    symbols: SymbolEntry[];
  },
): void {
  const key = normalizeCachePath(absPath);
  if (outlineCache.has(key)) {
    outlineCache.delete(key);
  } else if (outlineCache.size >= OUTLINE_CACHE_MAX_ENTRIES) {
    const oldestKey = outlineCache.keys().next().value;
    if (oldestKey !== undefined) {
      outlineCache.delete(oldestKey);
    }
  }
  outlineCache.set(key, {
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    size: stat.size,
    ino: typeof stat.ino === "number" ? stat.ino : 0,
    dev: typeof stat.dev === "number" ? stat.dev : 0,
    lineCount: data.lineCount,
    encoding: data.encoding,
    symbols: data.symbols,
  });
}

export function invalidateCachedOutline(absPath: string): void {
  const key = normalizeCachePath(absPath);
  outlineCache.delete(key);
  if (process.platform === "darwin") {
    const lower = key.toLowerCase();
    for (const cachedKey of outlineCache.keys()) {
      if (cachedKey.toLowerCase() === lower) {
        outlineCache.delete(cachedKey);
      }
    }
  }
}

function isPathUnderRoot(normTarget: string, normRoot: string): boolean {
  return (
    normTarget === normRoot ||
    normTarget.startsWith(normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`)
  );
}

/**
 * Invalidates any cached workspace file index whose root contains `absPath`
 * (or matches it). Increments `fileIndexGeneration` to prevent in-flight scans
 * started prior to this write from committing stale snapshots.
 */
export function invalidateWorkspaceFileIndexForPath(absPath: string): void {
  fileIndexGeneration++;
  const normTarget = normalizeInvalidationPath(absPath);
  for (const [key, entry] of fileIndexCache.entries()) {
    const normRoot = normalizeInvalidationPath(entry.rootDir);
    const normRealRoot = entry.realRootDir
      ? normalizeInvalidationPath(entry.realRootDir)
      : null;
    if (
      isPathUnderRoot(normTarget, normRoot) ||
      (normRealRoot !== null && isPathUnderRoot(normTarget, normRealRoot))
    ) {
      fileIndexCache.delete(key);
    }
  }
}

function isIgnoreConfigBasename(filePath: string): boolean {
  const base = path.basename(filePath);
  return base === ".gitignore" || base === ".ignore" || base === ".rgignore";
}

/** Convenience hook invoked by `apply_edits` after committing files to disk. */
export function invalidateCachesAfterWrite(
  writtenAbsPaths: readonly string[],
  createdAny: boolean,
): void {
  // fff indexes are content snapshots too: retire affected roots so the queries
  // that follow a write fall back to `auto` instead of reading a stale index.
  invalidateFffRootsForPaths(writtenAbsPaths);
  for (const p of writtenAbsPaths) {
    invalidateCachedOutline(p);
    if (createdAny || isIgnoreConfigBasename(p)) {
      invalidateWorkspaceFileIndexForPath(p);
    }
  }
}

export function getCachedWorkspaceFileIndex(
  rootDir: string,
  includeHidden = false,
  nowMs = Date.now(),
  ttlMs = FILE_INDEX_CACHE_TTL_MS,
  respectGitignore = false,
): CachedFileIndex | null {
  const key = fileIndexKey(rootDir, includeHidden, respectGitignore);
  const entry = fileIndexCache.get(key);
  if (!entry) return null;
  if (nowMs - entry.createdAtMs > ttlMs) {
    fileIndexCache.delete(key);
    return null;
  }
  // Refresh LRU recency
  fileIndexCache.delete(key);
  fileIndexCache.set(key, entry);
  return entry;
}

export function storeWorkspaceFileIndex(
  entry: CachedFileIndex,
  expectedGeneration?: number,
): void {
  // Never poison the shared cache with a truncated, timed-out, or superseded scan
  if (entry.truncated || entry.timedOut || entry.dirsTruncated) return;
  if (expectedGeneration !== undefined && expectedGeneration !== fileIndexGeneration) {
    return;
  }
  const key = fileIndexKey(
    entry.rootDir,
    entry.includeHidden,
    entry.respectGitignore ?? false,
  );
  if (fileIndexCache.has(key)) {
    fileIndexCache.delete(key);
  } else if (fileIndexCache.size >= FILE_INDEX_CACHE_MAX_WORKSPACES) {
    const oldestKey = fileIndexCache.keys().next().value;
    if (oldestKey !== undefined) {
      fileIndexCache.delete(oldestKey);
    }
  }
  fileIndexCache.set(key, entry);
}

export interface WorkspaceFileIndexOptions {
  includeHidden?: boolean;
  respectGitignore?: boolean;
  maxFiles?: number;
  maxDirs?: number;
  timeoutMs?: number;
  ttlMs?: number;
}

/**
 * Returns a cached workspace relative file list (POSIX) within TTL, or runs a
 * bounded walk and caches clean completions for fast subsequent lookups.
 */
export async function getOrBuildWorkspaceFileIndex(
  rootDir: string,
  options: WorkspaceFileIndexOptions = {},
): Promise<CachedFileIndex> {
  const resolvedRoot = path.resolve(rootDir);
  const includeHidden = options.includeHidden ?? false;
  const respectGitignore = options.respectGitignore ?? false;
  const ttlMs = options.ttlMs ?? FILE_INDEX_CACHE_TTL_MS;
  const cached = getCachedWorkspaceFileIndex(
    resolvedRoot,
    includeHidden,
    Date.now(),
    ttlMs,
    respectGitignore,
  );
  if (cached) return cached;

  const maxFiles = Math.min(options.maxFiles ?? FILE_INDEX_MAX_FILES, FILE_INDEX_MAX_FILES);
  const maxDirs = Math.min(options.maxDirs ?? FILE_INDEX_MAX_DIRS, FILE_INDEX_MAX_DIRS);
  const timeoutMs = options.timeoutMs ?? 80;

  const baseKey = fileIndexKey(resolvedRoot, includeHidden, respectGitignore);
  const inFlightKey = `${baseKey}\0${maxFiles}\0${maxDirs}`;
  const existing = inFlightFileIndex.get(inFlightKey);
  if (existing) return existing;

  const startGen = fileIndexGeneration;
  const promise = (async (): Promise<CachedFileIndex> => {
    try {
      const [st, realRootDir] = await Promise.all([
        fs.stat(resolvedRoot),
        fs.realpath(resolvedRoot).catch(() => resolvedRoot),
      ]);
      if (!st.isDirectory()) {
        return {
          rootDir: resolvedRoot,
          realRootDir,
          includeHidden,
          files: [],
          truncated: false,
          timedOut: false,
          dirsTruncated: false,
          createdAtMs: Date.now(),
        };
      }
      const walked = await walkFiles(resolvedRoot, {
        maxFiles,
        maxDirs,
        includeHidden,
        respectGitignore,
        timeoutMs,
      });
      const index: CachedFileIndex = {
        rootDir: resolvedRoot,
        realRootDir,
        includeHidden,
        respectGitignore,
        files: walked.files,
        truncated: walked.truncated,
        timedOut: Boolean(walked.timedOut),
        dirsTruncated: Boolean(walked.dirsTruncated),
        createdAtMs: Date.now(),
      };
      storeWorkspaceFileIndex(index, startGen);
      return index;
    } catch {
      return {
        rootDir: resolvedRoot,
        includeHidden,
        files: [],
        truncated: false,
        timedOut: false,
        dirsTruncated: false,
        createdAtMs: Date.now(),
      };
    }
  })();

  inFlightFileIndex.set(inFlightKey, promise);
  try {
    return await promise;
  } finally {
    if (inFlightFileIndex.get(inFlightKey) === promise) {
      inFlightFileIndex.delete(inFlightKey);
    }
  }
}

export function clearWorkspaceCaches(): void {
  fileIndexGeneration++;
  outlineCache.clear();
  fileIndexCache.clear();
  inFlightFileIndex.clear();
}

export function getWorkspaceCacheStats(): { outlines: number; fileIndexes: number } {
  return {
    outlines: outlineCache.size,
    fileIndexes: fileIndexCache.size,
  };
}
