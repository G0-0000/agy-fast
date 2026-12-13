import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  classifyRgExit2Stderr,
  DEFAULT_LOCKFILE_EXCLUDES,
  DEFAULT_MINIFIED_EXCLUDES,
  DEFAULT_SOURCEMAP_EXCLUDES,
  MAX_CONTEXT_LINES,
  parseSearchEngineMode,
  patternTargetsHiddenPath,
  runBatchSearch,
  sanitizeRgIdentityEscapes,
  tokenizeArgs,
  validateReadonlyGitArgs,
} from "../src/tools/batch-search.js";
import { extractSymbols } from "../src/tools/outliners/index.js";
import { isRipgrepAvailable } from "../src/utils/exec-utils.js";
import { globToRegExp, resolvePath, walkFiles } from "../src/utils/fs-utils.js";
import { fuzzyScorePath, rankFuzzyPaths } from "../src/utils/fuzzy-match.js";
import {
  buildEnclosingSection,
  MAX_ENCLOSING_CONCURRENCY,
  MAX_ENCLOSING_FILES,
  stripCommentsPreservingStrings,
  createSymbolClassifier,
} from "../src/utils/smart-search.js";

describe("batch_search", () => {
  let tmpDir: string;

  for (const forceNodeFallback of [false, true]) {
    it(`supports file-only output, line counts and language filtering (forceNodeFallback=${forceNodeFallback})`, async () => {
      const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-search-modes-"));
      try {
        await fs.writeFile(path.join(cwd, "a.ts"), "needle needle\r\n".repeat(75));
        await fs.writeFile(path.join(cwd, "b.tsx"), "needle\n");
        await fs.writeFile(path.join(cwd, "c.py"), "needle\n");
        const search = { type: "text", pattern: "needle", fileType: "TypeScript" } as const;
        const { text } = await runBatchSearch({
          cwd,
          queries: [
            { ...search, outputMode: "count", glob: "*", maxResults: 1 },
            { ...search, outputMode: "files_with_matches", glob: "b.*" },
            { ...search, path: "c.py" },
            { type: "regex", pattern: "^$", outputMode: "count" },
          ],
        }, { forceNodeFallback });
        const sections = text.split("\n\n");
        assert.match(sections[0]!, /a\.ts: 75 matching lines/);
        assert.match(sections[0]!, /truncated; showing 1 files/);
        assert.equal(sections[1]!.split("\n").at(-1), "b.tsx");
        assert.match(sections[2]!, /\(no matches\)/);
        assert.match(sections[3]!, /\(no matches\)/);
      } finally {
        await fs.rm(cwd, { recursive: true, force: true });
      }
    });
  }

  for (const forceNodeFallback of [false, true]) {
    it(`supports multiline content, file lists and counts (forceNodeFallback=${forceNodeFallback})`, async () => {
      const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-multiline-"));
      try {
        await fs.writeFile(path.join(cwd, "a.ts"), "before\r\nstart one\r\nend\r\nafter\r\n");
        await fs.writeFile(path.join(cwd, "b.ts"), "begin end begin end\n");
        await fs.writeFile(path.join(cwd, "c.py"), "start two\nend\n");
        await fs.writeFile(path.join(cwd, "emoji.ts"), "A😀B\n");
        const search = { type: "regex", pattern: "^start.*?end$", fileType: "ts" } as const;
        const { text } = await runBatchSearch({
          cwd,
          queries: [
            { ...search, multiline: true, contextLines: 1 },
            { ...search, multiline: true, maxResults: 1 },
            { ...search, multiline: true, outputMode: "files_with_matches" },
            { ...search, multiline: true, outputMode: "count", pattern: "begin.*?end" },
            { ...search, multiline: true, outputMode: "count" },
            { ...search },
            { type: "text", pattern: "start one\r\nend", multiline: true, outputMode: "files_with_matches" },
            { ...search, path: "a.ts", multiline: true, outputMode: "count", pattern: "^$" },
            { ...search, path: "a.ts", multiline: true, outputMode: "count", pattern: "one|$" },
            { ...search, path: "emoji.ts", multiline: true, outputMode: "count", pattern: "A.B" },
          ],
        }, { forceNodeFallback });
        const sections = text.split("\n\n");
        assert.deepEqual(sections[0]!.split("\n").slice(1), [
          "a.ts", "  1- before", "  2: start one", "  3: end", "  4- after",
        ]);
        assert.match(sections[1]!, /2: start one\n\.\.\. \[truncated/);
        assert.equal(sections[2]!.split("\n").at(-1), "a.ts");
        assert.match(sections[3]!, /b\.ts: 2 matches/);
        assert.match(sections[4]!, /a\.ts: 1 matches/);
        assert.match(sections[5]!, /\(no matches\)/);
        assert.equal(sections[6]!.split("\n").at(-1), "a.ts");
        assert.match(sections[7]!, /\(no matches\)/);
        assert.match(sections[8]!, /a\.ts: 4 matches/);
        assert.match(sections[9]!, /emoji\.ts: 1 matches/);
      } finally {
        await fs.rm(cwd, { recursive: true, force: true });
      }
    });
  }

  it("ranks fuzzy paths and optionally sorts glob results by newest mtime", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-search-paths-"));
    try {
      for (const [file, seconds] of [["mcp-server.ts", 1000], ["mcpserv.ts", 2000], ["mcpserv.py", 3000]] as const) {
        const target = path.join(cwd, file);
        await fs.writeFile(target, "");
        await fs.utimes(target, seconds, seconds);
      }
      const { text } = await runBatchSearch({
        cwd,
        queries: [
          { type: "fuzzy", pattern: "MCPSERV", fileType: "ts" },
          { type: "fuzzy", pattern: "SERV MCP", fileType: "ts", maxResults: 1 },
          { type: "glob", pattern: "*.ts", sortBy: "mtime", maxResults: 1 },
          { type: "glob", pattern: "*.ts" },
        ],
      });
      const sections = text.split("\n\n");
      assert.deepEqual(sections[0]!.split("\n").slice(1), ["mcpserv.ts", "mcp-server.ts"]);
      assert.equal(sections[1]!.split("\n")[1], "mcpserv.ts");
      assert.match(sections[1]!, /truncated; showing 1 files/);
      assert.equal(sections[2]!.split("\n")[1], "mcpserv.ts");
      assert.deepEqual(sections[3]!.split("\n").slice(1), ["mcp-server.ts", "mcpserv.ts"]);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it("handles multiline identity escapes in Node fallback, Windows backslash fuzzy queries, and contiguous fuzzy ranking", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-search-polish-"));
    try {
      await fs.mkdir(path.join(cwd, "src", "tools"), { recursive: true });
      await fs.writeFile(path.join(cwd, "src", "tools", "batch-search.ts"), "key:val\n#tag\n");
      await fs.writeFile(path.join(cwd, "a_serv.ts"), "");
      await fs.writeFile(path.join(cwd, "s_xx_serv.ts"), "");
      await fs.writeFile(path.join(cwd, "s_xx_e_r_v.ts"), "");

      for (const forceNodeFallback of [false, true]) {
        const escRes = await runBatchSearch({
          cwd,
          queries: [
            { type: "regex", pattern: "key\\:val", multiline: true, path: "src/tools/batch-search.ts" },
            { type: "regex", pattern: "\\#tag", multiline: true, path: "src/tools/batch-search.ts" },
          ],
        }, { forceNodeFallback });
        assert.equal(escRes.isError, false);
        assert.match(escRes.text, /1: key:val/);
        assert.match(escRes.text, /2: #tag/);
      }

      const fuzzyRes = await runBatchSearch({
        cwd,
        queries: [
          { type: "fuzzy", pattern: "src\\tools\\batch" },
          { type: "fuzzy", pattern: "serv", fileType: "ts" },
        ],
      });
      const sections = fuzzyRes.text.split("\n\n");
      assert.match(sections[0]!, /src\/tools\/batch-search\.ts/);
      assert.deepEqual(sections[1]!.split("\n").slice(1), [
        "a_serv.ts",
        "s_xx_serv.ts",
        "s_xx_e_r_v.ts",
      ]);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });


  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-search-"));
    await fs.mkdir(path.join(tmpDir, "src", "api"), { recursive: true });
    await fs.mkdir(path.join(tmpDir, "node_modules", "ignored-pkg"), {
      recursive: true,
    });

    await fs.writeFile(
      path.join(tmpDir, "src", "api", "routes.ts"),
      [
        "export function getUsers() {",
        "  return fetchUsers('active');",
        "}",
        "",
        "export function createOrder(id: string) {",
        "  return { id, status: 'PENDING' };",
        "}",
      ].join("\n"),
      "utf8",
    );

    await fs.writeFile(
      path.join(tmpDir, "src", "utils.py"),
      [
        "def fetch_users(mode):",
        "    # helper for FetchUsers",
        "    return [mode]",
      ].join("\n"),
      "utf8",
    );

    // Should be ignored by both rg and Node fallback
    await fs.writeFile(
      path.join(tmpDir, "node_modules", "ignored-pkg", "index.js"),
      "export function getUsers() { return 'ignored'; }\n",
      "utf8",
    );

    // Binary file containing NUL bytes
    await fs.writeFile(
      path.join(tmpDir, "src", "blob.bin"),
      Buffer.from([0x67, 0x65, 0x74, 0x55, 0x73, 0x65, 0x72, 0x73, 0x00, 0xff]),
    );

    // Hidden dotfile that both rg and Node fallback should skip by default
    await fs.writeFile(
      path.join(tmpDir, ".env"),
      "SECRET_KEY=getUsers_secret_token\n",
      "utf8",
    );

    // Multi-file fixture for contextLines + maxResults orphan-context regression test
    await fs.mkdir(path.join(tmpDir, "ctx"), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, "ctx", "a.txt"),
      "a_pre\nCTX_NEEDLE\na_post\nmid1\nmid2\nmid3\na2_pre\nCTX_NEEDLE\na2_post\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(tmpDir, "ctx", "b.txt"),
      "b_pre\nCTX_NEEDLE\nb_post\n",
      "utf8",
    );

    // Initialize git repo for read-only git query tests
    execFileSync("git", ["init", "-q"], { cwd: tmpDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: tmpDir,
    });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: tmpDir });
    execFileSync("git", ["add", "src/api/routes.ts", "src/utils.py"], {
      cwd: tmpDir,
    });
    execFileSync("git", ["commit", "-q", "-m", "initial commit"], {
      cwd: tmpDir,
    });
  });

  after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("runs text, regex, glob, and git queries concurrently in one call", async () => {
    const res = await runBatchSearch({
      cwd: tmpDir,
      queries: [
        { type: "text", pattern: "getUsers", contextLines: 1 },
        { type: "regex", pattern: "fetch_?[uU]sers", caseSensitive: false },
        { type: "glob", pattern: "src/**/*.ts" },
        { type: "git", pattern: "log -n 1 --oneline" },
      ],
    });

    assert.equal(res.isError, false);
    assert.match(res.text, /src\/api\/routes\.ts/);
    assert.match(res.text, /1: export function getUsers/);
    assert.match(res.text, /2-   return fetchUsers/);
    assert.match(res.text, /src\/utils\.py/);
    assert.match(res.text, /initial commit/);
    assert.doesNotMatch(res.text, /ignored-pkg/);
    assert.doesNotMatch(res.text, /blob\.bin/);
  });

  it("produces consistent search matches between rg and Node fallback", async () => {
    const queries = [
      { type: "text" as const, pattern: "createOrder", glob: "*.ts" },
      { type: "regex" as const, pattern: "fetch[_U]sers", caseSensitive: false },
    ];
    const withRg = await runBatchSearch({ cwd: tmpDir, queries });
    const withNode = await runBatchSearch(
      { cwd: tmpDir, queries },
      { forceNodeFallback: true },
    );

    assert.equal(withRg.isError, false);
    assert.equal(withNode.isError, false);
    assert.match(withRg.text, /5: export function createOrder/);
    assert.match(withNode.text, /5: export function createOrder/);
    assert.match(withRg.text, /src\/utils\.py/);
    assert.match(withNode.text, /src\/utils\.py/);
    assert.doesNotMatch(withNode.text, /ignored-pkg/);
    assert.doesNotMatch(withNode.text, /blob\.bin/);

    // Neither rg nor Node fallback should leak hidden .env files by default
    const envRg = await runBatchSearch({
      cwd: tmpDir,
      queries: [{ type: "text", pattern: "getUsers_secret_token" }],
    });
    const envNode = await runBatchSearch(
      {
        cwd: tmpDir,
        queries: [{ type: "text", pattern: "getUsers_secret_token" }],
      },
      { forceNodeFallback: true },
    );
    assert.doesNotMatch(envRg.text, /\.env/);
    assert.doesNotMatch(envNode.text, /\.env/);
  });

  it("strips optional 'git ' prefix and allows read-only git commands", () => {
    assert.deepEqual(validateReadonlyGitArgs("status --short"), [
      "--no-pager",
      "status",
      "--short",
    ]);
    assert.deepEqual(validateReadonlyGitArgs('git log -n 5 --format="%h %s"'), [
      "--no-pager",
      "log",
      "-n",
      "5",
      "--format=%h %s",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("branch --list"), [
      "--no-pager",
      "branch",
      "--list",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("branch -av"), [
      "--no-pager",
      "branch",
      "-av",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("branch --show-current"), [
      "--no-pager",
      "branch",
      "--show-current",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("branch --color=always"), [
      "--no-pager",
      "branch",
      "--color=always",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("branch --color --list"), [
      "--no-pager",
      "branch",
      "--color",
      "--list",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("branch --color --list main*"), [
      "--no-pager",
      "branch",
      "--color",
      "--list",
      "main*",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("branch --abbrev=8 --list"), [
      "--no-pager",
      "branch",
      "--abbrev=8",
      "--list",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("branch --abbrev --list"), [
      "--no-pager",
      "branch",
      "--abbrev",
      "--list",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("branch --column=never"), [
      "--no-pager",
      "branch",
      "--column=never",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("branch --column --all"), [
      "--no-pager",
      "branch",
      "--column",
      "--all",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("tag -l v*"), [
      "--no-pager",
      "tag",
      "-l",
      "v*",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("tag --color --list"), [
      "--no-pager",
      "tag",
      "--color",
      "--list",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("tag --color --list v*"), [
      "--no-pager",
      "tag",
      "--color",
      "--list",
      "v*",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("tag --column=never"), [
      "--no-pager",
      "tag",
      "--column=never",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("tag --column --list"), [
      "--no-pager",
      "tag",
      "--column",
      "--list",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("remote -v"), [
      "--no-pager",
      "remote",
      "-v",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("remote get-url origin"), [
      "--no-pager",
      "remote",
      "get-url",
      "origin",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("grep -n export HEAD -- src/"), [
      "--no-pager",
      "grep",
      "-n",
      "export",
      "HEAD",
      "--",
      "src/",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("grep -c export HEAD"), [
      "--no-pager",
      "grep",
      "-c",
      "export",
      "HEAD",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("grep -cn export HEAD"), [
      "--no-pager",
      "grep",
      "-cn",
      "export",
      "HEAD",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("grep -ci export HEAD"), [
      "--no-pager",
      "grep",
      "-ci",
      "export",
      "HEAD",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("grep -cl export HEAD"), [
      "--no-pager",
      "grep",
      "-cl",
      "export",
      "HEAD",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("grep -e -O HEAD"), [
      "--no-pager",
      "grep",
      "-e",
      "-O",
      "HEAD",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("grep -neFOO HEAD"), [
      "--no-pager",
      "grep",
      "-neFOO",
      "HEAD",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("grep -A 2 foo"), [
      "--no-pager",
      "grep",
      "-A",
      "2",
      "foo",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("grep -A2 foo"), [
      "--no-pager",
      "grep",
      "-A2",
      "foo",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("grep -C 3 foo"), [
      "--no-pager",
      "grep",
      "-C",
      "3",
      "foo",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("grep -m 5 foo"), [
      "--no-pager",
      "grep",
      "-m",
      "5",
      "foo",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("grep -cm5 foo"), [
      "--no-pager",
      "grep",
      "-cm5",
      "foo",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("grep -cA2 foo"), [
      "--no-pager",
      "grep",
      "-cA2",
      "foo",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("grep -m -1 foo"), [
      "--no-pager",
      "grep",
      "-m",
      "-1",
      "foo",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("grep --context 2 foo"), [
      "--no-pager",
      "grep",
      "--context",
      "2",
      "foo",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("grep -e -0xf HEAD"), [
      "--no-pager",
      "grep",
      "-e",
      "-0xf",
      "HEAD",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("rev-list --count HEAD"), [
      "--no-pager",
      "rev-list",
      "--count",
      "HEAD",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("cat-file -p HEAD:src/api/routes.ts"), [
      "--no-pager",
      "cat-file",
      "-p",
      "HEAD:src/api/routes.ts",
    ]);
    assert.deepEqual(validateReadonlyGitArgs("cat-file --mailmap -p HEAD"), [
      "--no-pager",
      "cat-file",
      "--mailmap",
      "-p",
      "HEAD",
    ]);
  });

  it("rejects mutating git subcommands, bypass flags, and combined short flags", () => {
    const blocked = [
      "commit -m evil",
      "push origin main",
      "reset --hard HEAD",
      "checkout main",
      "clean -fd",
      "branch -D feature",
      "branch -Dmain",
      "branch -mrenamed",
      "branch -l --no-list evil-branch",
      "branch -l --no-list -qD main",
      "branch -l --no-list -qm renamed",
      "branch --create-reflog",
      "branch new-branch",
      "branch --color new-branch",
      "branch --column new-branch",
      "branch --abbrev new-branch",
      "branch --color -D --column target",
      "branch --column -D target",
      "branch --abbrev -D target",
      "branch --list --color -D target",
      "branch --color=always new-branch",
      "branch --color -- new-branch",
      "tag v1.0.0",
      "tag -d v1.0.0",
      "tag -dv1.0.0",
      "tag -l -fd v1.0.0",
      "tag -l -am msg v1.0.0",
      "tag --color evil-tag",
      "tag --column evil-tag",
      "tag --color -d --column v0.2.2",
      "tag --column -d v0.2.2",
      "tag -l --color -d v0.2.2",
      "tag --color=always evil-tag",
      "tag --color -- evil-tag",
      "remote add origin https://example.com/repo.git",
      "remote show --prune origin",
      "diff --output=/tmp/leak",
      "diff -c core.pager=sh",
      "diff -ccore.pager=sh",
      "log -cfoo=bar",
      "log --ext-diff",
      "-c core.fsmonitor=evil status",
      "-c core.fsmonitor=evil grep foo",
      "grep -cOless foo",
      "grep -ccore.pager=sh foo",
      "grep -Oless foo",
      "grep -nO foo",
      "grep -C -Oless foo",
      "grep -COless foo",
      "grep -A -Osh foo",
      "grep -A --open-files-in-pager=sh foo",
      "grep -m0xf --open-files-in-pager=sh foo",
      "grep -A0xe -Osh foo",
      "grep -cm0xf -Osh foo",
      "grep -B0xf --no-index foo",
      "grep -m -0xf --open-files-in-pager=sh foo",
      "grep --max-count -0xf --open-files-in-pager=sh foo",
      "grep --max-c -0xf --open-files-in-pager=sh foo",
      "grep --max-depth -0xf --open-files-in-pager=sh foo",
      "grep -m -f --open-files-in-pager=sh foo",
      "grep -m -e --open-files-in-pager=sh foo",
      "grep --context -Oless foo",
      "grep -e -- -Oless",
      "grep --open-files-in-pager=sh foo",
      "grep --op foo",
      "grep --no-index foo",
      "grep --no-ind foo",
      "grep --textconv foo",
      "grep --ext-grep foo",
      "rev-list --stdin HEAD",
      "cat-file --t HEAD:doc.txt",
      "cat-file --p=doc.txt --t HEAD",
      "cat-file --textconv HEAD:doc.txt",
      "cat-file --te HEAD:doc.txt",
      "cat-file --filters HEAD:doc.txt",
      "cat-file --fi HEAD:doc.txt",
      "cat-file --f HEAD:doc.txt",
      "cat-file --path=doc.txt -p HEAD",
      "cat-file --batch",
      "cat-file --ba",
      "cat-file --batch-check",
      "cat-file --batch-all-objects",
      "cat-file -Z",
      "cat-file --buffer",
      "cat-file --follow-symlinks",
      "cat-file -pt HEAD",
      "cat-file --mailmap=foo -p HEAD",
      'log "unterminated',
    ];
    for (const cmd of blocked) {
      assert.throws(
        () => validateReadonlyGitArgs(cmd),
        `Expected '${cmd}' to be rejected`,
      );
    }
  });

  it("handles file targets for git/glob and avoids orphan context lines at maxResults", async () => {
    const filePathQueries = await runBatchSearch({
      cwd: tmpDir,
      queries: [
        { type: "git", pattern: "log -n 1 --oneline", path: "src/api/routes.ts" },
        { type: "glob", pattern: "*.ts", path: "src/api/routes.ts" },
      ],
    });
    assert.equal(filePathQueries.isError, false);
    assert.match(filePathQueries.text, /initial commit/);
    assert.match(filePathQueries.text, /src\/api\/routes\.ts/);
    assert.doesNotMatch(filePathQueries.text, /ENOTDIR/);

    const rgCtx = await runBatchSearch({
      cwd: path.join(tmpDir, "ctx"),
      queries: [{ type: "text", pattern: "CTX_NEEDLE", contextLines: 1, maxResults: 1 }],
    });
    const nodeCtx = await runBatchSearch(
      {
        cwd: path.join(tmpDir, "ctx"),
        queries: [{ type: "text", pattern: "CTX_NEEDLE", contextLines: 1, maxResults: 1 }],
      },
      { forceNodeFallback: true },
    );
    // Neither backend should include before-context for dropped matches
    assert.doesNotMatch(rgCtx.text, /a2_pre/);
    assert.doesNotMatch(nodeCtx.text, /a2_pre/);
    assert.doesNotMatch(nodeCtx.text, /b_pre/);
    // Ensure rg output contains only files that have at least one actual ':' match line
    const rgFileBlocks = rgCtx.text.split(/\n(?=[ab]\.txt\n)/).slice(1);
    for (const block of rgFileBlocks) {
      assert.match(block, /\d+: /, `Orphan context block without match:\n${block}`);
    }
  });

  it("keeps the first matches in path order when maxResults truncates", async () => {
    const manyDir = path.join(tmpDir, "many");
    for (let i = 0; i < 40; i++) {
      const sub = path.join(manyDir, `d${i % 4}`);
      await fs.mkdir(sub, { recursive: true });
      await fs.writeFile(
        path.join(sub, `f${String(i).padStart(2, "0")}.txt`),
        "pre\nMANY_NEEDLE one\nmid\nMANY_NEEDLE two\npost\n",
        "utf8",
      );
    }
    const query = { type: "text" as const, pattern: "MANY_NEEDLE", contextLines: 1, maxResults: 7 };
    const runs = await Promise.all(
      Array.from({ length: 5 }, () => runBatchSearch({ cwd: manyDir, queries: [query] })),
    );
    const nodeRun = await runBatchSearch(
      { cwd: manyDir, queries: [query] },
      { forceNodeFallback: true },
    );

    // d0 holds f00, f04, f08, ...; two matches per file, so 7 matches end
    // after the first match of the fourth file.
    const expected = [
      "d0/f00.txt",
      "  1- pre",
      "  2: MANY_NEEDLE one",
      "  3- mid",
      "  4: MANY_NEEDLE two",
      "  5- post",
      "d0/f04.txt",
      "  1- pre",
      "  2: MANY_NEEDLE one",
      "  3- mid",
      "  4: MANY_NEEDLE two",
      "  5- post",
      "d0/f08.txt",
      "  1- pre",
      "  2: MANY_NEEDLE one",
      "  3- mid",
      "  4: MANY_NEEDLE two",
      "  5- post",
      "d0/f12.txt",
      "  1- pre",
      "  2: MANY_NEEDLE one",
      "  3- mid",
      "... [truncated at 7 matches]",
    ].join("\n");
    for (const res of [...runs, nodeRun]) {
      assert.equal(res.isError, false);
      assert.ok(res.text.includes(expected), `Unexpected result set:\n${res.text}`);
    }

    // Each line of a multiline match counts as one match.
    const multilineQuery = {
      type: "regex" as const,
      pattern: "MANY_NEEDLE one\\nmid",
      multiline: true,
      maxResults: 5,
    };
    const multilineRuns = await Promise.all(
      Array.from({ length: 5 }, () => runBatchSearch({ cwd: manyDir, queries: [multilineQuery] })),
    );
    const multilineNodeRun = await runBatchSearch(
      { cwd: manyDir, queries: [multilineQuery] },
      { forceNodeFallback: true },
    );
    const multilineExpected = [
      "d0/f00.txt",
      "  2: MANY_NEEDLE one",
      "  3: mid",
      "d0/f04.txt",
      "  2: MANY_NEEDLE one",
      "  3: mid",
      "d0/f08.txt",
      "  2: MANY_NEEDLE one",
      "... [truncated at 5 matches]",
    ].join("\n");
    for (const res of [...multilineRuns, multilineNodeRun]) {
      assert.equal(res.isError, false);
      assert.ok(res.text.includes(multilineExpected), `Unexpected result set:\n${res.text}`);
    }

    // Truncated adjacent matches with contextLines>0 must NOT leave line-number gaps,
    // and single-file search / dash filename / RIPGREP_CONFIG_PATH must match Node parity.
    const parityDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-rg-parity-"));
    const prevRgrc = process.env.RIPGREP_CONFIG_PATH;
    try {
      await fs.writeFile(path.join(parityDir, "adj.txt"), "foo 1\nfoo 2\nbar 3\n", "utf8");
      await fs.writeFile(path.join(parityDir, "multi.txt"), "pre\nalpha\nbeta\ngamma\npost1\n", "utf8");
      await fs.writeFile(path.join(parityDir, "-"), "dash_file_hit\n", "utf8");
      await fs.writeFile(path.join(parityDir, "crlf.txt"), "alpha\r\nbeta\r\n", "utf8");
      await fs.writeFile(path.join(parityDir, "bin.dat"), Buffer.from("needle\x00binary\n"));
      const rgrc = path.join(parityDir, ".ripgreprc");
      await fs.writeFile(rgrc, "--color=always\n--smart-case\n--context=1\n", "utf8");
      process.env.RIPGREP_CONFIG_PATH = rgrc;

      for (const forceNodeFallback of [false, true]) {
        const res = await runBatchSearch(
          {
            cwd: parityDir,
            queries: [
              { type: "text", pattern: "foo", path: "adj.txt", contextLines: 2, maxResults: 1 },
              { type: "regex", pattern: "alpha\\nbeta\\ngamma", path: "multi.txt", multiline: true, contextLines: 2, maxResults: 2 },
              { type: "text", pattern: "dash_file_hit" },
              { type: "text", pattern: "foo", path: "adj.txt", glob: "*.ts" },
              { type: "text", pattern: "foo", path: "adj.txt", glob: "!*.ts" },
              { type: "text", pattern: "foo", path: "adj.txt", glob: "!*.txt" },
              { type: "text", pattern: "needle", path: "bin.dat" },
              { type: "regex", pattern: "^alpha$", path: "crlf.txt" },
            ],
          },
          { forceNodeFallback },
        );
        assert.equal(res.isError, false);
        const sections = res.text.split("\n\n");
        assert.ok(sections[0]!.includes("  1: foo 1\n  2- foo 2\n  3- bar 3"), sections[0]);
        assert.ok(sections[1]!.includes("  2: alpha\n  3: beta\n  4- gamma\n  5- post1"), sections[1]);
        assert.match(sections[2]!, /dash_file_hit/);
        assert.match(sections[3]!, /\(no matches\)/);
        assert.match(sections[4]!, /1: foo 1/);
        assert.match(sections[5]!, /\(no matches\)/);
        assert.match(sections[6]!, /\(no matches\)/);
        assert.match(sections[7]!, /1: alpha/);
      }
    } finally {
      if (prevRgrc === undefined) delete process.env.RIPGREP_CONFIG_PATH;
      else process.env.RIPGREP_CONFIG_PATH = prevRgrc;
      await fs.rm(parityDir, { recursive: true, force: true });
    }
  });

  it("tokenizes quoted arguments properly", () => {
    assert.deepEqual(tokenizeArgs(`log --grep="hello world" -n 3`), [
      "log",
      "--grep=hello world",
      "-n",
      "3",
    ]);
  });

  it("enforces strict output budgets and reports invalid inputs cleanly", async () => {
    const empty = await runBatchSearch({ cwd: tmpDir, queries: [] });
    assert.equal(empty.isError, true);

    const badCwd = await runBatchSearch({
      cwd: path.join(tmpDir, "does-not-exist"),
      queries: [{ type: "glob", pattern: "*" }],
    });
    assert.equal(badCwd.isError, true);

    const badRegex = await runBatchSearch(
      { cwd: tmpDir, queries: [{ type: "regex", pattern: "[invalid(" }] },
      { forceNodeFallback: true },
    );
    assert.equal(badRegex.isError, false);
    assert.match(badRegex.text, /ERROR:/);

    const tinyBudget = await runBatchSearch({
      cwd: tmpDir,
      maxChars: 500,
      queries: Array.from({ length: 6 }, (_, i) => ({
        type: "text" as const,
        pattern: i === 0 ? "e" : `QueryMiss_${i}`,
        maxResults: 50,
      })),
    });
    assert.ok(
      tinyBudget.text.length <= 500,
      `Expected <= 500 chars, got ${tinyBudget.text.length}`,
    );
    assert.match(tinyBudget.text, /## Query 6/);

    // Default call with heavy multi-byte UTF-8 matches must stay <= 8,800 UTF-8 bytes to avoid host spill-to-disk
    const cjkFile = path.join(tmpDir, "cjk-heavy.txt");
    const cjkLines = Array.from(
      { length: 120 },
      (_, i) => `第${i + 1}行：中文测试数据_CJK_MATCH_锚点_用于验证默认内联字节上限不触发落盘_${"测试内容".repeat(12)}`,
    );
    await fs.writeFile(cjkFile, cjkLines.join("\n"), "utf8");
    const cjkRes = await runBatchSearch({
      cwd: tmpDir,
      queries: [
        { type: "text", pattern: "CJK_MATCH", path: "cjk-heavy.txt", maxResults: 120 },
        { type: "text", pattern: "getUsers", path: "src/api/routes.ts" },
      ],
    });
    assert.equal(cjkRes.isError, false);
    const cjkBytes = Buffer.byteLength(cjkRes.text, "utf8");
    assert.ok(
      cjkBytes <= 8_800,
      `Expected default batch_search UTF-8 bytes <= 8800, got ${cjkBytes}`,
    );
    assert.match(cjkRes.text, /## Query 2/);
    assert.match(cjkRes.text, /getUsers/);

    // Explicit maxChars > 8800 is still hard-capped <= 8800 UTF-8 bytes
    const explicitLarge = await runBatchSearch({
      cwd: tmpDir,
      maxChars: 50_000,
      queries: [{ type: "text", pattern: "CJK_MATCH", path: "cjk-heavy.txt", maxResults: 120 }],
    });
    assert.equal(explicitLarge.isError, false);
    assert.ok(Buffer.byteLength(explicitLarge.text, "utf8") <= 8_800);

    // Glob truncation reports omitted top-level directories
    const globDir = path.join(tmpDir, "glob-many");
    await fs.mkdir(path.join(globDir, "alpha"), { recursive: true });
    await fs.mkdir(path.join(globDir, "views"), { recursive: true });
    await fs.mkdir(path.join(globDir, "components"), { recursive: true });
    for (let i = 0; i < 6; i++) {
      await fs.writeFile(path.join(globDir, "alpha", `a${i}.ts`), "x", "utf8");
      await fs.writeFile(path.join(globDir, "views", `v${i}.vue`), "x", "utf8");
      await fs.writeFile(path.join(globDir, "components", `c${i}.vue`), "x", "utf8");
    }
    const globTrunc = await runBatchSearch({
      cwd: globDir,
      queries: [{ type: "glob", pattern: "**/*", maxResults: 5 }],
    });
    assert.equal(globTrunc.isError, false);
    assert.match(globTrunc.text, /truncated at 5 of 18 files/);
    assert.match(globTrunc.text, /omitted dirs:/);
    assert.match(globTrunc.text, /views\/ \(6\)/);
  });

  it("auto-recovers regex alternation and bare keywords passed to glob queries", async () => {
    const globDir = path.join(tmpDir, "glob-fallback");
    await fs.mkdir(path.join(globDir, "proxy"), { recursive: true });
    await fs.mkdir(path.join(globDir, "scripts"), { recursive: true });
    await fs.writeFile(path.join(globDir, "proxy", "network.ts"), "export {};", "utf8");
    await fs.writeFile(path.join(globDir, "scripts", "live-smoke.ts"), "export {};", "utf8");
    await fs.writeFile(path.join(globDir, "scripts", "mission-check.mjs"), "export {};", "utf8");

    const res = await runBatchSearch({
      cwd: globDir,
      queries: [
        { type: "glob", pattern: "proxy" },
        { type: "glob", pattern: "smoke|mission|lock", path: "scripts" },
        { type: "glob", pattern: "foo|bar", path: "scripts" },
        { type: "glob", pattern: "missing.ts" },
      ],
    });
    assert.equal(res.isError, false);
    assert.match(res.text, /auto-expanded regex '\|'/);
    assert.match(res.text, /showing case-insensitive path matches for "\*proxy\*"/);
    assert.match(res.text, /proxy\/network\.ts/);
    assert.match(res.text, /scripts\/live-smoke\.ts/);
    assert.match(res.text, /scripts\/mission-check\.mjs/);
    assert.match(res.text, /hint: glob uses \* and \{a,b\}, not regex \|/);
    // Missing exact filename with extension stays clean "(no files matched)"
    assert.match(res.text, /## Query 4 \[glob\] missing\.ts\n\(no files matched\)/);

    // If an exact bare file exists, exact match wins without triggering fallback note
    await fs.writeFile(path.join(globDir, "proxy", "exactfile"), "x", "utf8");
    const exactRes = await runBatchSearch({
      cwd: globDir,
      queries: [{ type: "glob", pattern: "exactfile" }],
    });
    assert.equal(exactRes.isError, false);
    assert.match(exactRes.text, /proxy\/exactfile/);
    assert.doesNotMatch(exactRes.text, /auto-expanded|showing case-insensitive/);
  });

  it("circuit-breaks corrupted queries (boolean/null) without crashing and accepts stringified JSON arrays", async () => {
    const corrupt = await runBatchSearch({
      cwd: tmpDir,
      queries: [null, true] as unknown as never[],
    });
    assert.equal(corrupt.isError, true);
    assert.match(corrupt.text, /nested argument serialization corruption/i);
    assert.match(corrupt.text, /queries\[0\]: received null/);
    assert.match(corrupt.text, /queries\[1\]: received boolean \(true\)/);

    const topCorrupt = await runBatchSearch({
      cwd: tmpDir,
      queries: false as unknown as never[],
    });
    assert.equal(topCorrupt.isError, true);
    assert.match(topCorrupt.text, /queries: received boolean \(false\)/);

    const stringified = await runBatchSearch({
      cwd: tmpDir,
      queries: JSON.stringify([{ type: "text", pattern: "getUsers", path: "src/api/routes.ts" }]) as unknown as never[],
    });
    assert.equal(stringified.isError, false);
    assert.match(stringified.text, /getUsers/);

    // Shell chaining operators in git queries are rejected with clear guidance
    const chainedGit = await runBatchSearch({
      cwd: tmpDir,
      queries: [{ type: "git", pattern: "status && diff --stat" }],
    });
    assert.equal(chainedGit.isError, false);
    assert.match(chainedGit.text, /Shell operator '&&' is not supported/);
  });

  it("hardens untrusted git config execution, fixes branch/tag --merged & shortlog, and enforces truncation + surrogate safety", async () => {
    // 1. branch/tag --merged <commit> and tag --contains HEAD v* allowed; flag bypasses still blocked
    assert.deepEqual(validateReadonlyGitArgs("branch --merged main"), ["--no-pager", "branch", "--merged", "main"]);
    assert.deepEqual(validateReadonlyGitArgs("branch --no-merged origin/main"), ["--no-pager", "branch", "--no-merged", "origin/main"]);
    assert.deepEqual(validateReadonlyGitArgs("tag --merged main"), ["--no-pager", "tag", "--merged", "main"]);
    assert.deepEqual(validateReadonlyGitArgs("tag --contains HEAD v*"), ["--no-pager", "tag", "--contains", "HEAD", "v*"]);
    for (const bad of [
      "branch --merged -D victim",
      "branch --merged --delete victim",
      "branch --points-at -- --no-points-at -D victim",
      "branch --merged -- -D victim",
      "tag --merged -d v1.0",
      "tag --points-at -- --no-points-at -d v1.0",
      "tag --contains -- -d v1.0",
      "tag -v v1.0",
      "tag --verify v1.0",
      "remote show ssh://git@127.0.0.1:2222/repo.git",
      "remote show https://example.com/repo.git",
    ]) {
      assert.throws(() => validateReadonlyGitArgs(bad), `Expected '${bad}' to be rejected`);
    }

    // 2. Untrusted .git/config diff.external, textconv, and core.fsmonitor must NOT execute
    const untrustedRepo = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-git-hardening-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: untrustedRepo });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: untrustedRepo });
      execFileSync("git", ["config", "user.name", "Test User"], { cwd: untrustedRepo });
      await fs.writeFile(path.join(untrustedRepo, "doc.txt"), "v1\n", "utf8");
      await fs.writeFile(path.join(untrustedRepo, ".gitattributes"), "*.txt diff=evil\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: untrustedRepo });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: untrustedRepo });
      await fs.writeFile(path.join(untrustedRepo, "doc.txt"), "v2\n", "utf8");

      const markerExt = path.join(untrustedRepo, "pwn_ext");
      const markerTc = path.join(untrustedRepo, "pwn_tc");
      const markerFs = path.join(untrustedRepo, "pwn_fs");
      const markerGpg = path.join(untrustedRepo, "pwn_gpg");
      const touchCmd = (p: string) =>
        `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`require('fs').writeFileSync(${JSON.stringify(p)},'1')`)}`;
      execFileSync("git", ["config", "diff.external", touchCmd(markerExt)], { cwd: untrustedRepo });
      execFileSync("git", ["config", "diff.evil.textconv", touchCmd(markerTc)], { cwd: untrustedRepo });
      execFileSync("git", ["config", "core.fsmonitor", touchCmd(markerFs)], { cwd: untrustedRepo });
      execFileSync("git", ["config", "gpg.program", touchCmd(markerGpg)], { cwd: untrustedRepo });
      execFileSync("git", ["remote", "add", "show", "https://example.invalid/repo.git"], { cwd: untrustedRepo });

      const gRes = await runBatchSearch({
        cwd: untrustedRepo,
        queries: [
          { type: "git", pattern: "status --short" },
          { type: "git", pattern: "diff" },
          { type: "git", pattern: "blame doc.txt" },
          { type: "git", pattern: "shortlog -sn" },
          { type: "git", pattern: "shortlog -S v1 HEAD" },
          { type: "git", pattern: "log --show-signature -n 1" },
          { type: "git", pattern: "remote get-url show" },
        ],
      });
      assert.equal(gRes.isError, false);
      assert.match(gRes.text, /Test User/); // shortlog returns actual commit count instead of (empty output)
      assert.match(gRes.text, /https:\/\/example\.invalid\/repo\.git/); // remote named 'show' must not inject -n
      assert.equal(await fs.access(markerExt).then(() => true, () => false), false);
      assert.equal(await fs.access(markerTc).then(() => true, () => false), false);
      assert.equal(await fs.access(markerFs).then(() => true, () => false), false);
      assert.equal(await fs.access(markerGpg).then(() => true, () => false), false);

      // Prefix abbreviations of --ext-diff / --textconv and verbose git status flags are also rejected
      assert.throws(() => validateReadonlyGitArgs("diff --textc"), /not allowed/i);
      assert.throws(() => validateReadonlyGitArgs("diff --ext-dif"), /not allowed/i);
      for (const badStatus of [
        "status -v",
        "status -vv",
        "status --verbose",
        "status --verb",
        "status --v",
        "status --verbose=2",
        "status -bv",
        "status -sv",
        "status -vuall",
        "status --long -v",
      ]) {
        assert.throws(() => validateReadonlyGitArgs(badStatus), `Expected '${badStatus}' to be rejected`);
      }
      for (const okStatus of [
        "status",
        "status --short",
        "status -sb",
        "status -uall",
        "status -suall",
        "status -M50",
        "status --no-verbose",
        "status -- -v",
        "status -- --verbose",
      ]) {
        assert.doesNotThrow(() => validateReadonlyGitArgs(okStatus), `Expected '${okStatus}' to be allowed`);
      }

      // Stage doc.txt as well so both staged (-v/--verbose) and unstaged (-vv) textconv paths are covered
      execFileSync("git", ["add", "doc.txt"], { cwd: untrustedRepo });
      await fs.writeFile(path.join(untrustedRepo, "doc.txt"), "v3\n", "utf8");
      const statusRes = await runBatchSearch({
        cwd: untrustedRepo,
        queries: [
          { type: "git", pattern: "status -v" },
          { type: "git", pattern: "status -vv" },
          { type: "git", pattern: "status --verbose" },
          { type: "git", pattern: "status --no-verbose" },
        ],
      });
      assert.equal(statusRes.isError, false);
      assert.match(statusRes.text, /Flag '-v' is not allowed/);
      assert.match(statusRes.text, /Flag '-vv' is not allowed/);
      assert.match(statusRes.text, /Flag '--verbose' is not allowed/);
      assert.equal(await fs.access(markerTc).then(() => true, () => false), false);
    } finally {
      await fs.rm(untrustedRepo, { recursive: true, force: true });
    }

    // 3. Single-file search accurately reports truncation, preserves contextLines across files after perFileCap, avoids phantom EOF ^$ match, and avoids lone surrogates
    const edgeDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-search-edge-"));
    try {
      await fs.writeFile(
        path.join(edgeDir, "a-many.txt"),
        "needle\n".repeat(80) + "a" + "🚀".repeat(130) + "\n",
        "utf8",
      );
      await fs.writeFile(path.join(edgeDir, "b-ctx.txt"), "before-ctx-line\nneedle\nafter-ctx-line\n", "utf8");
      await fs.writeFile(path.join(edgeDir, "nonempty.txt"), "line1\nline2\n", "utf8");
      for (let i = 0; i < 18; i++) {
        await fs.writeFile(path.join(edgeDir, `m-pad-${String(i).padStart(2, "0")}.txt`), "filler\n", "utf8");
      }
      await fs.writeFile(path.join(edgeDir, "z-batch2.txt"), "batch2-before\nneedle\nbatch2-after\n", "utf8");
      for (const forceNodeFallback of [false, true]) {
        const res = await runBatchSearch(
          {
            cwd: edgeDir,
            queries: [
              { type: "text", pattern: "needle", path: "a-many.txt", maxResults: 40 },
              { type: "text", pattern: "needle", path: "a-many.txt", maxResults: 60 },
              { type: "text", pattern: "a🚀", path: "a-many.txt" },
              { type: "regex", pattern: "^$", path: "nonempty.txt" },
              { type: "text", pattern: "needle", contextLines: 1, maxResults: 80 },
            ],
          },
          { forceNodeFallback },
        );
        assert.equal(res.isError, false);
        const sections = res.text.split("\n\n");
        assert.match(sections[0]!, /truncated at 40 matches/);
        assert.match(sections[1]!, /truncated at 60 matches/);
        assert.equal(
          /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(res.text),
          false,
          "batch_search output must not contain lone UTF-16 surrogates",
        );
        assert.match(sections[3]!, /\(no matches\)/);
        assert.match(sections[4]!, /before-ctx-line/);
        assert.match(sections[4]!, /z-batch2\.txt/);
      }
    } finally {
      await fs.rm(edgeDir, { recursive: true, force: true });
    }
  });

  it("windows long-line matches past col 240 with accurate CJK/emoji offsets and surrogate safety (rg and Node fallback parity)", async () => {
    const longDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-longline-"));
    try {
      const longLines = [
        `# Doc ${"alpha ".repeat(110)}EXACT_COL650_PHRASE${" tail".repeat(40)}`,
        `prefix ${"beta ".repeat(60)}CaseMixed_Regex_777${" end".repeat(50)}`,
        `short_prefix_NEEDLE_EARLY ${"pad".repeat(120)}`,
        `${"x".repeat(520)}END_OF_LINE_ANCHOR`,
        `a${"🚀".repeat(160)}a${"中文前缀".repeat(30)}🎯CJK_EMOJI_TARGET🎉${"🎉".repeat(160)}`,
        `ctx_long_line_${"c".repeat(300)}`,
        `${"m".repeat(300)}MULTI_LINE_START`,
        `MULTI_LINE_END${"n".repeat(300)}`,
      ];
      await fs.writeFile(path.join(longDir, "long-md.md"), `${longLines.join("\n")}\n`, "utf8");

      const queries = [
        { type: "text" as const, pattern: "EXACT_COL650_PHRASE", path: "long-md.md" },
        { type: "regex" as const, pattern: "casemixed_regex_\\d+", caseSensitive: false, path: "long-md.md" },
        { type: "text" as const, pattern: "NEEDLE_EARLY", path: "long-md.md" },
        { type: "text" as const, pattern: "END_OF_LINE_ANCHOR", path: "long-md.md" },
        { type: "text" as const, pattern: "🎯CJK_EMOJI_TARGET🎉", path: "long-md.md", contextLines: 1 },
        { type: "regex" as const, pattern: "MULTI_LINE_START\\nMULTI_LINE_END", multiline: true, path: "long-md.md" },
      ];

      const rgRes = await runBatchSearch({ cwd: longDir, queries });
      const nodeRes = await runBatchSearch({ cwd: longDir, queries }, { forceNodeFallback: true });

      assert.equal(rgRes.isError, false);
      assert.equal(nodeRes.isError, false);
      assert.equal(rgRes.text, nodeRes.text, "rg and Node fallback long-line windowing must match exactly");
      assert.equal(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(rgRes.text),
        false,
        "windowed output must not contain lone UTF-16 surrogates",
      );

      const sections = rgRes.text.split("\n\n");
      assert.equal(sections.length, 6);

      // Q1: match past col 650 is windowed with leading + trailing "..." and visible
      const q1Line = sections[0]!.split("\n").find((l) => l.startsWith("  1: "));
      assert.ok(q1Line, sections[0]);
      assert.match(q1Line, /^  1: \.\.\..*EXACT_COL650_PHRASE.*\.\.\.$/);
      assert.ok(q1Line.length <= 260, `Expected compact window, got ${q1Line.length} chars`);

      // Q2: case-insensitive regex past col 300 is visible
      const q2Line = sections[1]!.split("\n").find((l) => l.startsWith("  2: "));
      assert.ok(q2Line, sections[1]);
      assert.match(q2Line, /^  2: \.\.\..*CaseMixed_Regex_777.*\.\.\.$/);

      // Q3: match inside [0, 240] preserves exact prefix truncation (no leading "...")
      const q3Line = sections[2]!.split("\n").find((l) => l.startsWith("  3: "));
      assert.ok(q3Line, sections[2]);
      assert.match(q3Line, /^  3: short_prefix_NEEDLE_EARLY .*\.\.\.$/);
      assert.doesNotMatch(q3Line, /^  3: \.\.\./);

      // Q4: match at end of long line has leading "..." and no trailing "..."
      const q4Line = sections[3]!.split("\n").find((l) => l.startsWith("  4: "));
      assert.ok(q4Line, sections[3]);
      assert.match(q4Line, /^  4: \.\.\..*END_OF_LINE_ANCHOR$/);
      assert.doesNotMatch(q4Line, /\.\.\.$/);

      // Q5: CJK + 4-byte emoji UTF-8 byte-to-UTF-16 conversion accuracy + context line prefix trimming
      const q5MatchLine = sections[4]!.split("\n").find((l) => l.startsWith("  5: "));
      const q5CtxLine = sections[4]!.split("\n").find((l) => l.startsWith("  6- "));
      assert.ok(q5MatchLine, sections[4]);
      assert.match(q5MatchLine, /^  5: \.\.\..*🎯CJK_EMOJI_TARGET🎉.*\.\.\.$/);
      assert.ok(q5CtxLine, sections[4]);
      assert.match(q5CtxLine, /^  6- ctx_long_line_c+\.\.\.$/);
      assert.ok(q5CtxLine.length <= 255, `Expected context prefix trim <= 255, got ${q5CtxLine.length}`);

      // Q6: multiline match across two long lines windows line 7 around MULTI_LINE_START and keeps line 8 prefix
      const q6Line7 = sections[5]!.split("\n").find((l) => l.startsWith("  7: "));
      const q6Line8 = sections[5]!.split("\n").find((l) => l.startsWith("  8: "));
      assert.ok(q6Line7, sections[5]);
      assert.ok(q6Line8, sections[5]);
      assert.match(q6Line7, /^  7: \.\.\..*MULTI_LINE_START$/);
      assert.match(q6Line8, /^  8: MULTI_LINE_ENDn+\.\.\.$/);
    } finally {
      await fs.rm(longDir, { recursive: true, force: true });
    }
  });

  it("prevents multi-file starvation under tight budgets, avoids orphan context, and reports omitted files cleanly", async () => {
    const budgetDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-budget-fair-"));
    try {
      // Helper to verify every rendered file block has >=1 real match and zero orphan context lines
      const assertNoOrphanContext = (sectionText: string, ctxRadius: number) => {
        const lines = sectionText.split("\n").slice(1); // skip "## Query ..."
        let currentFile: string | null = null;
        let matchNums: number[] = [];
        let ctxNums: number[] = [];
        const flush = () => {
          if (!currentFile) return;
          assert.ok(
            matchNums.length > 0,
            `File ${currentFile} rendered with 0 real match lines:\n${sectionText}`,
          );
          for (const cLn of ctxNums) {
            const attached = matchNums.some((mLn) => Math.abs(cLn - mLn) <= ctxRadius);
            assert.ok(
              attached,
              `Orphan context line ${cLn} in ${currentFile} (matches: ${matchNums.join(",")}):\n${sectionText}`,
            );
          }
        };
        for (const line of lines) {
          if (line.startsWith("... [")) {
            flush();
            currentFile = null;
            matchNums = [];
            ctxNums = [];
            continue;
          }
          if (line.startsWith("  ... (+")) continue;
          const m = /^  (\d+)([:-]) /.exec(line);
          if (m) {
            const ln = Number(m[1]);
            if (m[2] === ":") matchNums.push(ln);
            else ctxNums.push(ln);
          } else if (line.trim().length > 0) {
            flush();
            currentFile = line.trim();
            matchNums = [];
            ctxNums = [];
          }
        }
        flush();
      };

      // 1. Exact 4-file `return ` with contextLines: 2 under tight maxChars (repro of file starvation bug)
      const fourDir = path.join(budgetDir, "four");
      await fs.mkdir(fourDir, { recursive: true });
      for (const name of ["a.ts", "b.ts", "c.ts", "d.ts"]) {
        const chunks: string[] = [];
        for (let k = 1; k <= 8; k++) {
          chunks.push(
            `// ${name} fn${k} before-2 padding-text-for-context`,
            `function ${name[0]}Fn${k}(arg: string) {`,
            `  return "${name}_val_${k}_" + arg;`,
            `}`,
            `// ${name} fn${k} after-2 padding-text-for-context`,
            `// separator ${k}`,
          );
        }
        await fs.writeFile(path.join(fourDir, name), `${chunks.join("\n")}\n`, "utf8");
      }

      const normalizeSpillPath = (text: string) =>
        text.replace(/spill-\d+-[a-z0-9_-]+-[0-9a-f]+\.txt/g, "spill-<id>.txt");

      const fourQuery = [{ type: "text" as const, pattern: "return ", contextLines: 2, maxResults: 40 }];
      const rgFour = await runBatchSearch({ cwd: fourDir, maxChars: 1200, queries: fourQuery });
      const nodeFour = await runBatchSearch(
        { cwd: fourDir, maxChars: 1200, queries: fourQuery },
        { forceNodeFallback: true },
      );
      assert.equal(rgFour.isError, false);
      assert.equal(
        normalizeSpillPath(rgFour.text),
        normalizeSpillPath(nodeFour.text),
        "4-file budgeted output must match between rg and Node fallback",
      );
      assert.ok(rgFour.text.length <= 1200, `Expected <= 1200 chars, got ${rgFour.text.length}`);
      for (const name of ["a.ts", "b.ts", "c.ts", "d.ts"]) {
        assert.ok(rgFour.text.includes(`\n${name}\n`), `Expected ${name} to be shown:\n${rgFour.text}`);
        assert.ok(rgFour.text.includes(`${name}_val_1_`), `Expected first match of ${name}:\n${rgFour.text}`);
      }
      assert.match(rgFour.text, /\(\+\d+ more match/);
      assert.match(rgFour.text, /\.\.\. \[truncated: showed \d+ of 32 matches across 4 files\]/);
      assertNoOrphanContext(rgFour.text, 2);

      // 2. All matches fit, only context lines omitted (verifies context-after-matches priority + zero orphans)
      const ctxOnlyDir = path.join(budgetDir, "ctx-only");
      await fs.mkdir(ctxOnlyDir, { recursive: true });
      for (const name of ["f1.ts", "f2.ts", "f3.ts", "f4.ts"]) {
        const lines = [
          `// ${name} pre2 ${"p".repeat(90)}`,
          `// ${name} pre1 ${"q".repeat(90)}`,
          `return "${name}_m1";`,
          `// ${name} post1 ${"r".repeat(90)}`,
          `// ${name} post2 ${"s".repeat(90)}`,
          `// gap`,
          `// ${name} pre2b ${"t".repeat(90)}`,
          `// ${name} pre1b ${"u".repeat(90)}`,
          `return "${name}_m2";`,
          `// ${name} post1b ${"v".repeat(90)}`,
          `// ${name} post2b ${"w".repeat(90)}`,
        ];
        await fs.writeFile(path.join(ctxOnlyDir, name), `${lines.join("\n")}\n`, "utf8");
      }
      const ctxOnlyQuery = [{ type: "text" as const, pattern: "return ", contextLines: 2 }];
      const rgCtxOnly = await runBatchSearch({ cwd: ctxOnlyDir, maxChars: 900, queries: ctxOnlyQuery });
      const nodeCtxOnly = await runBatchSearch(
        { cwd: ctxOnlyDir, maxChars: 900, queries: ctxOnlyQuery },
        { forceNodeFallback: true },
      );
      assert.equal(normalizeSpillPath(rgCtxOnly.text), normalizeSpillPath(nodeCtxOnly.text));
      assert.ok(rgCtxOnly.text.length <= 900);
      for (const name of ["f1.ts", "f2.ts", "f3.ts", "f4.ts"]) {
        assert.ok(rgCtxOnly.text.includes(`${name}_m1`), rgCtxOnly.text);
        assert.ok(rgCtxOnly.text.includes(`${name}_m2`), rgCtxOnly.text);
      }
      assert.match(rgCtxOnly.text, /showed all 8 matches across 4 files; omitted context lines/);
      assertNoOrphanContext(rgCtxOnly.text, 2);

      // 3. Extreme many-file truncation where not all files fit 1 match line (including CJK UTF-8 byte ceiling)
      const manyFilesDir = path.join(budgetDir, "many-files");
      await fs.mkdir(manyFilesDir, { recursive: true });
      for (let i = 0; i < 65; i++) {
        const file = `mod_${String(i).padStart(2, "0")}.ts`;
        const content = [
          `export const v1_${i} = "MANY_FILE_TOKEN_中文测试数据_${i}_a_${"填充".repeat(20)}";`,
          `export const v2_${i} = "MANY_FILE_TOKEN_中文测试数据_${i}_b_${"填充".repeat(20)}";`,
          `export const v3_${i} = "MANY_FILE_TOKEN_中文测试数据_${i}_c_${"填充".repeat(20)}";`,
        ].join("\n");
        await fs.writeFile(path.join(manyFilesDir, file), `${content}\n`, "utf8");
      }
      const manyQuery = [{ type: "text" as const, pattern: "MANY_FILE_TOKEN", maxResults: 200 }];
      const rgManyTight = await runBatchSearch({ cwd: manyFilesDir, maxChars: 1400, queries: manyQuery });
      const nodeManyTight = await runBatchSearch(
        { cwd: manyFilesDir, maxChars: 1400, queries: manyQuery },
        { forceNodeFallback: true },
      );
      assert.equal(normalizeSpillPath(rgManyTight.text), normalizeSpillPath(nodeManyTight.text));
      assert.ok(rgManyTight.text.length <= 1400);
      assert.ok(Buffer.byteLength(rgManyTight.text, "utf8") <= 8_800);
      assert.match(rgManyTight.text, /more files: mod_\d+\.ts \(3\)/);
      assert.match(rgManyTight.text, /\+\d+ more files; use outputMode: "files_with_matches"/);
      assert.match(rgManyTight.text, /\.\.\. \[truncated: showed \d+ of 195 matches across \d+ of 65 files\]/);
      assertNoOrphanContext(rgManyTight.text, 0);

      // Default maxChars (8500) with heavy CJK multi-byte payload across 65 files must stay <= 8800 UTF-8 bytes and report omitted files
      const rgManyDefault = await runBatchSearch({ cwd: manyFilesDir, queries: manyQuery });
      const nodeManyDefault = await runBatchSearch(
        { cwd: manyFilesDir, queries: manyQuery },
        { forceNodeFallback: true },
      );
      assert.equal(normalizeSpillPath(rgManyDefault.text), normalizeSpillPath(nodeManyDefault.text));
      assert.ok(
        Buffer.byteLength(rgManyDefault.text, "utf8") <= 8_800,
        `Expected <= 8800 UTF-8 bytes, got ${Buffer.byteLength(rgManyDefault.text, "utf8")}`,
      );
      assert.match(rgManyDefault.text, /more files: mod_\d+\.ts \(3\)/);
      assert.match(rgManyDefault.text, /use outputMode: "files_with_matches"/);
      assert.match(rgManyDefault.text, /\.\.\. \[truncated: showed \d+ of 195 matches across \d+ of 65 files\]/);
      assertNoOrphanContext(rgManyDefault.text, 0);

      // 4. Mixed short + long multi-query water-filling, single-file many-match, multiline match, and exact-fit preservation
      const mixedDir = path.join(budgetDir, "mixed");
      await fs.mkdir(mixedDir, { recursive: true });
      await fs.writeFile(path.join(mixedDir, "exact.ts"), "export const EXACT_SHORT_HIT = 42;\n", "utf8");
      await fs.writeFile(
        path.join(mixedDir, "single.ts"),
        Array.from({ length: 40 }, (_, i) => `const singleRow${i + 1} = "SINGLE_MANY_HIT_${i + 1}_payload_text";`).join("\n") + "\n",
        "utf8",
      );
      for (const name of ["m1.ts", "m2.ts", "m3.ts"]) {
        const blocks = Array.from(
          { length: 6 },
          (_, k) => `MULTI_START_${name}_${k}\nMULTI_END_${name}_${k}_${"z".repeat(40)}\n`,
        ).join("\n");
        await fs.writeFile(path.join(mixedDir, name), blocks, "utf8");
      }

      const mixedQueries = [
        { type: "text" as const, pattern: "EXACT_SHORT_HIT", path: "exact.ts" },
        { type: "text" as const, pattern: "return ", path: "../four", contextLines: 2, maxResults: 40 },
        { type: "text" as const, pattern: "SINGLE_MANY_HIT", path: "single.ts", maxResults: 40 },
        { type: "regex" as const, pattern: "MULTI_START_\\S+\\nMULTI_END_\\S+", multiline: true, maxResults: 40 },
      ];
      const rgMixed = await runBatchSearch({ cwd: mixedDir, maxChars: 2400, queries: mixedQueries });
      const nodeMixed = await runBatchSearch(
        { cwd: mixedDir, maxChars: 2400, queries: mixedQueries },
        { forceNodeFallback: true },
      );
      assert.equal(rgMixed.isError, false);
      assert.equal(
        normalizeSpillPath(rgMixed.text),
        normalizeSpillPath(nodeMixed.text),
        "mixed multi-query budgeted output must match between rg and Node fallback",
      );
      assert.ok(rgMixed.text.length <= 2400, `Expected <= 2400 chars, got ${rgMixed.text.length}`);
      assert.ok(Buffer.byteLength(rgMixed.text, "utf8") <= 8_800);

      const mixedSections = rgMixed.text.split("\n\n");
      assert.equal(mixedSections.length, 4);
      // Q1 fits completely -> exact untouched output (no truncation notice)
      assert.equal(
        mixedSections[0],
        "## Query 1 [text] EXACT_SHORT_HIT (in exact.ts)\nexact.ts\n  1: export const EXACT_SHORT_HIT = 42;",
      );
      // Q2 covers all 4 files instead of starving later files
      for (const name of ["a.ts", "b.ts", "c.ts", "d.ts"]) {
        assert.ok(mixedSections[1]!.includes(name), `Expected ${name} in Q2:\n${mixedSections[1]}`);
      }
      assertNoOrphanContext(mixedSections[1]!, 2);
      // Q3 single-file many-match shows clean omission count + "in 1 file"
      assert.match(mixedSections[2]!, /\(\+\d+ more matches\)/);
      assert.match(mixedSections[2]!, /showed \d+ of 40 matches in 1 file/);
      // Q4 multiline query covers all 3 files fairly
      for (const name of ["m1.ts", "m2.ts", "m3.ts"]) {
        assert.ok(mixedSections[3]!.includes(`\n${name}\n`), `Expected ${name} in Q4:\n${mixedSections[3]}`);
      }

      // 5. Fitting query preserves exact existing format without budget-truncation notices
      const fitRes = await runBatchSearch({
        cwd: fourDir,
        maxChars: 8500,
        queries: [{ type: "text", pattern: "return ", contextLines: 1, maxResults: 10 }],
      });
      assert.equal(fitRes.isError, false);
      assert.doesNotMatch(fitRes.text, /\(\+\d+ more match/);
      assert.match(fitRes.text, /\.\.\. \[truncated at 10 matches\]$/);

      // 6. Tight budget with contextLines: 5 and maxResults: 1 NEVER emits orphan context lines without the match line
      const ctxTightFile = path.join(budgetDir, "ctx-tight.ts");
      await fs.writeFile(
        ctxTightFile,
        [
          ...Array.from({ length: 6 }, (_, i) => `const preContextLine_${i} = "padding_context_before_${"x".repeat(24)}";`),
          'export function targetValidationEntrypoint() { return "EXACT_MATCH_LINE"; }',
          ...Array.from({ length: 6 }, (_, i) => `const postContextLine_${i} = "padding_context_after_${"y".repeat(24)}";`),
        ].join("\n") + "\n",
        "utf8",
      );
      const tightCtxRes = await runBatchSearch({
        cwd: budgetDir,
        maxChars: 500,
        queries: [
          { type: "text", pattern: "padding_context_before", path: "ctx-tight.ts", maxResults: 2 },
          { type: "text", pattern: "targetValidationEntrypoint", path: "ctx-tight.ts", contextLines: 5, maxResults: 1 },
        ],
      });
      assert.equal(tightCtxRes.isError, false);
      const q2Tight = tightCtxRes.text.split("\n\n")[1] ?? "";
      assert.match(q2Tight, /7: export function targetValidationEntrypoint/);
      assertNoOrphanContext(q2Tight, 5);

      // 7. Hidden-dir glob parity (.github/**), glob fileType filter, fuzzy hidden/glob + minimal-span boundary ranking
      await fs.mkdir(path.join(budgetDir, ".github", "workflows"), { recursive: true });
      await fs.writeFile(path.join(budgetDir, ".github", "workflows", "ci.yml"), "runs-on: ubuntu-latest\n", "utf8");
      await fs.writeFile(path.join(budgetDir, "u_long_irrelevant_prefix_user_service.ts"), "// svc\n", "utf8");
      await fs.writeFile(path.join(budgetDir, "u_short_x_s_r_s_v_c.ts"), "// scattered\n", "utf8");

      const rgHidden = await runBatchSearch({
        cwd: budgetDir,
        queries: [
          { type: "text", pattern: "ubuntu-latest", glob: ".github/**" },
          { type: "glob", pattern: "**/*", path: "four", fileType: "json" },
          { type: "fuzzy", pattern: ".github/ci" },
          { type: "fuzzy", pattern: "usrsvc", fileType: "ts" },
        ],
      });
      const nodeHidden = await runBatchSearch(
        {
          cwd: budgetDir,
          queries: [{ type: "text", pattern: "ubuntu-latest", glob: ".github/**" }],
        },
        { forceNodeFallback: true },
      );
      const hSecs = rgHidden.text.split("\n\n");
      assert.match(hSecs[0]!, /\.github\/workflows\/ci\.yml/);
      assert.equal(hSecs[0], nodeHidden.text);
      assert.match(hSecs[1]!, /\(no files matched\)/);
      assert.match(hSecs[2]!, /\.github\/workflows\/ci\.yml/);
      const fuzzyRankLines = hSecs[3]!.split("\n").slice(1);
      assert.equal(fuzzyRankLines[0], "u_long_irrelevant_prefix_user_service.ts");
    } finally {
      await fs.rm(budgetDir, { recursive: true, force: true });
    }
  });

  it("hardens fs-utils globToRegExp/walkFiles/resolvePath and batch_search stringified limits, hidden globs, and fast-path CRLF parity", async () => {
    // 1. globToRegExp resists repeated `**/` ReDoS and handles brace spaces & negated/leading-`]` char classes
    const redosStart = Date.now();
    const collapsed = globToRegExp("**/**/**/**/**/**/**/**/nope.ts");
    assert.equal(collapsed.test("a/b/c/d/e/f/g/h/i/j/k/l/m/n/o/p/q/r/s/t/file.js"), false);
    assert.ok(Date.now() - redosStart < 100, "Repeated **/ glob must stay linear-time");
    assert.equal(globToRegExp("foo{ ,_}bar.ts").test("foo bar.ts"), true);
    assert.equal(globToRegExp("foo{ ,_}bar.ts").test("foobar.ts"), false);
    assert.equal(globToRegExp("[!a].ts").test("b.ts"), true);
    assert.equal(globToRegExp("[!a].ts").test("/.ts"), false);
    assert.equal(globToRegExp("[]a].ts").test("].ts"), true);
    assert.equal(globToRegExp("{a[,],b}.ts").test("a,.ts"), true);

    // 2. resolvePath binds drive-less leading-slash paths to baseDir's drive on Windows
    if (process.platform === "win32") {
      assert.equal(resolvePath("/src/index.ts", "D:\\repo"), "D:\\src\\index.ts");
    }

    // 3. walkFiles returns deterministic order and does not report truncated when file count === maxFiles
    const walkDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-walk-exact-"));
    try {
      await fs.mkdir(path.join(walkDir, "b"), { recursive: true });
      await fs.mkdir(path.join(walkDir, "a"), { recursive: true });
      await fs.writeFile(path.join(walkDir, "a", "1.ts"), "export const a = 1;\r\n", "utf8");
      await fs.writeFile(path.join(walkDir, "b", "2.ts"), "export const b = 2;\r\n", "utf8");
      await fs.writeFile(path.join(walkDir, "c.ts"), "export const c = 3;\r\n", "utf8");
      await fs.writeFile(path.join(walkDir, ".env"), "SECRET=1\n", "utf8");
      await fs.mkdir(path.join(walkDir, ".hidden"), { recursive: true });
      await fs.writeFile(path.join(walkDir, ".hidden", "skip.ts"), "export const h = 1;\n", "utf8");

      const exact = await walkFiles(walkDir, { maxFiles: 3 });
      assert.deepEqual(exact.files, ["c.ts", "a/1.ts", "b/2.ts"]);
      assert.equal(exact.truncated, false);

      const over = await walkFiles(walkDir, { maxFiles: 2 });
      assert.deepEqual(over.files, ["c.ts", "a/1.ts"]);
      assert.equal(over.truncated, true);

      // 4. Stringified maxResults does not collapse to 1; `./` prefix does not crawl hidden dirs; `{.env,...}` finds dotfiles
      const strLimit = await runBatchSearch({
        cwd: walkDir,
        queries: [
          { type: "glob", pattern: "**/*.ts", maxResults: "10" as unknown as number },
          { type: "glob", pattern: "./**/*.ts" },
          { type: "glob", pattern: "{.env,.env.local}" },
          { type: "regex", pattern: "const b = 2;$" },
        ],
      }, { forceNodeFallback: true });
      assert.equal(strLimit.isError, false);
      const secs = strLimit.text.split("\n\n");
      assert.match(secs[0]!, /a\/1\.ts/);
      assert.match(secs[0]!, /b\/2\.ts/);
      assert.match(secs[0]!, /c\.ts/);
      assert.doesNotMatch(secs[0]!, /truncated/);
      assert.doesNotMatch(secs[1]!, /\.hidden\/skip\.ts/);
      assert.match(secs[2]!, /\.env/);
      assert.match(secs[3]!, /b\/2\.ts\n\s+1: export const b = 2;/);
    } finally {
      await fs.rm(walkDir, { recursive: true, force: true });
    }
  });

  it("keeps default excluded dirs ahead of positive user globs, honors explicit excluded-dir globs & external paths, preserves lookaround regexes, and bounds walkFiles on truncation", async () => {
    const outerDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-glob-prec-"));
    const wsDir = path.join(outerDir, "ws");
    const externalDistDir = path.join(outerDir, "shared", "dist");
    try {
      await fs.mkdir(path.join(wsDir, "src"), { recursive: true });
      await fs.mkdir(path.join(wsDir, "dist"), { recursive: true });
      await fs.mkdir(path.join(wsDir, "node_modules", "pkg"), { recursive: true });
      await fs.mkdir(externalDistDir, { recursive: true });

      await fs.writeFile(path.join(wsDir, "src", "app.mjs"), "export const x = 'NEEDLE_GLOB_TEST src';\n", "utf8");
      await fs.writeFile(path.join(wsDir, "dist", "bundle.mjs"), "export const x = 'NEEDLE_GLOB_TEST dist';\n", "utf8");
      await fs.writeFile(path.join(wsDir, "node_modules", "pkg", "index.mjs"), "export const x = 'NEEDLE_GLOB_TEST nm';\n", "utf8");
      await fs.writeFile(path.join(externalDistDir, "lib.mjs"), "export const x = 'NEEDLE_GLOB_TEST external_dist';\n", "utf8");
      await fs.writeFile(path.join(wsDir, "src", "lookaround.txt"), "foo\nbar\nqux\r\nbaz\n", "utf8");
      await fs.writeFile(path.join(wsDir, "src", "lookbehind.txt"), "bar\nfoo\n", "utf8");

      // 1. Both ripgrep and Node fallback keep default exclusions for positive globs like `*.mjs`,
      //    while honoring explicit `dist/*.mjs`, `{dist,src}/*.mjs`, and external `../shared/dist`.
      for (const forceNodeFallback of [false, true]) {
        const res = await runBatchSearch(
          {
            cwd: wsDir,
            queries: [
              { type: "text", pattern: "NEEDLE_GLOB_TEST", glob: "*.mjs" },
              { type: "text", pattern: "NEEDLE_GLOB_TEST", glob: "dist/*.mjs" },
              { type: "text", pattern: "NEEDLE_GLOB_TEST", glob: "{dist,src}/*.mjs" },
              { type: "text", pattern: "NEEDLE_GLOB_TEST", path: "../shared/dist" },
              { type: "text", pattern: "NEEDLE_GLOB_TEST", path: "../shared/dist", glob: "*.mjs" },
            ],
          },
          { forceNodeFallback },
        );
        assert.equal(res.isError, false);
        const sections = res.text.split("\n\n");
        // Query 1: `*.mjs` must NOT pierce default exclusions (`dist/` or `node_modules/`)
        assert.match(sections[0]!, /src\/app\.mjs/);
        assert.doesNotMatch(sections[0]!, /dist\/bundle\.mjs/);
        assert.doesNotMatch(sections[0]!, /node_modules/);
        // Query 2: explicit `dist/*.mjs` searches `dist/` while keeping `node_modules/` excluded
        assert.match(sections[1]!, /dist\/bundle\.mjs/);
        assert.doesNotMatch(sections[1]!, /src\/app\.mjs/);
        assert.doesNotMatch(sections[1]!, /node_modules/);
        // Query 3: brace glob `{dist,src}/*.mjs` searches both `dist/` and `src/`
        assert.match(sections[2]!, /src\/app\.mjs/);
        assert.match(sections[2]!, /dist\/bundle\.mjs/);
        assert.doesNotMatch(sections[2]!, /node_modules/);
        // Query 4 & 5: external path `../shared/dist` is not wiped out by default `!**/dist/**`
        assert.match(sections[3]!, /NEEDLE_GLOB_TEST external_dist/);
        assert.match(sections[4]!, /NEEDLE_GLOB_TEST external_dist/);
      }

      // 2. Lookaround regexes must not false-negative in Node whole-file precheck
      const lookRes = await runBatchSearch(
        {
          cwd: wsDir,
          queries: [
            { type: "regex", pattern: "foo(?!\\s)" },
            { type: "regex", pattern: "(?<!\\s)foo" },
            { type: "regex", pattern: "qux(?![\\r\\n])" },
          ],
        },
        { forceNodeFallback: true },
      );
      assert.equal(lookRes.isError, false);
      const lookSecs = lookRes.text.split("\n\n");
      assert.match(lookSecs[0]!, /src\/lookaround\.txt\n\s+1: foo/);
      assert.match(lookSecs[0]!, /src\/lookbehind\.txt\n\s+2: foo/);
      assert.match(lookSecs[1]!, /src\/lookaround\.txt\n\s+1: foo/);
      assert.match(lookSecs[1]!, /src\/lookbehind\.txt\n\s+2: foo/);
      assert.match(lookSecs[2]!, /src\/lookaround\.txt\n\s+3: qux/);

      // 3. walkFiles keeps simultaneous fs.readdir <= 16 and leaves 0 in-flight calls after truncation
      const nestedDir = path.join(outerDir, "nested");
      for (let i = 0; i < 24; i++) {
        const sub = path.join(nestedDir, `d${String(i).padStart(2, "0")}`, "leaf");
        await fs.mkdir(sub, { recursive: true });
        await fs.writeFile(path.join(sub, "f1.ts"), "export const a = 1;\n", "utf8");
        await fs.writeFile(path.join(sub, "f2.ts"), "export const b = 2;\n", "utf8");
      }

      const origReaddir = fs.readdir as (...args: unknown[]) => Promise<unknown>;
      let inFlight = 0;
      let maxInFlight = 0;
      (fs as unknown as { readdir: (...args: unknown[]) => Promise<unknown> }).readdir = async (
        ...args: unknown[]
      ) => {
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        try {
          await new Promise((r) => setTimeout(r, 4));
          return await origReaddir(...args);
        } finally {
          inFlight--;
        }
      };
      try {
        const fullWalk = await walkFiles(nestedDir, { maxFiles: 100 });
        assert.equal(fullWalk.truncated, false);
        assert.equal(fullWalk.files.length, 48);
        assert.ok(maxInFlight <= 16, `Expected <=16 concurrent readdirs, got ${maxInFlight}`);
        assert.equal(inFlight, 0);

        maxInFlight = 0;
        const truncWalk = await walkFiles(nestedDir, { maxFiles: 3 });
        assert.equal(truncWalk.truncated, true);
        assert.equal(truncWalk.files.length, 3);
        assert.ok(maxInFlight <= 16, `Expected <=16 concurrent readdirs on truncation, got ${maxInFlight}`);
        assert.equal(inFlight, 0, "walkFiles must not leave dangling readdir calls after truncation");
      } finally {
        (fs as unknown as { readdir: (...args: unknown[]) => Promise<unknown> }).readdir = origReaddir;
      }
    } finally {
      await fs.rm(outerDir, { recursive: true, force: true });
    }
  });

  it("handles anchored globs under symlinked workspaces in content and summary modes and preserves inline-modifier regexes", async () => {
    const outerDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-symlink-glob-"));
    const realWs = path.join(outerDir, "real-ws");
    const linkWs = path.join(outerDir, "link-ws");
    try {
      await fs.mkdir(path.join(realWs, "src"), { recursive: true });
      await fs.mkdir(path.join(realWs, "lib"), { recursive: true });
      await fs.mkdir(path.join(realWs, "dist"), { recursive: true });
      await fs.mkdir(path.join(realWs, "node_modules", "pkg"), { recursive: true });

      await fs.writeFile(path.join(realWs, "src", "app.mjs"), "export const v = 'NEEDLE_LINK src';\n", "utf8");
      await fs.writeFile(path.join(realWs, "lib", "util.mjs"), "export const v = 'NEEDLE_LINK lib';\n", "utf8");
      await fs.writeFile(path.join(realWs, "dist", "bundle.mjs"), "export const v = 'NEEDLE_LINK dist';\n", "utf8");
      await fs.writeFile(path.join(realWs, "node_modules", "pkg", "index.mjs"), "export const v = 'NEEDLE_LINK nm';\n", "utf8");
      await fs.writeFile(path.join(realWs, "src", "mod.txt"), "bar\nfoo\n", "utf8");

      let symlinkReady = true;
      try {
        await fs.symlink(realWs, linkWs, process.platform === "win32" ? "junction" : "dir");
      } catch {
        symlinkReady = false;
      }

      if (symlinkReady) {
        for (const forceNodeFallback of [false, true]) {
          const res = await runBatchSearch(
            {
              cwd: linkWs,
              queries: [
                { type: "text", pattern: "NEEDLE_LINK", glob: "dist/*.mjs" },
                { type: "text", pattern: "NEEDLE_LINK", glob: "{dist,src}/*.mjs", outputMode: "files_with_matches" },
                { type: "text", pattern: "NEEDLE_LINK", glob: "dist/*.mjs", outputMode: "count" },
                { type: "text", pattern: "NEEDLE_LINK", glob: "!src/**" },
              ],
            },
            { forceNodeFallback },
          );
          assert.equal(res.isError, false);
          const secs = res.text.split("\n\n");
          assert.match(secs[0]!, /dist\/bundle\.mjs/);
          assert.doesNotMatch(secs[0]!, /src\/app\.mjs/);
          assert.doesNotMatch(secs[0]!, /node_modules/);

          assert.match(secs[1]!, /dist\/bundle\.mjs/);
          assert.match(secs[1]!, /src\/app\.mjs/);
          assert.doesNotMatch(secs[1]!, /node_modules/);

          assert.match(secs[2]!, /dist\/bundle\.mjs.*1/);
          assert.doesNotMatch(secs[2]!, /src\/app\.mjs/);

          assert.match(secs[3]!, /lib\/util\.mjs/);
          assert.doesNotMatch(secs[3]!, /src\/app\.mjs/);
          assert.doesNotMatch(secs[3]!, /dist\/bundle\.mjs/);
        }
      }

      let supportsInlineModifiers = false;
      try {
        new RegExp("(?-m:^foo)");
        supportsInlineModifiers = true;
      } catch {
        // Node < 24 does not support ES2025 inline RegExp modifiers
      }
      if (supportsInlineModifiers) {
        const modRes = await runBatchSearch(
          {
            cwd: realWs,
            queries: [{ type: "regex", pattern: "(?-m:^foo)" }],
          },
          { forceNodeFallback: true },
        );
        assert.equal(modRes.isError, false);
        assert.match(modRes.text, /src\/mod\.txt\n\s+2: foo/);
      }
    } finally {
      await fs.rm(outerDir, { recursive: true, force: true });
    }
  });

  it("renders CJK filenames verbatim without octal escaping in git queries", async () => {
    const cjkDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-cjk-git-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: cjkDir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: cjkDir });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: cjkDir });
      execFileSync("git", ["config", "core.quotePath", "true"], { cwd: cjkDir });
      await fs.writeFile(path.join(cjkDir, "base.ts"), "export const ok = 1;\n", "utf8");
      execFileSync("git", ["add", "base.ts"], { cwd: cjkDir });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: cjkDir });
      await fs.writeFile(path.join(cjkDir, "中文模块.ts"), "export const zh = 1;\n", "utf8");

      const res = await runBatchSearch({
        cwd: cjkDir,
        queries: [{ type: "git", pattern: "status --short" }],
      });
      assert.equal(res.isError, false);
      assert.ok(res.text.includes("中文模块.ts"), `Expected verbatim CJK filename:\n${res.text}`);
      assert.ok(!res.text.includes("\\344\\270\\255"), `Unexpected octal-escaped path:\n${res.text}`);
    } finally {
      await fs.rm(cjkDir, { recursive: true, force: true });
    }
  });
  it("enforces walkFiles maxDirs/timeoutMs budgets and supports contextLines up to 20", async () => {
    assert.equal(MAX_CONTEXT_LINES, 20);
    const budgetDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-walk-budget-"));
    try {
      // Create 12 sibling subdirectories + files for contextLines: 10/20/21 verification
      for (let i = 0; i < 12; i++) {
        const sub = path.join(budgetDir, `dir_${String(i).padStart(2, "0")}`);
        await fs.mkdir(sub, { recursive: true });
        await fs.writeFile(path.join(sub, `file_${i}.ts`), `export const n = ${i};\n`, "utf8");
      }
      const ctxLines = Array.from({ length: 25 }, (_, idx) =>
        idx === 12 ? "const CONTEXT_TARGET_LINE = true;" : `// line ${idx + 1}`,
      );
      await fs.writeFile(path.join(budgetDir, "ctx.ts"), `${ctxLines.join("\n")}\n`, "utf8");
      const ctx20Lines = Array.from({ length: 50 }, (_, idx) =>
        idx === 25 ? "const CONTEXT20_TARGET_LINE = true;" : `// ctx20 line ${idx + 1}`,
      );
      await fs.writeFile(path.join(budgetDir, "ctx20.ts"), `${ctx20Lines.join("\n")}\n`, "utf8");

      // 1. maxDirs caps glob & fuzzy scans gracefully instead of walking unbounded trees
      const globCapRes = await runBatchSearch(
        {
          cwd: budgetDir,
          queries: [
            { type: "glob", pattern: "does-not-exist-*.xyz" },
            { type: "fuzzy", pattern: "zzz_missing_token" },
          ],
        },
        { walkMaxDirs: 3 },
      );
      assert.equal(globCapRes.isError, false);
      assert.match(globCapRes.text, /scan budget reached/);

      // 2. Partial matches found before maxDirs cap are returned with a budget notice
      const partialRes = await runBatchSearch(
        {
          cwd: budgetDir,
          queries: [{ type: "glob", pattern: "**/*.ts" }],
        },
        { walkMaxDirs: 3 },
      );
      assert.equal(partialRes.isError, false);
      assert.match(partialRes.text, /ctx\.ts/);
      assert.match(partialRes.text, /scan budget reached/);

      // 3. Node fallback respects walkMaxDirs cleanly without hanging
      const nodeCapRes = await runBatchSearch(
        {
          cwd: budgetDir,
          queries: [{ type: "text", pattern: "NO_SUCH_TOKEN_XYZ" }],
        },
        { forceNodeFallback: true, walkMaxDirs: 3 },
      );
      assert.equal(nodeCapRes.isError, false);
      assert.match(nodeCapRes.text, /scan budget reached/);

      // 4. contextLines up to 20 works and 21 clamps cleanly to 20 in both rg and Node fallback
      for (const forceNodeFallback of [false, true]) {
        const ctxRes = await runBatchSearch(
          {
            cwd: budgetDir,
            queries: [
              { type: "text", pattern: "CONTEXT_TARGET_LINE", path: "ctx.ts", contextLines: 10 },
              { type: "text", pattern: "CONTEXT20_TARGET_LINE", path: "ctx20.ts", contextLines: 20 },
              { type: "text", pattern: "CONTEXT20_TARGET_LINE", path: "ctx20.ts", contextLines: 21 },
            ],
          },
          { forceNodeFallback },
        );
        assert.equal(ctxRes.isError, false);
        const sections = ctxRes.text.split("\n\n");
        assert.equal(sections.length, 3);
        assert.match(sections[0]!, /3- \/\/ line 3/);
        assert.match(sections[0]!, /13: const CONTEXT_TARGET_LINE = true;/);
        assert.match(sections[0]!, /23- \/\/ line 23/);
        // contextLines: 20 covers lines 6..46 around line 26 (not 5 or 47)
        assert.match(sections[1]!, /6- \/\/ ctx20 line 6/);
        assert.match(sections[1]!, /26: const CONTEXT20_TARGET_LINE = true;/);
        assert.match(sections[1]!, /46- \/\/ ctx20 line 46/);
        assert.doesNotMatch(sections[1]!, /5- \/\/ ctx20 line 5/);
        assert.doesNotMatch(sections[1]!, /47- \/\/ ctx20 line 47/);
        // contextLines: 21 clamps cleanly to 20
        assert.match(sections[2]!, /6- \/\/ ctx20 line 6/);
        assert.match(sections[2]!, /26: const CONTEXT20_TARGET_LINE = true;/);
        assert.match(sections[2]!, /46- \/\/ ctx20 line 46/);
        assert.doesNotMatch(sections[2]!, /5- \/\/ ctx20 line 5/);
        assert.doesNotMatch(sections[2]!, /47- \/\/ ctx20 line 47/);
      }

      // 5. walkFiles timeoutMs stops cleanly without throwing and marks timedOut + truncated
      const timedWalk = await walkFiles(budgetDir, {
        maxDirs: 1000,
        timeoutMs: 1,
        fileFilter: () => false,
      });
      assert.equal(Array.isArray(timedWalk.files), true);
      if (timedWalk.timedOut) {
        assert.equal(timedWalk.truncated, true);
      }
    } finally {
      await fs.rm(budgetDir, { recursive: true, force: true });
    }
  });

  it("appends a parseable 1-line Example JSON on validation errors", async () => {
    const emptyRes = await runBatchSearch({ queries: [] });
    assert.equal(emptyRes.isError, true);
    const match = emptyRes.text.match(/\nExample: (\{.*\})$/);
    assert.ok(match, emptyRes.text);
    assert.ok(Array.isArray(JSON.parse(match[1]!).queries));

    const badQueryRes = await runBatchSearch({
      queries: [{ type: "unknown" as never, pattern: "foo" }],
    });
    assert.equal(badQueryRes.isError, true);
    assert.match(badQueryRes.text, /Example: \{"queries":/);
  });

  it("appends a compact files_with_matches/count tip on broad truncated content scans within budget", async () => {
    const tipDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-broad-tip-"));
    try {
      const manyLines = Array.from({ length: 60 }, (_, i) => `export const BROAD_TOKEN_${i} = ${i};`).join("\n") + "\n";
      await fs.writeFile(path.join(tipDir, "many.ts"), manyLines, "utf8");

      const cappedRes = await runBatchSearch({
        cwd: tipDir,
        queries: [{ type: "text", pattern: "BROAD_TOKEN_" }],
      });
      assert.equal(cappedRes.isError, false);
      assert.match(cappedRes.text, /\.\.\. \[truncated at 40 matches\]/);
      assert.match(cappedRes.text, /\.\.\. \[tip: for broad scans, use outputMode: "files_with_matches" or "count"\]/);
      assert.ok(Buffer.byteLength(cappedRes.text, "utf8") <= 8_800);

      // Explicit small maxResults (<40) and files_with_matches do NOT emit redundant tip
      const smallCapRes = await runBatchSearch({
        cwd: tipDir,
        queries: [{ type: "text", pattern: "BROAD_TOKEN_", maxResults: 5 }],
      });
      assert.doesNotMatch(smallCapRes.text, /\[tip:/);

      const filesModeRes = await runBatchSearch({
        cwd: tipDir,
        queries: [{ type: "text", pattern: "BROAD_TOKEN_", outputMode: "files_with_matches" }],
      });
      assert.doesNotMatch(filesModeRes.text, /\[tip:/);

      // Non-overflowing 40-match cap where tip would push past maxChars must NOT evict real matches to fit tip
      const baseLen = cappedRes.text.replace(/\n\.\.\. \[tip:.*$/, "").length;
      const tightFitRes = await runBatchSearch({
        cwd: tipDir,
        maxChars: baseLen + 10,
        queries: [{ type: "text", pattern: "BROAD_TOKEN_" }],
      });
      assert.equal(tightFitRes.isError, false);
      assert.match(tightFitRes.text, /BROAD_TOKEN_39/);
      assert.doesNotMatch(tightFitRes.text, /\[tip:/);

      // Source lines containing literal "files_with_matches" must NOT suppress broadScanTip
      const literalLines = Array.from(
        { length: 45 },
        (_, i) => `export const LIT_${i} = "files_with_matches";`,
      ).join("\n") + "\n";
      await fs.writeFile(path.join(tipDir, "literal.ts"), literalLines, "utf8");
      const literalRes = await runBatchSearch({
        cwd: tipDir,
        queries: [{ type: "text", pattern: "LIT_", path: path.join(tipDir, "literal.ts") }],
      });
      assert.match(literalRes.text, /\.\.\. \[tip: for broad scans, use outputMode: "files_with_matches" or "count"\]/);
    } finally {
      await fs.rm(tipDir, { recursive: true, force: true });
    }
  });

  it("deduplicates fs.readdir syscalls across concurrent glob, fuzzy, fallback, and Node-fallback queries in one batch_search call", async () => {
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-dircache-batch-"));
    try {
      for (let i = 0; i < 8; i++) {
        const sub = path.join(cacheDir, "src", `pkg${i}`, "nested");
        await fs.mkdir(sub, { recursive: true });
        await fs.writeFile(
          path.join(cacheDir, "src", `pkg${i}`, `mod${i}.ts`),
          `export const TOKEN_${i} = "shared_needle";\n`,
          "utf8",
        );
        await fs.writeFile(
          path.join(sub, `util${i}.js`),
          `export const util = ${i};\n`,
          "utf8",
        );
      }
      await fs.mkdir(path.join(cacheDir, ".hidden"), { recursive: true });
      await fs.writeFile(path.join(cacheDir, ".hidden", "secret.ts"), "export const s = 1;\n", "utf8");
      await fs.writeFile(path.join(cacheDir, "src", "match-alpha.ts"), "export const a = 'shared_needle';\n", "utf8");
      await fs.writeFile(path.join(cacheDir, "src", "match-beta.ts"), "export const b = 'shared_needle';\n", "utf8");

      type ReaddirFn = (...args: unknown[]) => Promise<unknown>;
      const origReaddir = fs.readdir as ReaddirFn;
      const callsByDir = new Map<string, number>();
      let totalCalls = 0;

      (fs as unknown as { readdir: ReaddirFn }).readdir = async (...args: unknown[]) => {
        const dirPath = String(args[0]);
        totalCalls++;
        callsByDir.set(dirPath, (callsByDir.get(dirPath) ?? 0) + 1);
        await new Promise((r) => setTimeout(r, 2));
        return await origReaddir(...args);
      };

      const resetCounts = () => {
        callsByDir.clear();
        totalCalls = 0;
      };

      try {
        // 1. 10 concurrent glob queries (mixing root, child path, and hidden target) -> 1 readdir per dir
        const tenGlobs = await runBatchSearch({
          cwd: cacheDir,
          queries: [
            { type: "glob", pattern: "**/*.ts" },
            { type: "glob", pattern: "**/*.js" },
            { type: "glob", pattern: "src/pkg0/**" },
            { type: "glob", pattern: "src/pkg1/**" },
            { type: "glob", pattern: "src/pkg2/**" },
            { type: "glob", pattern: "src/pkg3/**" },
            { type: "glob", pattern: "mod*.ts", path: "src" },
            { type: "glob", pattern: "util*.js", path: "src" },
            { type: "glob", pattern: ".hidden/**" },
            { type: "glob", pattern: "match-*.ts" },
          ],
        });
        assert.equal(tenGlobs.isError, false);
        const sections = tenGlobs.text.split("\n\n");
        assert.ok(!sections[0]!.includes(".hidden/secret.ts"), "Non-hidden glob must not see .hidden files");
        assert.ok(sections[8]!.includes(".hidden/secret.ts"), "Hidden glob must still find .hidden/secret.ts");
        assert.ok(sections[6]!.includes("src/pkg0/mod0.ts"));
        assert.equal(
          totalCalls,
          callsByDir.size,
          `Expected 1 fs.readdir per dir across 10 globs, got ${totalCalls} for ${callsByDir.size} dirs`,
        );

        // 2. Glob fallback pass (regex alternation) performs 0 extra fs.readdir calls beyond primary walk
        resetCounts();
        const fallbackRes = await runBatchSearch({
          cwd: cacheDir,
          queries: [{ type: "glob", pattern: "alpha|beta" }],
        });
        assert.equal(fallbackRes.isError, false);
        assert.match(fallbackRes.text, /auto-expanded regex/);
        assert.match(fallbackRes.text, /src\/match-alpha\.ts/);
        assert.match(fallbackRes.text, /src\/match-beta\.ts/);
        assert.equal(
          totalCalls,
          callsByDir.size,
          `Glob fallback must reuse primary dirCache (got ${totalCalls} calls for ${callsByDir.size} dirs)`,
        );

        // 3. Mixed glob + glob-fallback + fuzzy + Node-fallback text/regex in 1 batch -> 1 readdir per dir
        resetCounts();
        const mixedRes = await runBatchSearch(
          {
            cwd: cacheDir,
            queries: [
              { type: "glob", pattern: "**/*.ts" },
              { type: "glob", pattern: "alpha|beta" },
              { type: "fuzzy", pattern: "mod7" },
              { type: "text", pattern: "shared_needle", outputMode: "files_with_matches" },
              { type: "regex", pattern: "TOKEN_[0-3]", outputMode: "count", path: "src" },
            ],
          },
          { forceNodeFallback: true },
        );
        assert.equal(mixedRes.isError, false);
        assert.match(mixedRes.text, /src\/pkg7\/mod7\.ts/);
        assert.match(mixedRes.text, /src\/match-alpha\.ts/);
        assert.match(mixedRes.text, /src\/pkg0\/mod0\.ts: 1 matching lines/);
        assert.equal(
          totalCalls,
          callsByDir.size,
          `Mixed batch must perform 1 fs.readdir per dir, got ${totalCalls} for ${callsByDir.size} dirs`,
        );
        // 4. Single plain glob query (no fallback candidate) works cleanly without shared cache
        resetCounts();
        const singlePlain = await runBatchSearch({
          cwd: cacheDir,
          queries: [{ type: "glob", pattern: "**/*.ts" }],
        });
        assert.equal(singlePlain.isError, false);
        assert.match(singlePlain.text, /src\/pkg0\/mod0\.ts/);
        assert.equal(totalCalls, callsByDir.size);

        // 5. Missing/non-string glob.pattern with walkQueryCount === 1 must not throw before executeSingleQuery
        //    and must preserve valid sibling query results.
        const badGlobRes = await runBatchSearch({
          cwd: cacheDir,
          queries: [
            { type: "glob", path: "src" } as unknown as { type: "glob"; pattern: string; path?: string },
            { type: "text", pattern: "shared_needle", outputMode: "files_with_matches" },
          ],
        });
        assert.equal(badGlobRes.isError, false);
        assert.match(badGlobRes.text, /## Query 1 \[glob\]/);
        assert.match(badGlobRes.text, /ERROR:.*pattern/i);
        assert.match(badGlobRes.text, /src\/pkg0\/mod0\.ts/);

        const nonStringGlobRes = await runBatchSearch({
          cwd: cacheDir,
          queries: [
            { type: "glob", pattern: 123 } as unknown as { type: "glob"; pattern: string },
            { type: "text", pattern: "shared_needle", outputMode: "files_with_matches" },
          ],
        });
        assert.equal(nonStringGlobRes.isError, false);
        assert.match(nonStringGlobRes.text, /## Query 1 \[glob\]/);
        assert.match(nonStringGlobRes.text, /ERROR:.*pattern/i);
        assert.match(nonStringGlobRes.text, /src\/pkg0\/mod0\.ts/);
      } finally {
        (fs as unknown as { readdir: ReaddirFn }).readdir = origReaddir;
      }
    } finally {
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  it("uses context-aware sanitizeRgIdentityEscapes, preserves rg 14+ regex semantics, and rejects invalid escapes like \\q", async () => {
    // 1. Unit tests for context-aware sanitizeRgIdentityEscapes
    // Preserves `\#` in `(?x)` extended mode (including scoped `(?x:...)` and `((?x)...)`),
    // while sanitizing `\#` outside `(?x)` or after `(?-x)`.
    assert.equal(sanitizeRgIdentityEscapes("(?x)foo\\#bar"), "(?x)foo\\#bar");
    assert.equal(sanitizeRgIdentityEscapes("(?x)foo\\#bar\n"), "(?x)foo\\#bar\n");
    assert.equal(sanitizeRgIdentityEscapes("(?x)[a\\#b]"), "(?x)[a\\#b]");
    assert.equal(sanitizeRgIdentityEscapes("(?x:foo\\#bar)\\#baz"), "(?x:foo\\#bar)#baz");
    assert.equal(sanitizeRgIdentityEscapes("((?x)foo\\#bar)\\#baz"), "((?x)foo\\#bar)#baz");
    assert.equal(sanitizeRgIdentityEscapes("(?x)(?-x)foo\\#bar"), "(?x)(?-x)foo#bar");
    assert.equal(sanitizeRgIdentityEscapes("(?x)foo#(?-x)\nbar\\#baz"), "(?x)foo#(?-x)\nbar\\#baz");

    // Preserves `\:`, `\~`, `\&`, and class meta escapes inside `[...]` (including nested classes),
    // while sanitizing safe punctuation escapes outside `[...]`.
    assert.equal(sanitizeRgIdentityEscapes("[[\\:alpha\\:]]"), "[[\\:alpha\\:]]");
    assert.equal(sanitizeRgIdentityEscapes("[a\\~\\~b]"), "[a\\~\\~b]");
    assert.equal(sanitizeRgIdentityEscapes("[a\\&\\&b]"), "[a\\&\\&b]");
    assert.equal(sanitizeRgIdentityEscapes("[a\\-z\\]\\\\\\^]"), "[a\\-z\\]\\\\\\^]");
    assert.equal(sanitizeRgIdentityEscapes("foo\\/bar"), "foo/bar");
    assert.equal(sanitizeRgIdentityEscapes("foo\\:bar"), "foo:bar");
    assert.equal(sanitizeRgIdentityEscapes("foo\\#bar"), "foo#bar");
    assert.equal(sanitizeRgIdentityEscapes("foo\\~bar"), "foo~bar");
    assert.equal(sanitizeRgIdentityEscapes("[]a]\\:"), "[]a]:");
    assert.equal(sanitizeRgIdentityEscapes("[^]a]\\:"), "[^]a]:");
    assert.equal(sanitizeRgIdentityEscapes("[[:alpha:]]\\:"), "[[:alpha:]]:");
    assert.equal(sanitizeRgIdentityEscapes("\\\\:"), "\\\\:");

    // Never strips unknown letter escapes (`\q`) or word-boundary escapes (`\<`, `\>`)
    assert.equal(sanitizeRgIdentityEscapes("foo\\qbar"), "foo\\qbar");
    assert.equal(sanitizeRgIdentityEscapes("\\<foo\\>"), "\\<foo\\>");

    // 2. End-to-end verification with real ripgrep
    if (await isRipgrepAvailable()) {
      const rgVerOut = execFileSync("rg", ["--version"], { encoding: "utf8" });
      const rgMajor = Number(rgVerOut.match(/ripgrep\s+(\d+)\./)?.[1] ?? "0");
      const escDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-rg-esc-"));
      try {
        await fs.writeFile(
          path.join(escDir, "sample.txt"),
          ["foo#bar", "foo", "z", ":", "a", "~", "b", "fooqbar", "foo/barqbaz"].join("\n") + "\n",
          "utf8",
        );
        const res = await runBatchSearch({
          cwd: escDir,
          queries: [
            { type: "regex", pattern: "(?x)foo\\#bar" },
            { type: "regex", pattern: "(?x)foo\\#bar\n" },
            { type: "regex", pattern: "[a\\~\\~b]" },
            { type: "regex", pattern: "foo\\qbar" },
            { type: "regex", pattern: "foo\\/bar\\qbaz" },
          ],
        });
        assert.equal(res.isError, false);
        const secs = res.text.split(/\n\n(?=## Query \d+ \[)/);
        // Q1 & Q2: `(?x)foo\#bar` matches literal `foo#bar` and NEVER turns `#bar` into a comment matching `foo`
        assert.match(secs[0]!, /1: foo#bar/);
        assert.doesNotMatch(secs[0]!, /2: foo/);
        assert.doesNotMatch(secs[0]!, /ERROR:/);
        assert.match(secs[1]!, /1: foo#bar/);
        assert.doesNotMatch(secs[1]!, /2: foo/);
        // Q3: `[a\~\~b]` preserves literal `~` (does NOT turn into symmetric difference `~~`)
        assert.match(secs[2]!, /5: a/);
        assert.match(secs[2]!, /6: ~/);
        assert.match(secs[2]!, /7: b/);
        // Q4 & Q5: invalid `\q` escape returns rg's real regex error and NEVER matches `fooqbar` / `foo/barqbaz`
        assert.match(secs[3]!, /ERROR:.*unrecognized escape sequence/i);
        assert.doesNotMatch(secs[3]!, /fooqbar/);
        assert.match(secs[4]!, /ERROR:.*unrecognized escape sequence/i);
        assert.doesNotMatch(secs[4]!, /foo\/barqbaz/);

        if (rgMajor >= 14) {
          const posixRes = await runBatchSearch({
            cwd: escDir,
            queries: [{ type: "regex", pattern: "[[\\:alpha\\:]]" }],
          });
          assert.equal(posixRes.isError, false);
          // Matches literal `:` (and chars a,l,p,h) — must NOT turn into `[[:alpha:]]` matching `z`
          assert.match(posixRes.text, /4: :/);
          assert.doesNotMatch(posixRes.text, /3: z/);
        }
      } finally {
        await fs.rm(escDir, { recursive: true, force: true });
      }
    }
  });

  it("enforces --hidden and DEFAULT_IGNORE_DIRS parity across rg/Node and handles whitespace-bounded fuzzy hidden paths", async () => {
    assert.equal(patternTargetsHiddenPath(".github ci"), true);
    assert.equal(patternTargetsHiddenPath("ci .github"), true);
    assert.equal(patternTargetsHiddenPath("../.github"), true);
    assert.equal(patternTargetsHiddenPath("../src"), false);
    assert.equal(patternTargetsHiddenPath("./**/*.ts"), false);
    assert.equal(patternTargetsHiddenPath("foo . bar"), false);

    const hiddenDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-hidden-parity-"));
    try {
      const files: Record<string, string> = {
        ".github/.env": "SECRET_PARITY=from_github\n",
        ".github/workflows/ci.yml": "runs-on: ubuntu-latest\n",
        ".cache/.env": "SECRET_PARITY=from_cache\n",
        ".idea/.env": "SECRET_PARITY=from_idea\n",
        ".pytest_cache/.env": "SECRET_PARITY=from_pytest\n",
        "src/.env": "SECRET_PARITY=from_src\n",
      };
      for (const [rel, content] of Object.entries(files)) {
        const abs = path.join(hiddenDir, rel);
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, content, "utf8");
      }

      const parityQueries = [
        { type: "text" as const, pattern: "SECRET_PARITY", path: ".github" },
        { type: "text" as const, pattern: "SECRET_PARITY", glob: "**/.env" },
        { type: "text" as const, pattern: "SECRET_PARITY", glob: ".*/**" },
        { type: "text" as const, pattern: "SECRET_PARITY", path: ".cache" },
        { type: "text" as const, pattern: "SECRET_PARITY", glob: ".idea/**" },
      ];
      const rgRes = await runBatchSearch({ cwd: hiddenDir, queries: parityQueries });
      const nodeRes = await runBatchSearch(
        { cwd: hiddenDir, queries: parityQueries },
        { forceNodeFallback: true },
      );
      assert.equal(rgRes.isError, false);
      assert.equal(nodeRes.isError, false);
      assert.equal(rgRes.text, nodeRes.text, "rg and Node fallback must match 100% on hidden paths & ignore dirs");

      const secs = rgRes.text.split("\n\n");
      // Q1: `path: ".github"` finds `.github/.env`
      assert.match(secs[0]!, /\.github\/\.env/);
      // Q2: `glob: "**/.env"` finds `.github/.env` and `src/.env` without leaking `.cache`/`.idea`/`.pytest_cache`
      assert.match(secs[1]!, /\.github\/\.env/);
      assert.match(secs[1]!, /src\/\.env/);
      assert.doesNotMatch(secs[1]!, /\.cache\/\.env/);
      assert.doesNotMatch(secs[1]!, /\.idea\/\.env/);
      assert.doesNotMatch(secs[1]!, /\.pytest_cache\/\.env/);
      // Q3: `glob: ".*/**"` finds `.github/.env` without leaking `.cache`/`.idea`
      assert.match(secs[2]!, /\.github\/\.env/);
      assert.doesNotMatch(secs[2]!, /\.cache\/\.env/);
      assert.doesNotMatch(secs[2]!, /\.idea\/\.env/);
      // Q4 & Q5: explicit `path: ".cache"` and `glob: ".idea/**"` remain searchable
      assert.match(secs[3]!, /\.cache\/\.env/);
      assert.match(secs[4]!, /\.idea\/\.env/);
      assert.doesNotMatch(secs[4]!, /\.cache\/\.env/);

      // Fuzzy queries with whitespace-separated hidden tokens match in either token order
      const fuzzyRes = await runBatchSearch({
        cwd: hiddenDir,
        queries: [
          { type: "fuzzy", pattern: ".github ci" },
          { type: "fuzzy", pattern: "ci .github" },
        ],
      });
      assert.equal(fuzzyRes.isError, false);
      const fSecs = fuzzyRes.text.split("\n\n");
      assert.match(fSecs[0]!, /\.github\/workflows\/ci\.yml/);
      assert.match(fSecs[1]!, /\.github\/workflows\/ci\.yml/);
    } finally {
      await fs.rm(hiddenDir, { recursive: true, force: true });
    }
  });

  it("ranks exact contiguous fuzzy matches strictly above gapped matches and scans deep repeated-char paths", () => {
    // 1. Exact contiguous path match beats gapped start-of-string match
    const exactPathScore = fuzzyScorePath("utils/auth", "packages/backend/src/utils/auth.ts");
    const gappedPathScore = fuzzyScorePath("utils/auth", "utils_x/auth.ts");
    assert.ok(
      exactPathScore > gappedPathScore,
      `Expected contiguous (${exactPathScore}) > gapped (${gappedPathScore})`,
    );
    const rankedPath = rankFuzzyPaths(
      "utils/auth",
      ["utils_x/auth.ts", "packages/backend/src/utils/auth.ts"],
      5,
    );
    assert.equal(rankedPath.matches[0]?.path, "packages/backend/src/utils/auth.ts");

    // 2. Exact contiguous basename match beats gapped start-of-basename match
    const exactBaseScore = fuzzyScorePath("server", "app_my_api_http_server.ts");
    const gappedBaseScore = fuzzyScorePath("server", "serve_r.ts");
    assert.ok(
      exactBaseScore > gappedBaseScore,
      `Expected contiguous (${exactBaseScore}) > gapped (${gappedBaseScore})`,
    );
    const rankedBase = rankFuzzyPaths(
      "server",
      ["serve_r.ts", "app_my_api_http_server.ts"],
      5,
    );
    assert.equal(rankedBase.matches[0]?.path, "app_my_api_http_server.ts");

    // 3. Deep monorepo path with >12 repeated starting letters still discovers optimal late start
    const deepExact = "a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/auth_service.ts";
    const scattered = "a_u_t_h_s_v_c.ts";
    const rankedDeep = rankFuzzyPaths("authsvc", [scattered, deepExact], 5);
    assert.equal(rankedDeep.matches[0]?.path, deepExact);
  });

  it("never emits orphan pre-context lines without a match line under tight maxChars: 500 across 4 contextLines: 10 queries", async () => {
    const tightDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-tight-ctx10-"));
    try {
      const lines = [
        ...Array.from({ length: 12 }, (_, i) => `const pre_${i} = "pre_context_padding_${"a".repeat(28)}";`),
        'export function alphaTargetEntry() { return "MATCH_ALPHA"; }',
        ...Array.from({ length: 12 }, (_, i) => `const mid_${i} = "mid_context_padding_${"b".repeat(28)}";`),
        'export function betaTargetEntry() { return "MATCH_BETA"; }',
        ...Array.from({ length: 12 }, (_, i) => `const post_${i} = "post_context_padding_${"c".repeat(28)}";`),
        'export function gammaTargetEntry() { return "MATCH_GAMMA"; }',
        ...Array.from({ length: 12 }, (_, i) => `const tail_${i} = "tail_context_padding_${"d".repeat(28)}";`),
        'export function deltaTargetEntry() { return "MATCH_DELTA"; }',
        ...Array.from({ length: 12 }, (_, i) => `const end_${i} = "end_context_padding_${"e".repeat(28)}";`),
      ];
      await fs.writeFile(path.join(tightDir, "ctx10.ts"), lines.join("\n") + "\n", "utf8");
      await fs.writeFile(path.join(tightDir, "s.ts"), "export const X = 1;\n", "utf8");

      const assertNoOrphanSections = (text: string) => {
        assert.ok(text.length <= 500, `Expected <= 500 chars, got ${text.length}:\n${text}`);
        assert.ok(Buffer.byteLength(text, "utf8") <= 8_800);
        for (const sec of text.split("\n\n")) {
          const hasContextLine = /^\s+\d+- /m.test(sec);
          const hasMatchLine = /^\s+\d+: /m.test(sec);
          assert.ok(
            !hasContextLine || hasMatchLine,
            `Found orphan context line without a ':' match line:\n${sec}`,
          );
        }
      };

      for (const forceNodeFallback of [false, true]) {
        // Case A: 4 contextLines: 10, maxResults: 1 queries sharing maxChars: 500
        const res4 = await runBatchSearch(
          {
            cwd: tightDir,
            maxChars: 500,
            queries: [
              { type: "text", pattern: "alphaTargetEntry", path: "ctx10.ts", contextLines: 10, maxResults: 1 },
              { type: "text", pattern: "betaTargetEntry", path: "ctx10.ts", contextLines: 10, maxResults: 1 },
              { type: "text", pattern: "gammaTargetEntry", path: "ctx10.ts", contextLines: 10, maxResults: 1 },
              { type: "text", pattern: "deltaTargetEntry", path: "ctx10.ts", contextLines: 10, maxResults: 1 },
            ],
          },
          { forceNodeFallback },
        );
        assert.equal(res4.isError, false);
        assertNoOrphanSections(res4.text);

        // Case B: 1 tiny query + 3 contextLines: 10, maxResults: 1 queries (~140-170 char budget band each)
        const resBand = await runBatchSearch(
          {
            cwd: tightDir,
            maxChars: 500,
            queries: [
              { type: "text", pattern: "X", path: "s.ts", maxResults: 1 },
              { type: "text", pattern: "alphaTargetEntry", path: "ctx10.ts", contextLines: 10, maxResults: 1 },
              { type: "text", pattern: "betaTargetEntry", path: "ctx10.ts", contextLines: 10, maxResults: 1 },
              { type: "text", pattern: "gammaTargetEntry", path: "ctx10.ts", contextLines: 10, maxResults: 1 },
            ],
          },
          { forceNodeFallback },
        );
        assert.equal(resBand.isError, false);
        assertNoOrphanSections(resBand.text);
        const bandSecs = resBand.text.split("\n\n");
        for (let i = 1; i <= 3; i++) {
          assert.match(bandSecs[i]!, /^\s+\d+: /m, `Expected match line in Query ${i + 1}:\n${bandSecs[i]}`);
        }
      }
    } finally {
      await fs.rm(tightDir, { recursive: true, force: true });
    }
  });

  it("decodes GB18030/GBK files cleanly in Node fallback for Chinese and ASCII queries and surfaces [encoding: gb18030 (read-only)]", async () => {
    const gbkDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-gbk-search-"));
    try {
      // Exact GB18030 bytes: "测试" = B2 E2 CA D4, "计算" = BC C6 CB E3, "中文" = D6 D0 CE C4
      const gbkPy = Buffer.concat([
        Buffer.from("# ", "ascii"),
        Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4]), // 中文测试
        Buffer.from("\r\ndef calc_gbk(): # ", "ascii"),
        Buffer.from([0xb2, 0xe2, 0xca, 0xd4]), // 测试
        Buffer.from("\r\n    # ", "ascii"),
        Buffer.from([0xbc, 0xc6, 0xcb, 0xe3]), // 计算
        Buffer.from(" value\r\n    return 42\r\n", "ascii"),
      ]);
      await fs.writeFile(path.join(gbkDir, "legacy.py"), gbkPy);
      await fs.writeFile(
        path.join(gbkDir, "modern.py"),
        "# 中文测试\ndef calc_utf8():\n    return 1\n",
        "utf8",
      );
      // Corrupt non-UTF-8, non-GB18030 bytes without NUL should be skipped cleanly
      await fs.writeFile(
        path.join(gbkDir, "garbage.txt"),
        Buffer.from([0x80, 0xff, 0x80, 0xff]),
      );

      // 1. Node fallback matches Chinese text, regex, count, and files_with_matches inside GB18030 files
      const nodeRes = await runBatchSearch(
        {
          cwd: gbkDir,
          queries: [
            { type: "text", pattern: "测试" },
            { type: "text", pattern: "计算" },
            { type: "regex", pattern: "计算\\s+value" },
            { type: "text", pattern: "测试", outputMode: "count" },
            { type: "text", pattern: "计算", outputMode: "files_with_matches" },
          ],
        },
        { forceNodeFallback: true },
      );
      assert.equal(nodeRes.isError, false);
      assert.ok(!nodeRes.text.includes("\uFFFD"), `Unexpected mojibake:\n${nodeRes.text}`);

      const sections = nodeRes.text.split("\n\n");
      // Q1: matches both legacy.py (with encoding tag) and modern.py (without encoding tag)
      assert.match(sections[0]!, /legacy\.py \[encoding: gb18030 \(read-only\)\]\n\s+1: # 中文测试/);
      assert.match(sections[0]!, /modern\.py\n\s+1: # 中文测试/);
      assert.doesNotMatch(sections[0]!, /modern\.py \[encoding:/);
      // Q2: Chinese text unique to GB18030 file
      assert.match(sections[1]!, /legacy\.py \[encoding: gb18030 \(read-only\)\]\n\s+3:     # 计算 value/);
      // Q3: regex match on GB18030 decoded text
      assert.match(sections[2]!, /legacy\.py \[encoding: gb18030 \(read-only\)\]\n\s+3:     # 计算 value/);
      // Q4: count mode preserves read-only tag
      assert.match(sections[3]!, /legacy\.py \[encoding: gb18030 \(read-only\)\]: 2 matching lines/);
      assert.match(sections[3]!, /modern\.py: 1 matching lines/);
      // Q5: files_with_matches preserves read-only tag
      assert.match(sections[4]!, /legacy\.py \[encoding: gb18030 \(read-only\)\]/);

      // 2. Tight budget triggers formatBudgetedContentSection and keeps [encoding: gb18030 (read-only)]
      const budgetedRes = await runBatchSearch(
        {
          cwd: gbkDir,
          maxChars: 1000,
          queries: [
            { type: "text", pattern: "测试", contextLines: 2 },
            { type: "text", pattern: "计算", contextLines: 2 },
            { type: "text", pattern: "calc_gbk", contextLines: 2 },
          ],
        },
        { forceNodeFallback: true },
      );
      assert.equal(budgetedRes.isError, false);
      assert.match(budgetedRes.text, /legacy\.py \[encoding: gb18030 \(read-only\)\]/);
      assert.ok(!budgetedRes.text.includes("\uFFFD"));

      // 3. Default mode (rg if installed, else Node): ASCII match on GB18030 line decodes Chinese cleanly
      const defaultRes = await runBatchSearch({
        cwd: gbkDir,
        queries: [{ type: "text", pattern: "calc_gbk" }],
      });
      assert.equal(defaultRes.isError, false);
      assert.match(defaultRes.text, /legacy\.py \[encoding: gb18030 \(read-only\)\]/);
      assert.match(defaultRes.text, /2: def calc_gbk\(\): # 测试/);
      assert.ok(!defaultRes.text.includes("\uFFFD"));
    } finally {
      await fs.rm(gbkDir, { recursive: true, force: true });
    }
  });

  it("excludes lockfiles, minified bundles, and sourcemaps by default with explicit opt-in and rg/Node parity (#136)", async () => {
    assert.equal(DEFAULT_LOCKFILE_EXCLUDES.length, 11);
    assert.deepEqual(
      [...DEFAULT_MINIFIED_EXCLUDES],
      ["*.min.js", "*.min.css", "*.min.mjs", "*.min.cjs"],
    );
    assert.deepEqual([...DEFAULT_SOURCEMAP_EXCLUDES], ["*.map"]);

    const noiseDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-noise-filter-"));
    try {
      await fs.mkdir(path.join(noiseDir, "src"), { recursive: true });
      await fs.mkdir(path.join(noiseDir, "assets"), { recursive: true });
      await fs.mkdir(path.join(noiseDir, "nested"), { recursive: true });
      await fs.mkdir(path.join(noiseDir, "block"), { recursive: true });

      const token = "NOISE_AUDIT_TOKEN_42";
      // Real source/config files that must remain searchable by default
      await fs.writeFile(path.join(noiseDir, "src", "app.ts"), `export const tok = "${token}";\n`, "utf8");
      await fs.writeFile(path.join(noiseDir, "src", "min.js"), `export const minHelper = "${token}";\n`, "utf8");
      await fs.writeFile(path.join(noiseDir, "src", "map.ts"), `export const mapHelper = "${token}";\n`, "utf8");
      await fs.writeFile(path.join(noiseDir, "package.json"), `{"name":"demo","token":"${token}"}\n`, "utf8");
      await fs.writeFile(path.join(noiseDir, "block", "config.json"), `{"block":"${token}"}\n`, "utf8");

      // All 11 lockfiles (plain UTF-8 content so even bun.lockb tests filename exclusion, not binary skip)
      for (const lockfile of DEFAULT_LOCKFILE_EXCLUDES) {
        await fs.writeFile(path.join(noiseDir, lockfile), `lock=${token}\n`, "utf8");
      }
      // Nested & uppercase lockfiles (distinct paths for case-insensitive FS safety)
      await fs.writeFile(path.join(noiseDir, "nested", "PACKAGE-LOCK.JSON"), `{"lock":"${token}"}\n`, "utf8");
      await fs.writeFile(path.join(noiseDir, "nested", "POETRY.LOCK"), `lock="${token}"\n`, "utf8");
      await fs.writeFile(path.join(noiseDir, "block", "package-lock.json"), `{"lock":"${token}"}\n`, "utf8");

      // Minified bundles (lowercase + uppercase)
      for (const minFile of [
        "bundle.min.js",
        "styles.min.css",
        "chunk.min.mjs",
        "vendor.min.cjs",
        "APP.MIN.JS",
        "STYLE.MIN.CSS",
      ]) {
        await fs.writeFile(path.join(noiseDir, "assets", minFile), `var x="${token}";\n`, "utf8");
      }

      // Sourcemaps (lowercase + uppercase + .min.js.map)
      for (const mapFile of [
        "app.js.map",
        "app.css.map",
        "app.mjs.map",
        "plain.map",
        "bundle.min.js.map",
        "Bundle.JS.MAP",
      ]) {
        await fs.writeFile(path.join(noiseDir, "assets", mapFile), `{"sources":["${token}"]}\n`, "utf8");
      }

      const expectedCleanFiles = [
        "block/config.json",
        "package.json",
        "src/app.ts",
        "src/map.ts",
        "src/min.js",
      ].join("\n");

      const outputsByBackend: string[] = [];
      for (const forceNodeFallback of [false, true]) {
        // 1. Broad text/regex queries (content, files_with_matches, count) exclude all noise
        const broad = await runBatchSearch(
          {
            cwd: noiseDir,
            queries: [
              { type: "text", pattern: token, outputMode: "files_with_matches" },
              { type: "regex", pattern: "NOISE_AUDIT_TOKEN_\\d+", outputMode: "files_with_matches" },
              { type: "text", pattern: token, outputMode: "count" },
              { type: "text", pattern: token },
            ],
          },
          { forceNodeFallback },
        );
        assert.equal(broad.isError, false);
        const broadSecs = broad.text.split("\n\n");
        assert.equal(broadSecs[0]!.split("\n").slice(1).join("\n"), expectedCleanFiles);
        assert.equal(broadSecs[1]!.split("\n").slice(1).join("\n"), expectedCleanFiles);
        assert.match(broadSecs[2]!, /src\/app\.ts: 1 matching lines/);
        assert.doesNotMatch(broad.text, /package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|uv\.lock|poetry\.lock|composer\.lock|Gemfile\.lock|Podfile\.lock|PACKAGE-LOCK\.JSON|POETRY\.LOCK/i);
        assert.doesNotMatch(broad.text, /\.min\.(?:js|css|mjs|cjs)|\.map\b/i);

        // 2. Broad globs & fileTypes (*.json, block/*.json, *.js, fileType=json/js) still exclude noise
        const broadFilters = await runBatchSearch(
          {
            cwd: noiseDir,
            queries: [
              { type: "text", pattern: token, glob: "*.json", outputMode: "files_with_matches" },
              { type: "text", pattern: token, glob: "block/*.json", outputMode: "files_with_matches" },
              { type: "text", pattern: token, glob: "*.js", outputMode: "files_with_matches" },
              { type: "text", pattern: token, fileType: "json", outputMode: "files_with_matches" },
              { type: "text", pattern: token, fileType: "js", outputMode: "files_with_matches" },
            ],
          },
          { forceNodeFallback },
        );
        assert.equal(broadFilters.isError, false);
        const bfSecs = broadFilters.text.split("\n\n");
        assert.equal(bfSecs[0]!.split("\n").slice(1).join("\n"), "block/config.json\npackage.json");
        assert.equal(bfSecs[1]!.split("\n").slice(1).join("\n"), "block/config.json");
        assert.equal(bfSecs[2]!.split("\n").slice(1).join("\n"), "src/min.js");
        assert.equal(bfSecs[3]!.split("\n").slice(1).join("\n"), "block/config.json\npackage.json");
        assert.equal(bfSecs[4]!.split("\n").slice(1).join("\n"), "src/min.js");

        // 3. Single-file path opt-in searches lockfiles, minified bundles, and sourcemaps directly
        const singleFileOptIn = await runBatchSearch(
          {
            cwd: noiseDir,
            queries: [
              { type: "text", pattern: token, path: "pnpm-lock.yaml" },
              { type: "text", pattern: token, path: "assets/bundle.min.js" },
              { type: "text", pattern: token, path: "assets/APP.MIN.JS" },
              { type: "text", pattern: token, path: "assets/Bundle.JS.MAP" },
            ],
          },
          { forceNodeFallback },
        );
        assert.equal(singleFileOptIn.isError, false);
        const sfSecs = singleFileOptIn.text.split("\n\n");
        assert.match(sfSecs[0]!, /pnpm-lock\.yaml/);
        assert.match(sfSecs[1]!, /assets\/bundle\.min\.js/);
        assert.match(sfSecs[2]!, /assets\/APP\.MIN\.JS/);
        assert.match(sfSecs[3]!, /assets\/Bundle\.JS\.MAP/);

        // 4. Explicit glob and fileType opt-in re-includes only the targeted noise category
        const globOptIn = await runBatchSearch(
          {
            cwd: noiseDir,
            queries: [
              { type: "text", pattern: token, glob: "*lock*", outputMode: "files_with_matches" },
              { type: "text", pattern: token, glob: "package-lock.json", outputMode: "files_with_matches" },
              { type: "text", pattern: token, glob: "*.min.js", outputMode: "files_with_matches" },
              { type: "text", pattern: token, glob: "*.MIN.JS", outputMode: "files_with_matches" },
              { type: "text", pattern: token, glob: "*.min.*", outputMode: "files_with_matches" },
              { type: "text", pattern: token, glob: "*.map", outputMode: "files_with_matches" },
              { type: "text", pattern: token, glob: "*.JS.MAP", outputMode: "files_with_matches" },
              { type: "text", pattern: token, glob: "*.{js,map}", outputMode: "files_with_matches" },
              { type: "text", pattern: token, fileType: "lock", outputMode: "files_with_matches" },
              { type: "text", pattern: token, fileType: "map", outputMode: "files_with_matches" },
            ],
          },
          { forceNodeFallback },
        );
        assert.equal(globOptIn.isError, false);
        const goSecs = globOptIn.text.split("\n\n");
        // *lock* finds lowercase lockfiles (case-sensitive user glob) without minified/maps
        assert.match(goSecs[0]!, /package-lock\.json/);
        assert.match(goSecs[0]!, /pnpm-lock\.yaml/);
        assert.match(goSecs[0]!, /Cargo\.lock/);
        assert.match(goSecs[0]!, /bun\.lockb/);
        assert.doesNotMatch(goSecs[0]!, /\.min\.|\.map/i);
        // package-lock.json
        assert.equal(goSecs[1]!.split("\n").slice(1).join("\n"), "block/package-lock.json\npackage-lock.json");
        // *.min.js
        assert.equal(goSecs[2]!.split("\n").slice(1).join("\n"), "assets/bundle.min.js");
        // *.MIN.JS
        assert.equal(goSecs[3]!.split("\n").slice(1).join("\n"), "assets/APP.MIN.JS");
        // *.min.* includes minified bundles, still excludes assets/bundle.min.js.map
        assert.equal(
          goSecs[4]!.split("\n").slice(1).join("\n"),
          "assets/bundle.min.js\nassets/chunk.min.mjs\nassets/styles.min.css\nassets/vendor.min.cjs",
        );
        // *.map includes all lowercase .map files INCLUDING assets/bundle.min.js.map
        assert.equal(
          goSecs[5]!.split("\n").slice(1).join("\n"),
          "assets/app.css.map\nassets/app.js.map\nassets/app.mjs.map\nassets/bundle.min.js.map\nassets/plain.map",
        );
        // *.JS.MAP
        assert.equal(goSecs[6]!.split("\n").slice(1).join("\n"), "assets/Bundle.JS.MAP");
        // *.{js,map} includes normal .js + .map (including bundle.min.js.map) while still excluding bundle.min.js
        assert.equal(
          goSecs[7]!.split("\n").slice(1).join("\n"),
          "assets/app.css.map\nassets/app.js.map\nassets/app.mjs.map\nassets/bundle.min.js.map\nassets/plain.map\nsrc/min.js",
        );
        // fileType: lock / map
        assert.match(goSecs[8]!, /Cargo\.lock/);
        assert.match(goSecs[8]!, /yarn\.lock/);
        assert.match(goSecs[9]!, /assets\/app\.js\.map/);
        assert.match(goSecs[9]!, /assets\/bundle\.min\.js\.map/);

        outputsByBackend.push([broad.text, broadFilters.text, singleFileOptIn.text, globOptIn.text].join("\n===\n"));
      }

      // rg and Node fallback must produce identical outputs across all queries
      assert.equal(outputsByBackend[0], outputsByBackend[1]);

      // 5. glob & fuzzy file-discovery queries remain unaffected by text/regex noise exclusions
      const discovery = await runBatchSearch({
        cwd: noiseDir,
        queries: [
          { type: "glob", pattern: "**/*" },
          { type: "fuzzy", pattern: "bundle.min" },
          { type: "fuzzy", pattern: "package-lock" },
        ],
      });
      assert.equal(discovery.isError, false);
      const discSecs = discovery.text.split("\n\n");
      assert.match(discSecs[0]!, /package-lock\.json/);
      assert.match(discSecs[0]!, /assets\/bundle\.min\.js/);
      assert.match(discSecs[0]!, /assets\/app\.js\.map/);
      assert.match(discSecs[1]!, /assets\/bundle\.min\.js/);
      assert.match(discSecs[2]!, /package-lock\.json/);
    } finally {
      await fs.rm(noiseDir, { recursive: true, force: true });
    }
  });

  it("handles brace-glob minified/sourcemap opt-in and keeps lock/ dir globs excluding lockfiles (rg + Node parity)", async () => {
    const edgeDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-noise-brace-"));
    try {
      await fs.mkdir(path.join(edgeDir, "assets"), { recursive: true });
      await fs.mkdir(path.join(edgeDir, "lock"), { recursive: true });
      await fs.mkdir(path.join(edgeDir, "src", "lock", "sub"), { recursive: true });

      const tok = "BRACE_LOCK_EDGE_99";
      await fs.writeFile(path.join(edgeDir, "assets", "app.min.js"), `var m="${tok}";\n`, "utf8");
      await fs.writeFile(path.join(edgeDir, "assets", "app.dev.js"), `var d="${tok}";\n`, "utf8");
      await fs.writeFile(path.join(edgeDir, "assets", "app.js.map"), `{"m":"${tok}"}\n`, "utf8");
      await fs.writeFile(path.join(edgeDir, "assets", "plain.map"), `{"p":"${tok}"}\n`, "utf8");
      await fs.writeFile(path.join(edgeDir, "lock", "config.json"), `{"ok":"${tok}"}\n`, "utf8");
      await fs.writeFile(path.join(edgeDir, "lock", "package-lock.json"), `{"lock":"${tok}"}\n`, "utf8");
      await fs.writeFile(path.join(edgeDir, "src", "lock", "sub", "settings.json"), `{"ok":"${tok}"}\n`, "utf8");
      await fs.writeFile(path.join(edgeDir, "src", "lock", "sub", "package-lock.json"), `{"lock":"${tok}"}\n`, "utf8");

      const outputs: string[] = [];
      for (const forceNodeFallback of [false, true]) {
        const res = await runBatchSearch(
          {
            cwd: edgeDir,
            queries: [
              { type: "text", pattern: tok, glob: "assets/app{.min,.dev}.js", outputMode: "files_with_matches" },
              { type: "text", pattern: tok, glob: "assets/app{.dev,.min}.js", outputMode: "files_with_matches" },
              { type: "text", pattern: tok, glob: "*.{js,map*}", outputMode: "files_with_matches" },
              { type: "text", pattern: tok, glob: "lock/*.json", outputMode: "files_with_matches" },
              { type: "text", pattern: tok, glob: "src/lock/**/*.json", outputMode: "files_with_matches" },
              { type: "text", pattern: tok, glob: "lock/package-lock.json", outputMode: "files_with_matches" },
            ],
          },
          { forceNodeFallback },
        );
        assert.equal(res.isError, false);
        const secs = res.text.split("\n\n");
        assert.equal(secs.length, 6);
        // Brace-glob minified opt-in: both ordering variants include app.min.js + app.dev.js
        assert.equal(secs[0]!.split("\n").slice(1).join("\n"), "assets/app.dev.js\nassets/app.min.js");
        assert.equal(secs[1]!.split("\n").slice(1).join("\n"), "assets/app.dev.js\nassets/app.min.js");
        // Brace-glob sourcemap wildcard opt-in: includes .map files + app.dev.js, still excludes app.min.js
        assert.equal(
          secs[2]!.split("\n").slice(1).join("\n"),
          "assets/app.dev.js\nassets/app.js.map\nassets/plain.map",
        );
        // Directory segment `lock/` does NOT opt back into lockfiles
        assert.equal(secs[3]!.split("\n").slice(1).join("\n"), "lock/config.json");
        assert.equal(secs[4]!.split("\n").slice(1).join("\n"), "src/lock/sub/settings.json");
        // Explicit lockfile basename under `lock/` DOES opt back in
        assert.equal(secs[5]!.split("\n").slice(1).join("\n"), "lock/package-lock.json");
        outputs.push(res.text);
      }

      assert.equal(outputs[0], outputs[1]);
    } finally {
      await fs.rm(edgeDir, { recursive: true, force: true });
    }
  });

  it("allows read-only git ls-tree queries while blocking forbidden flags", async () => {
    assert.deepEqual(validateReadonlyGitArgs("ls-tree HEAD"), ["--no-pager", "ls-tree", "HEAD"]);
    assert.deepEqual(
      validateReadonlyGitArgs("ls-tree -r --name-only HEAD -- src/"),
      ["--no-pager", "ls-tree", "-r", "--name-only", "HEAD", "--", "src/"],
    );
    for (const unsafe of [
      "ls-tree -c core.pager=cat HEAD",
      "ls-tree --output=/tmp/out HEAD",
      "ls-tree --git-dir=/tmp/repo HEAD",
      "ls-tree --ext-diff HEAD",
      "ls-tree HEAD && echo pwned",
    ]) {
      assert.throws(() => validateReadonlyGitArgs(unsafe), /not allowed|not supported/);
    }

    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-ls-tree-"));
    try {
      await fs.mkdir(path.join(repoDir, "src"), { recursive: true });
      await fs.writeFile(path.join(repoDir, "src", "main.ts"), "export const ok = true;\n", "utf8");
      await fs.writeFile(path.join(repoDir, "README.md"), "# Demo\n", "utf8");
      execFileSync("git", ["init", "-q"], { cwd: repoDir });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
      execFileSync("git", ["add", "."], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

      const res = await runBatchSearch({
        cwd: repoDir,
        queries: [
          { type: "git", pattern: "ls-tree -r --name-only HEAD" },
          { type: "git", pattern: "ls-tree -c core.pager=cat HEAD" },
        ],
      });
      assert.equal(res.isError, false);
      const secs = res.text.split("\n\n");
      assert.match(secs[0]!, /README\.md/);
      assert.match(secs[0]!, /src\/main\.ts/);
      assert.match(secs[1]!, /ERROR:.*not allowed/);
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it("supports type: 'symbol' with 4-tier bucket ranking, word boundaries, tight-budget folding, and 200-match cap 0-definitions hint", async () => {
    const symDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-symbol-"));
    const capDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-symbol-cap-"));
    try {
      await fs.mkdir(path.join(symDir, "tests"), { recursive: true });
      await fs.mkdir(path.join(symDir, "src"), { recursive: true });

      // 12 comment hits in an alphabetically early file (including a commented-out definition!)
      const commentLines = [
        "// export function calcScore(x: number) { return x; }",
        ...Array.from({ length: 11 }, (_, i) => `// comment ${i + 1}: calcScore should handle edge case ${i + 1}`),
        "export const calcScoreExtended = 99;", // must NOT match word-boundary symbol 'calcScore'
      ];
      await fs.writeFile(path.join(symDir, "a_comments.ts"), `${commentLines.join("\n")}\n`, "utf8");

      // 10 test hits in tests/ directory
      const testLines = [
        'import { calcScore } from "../src/z_core.js";',
        ...Array.from({ length: 9 }, (_, i) => `  assert.equal(calcScore(${i}), ${i});`),
      ];
      await fs.writeFile(path.join(symDir, "tests", "a_score.test.ts"), `${testLines.join("\n")}\n`, "utf8");

      // Production exports/imports, usage, and definition in alphabetically late files
      await fs.writeFile(
        path.join(symDir, "src", "m_index.ts"),
        [
          'import { calcScore } from "./z_core.js";',
          "export { calcScore };",
          "export function runAll() { return calcScore(42); }",
        ].join("\n") + "\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(symDir, "src", "z_core.ts"),
        [
          "export async function calcScore(n: number) {",
          "  return n * 2;",
          "}",
        ].join("\n") + "\n",
        "utf8",
      );
      // Multi-language definitions (Python, Go, Rust, Java)
      await fs.writeFile(path.join(symDir, "src", "z_py.py"), "def calcScore(n):\n    return n\n", "utf8");
      await fs.writeFile(path.join(symDir, "src", "z_go.go"), "func calcScore(n int) int { return n }\n", "utf8");
      await fs.writeFile(path.join(symDir, "src", "z_rs.rs"), "pub fn calcScore(n: i32) -> i32 { n }\n", "utf8");
      await fs.writeFile(path.join(symDir, "src", "ZJava.java"), "public static int calcScore(int n) { return n; }\n", "utf8");
      // Non-word symbol literal fallback with side-aware word boundaries (rg + Node parity)
      await fs.writeFile(
        path.join(symDir, "src", "store.ts"),
        [
          "export const $store = { ok: true };",
          "export const $storeFront = { ok: false };",
          "const x = $store.ok;",
          "const y = $storeFront.ok;",
          "export const foo$bar = 1;",
          "export const xfoo$bary = 2;",
          "const z = foo$bar + xfoo$bary;",
        ].join("\n") + "\n",
        "utf8",
      );

      // Fixture for 200-match cap with 0 definitions (225 usages across 5 early files, definition hidden past cap in z_def.ts)
      for (let f = 0; f < 5; f++) {
        const lines = Array.from({ length: 45 }, (_, i) => `  const r_${i} = cappedSymbol(${i});`);
        await fs.writeFile(
          path.join(capDir, `a_use_${f}.ts`),
          `export function batch${f}() {\n${lines.join("\n")}\n}\n`,
          "utf8",
        );
      }
      await fs.writeFile(
        path.join(capDir, "z_def.ts"),
        "export function cappedSymbol(n: number) {\n  return n + 1;\n}\n",
        "utf8",
      );

      for (const forceNodeFallback of [false, true]) {
        const fullRes = await runBatchSearch(
          {
            cwd: symDir,
            queries: [
              { type: "symbol", pattern: "calcScore" },
              { type: "symbol", pattern: "calcScore", outputMode: "count", fileType: "ts" },
              { type: "symbol", pattern: "$store", path: "src/store.ts" },
              { type: "symbol", pattern: "foo$bar", path: "src/store.ts" },
              { type: "symbol", pattern: "   " },
            ],
          },
          { forceNodeFallback },
        );
        assert.equal(fullRes.isError, false);
        const sections = fullRes.text.split("\n\n");
        const s0 = sections[0]!;
        const defIdx = s0.indexOf("[definitions]");
        const impIdx = s0.indexOf("[exports/imports]");
        const useIdx = s0.indexOf("[usages]");
        const tstIdx = s0.indexOf("[tests/comments]");
        assert.ok(defIdx !== -1 && impIdx > defIdx && useIdx > impIdx && tstIdx > useIdx, s0);
        const defBlock = s0.slice(defIdx, impIdx);
        assert.match(defBlock, /src\/z_core\.ts\n  1: export async function calcScore/);
        assert.match(defBlock, /src\/z_py\.py\n  1: def calcScore/);
        assert.match(defBlock, /src\/z_go\.go\n  1: func calcScore/);
        assert.match(defBlock, /src\/z_rs\.rs\n  1: pub fn calcScore/);
        assert.match(defBlock, /src\/ZJava\.java\n  1: public static int calcScore/);
        assert.doesNotMatch(s0, /calcScoreExtended/);
        assert.doesNotMatch(defBlock, /a_comments\.ts/);
        assert.doesNotMatch(s0, /200-match cap reached/);
        assert.match(sections[1]!, /src\/z_core\.ts: 1 matching lines/);
        assert.match(sections[2]!, /\[definitions\]/);
        assert.match(sections[2]!, /1: export const \$store = \{ ok: true \};/);
        assert.match(sections[2]!, /3: const x = \$store\.ok;/);
        assert.doesNotMatch(sections[2]!, /\$storeFront/);
        assert.match(sections[3]!, /\[definitions\]/);
        assert.match(sections[3]!, /5: export const foo\$bar = 1;/);
        assert.match(sections[3]!, /7: const z = foo\$bar \+ xfoo\$bary;/);
        assert.doesNotMatch(sections[3]!, /6: export const xfoo\$bary/);
        assert.match(sections[4]!, /ERROR:.*non-empty identifier/);

        // Tight maxChars: definitions STILL rank first while 15+ test/comment hits fold cleanly
        const tightRes = await runBatchSearch(
          {
            cwd: symDir,
            maxChars: 550,
            queries: [{ type: "symbol", pattern: "calcScore", fileType: "ts" }],
          },
          { forceNodeFallback },
        );
        assert.equal(tightRes.isError, false);
        assert.ok(tightRes.text.length <= 550, `Got ${tightRes.text.length} chars:\n${tightRes.text}`);
        assert.ok(Buffer.byteLength(tightRes.text, "utf8") <= 8_800);
        assert.match(tightRes.text, /\[definitions\]/);
        assert.match(tightRes.text, /src\/z_core\.ts\n  1: export async function calcScore/);
        assert.match(tightRes.text, /\+\d+ hits in tests\/comments/);

        // Audit fix #2: hitting 200-match cap with 0 definitions emits explicit narrowing hint
        // in both plain symbol search and symbol + enclosing mode; narrowing path finds def without hint.
        const capRes = await runBatchSearch(
          {
            cwd: capDir,
            queries: [
              { type: "symbol", pattern: "cappedSymbol" },
              { type: "symbol", pattern: "cappedSymbol", enclosing: true },
              { type: "symbol", pattern: "cappedSymbol", path: "z_def.ts" },
            ],
          },
          { forceNodeFallback },
        );
        assert.equal(capRes.isError, false);
        const capSecs = capRes.text.split("\n\n");
        assert.match(
          capSecs[0]!,
          /\[note: 200-match cap reached with 0 definitions found — narrow path\/glob to locate definitions\]/,
        );
        assert.doesNotMatch(capSecs[0]!, /\[definitions\]/);
        assert.match(
          capSecs[1]!,
          /\[note: 200-match cap reached with 0 definitions found — narrow path\/glob to locate definitions\]/,
        );
        assert.match(capSecs[2]!, /\[definitions\]/);
        assert.match(capSecs[2]!, /export function cappedSymbol/);
        assert.doesNotMatch(capSecs[2]!, /200-match cap reached/);
      }
    } finally {
      await fs.rm(symDir, { recursive: true, force: true });
      await fs.rm(capDir, { recursive: true, force: true });
    }
  });

  it("supports enclosing: true with <=40-line expansion, >40-line compaction, bounded file cap/concurrency, deduplication, and strict budgets", async () => {
    const encDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-enclosing-"));
    const manyDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-enclosing-cap-"));
    try {
      const smallFn = [
        "export function smallHelper(x: number): number {",
        "  const doubled = x * 2;",
        "  const first = MAGIC_CALL(doubled);",
        "  const mid = first + 1;",
        "  const second = MAGIC_CALL(mid);",
        "  return second;",
        "}",
      ];
      const bigBody = Array.from({ length: 56 }, (_, i) => {
        const lineNum = i + 2;
        if (lineNum === 30) return "  const hitOne = BIG_NEEDLE('a');";
        if (lineNum === 32) return "  const hitTwo = BIG_NEEDLE('b');";
        return `  const step_${lineNum} = ${lineNum};`;
      });
      const bigFn = [
        "export function bigProcessor(",
        "  input: string,",
        ") {",
        ...bigBody,
        "  return input;",
        "}",
      ];
      await fs.writeFile(
        path.join(encDir, "mod.ts"),
        [...smallFn, "", ...bigFn].join("\n") + "\n",
        "utf8",
      );

      for (const forceNodeFallback of [false, true]) {
        const res = await runBatchSearch(
          {
            cwd: encDir,
            queries: [
              { type: "text", pattern: "MAGIC_CALL", enclosing: true },
              { type: "regex", pattern: "BIG_NEEDLE\\('[ab]'\\)", enclosing: true },
              { type: "symbol", pattern: "MAGIC_CALL", enclosing: true },
              { type: "text", pattern: "MAGIC_CALL", enclosing: "yes" as unknown as boolean },
            ],
          },
          { forceNodeFallback },
        );
        assert.equal(res.isError, false);
        assert.ok(Buffer.byteLength(res.text, "utf8") <= 8_800);
        const sections = res.text.split("\n\n");

        const s0 = sections[0]!;
        assert.equal((s0.match(/\[function smallHelper L1-L7\]/g) ?? []).length, 1, s0);
        assert.match(s0, /  1: export function smallHelper/);
        assert.match(s0, /> 3:   const first = MAGIC_CALL\(doubled\);/);
        assert.match(s0, /> 5:   const second = MAGIC_CALL\(mid\);/);
        assert.match(s0, /  7: \}/);

        const s1 = sections[1]!;
        assert.equal((s1.match(/\[function bigProcessor L9-L69\]/g) ?? []).length, 1, s1);
        assert.match(s1, /  9: export function bigProcessor\(/);
        assert.match(s1, /  10:   input: string,/);
        assert.match(s1, /  11: \) \{/);
        assert.match(s1, /\n  \.\.\.\n/);
        assert.match(s1, /> 40:   const hitOne = BIG_NEEDLE\('a'\);/);
        assert.match(s1, /> 42:   const hitTwo = BIG_NEEDLE\('b'\);/);
        assert.match(s1, /  37:   const step_27 = 27;/);
        assert.match(s1, /  45:   const step_35 = 35;/);
        assert.doesNotMatch(s1, /step_15/);
        assert.doesNotMatch(s1, /step_50/);

        assert.match(sections[2]!, /\[usages\]/);
        assert.equal((sections[2]!.match(/\[function smallHelper L1-L7\]/g) ?? []).length, 1);
        assert.match(sections[3]!, /ERROR:.*enclosing must be a boolean/);
      }

      // Tight maxChars compliance with enclosing: true
      const tight = await runBatchSearch({
        cwd: encDir,
        maxChars: 500,
        queries: [{ type: "regex", pattern: "MAGIC_CALL|BIG_NEEDLE", enclosing: true }],
      });
      assert.equal(tight.isError, false);
      assert.ok(tight.text.length <= 500, `Expected <= 500 chars, got ${tight.text.length}`);
      assert.ok(Buffer.byteLength(tight.text, "utf8") <= 8_800);

      // Audit fix #1: bounded enclosing file cap (MAX_ENCLOSING_FILES=20) & bounded concurrency (<=6)
      // plus symbolMode definition-priority ordering before capping.
      const matchedFiles: Array<{ file: string; lines: Array<{ lineNumber: number; text: string; isMatch: boolean }> }> = [];
      for (let i = 0; i < 24; i++) {
        const rel = `a_${String(i).padStart(2, "0")}.test.ts`;
        const hitLine = `  return boundedSym(${i});`;
        await fs.writeFile(
          path.join(manyDir, rel),
          `export function testCase${i}() {\n${hitLine}\n}\n`,
          "utf8",
        );
        matchedFiles.push({ file: rel, lines: [{ lineNumber: 2, text: hitLine, isMatch: true }] });
      }
      const defLine = "export function boundedSym(n: number) {";
      await fs.writeFile(
        path.join(manyDir, "z_prod.ts"),
        `${defLine}\n  return n * 3;\n}\n`,
        "utf8",
      );
      matchedFiles.push({ file: "z_prod.ts", lines: [{ lineNumber: 1, text: defLine, isMatch: true }] });

      type ReadFileFn = (...args: unknown[]) => Promise<unknown>;
      const origReadFile = fs.readFile as ReadFileFn;
      let inFlight = 0;
      let peakInFlight = 0;
      let readCount = 0;
      let extractCalls = 0;
      const extractedFiles: string[] = [];

      (fs as unknown as { readFile: ReadFileFn }).readFile = async (...args: unknown[]) => {
        readCount += 1;
        inFlight += 1;
        if (inFlight > peakInFlight) peakInFlight = inFlight;
        try {
          await new Promise((r) => setTimeout(r, 8));
          return await origReadFile(...args);
        } finally {
          inFlight -= 1;
        }
      };

      try {
        const plainBounded = await buildEnclosingSection({
          header: "## Query 1 [text] boundedSym",
          baseCwd: manyDir,
          files: matchedFiles,
          extractSymbols: (fp, content) => {
            extractCalls += 1;
            extractedFiles.push(path.basename(fp));
            return extractSymbols(fp, content);
          },
          scanTruncated: false,
        });
        assert.equal(readCount, MAX_ENCLOSING_FILES);
        assert.equal(extractCalls, MAX_ENCLOSING_FILES);
        assert.ok(
          peakInFlight <= MAX_ENCLOSING_CONCURRENCY,
          `Expected peak concurrency <= ${MAX_ENCLOSING_CONCURRENCY}, got ${peakInFlight}`,
        );
        assert.match(plainBounded.text, /enclosing expanded for 20 of 25 matched files/);

        // Symbol mode prioritizes z_prod.ts (definition) before capping to 20 files!
        readCount = 0;
        inFlight = 0;
        peakInFlight = 0;
        extractCalls = 0;
        extractedFiles.length = 0;
        const symBounded = await buildEnclosingSection({
          header: "## Query 1 [symbol] boundedSym",
          baseCwd: manyDir,
          files: matchedFiles,
          extractSymbols: (fp, content) => {
            extractCalls += 1;
            extractedFiles.push(path.basename(fp));
            return extractSymbols(fp, content);
          },
          symbolMode: { symbol: "boundedSym", caseSensitive: true, maxResults: 40 },
          scanTruncated: false,
        });
        assert.equal(readCount, MAX_ENCLOSING_FILES);
        assert.equal(extractCalls, MAX_ENCLOSING_FILES);
        assert.ok(peakInFlight <= MAX_ENCLOSING_CONCURRENCY);
        assert.ok(
          extractedFiles.includes("z_prod.ts"),
          `Expected z_prod.ts to be prioritized for enclosing inspection, got: ${extractedFiles.join(", ")}`,
        );
        assert.match(symBounded.text, /\[definitions\]\nz_prod\.ts\n  \[function boundedSym L1-L3\]/);
        assert.match(symBounded.text, /enclosing expanded for 20 of 25 matched files/);
      } finally {
        (fs as unknown as { readFile: ReadFileFn }).readFile = origReadFile;
      }
    } finally {
      await fs.rm(encDir, { recursive: true, force: true });
      await fs.rm(manyDir, { recursive: true, force: true });
    }
  });

  it("supports type: 'related' for ESM .js->.ts imports, reverse importers, test files, git co-change, and string-aware comment stripping", async () => {
    // Audit fix #3 unit check: stripCommentsPreservingStrings keeps `"/*"`/`"*/"` inside strings, templates, regexes, and `// /*`
    const trickySource = [
      'const globA = "src/*";',
      'import { a } from "./a.js";',
      'const globB = "*/dist";',
      "const sqA = 'pkg/*';",
      "const b = require('./b');",
      "const sqB = '*/out';",
      "const tplA = `head /* ${fn('/*')} `;",
      'import "./c.js";',
      "const tplB = `*/`;",
      "const re = /foo\\/*/g;",
      'import { d } from "./d.js";',
      'const reEnd = "*/";',
      "// /*",
      'import { e } from "./e.js";',
      "// */",
      '/* import { fakeBlock } from "./fake_block.js"; */',
      '// import { fakeLine } from "./fake_line.js";',
    ].join("\n");
    const stripped = stripCommentsPreservingStrings(trickySource);
    for (const keep of ["./a.js", "./b", "./c.js", "./d.js", "./e.js"]) {
      assert.ok(stripped.includes(keep), `Expected ${keep} to survive comment stripping:\n${stripped}`);
    }
    assert.ok(!stripped.includes("./fake_block.js"), `Block-commented import should be stripped:\n${stripped}`);
    assert.ok(!stripped.includes("./fake_line.js"), `Line-commented import should be stripped:\n${stripped}`);

    const relDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-related-"));
    const nonGitDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-related-nogit-"));
    try {
      await fs.mkdir(path.join(relDir, "src", "core"), { recursive: true });
      await fs.mkdir(path.join(relDir, "src", "sub"), { recursive: true });
      await fs.mkdir(path.join(relDir, "src", "other"), { recursive: true });
      await fs.mkdir(path.join(relDir, "src", "core", "__tests__"), { recursive: true });
      await fs.mkdir(path.join(relDir, "test"), { recursive: true });
      await fs.mkdir(path.join(relDir, "tests"), { recursive: true });

      // Outgoing targets (including files referenced between `"/*"` and `"*/"` string literals)
      await fs.writeFile(path.join(relDir, "src", "core", "helper.ts"), "export const h = 1;\n", "utf8");
      await fs.writeFile(path.join(relDir, "src", "core", "after_glob.ts"), "export const g = 2;\n", "utf8");
      await fs.writeFile(path.join(relDir, "src", "core", "side_effect.ts"), "export const se = 3;\n", "utf8");
      await fs.writeFile(path.join(relDir, "src", "core", "commented_out.ts"), "export const fake = 0;\n", "utf8");
      await fs.writeFile(path.join(relDir, "src", "sub", "index.ts"), "export const s = 2;\n", "utf8");
      await fs.writeFile(path.join(relDir, "src", "core", "legacy.cjs"), "module.exports = { ok: true };\n", "utf8");

      // Target file using TS ESM .js->.ts import, directory index import, CJS require,
      // string literals containing `"/*"` / `"*/"`, side-effect import on line >1, and real commented import
      await fs.writeFile(
        path.join(relDir, "src", "core", "engine.ts"),
        [
          'const GLOB_PREFIX = "src/*";',
          'import { h } from "./helper.js";',
          'import { g } from "./after_glob.js";',
          'import "./side_effect.js";',
          'const GLOB_SUFFIX = "*/dist";',
          '/* import { fake } from "./commented_out.js"; */',
          'import { s } from "../sub";',
          'const leg = require("./legacy");',
          "export function runEngine() { return GLOB_PREFIX.length + GLOB_SUFFIX.length + h + g + s + (leg.ok ? 1 : 0); }",
        ].join("\n") + "\n",
        "utf8",
      );

      // Reverse importers (single-line + multi-line), plus a same-stem false positive in another dir
      await fs.writeFile(path.join(relDir, "src", "other", "engine.ts"), "export const fake = true;\n", "utf8");
      await fs.writeFile(
        path.join(relDir, "src", "app.ts"),
        [
          "import {",
          "  runEngine,",
          '} from "./core/engine.js";',
          "export const main = () => runEngine();",
        ].join("\n") + "\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(relDir, "src", "unrelated.ts"),
        [
          'import { fake } from "./other/engine.js";',
          'import { runEngine } from "external-engine-pkg";',
          '// import { runEngine } from "./core/engine.js";',
          "export const u = fake ? runEngine : null;",
        ].join("\n") + "\n",
        "utf8",
      );

      // Matching test files across conventions
      await fs.writeFile(
        path.join(relDir, "test", "engine.test.ts"),
        'import { runEngine } from "../src/core/engine.js";\nconsole.log(runEngine());\n',
        "utf8",
      );
      await fs.writeFile(path.join(relDir, "src", "core", "engine.spec.ts"), "export const spec = true;\n", "utf8");
      await fs.writeFile(path.join(relDir, "src", "core", "__tests__", "engine.ts"), "export const dunder = true;\n", "utf8");

      // Python & Go test discovery + Python relative import fixture
      await fs.writeFile(path.join(relDir, "src", "py_mod.py"), "from .py_dep import val\n", "utf8");
      await fs.writeFile(path.join(relDir, "src", "py_dep.py"), "val = 1\n", "utf8");
      await fs.writeFile(path.join(relDir, "tests", "test_py_mod.py"), "def test_ok(): pass\n", "utf8");
      await fs.writeFile(path.join(relDir, "src", "calc.go"), "package src\n", "utf8");
      await fs.writeFile(path.join(relDir, "src", "calc_test.go"), "package src\n", "utf8");

      // Co-changed config + deleted historical file + generated dist/lockfile noise in isolated git repo
      await fs.mkdir(path.join(relDir, "dist"), { recursive: true });
      await fs.writeFile(path.join(relDir, "src", "config.ts"), "export const v = 1;\n", "utf8");
      await fs.writeFile(path.join(relDir, "src", "deleted.ts"), "export const old = 1;\n", "utf8");
      await fs.writeFile(path.join(relDir, "dist", "bundle.mjs"), "export const b = 1;\n", "utf8");
      await fs.writeFile(path.join(relDir, "package-lock.json"), '{"lockfileVersion":3}\n', "utf8");

      execFileSync("git", ["init", "-q"], { cwd: relDir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: relDir });
      execFileSync("git", ["config", "user.name", "Test User"], { cwd: relDir });
      execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: relDir });
      execFileSync("git", ["add", "."], { cwd: relDir });
      execFileSync("git", ["commit", "-q", "-m", "c1"], { cwd: relDir });

      await fs.appendFile(path.join(relDir, "src", "core", "engine.ts"), "// v2\n");
      await fs.appendFile(path.join(relDir, "src", "config.ts"), "// v2\n");
      await fs.appendFile(path.join(relDir, "src", "deleted.ts"), "// v2\n");
      await fs.appendFile(path.join(relDir, "dist", "bundle.mjs"), "// v2\n");
      await fs.appendFile(path.join(relDir, "package-lock.json"), " \n");
      execFileSync(
        "git",
        ["add", "src/core/engine.ts", "src/config.ts", "src/deleted.ts", "dist/bundle.mjs", "package-lock.json"],
        { cwd: relDir },
      );
      execFileSync("git", ["commit", "-q", "-m", "c2"], { cwd: relDir });

      await fs.appendFile(path.join(relDir, "src", "core", "engine.ts"), "// v3\n");
      await fs.appendFile(path.join(relDir, "src", "config.ts"), "// v3\n");
      await fs.appendFile(path.join(relDir, "dist", "bundle.mjs"), "// v3\n");
      await fs.appendFile(path.join(relDir, "package-lock.json"), " \n");
      await fs.rm(path.join(relDir, "src", "deleted.ts"));
      execFileSync("git", ["add", "-A"], { cwd: relDir });
      execFileSync("git", ["commit", "-q", "-m", "c3"], { cwd: relDir });

      for (const forceNodeFallback of [false, true]) {
        const res = await runBatchSearch(
          {
            cwd: relDir,
            queries: [
              { type: "related", pattern: "src/core/engine.ts" },
              { type: "related", pattern: "src/py_mod.py" },
              { type: "related", pattern: "src/calc.go" },
              { type: "related", pattern: "src/missing.ts" },
              { type: "related", pattern: "src/core" },
            ],
          },
          { forceNodeFallback },
        );
        assert.equal(res.isError, false);
        assert.ok(Buffer.byteLength(res.text, "utf8") <= 8_800);
        const sections = res.text.split("\n\n");
        const s0 = sections[0]!;

        // Imports (including imports sandwiched between "/*" and "*/" strings, excluding commented_out.ts)
        const importsBlock = s0.slice(s0.indexOf("Imports:"), s0.indexOf("Imported by:"));
        assert.match(importsBlock, /src\/core\/helper\.ts/);
        assert.match(importsBlock, /src\/core\/after_glob\.ts/);
        assert.match(importsBlock, /src\/core\/side_effect\.ts/);
        assert.match(importsBlock, /src\/sub\/index\.ts/);
        assert.match(importsBlock, /src\/core\/legacy\.cjs/);
        assert.doesNotMatch(importsBlock, /commented_out\.ts/);

        // Imported by: includes app.ts and test/engine.test.ts, excludes self & unrelated.ts
        const impByBlock = s0.slice(s0.indexOf("Imported by:"), s0.indexOf("Tests:"));
        assert.match(impByBlock, /src\/app\.ts/);
        assert.match(impByBlock, /test\/engine\.test\.ts/);
        assert.doesNotMatch(impByBlock, /src\/unrelated\.ts/);
        assert.doesNotMatch(impByBlock, /src\/core\/engine\.ts/);

        // Tests
        const testsBlock = s0.slice(s0.indexOf("Tests:"), s0.indexOf("Git co-change:"));
        assert.match(testsBlock, /test\/engine\.test\.ts/);
        assert.match(testsBlock, /src\/core\/engine\.spec\.ts/);
        assert.match(testsBlock, /src\/core\/__tests__\/engine\.ts/);

        // Git co-change: config.ts co-changed in all 3 commits (3/3); deleted.ts, dist/, and lockfile noise omitted
        const gitBlock = s0.slice(s0.indexOf("Git co-change:"));
        assert.match(gitBlock, /src\/config\.ts \(3\/3\)/);
        assert.doesNotMatch(gitBlock, /deleted\.ts/);
        assert.doesNotMatch(gitBlock, /src\/core\/engine\.ts/);
        assert.doesNotMatch(gitBlock, /dist\/bundle\.mjs/);
        assert.doesNotMatch(gitBlock, /package-lock\.json/);

        // Python relative import + test_<stem>.py and Go <stem>_test.go
        assert.match(sections[1]!, /Imports:\n  src\/py_dep\.py/);
        assert.match(sections[1]!, /Tests:\n  tests\/test_py_mod\.py/);
        assert.match(sections[2]!, /Tests:\n  src\/calc_test\.go/);

        // Clean error handling for missing file and directory
        assert.match(sections[3]!, /ERROR:.*does not exist/);
        assert.match(sections[4]!, /ERROR:.*directory/);
      }

      // Non-git directory fails open silently; absolute path inside cwd works; outside cwd rejected; tight budget keeps all 4 headings
      await fs.writeFile(path.join(nonGitDir, "solo.ts"), "export const x = 1;\n", "utf8");
      const extraRes = await runBatchSearch({
        cwd: nonGitDir,
        queries: [
          { type: "related", pattern: "solo.ts" },
          { type: "related", pattern: path.join(nonGitDir, "solo.ts") },
          { type: "related", pattern: "../outside.ts" },
        ],
      });
      assert.equal(extraRes.isError, false);
      const extraSecs = extraRes.text.split("\n\n");
      assert.doesNotMatch(extraSecs[0]!, /ERROR:/);
      assert.match(extraSecs[0]!, /Git co-change: \(none\)/);
      assert.doesNotMatch(extraSecs[1]!, /ERROR:/);
      assert.match(extraSecs[1]!, /Imports: \(none\)/);
      assert.match(extraSecs[2]!, /ERROR:.*outside cwd|ERROR:.*inside cwd/);

      const tightRel = await runBatchSearch({
        cwd: relDir,
        maxChars: 500,
        queries: [{ type: "related", pattern: "src/core/engine.ts" }],
      });
      assert.equal(tightRel.isError, false);
      assert.ok(tightRel.text.length <= 500, `Got ${tightRel.text.length} chars`);
      assert.ok(Buffer.byteLength(tightRel.text, "utf8") <= 8_800);
      assert.match(tightRel.text, /Imports:/);
      assert.match(tightRel.text, /Imported by:/);
      assert.match(tightRel.text, /Tests:/);
      assert.match(tightRel.text, /Git co-change:/);
    } finally {
      await fs.rm(relDir, { recursive: true, force: true });
      await fs.rm(nonGitDir, { recursive: true, force: true });
    }
  });

  it("executes read-only git grep, rev-list, and cat-file safely in untrusted repos", async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-git-readonly-extra-"));
    const repoDir = path.join(baseDir, "repo");
    const altDir = path.join(baseDir, "alt");
    try {
      await fs.mkdir(repoDir, { recursive: true });
      await fs.mkdir(altDir, { recursive: true });

      execFileSync("git", ["init", "-q"], { cwd: altDir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: altDir });
      execFileSync("git", ["config", "user.name", "Test User"], { cwd: altDir });
      await fs.writeFile(path.join(altDir, "alt.txt"), "alt\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: altDir });
      execFileSync("git", ["commit", "-q", "-m", "alt init"], { cwd: altDir });

      execFileSync("git", ["init", "-q"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
      execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
      await fs.writeFile(path.join(repoDir, "doc.txt"), "v1\n", "utf8");
      await fs.writeFile(path.join(repoDir, ".gitattributes"), "*.txt diff=evil filter=evil\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
      await fs.mkdir(path.join(repoDir, ".git", "objects", "info"), { recursive: true });
      await fs.writeFile(
        path.join(repoDir, ".git", "objects", "info", "alternates"),
        `${path.join(altDir, ".git", "objects").replace(/\\/g, "/")}\n`,
        "utf8",
      );

      const markerExt = path.join(baseDir, "pwn_ext");
      const markerTc = path.join(baseDir, "pwn_tc");
      const markerFs = path.join(baseDir, "pwn_fs");
      const markerGpg = path.join(baseDir, "pwn_gpg");
      const markerFilter = path.join(baseDir, "pwn_filter");
      const markerProc = path.join(baseDir, "pwn_proc");
      const markerAlt = path.join(baseDir, "pwn_alt");
      const touchCmd = (p: string) =>
        `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`require('fs').writeFileSync(${JSON.stringify(p)},'1')`)}`;
      execFileSync("git", ["config", "diff.external", touchCmd(markerExt)], { cwd: repoDir });
      execFileSync("git", ["config", "diff.evil.textconv", touchCmd(markerTc)], { cwd: repoDir });
      execFileSync("git", ["config", "core.fsmonitor", touchCmd(markerFs)], { cwd: repoDir });
      execFileSync("git", ["config", "core.alternateRefsCommand", touchCmd(markerAlt)], { cwd: repoDir });
      execFileSync("git", ["config", "gpg.program", touchCmd(markerGpg)], { cwd: repoDir });
      execFileSync("git", ["config", "filter.evil.smudge", touchCmd(markerFilter)], { cwd: repoDir });
      execFileSync("git", ["config", "filter.evil.process", touchCmd(markerProc)], { cwd: repoDir });
      execFileSync("git", ["config", "grep.fallbackToNoIndex", "true"], { cwd: repoDir });

      const res = await runBatchSearch({
        cwd: repoDir,
        queries: [
          { type: "git", pattern: "grep -n v1 HEAD" },
          { type: "git", pattern: "grep -n v1" },
          { type: "git", pattern: "grep -n nonexistent_token_xyz HEAD" },
          { type: "git", pattern: "grep -cn v1 HEAD" },
          { type: "git", pattern: "grep -ci V1 HEAD" },
          { type: "git", pattern: "rev-list --count HEAD" },
          { type: "git", pattern: "rev-list -S v1 HEAD" },
          { type: "git", pattern: "rev-list --show-signature -n 1 HEAD" },
          { type: "git", pattern: "rev-list --alternate-refs --count HEAD" },
          { type: "git", pattern: "log --alternate-refs -n 1 --oneline" },
          { type: "git", pattern: "cat-file -t HEAD" },
          { type: "git", pattern: "cat-file -p HEAD:doc.txt" },
        ],
      });
      assert.equal(res.isError, false);
      assert.match(res.text, /## Query 1 \[git\] grep -n v1 HEAD\nHEAD:doc\.txt:1:v1/);
      assert.match(res.text, /## Query 2 \[git\] grep -n v1\ndoc\.txt:1:v1/);
      assert.match(res.text, /## Query 3 \[git\] grep -n nonexistent_token_xyz HEAD\n\(no matches\)/);
      assert.match(res.text, /## Query 4 \[git\] grep -cn v1 HEAD\nHEAD:doc\.txt:1/);
      assert.match(res.text, /## Query 5 \[git\] grep -ci V1 HEAD\nHEAD:doc\.txt:1/);
      assert.match(res.text, /## Query 6 \[git\] rev-list --count HEAD\n1/);
      assert.match(res.text, /## Query 9 \[git\] rev-list --alternate-refs --count HEAD\n1/);
      assert.match(res.text, /## Query 11 \[git\] cat-file -t HEAD\ncommit/);
      assert.match(res.text, /## Query 12 \[git\] cat-file -p HEAD:doc\.txt\nv1/);
      assert.equal(await fs.access(markerExt).then(() => true, () => false), false);
      assert.equal(await fs.access(markerTc).then(() => true, () => false), false);
      assert.equal(await fs.access(markerFs).then(() => true, () => false), false);
      assert.equal(await fs.access(markerAlt).then(() => true, () => false), false);
      assert.equal(await fs.access(markerGpg).then(() => true, () => false), false);
      assert.equal(await fs.access(markerFilter).then(() => true, () => false), false);
      assert.equal(await fs.access(markerProc).then(() => true, () => false), false);
    } finally {
      await fs.rm(baseDir, { recursive: true, force: true });
    }
  });

  it("routes AGY_FAST_SEARCH_ENGINE=auto|rg|node|fff keeping ripgrep default for single-file and multi-file regex", async () => {
    assert.equal(parseSearchEngineMode(undefined), "auto");
    assert.equal(parseSearchEngineMode(""), "auto");
    assert.equal(parseSearchEngineMode("  AUTO "), "auto");
    assert.equal(parseSearchEngineMode("rg"), "rg");
    assert.equal(parseSearchEngineMode(" NODE "), "node");
    assert.equal(parseSearchEngineMode("fff"), "fff");
    assert.equal(parseSearchEngineMode(" FFF "), "fff");
    assert.equal(parseSearchEngineMode("unknown"), "auto");

    const engDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-engine-routing-"));
    const prevEngine = process.env.AGY_FAST_SEARCH_ENGINE;
    const prevPath = process.env.PATH;
    const prevRgPath = process.env.AGY_FAST_RG_PATH;
    try {
      await fs.writeFile(path.join(engDir, "single.ts"), 'export const val = "FOO_BAR";\n', "utf8");
      await fs.writeFile(path.join(engDir, "other.ts"), 'export const other = "foo_baz";\n', "utf8");

      const hasRg = await isRipgrepAvailable();

      // 1. auto (default), rg, and unknown (fail-open to auto) keep ripgrep as default for single-file and multi-file searches
      for (const mode of [undefined, "auto", "rg", "invalid-mode"] as const) {
        if (mode === undefined) delete process.env.AGY_FAST_SEARCH_ENGINE;
        else process.env.AGY_FAST_SEARCH_ENGINE = mode;

        if (hasRg) {
          const singleRegex = await runBatchSearch({
            cwd: engDir,
            queries: [{ type: "regex", pattern: "(?i)foo", path: "single.ts" }],
          });
          assert.equal(singleRegex.isError, false);
          assert.match(singleRegex.text, /single\.ts/);
          assert.match(singleRegex.text, /FOO_BAR/);

          const multiRegex = await runBatchSearch({
            cwd: engDir,
            queries: [{ type: "regex", pattern: "(?i)foo", outputMode: "files_with_matches" }],
          });
          assert.equal(multiRegex.isError, false);
          assert.match(multiRegex.text, /single\.ts/);
          assert.match(multiRegex.text, /other\.ts/);
        } else {
          const singleRegex = await runBatchSearch({
            cwd: engDir,
            queries: [{ type: "regex", pattern: "FOO_BAR", path: "single.ts" }],
          });
          assert.equal(singleRegex.isError, false);
          assert.match(singleRegex.text, /single\.ts/);
          assert.match(singleRegex.text, /FOO_BAR/);

          const multiRegex = await runBatchSearch({
            cwd: engDir,
            queries: [{ type: "regex", pattern: "foo_baz|FOO_BAR", outputMode: "files_with_matches" }],
          });
          assert.equal(multiRegex.isError, false);
          assert.match(multiRegex.text, /single\.ts/);
          assert.match(multiRegex.text, /other\.ts/);
        }

        // Invalid regex preserves error behavior
        const badRegex = await runBatchSearch({
          cwd: engDir,
          queries: [{ type: "regex", pattern: "[unclosed", path: "single.ts" }],
        });
        assert.match(badRegex.text, /ERROR:/);
      }

      // 2. Explicit Node engine configuration forces Node.js (even when rg is available)
      process.env.AGY_FAST_SEARCH_ENGINE = "node";
      const nodeText = await runBatchSearch({
        cwd: engDir,
        queries: [
          { type: "text", pattern: "FOO_BAR", path: "single.ts" },
          { type: "regex", pattern: "foo_baz", outputMode: "files_with_matches" },
        ],
      });
      assert.equal(nodeText.isError, false);
      assert.match(nodeText.text, /single\.ts/);
      assert.match(nodeText.text, /other\.ts/);

      // Rust-only inline (?i) fails under JS RegExp, proving AGY_FAST_SEARCH_ENGINE=node bypassed rg
      const nodeRustRegex = await runBatchSearch({
        cwd: engDir,
        queries: [{ type: "regex", pattern: "(?i)foo", path: "single.ts" }],
      });
      assert.match(nodeRustRegex.text, /ERROR:/);

      const nodeBadRegex = await runBatchSearch({
        cwd: engDir,
        queries: [{ type: "regex", pattern: "[unclosed", path: "single.ts" }],
      });
      assert.match(nodeBadRegex.text, /ERROR:/);

      // 3. Missing rg executable falls back cleanly to Node.js in auto and rg modes
      process.env.PATH = "";
      delete process.env.AGY_FAST_RG_PATH;
      for (const fallbackMode of ["auto", "rg"] as const) {
        process.env.AGY_FAST_SEARCH_ENGINE = fallbackMode;
        const missingRg = await runBatchSearch({
          cwd: engDir,
          queries: [
            { type: "text", pattern: "FOO_BAR", path: "single.ts" },
            { type: "regex", pattern: "foo_baz", outputMode: "files_with_matches" },
          ],
        });
        assert.equal(missingRg.isError, false);
        assert.match(missingRg.text, /single\.ts/);
        assert.match(missingRg.text, /other\.ts/);
      }
    } finally {
      if (prevEngine === undefined) delete process.env.AGY_FAST_SEARCH_ENGINE;
      else process.env.AGY_FAST_SEARCH_ENGINE = prevEngine;
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      if (prevRgPath === undefined) delete process.env.AGY_FAST_RG_PATH;
      else process.env.AGY_FAST_RG_PATH = prevRgPath;
      await fs.rm(engDir, { recursive: true, force: true });
    }
  });

  it("classifies ripgrep exit code 2 stderr across locales, OS codes, and fatal errors", () => {
    assert.deepEqual(classifyRgExit2Stderr(""), { kind: "empty" });
    assert.deepEqual(classifyRgExit2Stderr("  \n  "), { kind: "empty" });

    // Broken symlinks / vanished files (ENOENT / os error 2)
    assert.deepEqual(
      classifyRgExit2Stderr("broken.ts: No such file or directory (os error 2)"),
      { kind: "recoverable", hasPermissionDenied: false, hasNotFound: true },
    );
    assert.deepEqual(
      classifyRgExit2Stderr("vanished.ts: ENOENT"),
      { kind: "recoverable", hasPermissionDenied: false, hasNotFound: true },
    );

    // Linux permission errors (EACCES / EPERM / os error 13 / os error 1)
    assert.deepEqual(
      classifyRgExit2Stderr("secret.ts: Permission denied (os error 13)"),
      { kind: "recoverable", hasPermissionDenied: true, hasNotFound: false },
    );
    assert.deepEqual(
      classifyRgExit2Stderr("locked.ts: Operation not permitted (os error 1)"),
      { kind: "recoverable", hasPermissionDenied: true, hasNotFound: false },
    );
    assert.deepEqual(
      classifyRgExit2Stderr("dir/: EACCES\nother/: EPERM"),
      { kind: "recoverable", hasPermissionDenied: true, hasNotFound: false },
    );

    // Windows permission errors (ERROR_ACCESS_DENIED / os error 5)
    assert.deepEqual(
      classifyRgExit2Stderr("secret.ts: Access is denied. (os error 5)"),
      { kind: "recoverable", hasPermissionDenied: true, hasNotFound: false },
    );
    assert.deepEqual(
      classifyRgExit2Stderr("secret.ts: ERROR_ACCESS_DENIED"),
      { kind: "recoverable", hasPermissionDenied: true, hasNotFound: false },
    );

    // Localized OS error messages (Chinese, German)
    assert.deepEqual(
      classifyRgExit2Stderr("secret.ts: 拒绝访问。 (os error 5)"),
      { kind: "recoverable", hasPermissionDenied: true, hasNotFound: false },
    );
    assert.deepEqual(
      classifyRgExit2Stderr("missing.ts: 系统找不到指定的文件。 (os error 2)"),
      { kind: "recoverable", hasPermissionDenied: false, hasNotFound: true },
    );
    assert.deepEqual(
      classifyRgExit2Stderr("secret.ts: Keine Berechtigung (os error 13)"),
      { kind: "recoverable", hasPermissionDenied: true, hasNotFound: false },
    );

    // Mixed recoverable ENOENT + EACCES
    assert.deepEqual(
      classifyRgExit2Stderr(
        "missing.ts: 系统找不到指定的文件。 (os error 2)\nsecret.ts: 拒绝访问。 (os error 5)",
      ),
      { kind: "recoverable", hasPermissionDenied: true, hasNotFound: true },
    );

    // Paths containing "invalid" or "unrecognized" must not misclassify recoverable OS errors as fatal
    assert.deepEqual(
      classifyRgExit2Stderr("src/invalid/secret.ts: Permission denied (os error 13)"),
      { kind: "recoverable", hasPermissionDenied: true, hasNotFound: false },
    );
    assert.deepEqual(
      classifyRgExit2Stderr("test/unrecognized/broken.ts: No such file or directory (os error 2)"),
      { kind: "recoverable", hasPermissionDenied: false, hasNotFound: true },
    );
    assert.deepEqual(
      classifyRgExit2Stderr("missing-dir\\file.ts: The system cannot find the path specified. (os error 3)"),
      { kind: "recoverable", hasPermissionDenied: false, hasNotFound: true },
    );

    // Fatal errors (and mixed recoverable + fatal) must not be swallowed
    assert.deepEqual(
      classifyRgExit2Stderr("rg: invalid value 'ENOENT' for '--type'"),
      { kind: "fatal" },
    );
    assert.deepEqual(
      classifyRgExit2Stderr("regex parse error:\n    (\n    ^"),
      { kind: "fatal" },
    );
    assert.deepEqual(
      classifyRgExit2Stderr("error parsing glob '[abc': unclosed character class"),
      { kind: "fatal" },
    );
    assert.deepEqual(
      classifyRgExit2Stderr("unexpected rg failure without os error code"),
      { kind: "fatal" },
    );
    assert.deepEqual(
      classifyRgExit2Stderr(
        "secret.ts: Permission denied (os error 13)\nregex parse error: unclosed group",
      ),
      { kind: "fatal" },
    );
  });

  for (const forceNodeFallback of [false, true]) {
    it(`preserves partial results on broken symlinks and unreadable files (forceNodeFallback=${forceNodeFallback})`, async () => {
      const scanDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-partial-scan-"));
      try {
        await fs.writeFile(path.join(scanDir, "ok.ts"), 'export const ok = "PARTIAL_SCAN_TOK";\n', "utf8");
        try {
          await fs.symlink(path.join(scanDir, "does-not-exist.ts"), path.join(scanDir, "broken.ts"));
        } catch {
          // Windows without Developer Mode may disallow symlinks; continue with remaining checks.
        }

        const symlinkRes = await runBatchSearch(
          {
            cwd: scanDir,
            queries: [
              { type: "text", pattern: "PARTIAL_SCAN_TOK", outputMode: "files_with_matches" },
              { type: "text", pattern: "PARTIAL_SCAN_TOK", outputMode: "count" },
              { type: "text", pattern: "PARTIAL_SCAN_TOK" },
            ],
          },
          { forceNodeFallback },
        );
        assert.equal(symlinkRes.isError, false);
        for (const sec of symlinkRes.text.split("\n\n")) {
          assert.match(sec, /ok\.ts/);
          assert.doesNotMatch(sec, /ERROR:/);
        }

        if (process.platform !== "win32" && process.getuid?.() !== 0) {
          await fs.mkdir(path.join(scanDir, "unreadable_dir"), { recursive: true });
          await fs.writeFile(path.join(scanDir, "secret.ts"), 'export const s = "PARTIAL_SCAN_TOK";\n', "utf8");
          await fs.writeFile(path.join(scanDir, "unreadable_dir", "x.ts"), 'export const x = "PARTIAL_SCAN_TOK";\n', "utf8");
          await fs.chmod(path.join(scanDir, "secret.ts"), 0o000);
          await fs.chmod(path.join(scanDir, "unreadable_dir"), 0o000);

          const permRes = await runBatchSearch(
            {
              cwd: scanDir,
              queries: [
                { type: "text", pattern: "PARTIAL_SCAN_TOK", outputMode: "files_with_matches" },
                { type: "text", pattern: "PARTIAL_SCAN_TOK", outputMode: "count" },
                { type: "text", pattern: "PARTIAL_SCAN_TOK" },
              ],
            },
            { forceNodeFallback },
          );
          assert.equal(permRes.isError, false);
          for (const sec of permRes.text.split("\n\n")) {
            assert.match(sec, /ok\.ts/);
            assert.doesNotMatch(sec, /secret\.ts/);
            assert.doesNotMatch(sec, /ERROR:/);
            if (forceNodeFallback) {
              assert.match(sec, /\[warning: skipped unreadable file\(s\)\/dir\(s\) due to permission denied\]/);
            }
          }
        }

        // Invalid regex must still fail fast (exit code 2 is not blindly treated as success)
        const badRegex = await runBatchSearch(
          {
            cwd: scanDir,
            queries: [{ type: "regex", pattern: "[unclosed" }],
          },
          { forceNodeFallback },
        );
        assert.match(badRegex.text, /ERROR:/);
      } finally {
        await fs.chmod(path.join(scanDir, "secret.ts"), 0o644).catch(() => {});
        await fs.chmod(path.join(scanDir, "unreadable_dir"), 0o755).catch(() => {});
        await fs.rm(scanDir, { recursive: true, force: true });
      }
    });
  }

  it("supports hidden searchRoot (.github) with non-hidden user globs (*.yml) in rg and Node", async () => {
    const ghDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-gh-glob-"));
    try {
      await fs.mkdir(path.join(ghDir, ".github", "workflows"), { recursive: true });
      await fs.writeFile(
        path.join(ghDir, ".github", "workflows", "ci.yml"),
        "name: CI\nruns-on: ubuntu-latest\n",
        "utf8",
      );
      await fs.writeFile(path.join(ghDir, ".github", "CODEOWNERS"), "* @owner\n", "utf8");

      const rgRes = await runBatchSearch(
        {
          cwd: ghDir,
          queries: [
            { type: "text", pattern: "ubuntu-latest", path: ".github", glob: "*.yml", outputMode: "files_with_matches" },
            { type: "text", pattern: "ubuntu-latest", path: ".github", glob: "**/*.yml", outputMode: "files_with_matches" },
          ],
        },
        { forceNodeFallback: false },
      );
      const nodeRes = await runBatchSearch(
        {
          cwd: ghDir,
          queries: [
            { type: "text", pattern: "ubuntu-latest", path: ".github", glob: "*.yml", outputMode: "files_with_matches" },
            { type: "text", pattern: "ubuntu-latest", path: ".github", glob: "**/*.yml", outputMode: "files_with_matches" },
          ],
        },
        { forceNodeFallback: true },
      );
      assert.equal(rgRes.isError, false);
      assert.equal(rgRes.text, nodeRes.text);
      const secs = rgRes.text.split("\n\n");
      assert.match(secs[0]!, /\.github\/workflows\/ci\.yml/);
      assert.match(secs[1]!, /\.github\/workflows\/ci\.yml/);
    } finally {
      await fs.rm(ghDir, { recursive: true, force: true });
    }
  });

  it("propagates shared dirCache EACCES warnings across concurrent, symbol, enclosing, and budgeted queries", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) {
      return;
    }
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-shared-eacces-"));
    try {
      const repeated = Array.from({ length: 40 }, (_, i) => `  const item_${i} = "SHARED_EACCES_TOK_${i}";`).join("\n");
      await fs.writeFile(
        path.join(dir, "sample.ts"),
        `export function sharedEaccesFn() {\n${repeated}\n  return "SHARED_EACCES_TOK_END";\n}\n`,
        "utf8",
      );
      await fs.mkdir(path.join(dir, "blocked_only_dir"), { recursive: true });
      await fs.writeFile(path.join(dir, "blocked_only_dir", "hidden.ts"), "SHARED_EACCES_TOK_HIDDEN\n", "utf8");
      await fs.chmod(path.join(dir, "blocked_only_dir"), 0o000);

      // 1. Directory-only EACCES (no unreadable file) across concurrent queries sharing dirCache,
      // including symbol and enclosing modes
      const res = await runBatchSearch(
        {
          cwd: dir,
          queries: [
            { type: "text", pattern: "SHARED_EACCES_TOK_END", outputMode: "files_with_matches" },
            { type: "text", pattern: "SHARED_EACCES_TOK_END", outputMode: "count" },
            { type: "symbol", pattern: "sharedEaccesFn" },
            { type: "text", pattern: "SHARED_EACCES_TOK_END", enclosing: true },
          ],
        },
        { forceNodeFallback: true },
      );
      assert.equal(res.isError, false);
      const sections = res.text.split("\n\n");
      assert.equal(sections.length, 4);
      for (const sec of sections) {
        assert.match(sec, /sample\.ts/);
        assert.match(sec, /\[warning: skipped unreadable file\(s\)\/dir\(s\) due to permission denied\]/);
      }

      // 2. Budgeted content truncation still retains permission-denied warning
      const budgetedRes = await runBatchSearch(
        {
          cwd: dir,
          maxChars: 600,
          queries: [{ type: "text", pattern: "SHARED_EACCES_TOK_" }],
        },
        { forceNodeFallback: true },
      );
      assert.equal(budgetedRes.isError, false);
      assert.match(budgetedRes.text, /sample\.ts/);
      assert.match(budgetedRes.text, /\[warning: skipped unreadable file\(s\)\/dir\(s\) due to permission denied\]/);
    } finally {
      await fs.chmod(path.join(dir, "blocked_only_dir"), 0o755).catch(() => {});
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("supports queries[].cwd as path alias and clamps contextLines above 20 cleanly (#184)", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-bs-ergo-"));
    try {
      await fs.mkdir(path.join(dir, "sub-a"), { recursive: true });
      await fs.mkdir(path.join(dir, "sub-b"), { recursive: true });
      await fs.writeFile(path.join(dir, "sub-a", "a.ts"), "export const ALPHA_KEY = 1;\n", "utf8");
      await fs.writeFile(path.join(dir, "sub-b", "leak.ts"), "export const ALPHA_KEY = 999;\n", "utf8");
      const lines = Array.from({ length: 55 }, (_, idx) => `const row_${idx + 1} = ${idx + 1};`);
      lines[27] = "export const BETA_KEY = 2;";
      await fs.writeFile(path.join(dir, "sub-b", "b.ts"), `${lines.join("\n")}\n`, "utf8");

      // 1. queries[].cwd works relative and absolute, path takes precedence over cwd,
      //    and contextLines > MAX_CONTEXT_LINES (20) soft-clamps to 20
      const aliasRes = await runBatchSearch({
        cwd: dir,
        queries: [
          { type: "text", pattern: "ALPHA_KEY", cwd: "sub-a" } as never,
          { type: "text", pattern: "BETA_KEY", path: "sub-b", cwd: "sub-a" } as never,
          { type: "text", pattern: "BETA_KEY", cwd: path.join(dir, "sub-b"), contextLines: 50 } as never,
        ],
      });
      assert.equal(aliasRes.isError, false);
      const sections = aliasRes.text.split("\n\n");
      assert.equal(sections.length, 3);
      assert.match(sections[0]!, /in sub-a\).*a\.ts/s);
      assert.doesNotMatch(sections[0]!, /leak\.ts/);
      assert.match(sections[1]!, /in sub-b\).*b\.ts/s);
      assert.match(sections[2]!, /row_8\b/);
      assert.doesNotMatch(sections[2]!, /\brow_1\b/);
      assert.doesNotMatch(sections[2]!, /\brow_55\b/);

      // 2. Non-string path / cwd fails cleanly with isError: true when every query is schema-invalid
      const badTypeRes = await runBatchSearch({
        cwd: dir,
        queries: [
          { type: "text", pattern: "ALPHA_KEY", cwd: 123 } as never,
          { type: "text", pattern: "BETA_KEY", path: { dir: "sub-b" } } as never,
        ],
      });
      assert.equal(badTypeRes.isError, true);
      assert.match(badTypeRes.text, /ERROR:.*Query 'cwd' must be a string path/);
      assert.match(badTypeRes.text, /ERROR:.*Query 'path' must be a string path/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects all-schema-invalid queries with isError=true (#206) and accepts OpenAI strict-schema null optionals (#237)", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-strict-schema-"));
    try {
      await fs.writeFile(path.join(dir, "sample.ts"), "export const STRICT_ALPHA = 1;\n", "utf8");

      // #206 Sealmark robust-input probe: array item missing required 'type' must return isError: true
      const missingType = await runBatchSearch({
        cwd: dir,
        queries: [{ pattern: "x" } as never],
      });
      assert.equal(missingType.isError, true);
      assert.match(missingType.text, /Unsupported query type: undefined/);

      // Mixed batch (1 schema-invalid + 1 valid) still returns valid results without failing the batch
      const mixed = await runBatchSearch({
        cwd: dir,
        queries: [
          { pattern: "x" } as never,
          { type: "text", pattern: "STRICT_ALPHA" },
        ],
      });
      assert.equal(mixed.isError, false);
      assert.match(mixed.text, /STRICT_ALPHA/);

      // #237 OpenAI strict-schema hosts (Codex / Pi) fill omitted optionals with null
      const strictNulls = await runBatchSearch({
        cwd: dir,
        maxChars: null as unknown as number,
        queries: [
          {
            type: "text",
            pattern: "STRICT_ALPHA",
            path: null,
            cwd: null,
            glob: null,
            fileType: null,
            multiline: null,
            enclosing: null,
            caseSensitive: null,
            outputMode: null,
            sortBy: null,
            contextLines: null,
            maxResults: null,
          } as never,
        ],
      });
      assert.equal(strictNulls.isError, false, strictNulls.text);
      assert.match(strictNulls.text, /sample\.ts/);
      assert.match(strictNulls.text, /STRICT_ALPHA/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("createSymbolClassifier C preprocessor lines", () => {
  it("buckets #define / #ifdef lines as symbol hits instead of comments", () => {
    const classify = createSymbolClassifier("MAX_SIZE");
    assert.equal(classify("src/buf.c", "#define MAX_SIZE 1024"), "definitions");
    assert.equal(classify("include/buf.hpp", "#  define MAX_SIZE(x) ((x) * 2)"), "definitions");
    assert.equal(classify("src/buf.c", "#ifdef MAX_SIZE"), "usages");
    assert.equal(classify("src/buf.c", "#if MAX_SIZE > 8"), "usages");
    assert.equal(
      classify("scripts/build.sh", "# MAX_SIZE must stay a power of two"),
      "tests/comments",
    );
    // Hash-comment languages (Python, Shell, YAML) must still treat `# if ...` / `# define ...` / `# error ...` as comments
    assert.equal(classify("scripts/build.sh", "# define MAX_SIZE before calling"), "tests/comments");
    assert.equal(classify("src/app.py", "# if MAX_SIZE > 8, shrink buffer"), "tests/comments");
    assert.equal(classify("config.yml", "# warning: MAX_SIZE is deprecated"), "tests/comments");
  });
});
