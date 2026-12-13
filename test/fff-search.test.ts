import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, describe, it } from "node:test";
import { runBatchSearch } from "../src/tools/batch-search.js";
import {
  destroyAllFffFinders,
  disableFffForOneShotCli,
  isFffDisabledForOneShotCli,
  normalizeFffRoot,
  resolveFffModuleSpecifier,
} from "../src/utils/fff-search.js";

const FAKE_FFF_SOURCE = String.raw`
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

export const state = { created: [], destroyed: [], calls: [], nextId: 1 };

function fakeMode() {
  return process.env.AGY_FAST_FFF_FAKE || "ok";
}

function walkSync(dir, root, out) {
  const entries = readdirSync(dir, { withFileTypes: true }).sort(function (a, b) {
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  for (const entry of entries) {
    if (entry.name === ".git") continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) walkSync(abs, root, out);
    else if (entry.isFile()) out.push(path.relative(root, abs).split(path.sep).join("/"));
  }
  return out;
}

const GLOB_SPECIALS = new Set([".", "+", "^", "$", "{", "}", "(", ")", "|", "[", "]", "\\"]);

function globToRegex(pattern) {
  let out = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        i += 1;
        if (pattern[i + 1] === "/") {
          i += 1;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else {
      out += GLOB_SPECIALS.has(ch) ? "\\" + ch : ch;
    }
  }
  return new RegExp(out + "$");
}

function fileItem(rel) {
  return { relativePath: rel, fileName: rel.split("/").pop(), size: 0, modified: 0 };
}

function grepSync(basePath, query, opts) {
  const mode = opts.mode === "regex" ? "regex" : "plain";
  let re = null;
  if (mode === "regex") {
    try {
      re = new RegExp(query);
    } catch (err) {
      return { ok: false, error: "invalid regex: " + err.message };
    }
  }
  const before = Math.max(0, opts.beforeContext || 0);
  const after = Math.max(0, opts.afterContext || 0);
  const files = walkSync(basePath, basePath, []);
  const items = [];
  let totalMatched = 0;
  for (const rel of files) {
    let content = null;
    try {
      content = readFileSync(path.join(basePath, rel), "utf8");
    } catch {
      content = null;
    }
    if (content === null) continue;
    const lines = content.replace(/\r\n/g, "\n").split("\n");
    let perFile = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      let idx = -1;
      let len = 0;
      if (mode === "plain") {
        idx = line.indexOf(query);
        len = query.length;
      } else {
        const m = re.exec(line);
        if (m) {
          idx = m.index;
          len = m[0].length;
          if (len === 0) len = 1;
        }
      }
      if (idx < 0) continue;
      totalMatched += 1;
      if (opts.maxMatchesPerFile && perFile >= opts.maxMatchesPerFile) continue;
      perFile += 1;
      const startByte = Buffer.byteLength(line.slice(0, idx), "utf8");
      items.push({
        relativePath: rel,
        lineNumber: i + 1,
        col: startByte,
        lineContent: line,
        matchRanges: [[startByte, Buffer.byteLength(line.slice(0, idx + len), "utf8")]],
        contextBefore: before ? lines.slice(Math.max(0, i - before), i) : [],
        contextAfter: after ? lines.slice(i + 1, i + 1 + after) : [],
        isBinary: false,
      });
    }
  }
  return { ok: true, value: { items, totalMatched, nextCursor: null } };
}

function makeFinder(basePath) {
  const id = state.nextId++;
  const finder = {
    id,
    basePath,
    isDestroyed: false,
    isScanning() {
      return fakeMode() === "scanning";
    },
    waitForScan() {
      return Promise.resolve({ ok: true, value: fakeMode() !== "scan-timeout" });
    },
    waitForIndexReady() {
      state.calls.push({ kind: "waitForIndexReady", id });
      const mode = fakeMode();
      if (mode === "ready-fail") {
        return Promise.resolve({ ok: false, error: "fake warmup failure" });
      }
      if (mode === "ready-timeout") return Promise.resolve({ ok: true, value: false });
      if (mode === "ready-throw") return Promise.reject(new Error("fake warmup threw"));
      return Promise.resolve({ ok: true, value: true });
    },
    grep(query, opts) {
      const options = opts || {};
      state.calls.push({ kind: "grep", id, query, options });
      const mode = fakeMode();
      if (mode === "grep-fail") return { ok: false, error: "fake grep failure" };
      if (mode === "regex-fallback" && options.mode === "regex") {
        return {
          ok: true,
          value: { items: [], totalMatched: 0, nextCursor: null, regexFallbackError: "fake regex compile error" },
        };
      }
      const page = grepSync(basePath, query, options);
      if (!page.ok) return page;
      if (mode === "grep-binary-flag") {
        // Mirrors the SDK 0.11.0 defect: plain text items randomly report isBinary.
        page.value.items = page.value.items.map(function (item) {
          return Object.assign({}, item, { isBinary: true });
        });
      }
      // Mirror the real SDK's cursor pagination.
      const pageSize = options.pageSize || 100;
      const start = options.cursor ? options.cursor.offset : 0;
      // The real index returns matches in its own native relevance/frecency order,
      // neither path order nor its reverse; these modes prove the fast path keeps
      // that order instead of re-sorting.
      if (mode === "grep-native-order") {
        page.value.items.sort(function (a, b) {
          if (a.lineNumber !== b.lineNumber) return a.lineNumber - b.lineNumber;
          return a.relativePath < b.relativePath ? 1 : a.relativePath > b.relativePath ? -1 : 0;
        });
      }
      if (mode === "grep-reverse-order") page.value.items.reverse();
      const slice = page.value.items.slice(start, start + pageSize);
      const end = start + slice.length;
      if (end >= page.value.items.length) {
        return { ok: true, value: { items: slice, totalMatched: page.value.totalMatched, nextCursor: null } };
      }
      return {
        ok: true,
        value: { items: slice, totalMatched: page.value.totalMatched, nextCursor: { offset: end } },
      };
    },
    glob(pattern, opts) {
      const options = opts || {};
      state.calls.push({ kind: "glob", id, pattern, options });
      if (fakeMode() === "glob-fail") return { ok: false, error: "fake glob failure" };
      const pageIndex = options.pageIndex || 0;
      const pageSize = options.pageSize || 100;
      const files = walkSync(basePath, basePath, []);
      const re = globToRegex(pattern);
      const matched = files.filter(function (rel) {
        return re.test(rel);
      });
      const slice = matched.slice(pageIndex * pageSize, pageIndex * pageSize + pageSize);
      return {
        ok: true,
        value: {
          items: slice.map(fileItem),
          totalMatched: matched.length,
          totalFiles: files.length,
        },
      };
    },
    fileSearch(query, opts) {
      const options = opts || {};
      state.calls.push({ kind: "fileSearch", id, query, options });
      if (fakeMode() === "fileSearch-fail") return { ok: false, error: "fake fileSearch failure" };
      const files = walkSync(basePath, basePath, []);
      const needle = query.toLowerCase();
      const matched = files.filter(function (rel) {
        return rel.toLowerCase().includes(needle);
      });
      const pageSize = options.pageSize || 100;
      return {
        ok: true,
        value: {
          items: matched.slice(0, pageSize).map(fileItem),
          totalMatched: matched.length,
          totalFiles: files.length,
        },
      };
    },
    destroy() {
      if (this.isDestroyed) return;
      this.isDestroyed = true;
      state.destroyed.push(id);
    },
  };
  // Older-SDK shape: the readiness gate is absent, so content search must fall back.
  if (fakeMode() === "ready-missing") delete finder.waitForIndexReady;
  return finder;
}

export const FileFinder = {
  create(options) {
    if (fakeMode() === "create-fail") return { ok: false, error: "fake create failure" };
    const finder = makeFinder(options.basePath);
    state.created.push({ id: finder.id, basePath: finder.basePath });
    return { ok: true, value: finder };
  },
};

export function closeLibrary() {}
`;

const FAKE_MISSING_EXPORT_SOURCE = "export const notAFileFinder = {};\n";

interface FakeState {
  created: Array<{ id: number; basePath: string }>;
  destroyed: number[];
  calls: Array<Record<string, unknown>>;
  nextId: number;
}

const FALLBACK_NOTE = "[note: fff fallback -> auto: ";

describe("fff search engine", () => {
  let tmpDir: string;
  let fakeDir: string;
  let fakeModulePath: string;
  let missingExportPath: string;
  let fakeState: FakeState;
  const prevEnv = {
    engine: process.env.AGY_FAST_SEARCH_ENGINE,
    module: process.env.AGY_FAST_FFF_MODULE,
    fake: process.env.AGY_FAST_FFF_FAKE,
  };

  function enableFff(modulePath: string = fakeModulePath): void {
    process.env.AGY_FAST_SEARCH_ENGINE = "fff";
    process.env.AGY_FAST_FFF_MODULE = modulePath;
  }

  function restoreEnv(): void {
    if (prevEnv.engine === undefined) delete process.env.AGY_FAST_SEARCH_ENGINE;
    else process.env.AGY_FAST_SEARCH_ENGINE = prevEnv.engine;
    if (prevEnv.module === undefined) delete process.env.AGY_FAST_FFF_MODULE;
    else process.env.AGY_FAST_FFF_MODULE = prevEnv.module;
    if (prevEnv.fake === undefined) delete process.env.AGY_FAST_FFF_FAKE;
    else process.env.AGY_FAST_FFF_FAKE = prevEnv.fake;
  }

  function resetFakeState(): void {
    destroyAllFffFinders();
    fakeState.created.length = 0;
    fakeState.destroyed.length = 0;
    fakeState.calls.length = 0;
  }

  function autoSearch(input: Parameters<typeof runBatchSearch>[0]) {
    // Same auto-engine decision (rg when installed, Node otherwise) the fff
    // fallback would use, so parity assertions compare like with like.
    const savedEngine = process.env.AGY_FAST_SEARCH_ENGINE;
    delete process.env.AGY_FAST_SEARCH_ENGINE;
    return runBatchSearch(input).finally(() => {
      if (savedEngine === undefined) delete process.env.AGY_FAST_SEARCH_ENGINE;
      else process.env.AGY_FAST_SEARCH_ENGINE = savedEngine;
    });
  }

  before(async () => {
    fakeDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-fff-fake-"));
    fakeModulePath = path.join(fakeDir, "fake-fff.mjs");
    missingExportPath = path.join(fakeDir, "fake-fff-missing-export.mjs");
    await fs.writeFile(fakeModulePath, FAKE_FFF_SOURCE, "utf8");
    await fs.writeFile(missingExportPath, FAKE_MISSING_EXPORT_SOURCE, "utf8");
    const fakeModule = (await import(pathToFileURL(fakeModulePath).href)) as { state: FakeState };
    fakeState = fakeModule.state;

    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-fff-search-"));
    await fs.mkdir(path.join(tmpDir, "src"), { recursive: true });
    await fs.mkdir(path.join(tmpDir, "docs"), { recursive: true });
    await fs.mkdir(path.join(tmpDir, "node_modules", "pkg"), { recursive: true });
    await fs.mkdir(path.join(tmpDir, ".hidden"), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, "src", "app.ts"),
      [
        "// header",
        'export const needle = "needle-value";',
        "// middle",
        'export const other = "needle-again";',
        "// tail",
        "",
      ].join("\n"),
      "utf8",
    );
    await fs.writeFile(
      path.join(tmpDir, "src", "beta.ts"),
      ['export const beta = "needle-beta";', ""].join("\n"),
      "utf8",
    );
    await fs.writeFile(
      path.join(tmpDir, "src", "util.ts"),
      ['export const helper = "no match here";', ""].join("\n"),
      "utf8",
    );
    await fs.writeFile(path.join(tmpDir, "docs", "readme.md"), "# Needle docs\n", "utf8");
    // Isolated single-file root: one bounded page covers it, so single-file
    // truncation parity is asserted on the fff fast path rather than a fallback.
    await fs.mkdir(path.join(tmpDir, "solo"), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, "solo", "only.ts"),
      ['export const needleOne = 1;', 'export const needleTwo = 2;', ""].join("\n"),
      "utf8",
    );
    await fs.writeFile(
      path.join(tmpDir, "node_modules", "pkg", "index.ts"),
      ['export const needle = "noise";', ""].join("\n"),
      "utf8",
    );
    await fs.writeFile(
      path.join(tmpDir, ".hidden", "secret.ts"),
      ['export const needle = "hidden";', ""].join("\n"),
      "utf8",
    );
  });

  after(async () => {
    destroyAllFffFinders();
    restoreEnv();
    delete process.env.AGY_FAST_FFF_FAKE;
    await fs.rm(fakeDir, { recursive: true, force: true });
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("resolves the fff module specifier and normalizes index roots", () => {
    const saved = process.env.AGY_FAST_FFF_MODULE;
    try {
      delete process.env.AGY_FAST_FFF_MODULE;
      assert.equal(resolveFffModuleSpecifier(), "@ff-labs/fff-node");
      process.env.AGY_FAST_FFF_MODULE = "  ./local/fff.mjs  ";
      assert.equal(resolveFffModuleSpecifier(), "./local/fff.mjs");
      process.env.AGY_FAST_FFF_MODULE = "   ";
      assert.equal(resolveFffModuleSpecifier(), "@ff-labs/fff-node");
    } finally {
      if (saved === undefined) delete process.env.AGY_FAST_FFF_MODULE;
      else process.env.AGY_FAST_FFF_MODULE = saved;
    }
    assert.equal(
      normalizeFffRoot(`${tmpDir}${path.sep}src${path.sep}..${path.sep}src`),
      normalizeFffRoot(path.join(tmpDir, "src")),
    );
    assert.equal(
      normalizeFffRoot(path.join(tmpDir, "src") + path.sep),
      normalizeFffRoot(path.join(tmpDir, "src")),
    );
  });

  it("routes text queries through FileFinder.grep in plain mode with parity to the auto engine", async () => {
    resetFakeState();
    enableFff();
    const input = {
      cwd: tmpDir,
      queries: [{ type: "text" as const, pattern: "needle", path: "src/app.ts" }],
    };
    const fffRes = await runBatchSearch(input);
    assert.equal(fffRes.isError, false);
    assert.ok(!fffRes.text.includes(FALLBACK_NOTE), fffRes.text);
    assert.equal(fakeState.created.length, 1);
    const grepCall = fakeState.calls.find((call) => call.kind === "grep") as
      | {
          query: string;
          options: {
            mode?: string;
            smartCase?: boolean;
            timeBudgetMs?: number;
            enforceTimeBudget?: boolean;
            pageSize?: number;
          };
        }
      | undefined;
    assert.equal(grepCall?.query, "needle");
    assert.equal(grepCall?.options.mode, "plain");
    assert.equal(grepCall?.options.smartCase, false);
    // One bounded page sized from the query's own truncation window (40 + 1).
    assert.equal(grepCall?.options.pageSize, 41);
    // Zero-match native scans must be interruptible at the call deadline.
    assert.equal(grepCall?.options.enforceTimeBudget, true);
    const grepTimeBudget = grepCall?.options.timeBudgetMs;
    assert.ok(
      typeof grepTimeBudget === "number" && grepTimeBudget > 0,
      "the remaining call budget is passed to the native grep",
    );

    const autoRes = await autoSearch(input);
    assert.equal(fffRes.text, autoRes.text);
    assert.match(fffRes.text, /src\/app\.ts/);
    assert.match(fffRes.text, /needle-value/);
  });

  it("routes regex queries through FileFinder.grep in regex mode with parity to the auto engine", async () => {
    resetFakeState();
    enableFff();
    const input = {
      cwd: tmpDir,
      queries: [{ type: "regex" as const, pattern: "needle-(value|again)", path: "src/app.ts" }],
    };
    const fffRes = await runBatchSearch(input);
    assert.equal(fffRes.isError, false);
    assert.ok(!fffRes.text.includes(FALLBACK_NOTE), fffRes.text);
    const grepCall = fakeState.calls.find((call) => call.kind === "grep") as
      | { options: { mode?: string } }
      | undefined;
    assert.equal(grepCall?.options.mode, "regex");
    const autoRes = await autoSearch(input);
    assert.equal(fffRes.text, autoRes.text);
  });

  it("keeps context lines, truncation and multi-file filtering identical to the auto engine", async () => {
    resetFakeState();
    enableFff();
    const contextInput = {
      cwd: tmpDir,
      queries: [
        { type: "text" as const, pattern: "needle", path: "src/app.ts", contextLines: 1 },
      ],
    };
    const fffContext = await runBatchSearch(contextInput);
    const autoContext = await autoSearch(contextInput);
    assert.equal(fffContext.text, autoContext.text);
    assert.match(fffContext.text, /1- \/\/ header/);
    assert.match(fffContext.text, /5- \/\/ tail/);

    const truncatedInput = {
      cwd: tmpDir,
      queries: [
        { type: "text" as const, pattern: "needle", path: "solo/only.ts", maxResults: 1 },
      ],
    };
    const fffTruncated = await runBatchSearch(truncatedInput);
    const autoTruncated = await autoSearch(truncatedInput);
    // The complete 2-match page answers directly: same truncation as rg.
    assert.ok(!fffTruncated.text.includes(FALLBACK_NOTE), fffTruncated.text);
    assert.equal(fffTruncated.text, autoTruncated.text);
    assert.match(fffTruncated.text, /truncated/);

    // Multi-file: node_modules and dot-directories stay excluded on both engines.
    const multi = await runBatchSearch({
      cwd: tmpDir,
      queries: [{ type: "text" as const, pattern: "needle", maxResults: 10 }],
    });
    assert.equal(multi.isError, false);
    assert.ok(!multi.text.includes("node_modules"), multi.text);
    assert.ok(!multi.text.includes(".hidden"), multi.text);
    assert.match(multi.text, /src\/app\.ts/);
    assert.match(multi.text, /src\/beta\.ts/);
  });

  it("returns fff's native-ordered page and marks truncation instead of falling back", async () => {
    // fff answers in its own relevance/frecency order (like pi-fff), so its top-N
    // may differ from the path-ordered auto engine. The fake reorders matches into
    // a deterministic native order (line number ascending, path descending) that is
    // neither path order nor its reverse, so a reintroduced path sort fails here.
    const pagedDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-fff-paged-"));
    const withFake = async (mode: string, fn: () => Promise<void>): Promise<void> => {
      process.env.AGY_FAST_FFF_FAKE = mode;
      try {
        await fn();
      } finally {
        delete process.env.AGY_FAST_FFF_FAKE;
      }
    };
    const grepCalls = () => fakeState.calls.filter((call) => call.kind === "grep");
    const grepOptions = (index: number): Record<string, unknown> => {
      const options = grepCalls()[index]?.options;
      assert.equal(typeof options, "object", "the fake records the grep options");
      return options as Record<string, unknown>;
    };
    const assertInOrder = (text: string, names: string[]): void => {
      const positions = names.map((name) => text.indexOf(name));
      assert.ok(positions.every((position) => position >= 0), text);
      for (let i = 1; i < positions.length; i++) {
        assert.ok(
          positions[i - 1]! < positions[i]!,
          `${names[i - 1]} must precede ${names[i]}:\n${text}`,
        );
      }
    };
    try {
      await fs.writeFile(
        path.join(pagedDir, "alpha.ts"),
        ["export const needleA1 = 1;", "export const needleA2 = 2;", ""].join("\n"),
        "utf8",
      );
      const zetaLines: string[] = [];
      for (let i = 0; i < 6; i++) zetaLines.push(`export const needleZ${i} = ${i};`);
      await fs.writeFile(path.join(pagedDir, "zeta.ts"), `${zetaLines.join("\n")}\n`, "utf8");
      for (let i = 0; i < 5; i++) {
        await fs.writeFile(path.join(pagedDir, `file-${i}.md`), `# needle ${i}\n`, "utf8");
      }

      // 13 matches over 7 files. The native order starts at zeta.ts (4 matches,
      // then file-4.md, file-3.md, ...), while path order would start at alpha.ts
      // and end at zeta.ts.

      // 1) More pages exist, but the bounded native page answers directly.
      resetFakeState();
      enableFff();
      await withFake("grep-native-order", async () => {
        const res = await runBatchSearch({
          cwd: pagedDir,
          queries: [{ type: "text" as const, pattern: "needle", maxResults: 3 }],
        });
        assert.equal(res.isError, false);
        assert.ok(!res.text.includes(FALLBACK_NOTE), res.text);
        assertInOrder(res.text, ["zeta.ts", "file-4.md", "file-3.md"]);
        assert.ok(!res.text.includes("file-2.md"), res.text);
        assert.match(res.text, /\.\.\. \[truncated at 3 matches\]/);
        const calls = grepCalls();
        assert.equal(calls.length, 1, "exactly one bounded page is requested");
        assert.equal(grepOptions(0).pageSize, 4, "page covers maxResults + 1");
        assert.equal(grepOptions(0).cursor, undefined, "page 2 is never requested");
      });

      // 2) The page holds every match (no cursor): the whole result renders in
      // native order, and the shared per-file/global budgets still truncate.
      resetFakeState();
      await withFake("grep-native-order", async () => {
        const res = await runBatchSearch({
          cwd: pagedDir,
          queries: [{ type: "text" as const, pattern: "needle", maxResults: 12 }],
        });
        assert.equal(res.isError, false);
        assert.ok(!res.text.includes(FALLBACK_NOTE), res.text);
        assertInOrder(res.text, [
          "zeta.ts",
          "file-4.md",
          "file-3.md",
          "file-2.md",
          "file-1.md",
          "file-0.md",
          "alpha.ts",
        ]);
        // Path order is exactly this list reversed, so a path sort cannot pass.
        assert.match(res.text, /needleA1 = 1;/);
        assert.ok(!res.text.includes("needleA2"), res.text);
        assert.match(res.text, /\.\.\. \[truncated at 12 matches\]/);
        const calls = grepCalls();
        assert.equal(calls.length, 1);
        assert.equal(grepOptions(0).pageSize, 13);
        assert.equal(grepOptions(0).cursor, undefined);
      });

      // 3) One file filling the page keeps only its per-file cap, in line order.
      resetFakeState();
      await withFake("grep-reverse-order", async () => {
        const res = await runBatchSearch({
          cwd: pagedDir,
          queries: [{ type: "text" as const, pattern: "needle", maxResults: 3 }],
        });
        assert.equal(res.isError, false);
        assert.ok(!res.text.includes(FALLBACK_NOTE), res.text);
        assert.match(res.text, /zeta\.ts/);
        assert.ok(!res.text.includes("alpha.ts"), res.text);
        assert.match(res.text, /needleZ0 = 0;/);
        assert.match(res.text, /needleZ2 = 2;/);
        // The 4th in-page match of the same file exceeds the per-file cap.
        assert.ok(!res.text.includes("needleZ3"), res.text);
        assert.match(res.text, /\.\.\. \[truncated at 3 matches\]/);
        const calls = grepCalls();
        assert.equal(calls.length, 1);
        assert.equal(grepOptions(0).pageSize, 4);
      });

      // 4) Context lines keep coming from the native-ordered page.
      resetFakeState();
      await withFake("grep-native-order", async () => {
        const res = await runBatchSearch({
          cwd: pagedDir,
          queries: [
            { type: "text" as const, pattern: "needle", maxResults: 3, contextLines: 1 },
          ],
        });
        assert.equal(res.isError, false);
        assert.ok(!res.text.includes(FALLBACK_NOTE), res.text);
        assertInOrder(res.text, ["zeta.ts", "file-4.md", "file-3.md"]);
        assert.match(res.text, /1: export const needleZ0 = 0;/);
        assert.match(res.text, /2- export const needleZ1 = 1;/);
        assert.match(res.text, /\.\.\. \[truncated at 3 matches\]/);
        const calls = grepCalls();
        assert.equal(calls.length, 1);
        assert.equal(grepOptions(0).beforeContext, 1);
        assert.equal(grepOptions(0).afterContext, 1);
      });

      // 5) files_with_matches truncates at maxResults files in native order.
      resetFakeState();
      await withFake("grep-native-order", async () => {
        const res = await runBatchSearch({
          cwd: pagedDir,
          queries: [
            {
              type: "text" as const,
              pattern: "needle",
              outputMode: "files_with_matches" as const,
              maxResults: 2,
            },
          ],
        });
        assert.equal(res.isError, false);
        assert.ok(!res.text.includes(FALLBACK_NOTE), res.text);
        assertInOrder(res.text, ["zeta.ts", "file-4.md"]);
        assert.ok(!res.text.includes("file-3.md"), res.text);
        assert.match(res.text, /\.\.\. \[truncated; showing 2 files\]/);
        const calls = grepCalls();
        assert.equal(calls.length, 1);
        assert.equal(grepOptions(0).pageSize, 3);
        assert.equal(grepOptions(0).cursor, undefined);
      });
    } finally {
      await fs.rm(pagedDir, { recursive: true, force: true });
    }
  });

  it("follows the native cursor past pages that agy-fast filters emptied", async () => {
    // fff's index returns paths agy-fast drops afterwards (DEFAULT_IGNORE_DIRS, noise
    // files, glob/type filters). A whole native page can be dropped that way, so
    // continuation must be driven by the *visible* result count: fetching exactly one
    // page reported '(no matches)' while the auto engine found real hits.
    const makeFixture = async (distFiles: number, srcMatches: number[]): Promise<string> => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-fff-filtered-"));
      await fs.mkdir(path.join(dir, "dist"), { recursive: true });
      await fs.mkdir(path.join(dir, "src"), { recursive: true });
      for (let i = 0; i < distFiles; i++) {
        await fs.writeFile(
          path.join(dir, "dist", `d${String(i).padStart(2, "0")}.mjs`),
          `export const needleDist${i} = ${i};\n`,
          "utf8",
        );
      }
      for (let f = 0; f < srcMatches.length; f++) {
        const lines: string[] = [];
        for (let m = 0; m < srcMatches[f]!; m++) {
          lines.push(`export const needleS${f}_${m} = ${m};`);
        }
        await fs.writeFile(path.join(dir, "src", `s${f}.ts`), `${lines.join("\n")}\n`, "utf8");
      }
      return dir;
    };
    const grepCalls = () => fakeState.calls.filter((call) => call.kind === "grep");
    const grepOptions = (index: number): Record<string, unknown> => {
      const options = grepCalls()[index]?.options;
      assert.equal(typeof options, "object", "the fake records the grep options");
      return options as Record<string, unknown>;
    };
    const cursorOffset = (index: number): unknown => {
      const cursor = grepOptions(index).cursor;
      return cursor === undefined ? undefined : (cursor as { offset?: unknown }).offset;
    };
    const dirs: string[] = [];
    try {
      // Page 1 is exactly the 4 filtered dist matches; the 3 visible src matches then
      // arrive on page 2 and end the native result.
      const mixedDir = await makeFixture(4, [2, 1]);
      dirs.push(mixedDir);
      resetFakeState();
      enableFff();
      const res = await runBatchSearch({
        cwd: mixedDir,
        queries: [{ type: "text" as const, pattern: "needle", maxResults: 3 }],
      });
      assert.equal(res.isError, false);
      assert.ok(!res.text.includes(FALLBACK_NOTE), res.text);
      assert.ok(!res.text.includes("dist/"), res.text);
      const firstSrc = res.text.indexOf("src/s0.ts");
      const secondSrc = res.text.indexOf("src/s1.ts");
      assert.ok(firstSrc >= 0 && secondSrc > firstSrc, res.text);
      assert.match(res.text, /needleS0_0/);
      assert.match(res.text, /needleS0_1/);
      assert.match(res.text, /needleS1_0/);
      assert.ok(!res.text.includes("truncated"), res.text);
      assert.equal(grepCalls().length, 2, "the dropped page forces exactly one continuation");
      assert.equal(grepOptions(0).pageSize, 4);
      assert.equal("cursor" in grepOptions(0), false, "no cursor on the first request");
      assert.equal(cursorOffset(1), 4, "continuation resumes at the dropped page boundary");
      assert.equal(grepOptions(1).pageSize, 4);

      // files_with_matches: page 1 is 3 filtered dist files, page 2 holds the 2
      // visible files and ends the native result.
      resetFakeState();
      const filesRes = await runBatchSearch({
        cwd: mixedDir,
        queries: [
          {
            type: "text" as const,
            pattern: "needle",
            outputMode: "files_with_matches" as const,
            maxResults: 2,
          },
        ],
      });
      assert.equal(filesRes.isError, false);
      assert.ok(!filesRes.text.includes(FALLBACK_NOTE), filesRes.text);
      assert.ok(!filesRes.text.includes("dist/"), filesRes.text);
      const firstFile = filesRes.text.indexOf("src/s0.ts");
      const secondFile = filesRes.text.indexOf("src/s1.ts");
      assert.ok(firstFile >= 0 && secondFile > firstFile, filesRes.text);
      assert.ok(!filesRes.text.includes("truncated"), filesRes.text);
      assert.equal(grepCalls().length, 2);
      assert.equal(grepOptions(0).pageSize, 3, "file pages hold maxResults + 1 files");
      assert.equal(cursorOffset(1), 3);

      // Page 1 is 7 filtered dist matches; the 2 visible src matches end the native
      // result, so the complete (smaller) result is returned without truncation.
      const sparseDir = await makeFixture(7, [1, 1]);
      dirs.push(sparseDir);
      resetFakeState();
      const sparseRes = await runBatchSearch({
        cwd: sparseDir,
        queries: [{ type: "text" as const, pattern: "needle", maxResults: 6 }],
      });
      assert.equal(sparseRes.isError, false);
      assert.ok(!sparseRes.text.includes(FALLBACK_NOTE), sparseRes.text);
      assert.ok(!sparseRes.text.includes("dist/"), sparseRes.text);
      assert.match(sparseRes.text, /src\/s0\.ts/);
      assert.match(sparseRes.text, /src\/s1\.ts/);
      assert.ok(!sparseRes.text.includes("truncated"), sparseRes.text);
      assert.equal(grepCalls().length, 2);
      assert.equal(grepOptions(0).pageSize, 7);
      assert.equal(cursorOffset(1), 7);

      // 17 filtered dist matches can never fill a page within the 4-page budget: the
      // query falls back instead of reporting an empty native page as the answer.
      const hiddenDir = await makeFixture(17, []);
      dirs.push(hiddenDir);
      resetFakeState();
      const budgetInput = {
        cwd: hiddenDir,
        queries: [{ type: "text" as const, pattern: "needle", maxResults: 3 }],
      };
      const budgetRes = await runBatchSearch(budgetInput);
      assert.equal(budgetRes.isError, false);
      assert.ok(budgetRes.text.includes(FALLBACK_NOTE), budgetRes.text);
      assert.match(budgetRes.text, /fff pages were exhausted by agy-fast filtered results/);
      assert.match(budgetRes.text, /4-page budget/);
      assert.equal(grepCalls().length, 4, "the hard page budget stops after 4 pages");
      assert.deepEqual(
        [cursorOffset(0), cursorOffset(1), cursorOffset(2), cursorOffset(3)],
        [undefined, 4, 8, 12],
      );
      const autoRes = await autoSearch(budgetInput);
      assert.equal(
        budgetRes.text.replace(/\n\[note: fff fallback -> auto: [^\]]*\]/g, ""),
        autoRes.text,
      );
    } finally {
      for (const dir of dirs) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("keeps text matches that the SDK wrongly flags as isBinary", async () => {
    resetFakeState();
    enableFff();
    process.env.AGY_FAST_FFF_FAKE = "grep-binary-flag";
    try {
      const singleInput = {
        cwd: tmpDir,
        queries: [{ type: "text" as const, pattern: "needle", path: "src/app.ts" }],
      };
      const singleRes = await runBatchSearch(singleInput);
      const singleAuto = await autoSearch(singleInput);
      assert.equal(singleRes.isError, false);
      assert.ok(!singleRes.text.includes(FALLBACK_NOTE), singleRes.text);
      assert.equal(singleRes.text, singleAuto.text);
      assert.match(singleRes.text, /src\/app\.ts/);
      assert.match(singleRes.text, /needle-value/);
      assert.match(singleRes.text, /needle-again/);

      const multiInput = {
        cwd: tmpDir,
        queries: [{ type: "text" as const, pattern: "needle", maxResults: 10 }],
      };
      const multiRes = await runBatchSearch(multiInput);
      assert.equal(multiRes.isError, false);
      assert.ok(!multiRes.text.includes(FALLBACK_NOTE), multiRes.text);
      assert.match(multiRes.text, /src\/app\.ts/);
      assert.match(multiRes.text, /needle-value/);
      assert.match(multiRes.text, /needle-again/);
      assert.match(multiRes.text, /src\/beta\.ts/);
      assert.match(multiRes.text, /needle-beta/);
      // The stale flag must not swallow lines the auto engine reports.
      const autoLines = (await autoSearch(multiInput)).text
        .split("\n")
        .filter((line) => line.includes("needle"));
      assert.ok(autoLines.length >= 3, autoLines.join("\n"));
      for (const line of autoLines) assert.ok(multiRes.text.includes(line), line);
    } finally {
      delete process.env.AGY_FAST_FFF_FAKE;
    }
  });

  it("still falls back when a matched file is genuinely binary", async () => {
    const binDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-fff-binary-"));
    try {
      await fs.writeFile(
        path.join(binDir, "blob.dat"),
        Buffer.concat([
          Buffer.from("needle payload", "ascii"),
          Buffer.from([0, 0, 0]),
          Buffer.from("tail", "ascii"),
        ]),
      );
      resetFakeState();
      enableFff();
      const res = await runBatchSearch({
        cwd: binDir,
        queries: [{ type: "text" as const, pattern: "needle" }],
      });
      assert.equal(res.isError, false);
      assert.ok(res.text.includes(FALLBACK_NOTE), res.text);
      assert.match(res.text, /blob\.dat is a binary file/);
      // Only the real file bytes decide: the rendered output is the auto result.
      const autoRes = await autoSearch({
        cwd: binDir,
        queries: [{ type: "text" as const, pattern: "needle" }],
      });
      assert.equal(
        res.text.replace(/\n\[note: fff fallback -> auto: [^\]]*\]/g, ""),
        autoRes.text,
      );
    } finally {
      await fs.rm(binDir, { recursive: true, force: true });
    }
  });

  it("routes glob queries through FileFinder.glob and keeps npm-glob basename semantics", async () => {
    resetFakeState();
    enableFff();
    const globInput = {
      cwd: tmpDir,
      queries: [{ type: "glob" as const, pattern: "**/*.ts" }],
    };
    const fffRes = await runBatchSearch(globInput);
    assert.equal(fffRes.isError, false);
    const globCall = fakeState.calls.find((call) => call.kind === "glob") as
      | { pattern: string }
      | undefined;
    assert.equal(globCall?.pattern, "**/*.ts");
    assert.ok(!fffRes.text.includes("node_modules"), fffRes.text);
    assert.ok(!fffRes.text.includes(".hidden"), fffRes.text);
    const autoRes = await autoSearch(globInput);
    assert.equal(fffRes.text, autoRes.text);

    const bareGlob = await runBatchSearch({
      cwd: tmpDir,
      queries: [{ type: "glob" as const, pattern: "*.md" }],
    });
    assert.equal(bareGlob.isError, false);
    const bareCall = fakeState.calls.filter((call) => call.kind === "glob").at(-1) as
      | { pattern: string }
      | undefined;
    assert.equal(bareCall?.pattern, "**/*.md");
    assert.match(bareGlob.text, /docs\/readme\.md/);
  });

  it("routes fuzzy queries through FileFinder.fileSearch and falls back for file-type filters", async () => {
    resetFakeState();
    enableFff();
    const fffRes = await runBatchSearch({
      cwd: tmpDir,
      queries: [{ type: "fuzzy" as const, pattern: "app" }],
    });
    assert.equal(fffRes.isError, false);
    const searchCall = fakeState.calls.find((call) => call.kind === "fileSearch") as
      | { query: string; options: { pageSize?: number } }
      | undefined;
    assert.equal(searchCall?.query, "app");
    assert.equal(searchCall?.options.pageSize, 30);
    assert.match(fffRes.text, /src\/app\.ts/);

    const typedInput = {
      cwd: tmpDir,
      queries: [{ type: "fuzzy" as const, pattern: "readme", fileType: "markdown" }],
    };
    const typed = await runBatchSearch(typedInput);
    const typedAuto = await autoSearch(typedInput);
    assert.equal(typed.isError, false);
    // A single fileSearch page would under-fill once fileType filters it.
    assert.ok(typed.text.includes(FALLBACK_NOTE), typed.text);
    assert.match(typed.text, /fileType-filtered/);
    assert.equal(
      typed.text.replace(/\n\[note: fff fallback -> auto: [^\]]*\]/g, ""),
      typedAuto.text,
    );
    assert.match(typed.text, /docs\/readme\.md/);
    assert.ok(!typed.text.includes(".ts"));
  });

  it("falls back for fileType fuzzy queries so multi-file results match the auto engine", async () => {
    const mixedDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-fff-fuzzy-type-"));
    try {
      for (const name of ["app-alpha.md", "app-beta.txt", "app-gamma.ts", "app-delta.ts"]) {
        await fs.writeFile(path.join(mixedDir, name), "needle\n", "utf8");
      }
      resetFakeState();
      enableFff();
      const input = {
        cwd: mixedDir,
        queries: [
          { type: "fuzzy" as const, pattern: "app", fileType: "typescript", maxResults: 2 },
        ],
      };
      const fffRes = await runBatchSearch(input);
      const autoRes = await autoSearch(input);
      assert.equal(fffRes.isError, false);
      assert.ok(fffRes.text.includes(FALLBACK_NOTE), fffRes.text);
      assert.match(fffRes.text, /fileType-filtered/);
      assert.equal(
        fffRes.text.replace(/\n\[note: fff fallback -> auto: [^\]]*\]/g, ""),
        autoRes.text,
      );
      // The first fileSearch page holds the two non-TypeScript files, so filtering
      // that single page would have reported no matches at all.
      assert.match(fffRes.text, /app-gamma\.ts/);
      assert.ok(!fffRes.text.includes("app-alpha.md"), fffRes.text);
    } finally {
      await fs.rm(mixedDir, { recursive: true, force: true });
    }
  });

  it("falls back per query whenever fff cannot preserve auto-engine semantics", async () => {
    resetFakeState();
    enableFff();
    const cases: Array<{ input: Parameters<typeof runBatchSearch>[0]; reason: RegExp }> = [
      {
        input: { cwd: tmpDir, queries: [{ type: "text", pattern: "needle", multiline: true }] },
        reason: /multiline/,
      },
      {
        input: { cwd: tmpDir, queries: [{ type: "text", pattern: "needle", outputMode: "count" }] },
        reason: /outputMode "count"/,
      },
      {
        input: { cwd: tmpDir, queries: [{ type: "text", pattern: "needle", caseSensitive: false }] },
        reason: /case-insensitive/,
      },
      {
        input: { cwd: tmpDir, queries: [{ type: "glob", pattern: "**/*.ts", sortBy: "mtime" }] },
        reason: /sortBy "mtime"/,
      },
      {
        input: { cwd: tmpDir, queries: [{ type: "fuzzy", pattern: "app", glob: "*.ts" }] },
        reason: /glob-filtered/,
      },
      {
        input: { cwd: tmpDir, queries: [{ type: "text", pattern: "needle", path: ".hidden" }] },
        reason: /hidden/,
      },
    ];
    for (const testCase of cases) {
      const fffRes = await runBatchSearch(testCase.input);
      const autoRes = await autoSearch(testCase.input);
      assert.equal(fffRes.isError, false);
      assert.ok(fffRes.text.includes(FALLBACK_NOTE), fffRes.text);
      assert.match(fffRes.text, testCase.reason);
      assert.equal(
        fffRes.text.replace(/\n\[note: fff fallback -> auto: [^\]]*\]/g, ""),
        autoRes.text,
        fffRes.text,
      );
    }
    assert.equal(fakeState.created.length, 0);
  });

  it("bypasses fff for symbol and related queries", async () => {
    resetFakeState();
    enableFff();
    const symbolInput = {
      cwd: tmpDir,
      queries: [{ type: "symbol" as const, pattern: "needle" }],
    };
    const symbolRes = await runBatchSearch(symbolInput);
    const symbolAuto = await autoSearch(symbolInput);
    assert.equal(symbolRes.isError, false);
    assert.equal(symbolRes.text, symbolAuto.text);
    assert.ok(!symbolRes.text.includes(FALLBACK_NOTE));
    assert.equal(fakeState.calls.length, 0);
    assert.equal(fakeState.created.length, 0);

    // `related` bypasses fff too, including its internal text searches.
    const relatedInput = {
      cwd: tmpDir,
      queries: [{ type: "related" as const, pattern: "src/app.ts" }],
    };
    const relatedRes = await runBatchSearch(relatedInput);
    const relatedAuto = await autoSearch(relatedInput);
    assert.equal(relatedRes.isError, false);
    assert.equal(relatedRes.text, relatedAuto.text);
    assert.ok(!relatedRes.text.includes(FALLBACK_NOTE), relatedRes.text);
    assert.equal(fakeState.calls.length, 0);
    assert.equal(fakeState.created.length, 0);
  });

  it("falls back to auto when the SDK cannot be imported or created", async () => {
    resetFakeState();
    const input = { cwd: tmpDir, queries: [{ type: "text" as const, pattern: "needle" }] };
    const autoRes = await autoSearch(input);

    enableFff(path.join(fakeDir, "does-not-exist.mjs"));
    const missingModule = await runBatchSearch(input);
    assert.equal(missingModule.isError, false);
    assert.ok(missingModule.text.includes(FALLBACK_NOTE), missingModule.text);
    assert.match(missingModule.text, /cannot import/);
    assert.equal(
      missingModule.text.replace(/\n\[note: fff fallback -> auto: [^\]]*\]/g, ""),
      autoRes.text,
    );

    enableFff(missingExportPath);
    const missingExport = await runBatchSearch(input);
    assert.match(missingExport.text, /does not export FileFinder\.create/);

    enableFff();
    process.env.AGY_FAST_FFF_FAKE = "create-fail";
    try {
      const createFail = await runBatchSearch(input);
      assert.match(createFail.text, /FileFinder\.create\(\) failed/);
    } finally {
      delete process.env.AGY_FAST_FFF_FAKE;
    }

    process.env.AGY_FAST_FFF_FAKE = "grep-fail";
    try {
      const grepFail = await runBatchSearch(input);
      assert.match(grepFail.text, /fff grep failed: fake grep failure/);
    } finally {
      delete process.env.AGY_FAST_FFF_FAKE;
    }

    process.env.AGY_FAST_FFF_FAKE = "regex-fallback";
    try {
      const regexFallback = await runBatchSearch({
        cwd: tmpDir,
        queries: [{ type: "regex" as const, pattern: "needle-" }],
      });
      assert.match(regexFallback.text, /regex engine rejected/);
    } finally {
      delete process.env.AGY_FAST_FFF_FAKE;
    }
  });

  it("falls back when a displayed file is not valid UTF-8 so legacy encodings stay labelled", async () => {
    const gbkDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-fff-gbk-"));
    try {
      const gbkPy = Buffer.concat([
        Buffer.from("def calc_gbk(): # ", "ascii"),
        Buffer.from([0xb2, 0xe2, 0xca, 0xd4]),
        Buffer.from("\r\n    return 42\r\n", "ascii"),
      ]);
      await fs.writeFile(path.join(gbkDir, "legacy.py"), gbkPy);
      resetFakeState();
      enableFff();
      const res = await runBatchSearch({
        cwd: gbkDir,
        queries: [{ type: "text" as const, pattern: "calc_gbk" }],
      });
      assert.equal(res.isError, false);
      assert.ok(res.text.includes(FALLBACK_NOTE), res.text);
      assert.match(res.text, /not valid UTF-8/);
      assert.match(res.text, /legacy\.py \[encoding: gb18030 \(read-only\)\]/);
      assert.ok(!res.text.includes("\uFFFD"), res.text);
    } finally {
      await fs.rm(gbkDir, { recursive: true, force: true });
    }
  });

  it("validates the whole displayed file so GB18030 bytes past the first 8 KiB still fall back", async () => {
    const gbkDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-fff-gbk-tail-"));
    try {
      const padding: string[] = [];
      while (padding.length < 200) {
        padding.push(`# ascii padding line ${padding.length} ${"x".repeat(40)}`);
      }
      const prefix = `${padding.join("\n")}\n`;
      assert.ok(
        Buffer.byteLength(prefix, "ascii") > 8192,
        "fixture prefix exceeds the 8 KiB head slice",
      );
      const tail = Buffer.concat([
        Buffer.from("def legacy_tail(): # ", "ascii"),
        Buffer.from([0xb2, 0xe2, 0xca, 0xd4]),
        Buffer.from("\r\n    return 7\r\n", "ascii"),
      ]);
      await fs.writeFile(
        path.join(gbkDir, "legacy_tail.py"),
        Buffer.concat([Buffer.from(prefix, "ascii"), tail]),
      );
      resetFakeState();
      enableFff();
      const input = {
        cwd: gbkDir,
        queries: [{ type: "text" as const, pattern: "legacy_tail" }],
      };
      const res = await runBatchSearch(input);
      const autoRes = await autoSearch(input);
      assert.equal(res.isError, false);
      assert.ok(res.text.includes(FALLBACK_NOTE), res.text);
      assert.match(res.text, /not valid UTF-8/);
      assert.match(res.text, /legacy_tail\.py \[encoding: gb18030 \(read-only\)\]/);
      assert.ok(!res.text.includes("\uFFFD"), res.text);
      assert.equal(
        res.text.replace(/\n\[note: fff fallback -> auto: [^\]]*\]/g, ""),
        autoRes.text,
      );
    } finally {
      await fs.rm(gbkDir, { recursive: true, force: true });
    }
  });

  it("caches one FileFinder per normalized root and evicts beyond the LRU bound", async () => {
    resetFakeState();
    enableFff();
    const dirs: string[] = [];
    for (let i = 0; i < 4; i++) {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), `agy-fast-fff-lru-${i}-`));
      await fs.writeFile(path.join(dir, "note.txt"), "needle\n", "utf8");
      dirs.push(dir);
    }
    try {
      const run = (cwd: string) =>
        runBatchSearch({ cwd, queries: [{ type: "text" as const, pattern: "needle" }] });

      await run(dirs[0]!);
      await run(dirs[0]!);
      await run(dirs[0]!);
      assert.equal(fakeState.created.length, 1, "one FileFinder per root");
      assert.equal(fakeState.destroyed.length, 0);

      await run(dirs[1]!);
      await run(dirs[2]!);
      assert.equal(fakeState.created.length, 3);

      await run(dirs[3]!);
      assert.equal(fakeState.created.length, 4);
      assert.equal(fakeState.destroyed.length, 1, "LRU eviction keeps at most 3 finders");
      assert.equal(fakeState.destroyed[0], fakeState.created[0]!.id);

      destroyAllFffFinders();
      assert.equal(fakeState.destroyed.length, 4);
      await run(dirs[3]!);
      assert.equal(fakeState.created.length, 5, "destroyed finders are recreated on demand");
    } finally {
      for (const dir of dirs) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("awaits full index readiness before issuing any query", async () => {
    resetFakeState();
    enableFff();
    const res = await runBatchSearch({
      cwd: tmpDir,
      queries: [
        { type: "text" as const, pattern: "needle" },
        { type: "glob" as const, pattern: "**/*.ts" },
        { type: "fuzzy" as const, pattern: "app" },
      ],
    });
    assert.equal(res.isError, false);
    assert.ok(!res.text.includes(FALLBACK_NOTE), res.text);
    const kinds = fakeState.calls.map((call) => String(call.kind));
    const readyIndex = kinds.indexOf("waitForIndexReady");
    // Readiness is awaited once per finder, so the same-root queries share it.
    assert.equal(kinds.filter((kind) => kind === "waitForIndexReady").length, 1);
    assert.ok(readyIndex >= 0, "waitForIndexReady was awaited");
    for (const kind of ["grep", "glob", "fileSearch"]) {
      const queryIndex = kinds.indexOf(kind);
      assert.ok(queryIndex > readyIndex, `${kind} ran only after the index reported ready`);
    }
    assert.equal(fakeState.created.length, 1);
  });

  it("falls back to auto when the index never becomes ready and never caches the unready finder", async () => {
    const cases: Array<{
      mode: string;
      input: Parameters<typeof runBatchSearch>[0];
      reason: RegExp;
    }> = [
      {
        mode: "ready-fail",
        input: { cwd: tmpDir, queries: [{ type: "text" as const, pattern: "needle" }] },
        reason: /fff index readiness failed.*fake warmup failure/,
      },
      {
        mode: "ready-timeout",
        input: { cwd: tmpDir, queries: [{ type: "text" as const, pattern: "needle" }] },
        reason: /fff index did not become ready/,
      },
      {
        mode: "ready-throw",
        input: { cwd: tmpDir, queries: [{ type: "text" as const, pattern: "needle" }] },
        reason: /fff index readiness failed.*fake warmup threw/,
      },
      {
        mode: "ready-missing",
        input: { cwd: tmpDir, queries: [{ type: "text" as const, pattern: "needle" }] },
        reason: /waitForIndexReady\(\) is not exposed/,
      },
      {
        mode: "ready-timeout",
        input: { cwd: tmpDir, queries: [{ type: "glob" as const, pattern: "**/*.ts" }] },
        reason: /fff index did not become ready/,
      },
      {
        mode: "ready-fail",
        input: { cwd: tmpDir, queries: [{ type: "fuzzy" as const, pattern: "app" }] },
        reason: /fff index readiness failed/,
      },
    ];
    for (const testCase of cases) {
      resetFakeState();
      enableFff();
      process.env.AGY_FAST_FFF_FAKE = testCase.mode;
      try {
        const fffRes = await runBatchSearch(testCase.input);
        const autoRes = await autoSearch(testCase.input);
        assert.equal(fffRes.isError, false);
        assert.ok(fffRes.text.includes(FALLBACK_NOTE), fffRes.text);
        assert.match(fffRes.text, testCase.reason);
        assert.equal(
          fffRes.text.replace(/\n\[note: fff fallback -> auto: [^\]]*\]/g, ""),
          autoRes.text,
          fffRes.text,
        );
        // No content query ever reached the unready finder.
        assert.deepEqual(
          fakeState.calls.filter((call) => call.kind !== "waitForIndexReady"),
          [],
          `${testCase.mode} must not query an unready index`,
        );
        // The unready finder is destroyed instead of cached.
        assert.equal(fakeState.created.length, 1);
        assert.deepEqual(fakeState.destroyed, [fakeState.created[0]!.id]);
      } finally {
        delete process.env.AGY_FAST_FFF_FAKE;
      }
      // Nothing was cached: the next query creates a fresh finder and succeeds.
      const retry = await runBatchSearch(testCase.input);
      assert.equal(fakeState.created.length, 2, `${testCase.mode} left no cached finder`);
      assert.ok(!retry.text.includes(FALLBACK_NOTE), retry.text);
    }
  });

  it("disables fff for one-shot --cli runs", async () => {
    resetFakeState();
    enableFff();
    assert.equal(isFffDisabledForOneShotCli(), false);
    disableFffForOneShotCli();
    assert.equal(isFffDisabledForOneShotCli(), true);
    // The flag is process-global and intentionally irreversible for this run.
    const input = { cwd: tmpDir, queries: [{ type: "text" as const, pattern: "needle" }] };
    const fffRes = await runBatchSearch(input);
    const autoRes = await autoSearch(input);
    assert.equal(fffRes.text, autoRes.text);
    assert.equal(fakeState.calls.length, 0);
    assert.equal(fakeState.created.length, 0);
  });
});