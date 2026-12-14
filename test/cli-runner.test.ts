import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { runAgyFastCli, shouldCliExitNonZero } from "../src/cli-runner.js";

const MCP_SERVER_SCRIPT = path.resolve(process.cwd(), "dist", "mcp-server.mjs");

function runCliSubprocess(
  args: string[],
  options: { cwd: string; stdin?: string; closeStdin?: boolean; env?: NodeJS.ProcessEnv },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MCP_SERVER_SCRIPT, "--cli", ...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin);
    }
    if (options.closeStdin !== false) {
      child.stdin.end();
    }
  });
}

describe("agy-fast --cli direct runner", () => {
  let tmpDir: string;

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-cli-test-"));
    await fs.mkdir(path.join(tmpDir, "src"), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, "src", "math.ts"),
      [
        "export function add(a: number, b: number): number {",
        "  return a + b;",
        "}",
        "",
        "export function multiply(a: number, b: number): number {",
        "  return a * b;",
        "}",
      ].join("\n") + "\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(tmpDir, "src", "greet.ts"),
      [
        "export function greet(name: string): string {",
        "  return `hello ${name}`;",
        "}",
      ].join("\n") + "\n",
      "utf8",
    );
  });

  after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("supports outline, slice, search, check, and edit via built dist/mcp-server.mjs --cli", async () => {
    // 1. Help
    const helpRes = await runCliSubprocess(["--help"], { cwd: tmpDir });
    assert.equal(helpRes.code, 0);
    assert.match(helpRes.stdout, /agy-fast direct CLI mode/);

    // 2. Positional outline (even when stdin is left open, must NOT hang!)
    const outlineRes = await runCliSubprocess(["outline", "src/math.ts", "src/greet.ts"], {
      cwd: tmpDir,
      closeStdin: false,
    });
    assert.equal(outlineRes.code, 0, outlineRes.stderr);
    assert.match(outlineRes.stdout, /\[function\] add/);
    assert.match(outlineRes.stdout, /\[function\] multiply/);
    assert.match(outlineRes.stdout, /\[function\] greet/);
    assert.ok(Buffer.byteLength(outlineRes.stdout, "utf8") <= 8800);

    // 3. Slice with positional lineRanges + --outline
    const sliceRes = await runCliSubprocess(
      ["slice", "src/math.ts:1-3", "--outline", "src/greet.ts"],
      { cwd: tmpDir },
    );
    assert.equal(sliceRes.code, 0, sliceRes.stderr);
    assert.match(sliceRes.stdout, /return a \+ b/);
    assert.match(sliceRes.stdout, /\[function\] greet/);

    // 3b. Slice with symbol positional (`path::sym1,sym2`) and `--symbol path#sym`
    const symCliRes = await runCliSubprocess(
      ["slice", "src/math.ts::add,multiply", "--symbol", "src/greet.ts#greet"],
      { cwd: tmpDir },
    );
    assert.equal(symCliRes.code, 0, symCliRes.stderr);
    assert.match(symCliRes.stdout, /--- \[function\] add L1-L3/);
    assert.match(symCliRes.stdout, /--- \[function\] multiply L5-L7/);
    assert.match(symCliRes.stdout, /--- \[function\] greet L1-L3/);

    // 3c. Slice with `#`-containing directory + spaced multi-range `lineRanges` and `::` symbol
    await fs.mkdir(path.join(tmpDir, "src", "c#"), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, "src", "c#", "app.ts"),
      ["export function ping() {", "  return 1;", "}", "// tail"].join("\n") + "\n",
      "utf8",
    );
    const hashLineRangeRes = await runCliSubprocess(
      ["slice", "src/c#/app.ts:1-1, 4-4", "src/c#/app.ts::ping"],
      { cwd: tmpDir },
    );
    assert.equal(hashLineRangeRes.code, 0, hashLineRangeRes.stderr);
    assert.match(hashLineRangeRes.stdout, /## Slice: src\/c#\/app\.ts/);
    assert.match(hashLineRangeRes.stdout, /\/\/ tail/);
    assert.match(hashLineRangeRes.stdout, /--- \[function\] ping L1-L3/);

    // 4. Search via shorthand flags (multiple queries in one call)
    const searchFlagsRes = await runCliSubprocess(
      ["search", "--text", "multiply", "--glob", "src/*.ts"],
      { cwd: tmpDir },
    );
    assert.equal(searchFlagsRes.code, 0, searchFlagsRes.stderr);
    assert.match(searchFlagsRes.stdout, /Query 1 \[text\] multiply/);
    assert.match(searchFlagsRes.stdout, /Query 2 \[glob\] src\/\*\.ts/);
    assert.match(searchFlagsRes.stdout, /src\/greet\.ts/);

    // 5. Search via piped JSON shorthand array
    const searchPipeRes = await runCliSubprocess(["search"], {
      cwd: tmpDir,
      stdin: JSON.stringify([{ type: "text", pattern: "hello", path: "src" }]),
    });
    assert.equal(searchPipeRes.code, 0, searchPipeRes.stderr);
    assert.match(searchPipeRes.stdout, /src\/greet\.ts/);

    // 6. Check concurrent commands in compact & full modes
    const checkRes = await runCliSubprocess(
      ["check", "--full", "node -e \"console.log('ALPHA_OK')\"", "node -e \"console.log('BETA_OK')\""],
      { cwd: tmpDir },
    );
    assert.equal(checkRes.code, 0, checkRes.stderr);
    assert.match(checkRes.stdout, /Checks: 2\/2 passed/);
    assert.match(checkRes.stdout, /ALPHA_OK/);
    assert.match(checkRes.stdout, /BETA_OK/);

    // 7. Edit via piped stdin JSON + --verify override
    const editPayload = JSON.stringify({
      edits: [
        {
          path: "src/greet.ts",
          hunks: [{ target: "hello ${name}", replacement: "hi ${name}" }],
        },
      ],
    });
    const editRes = await runCliSubprocess(
      ["edit", "--verify", "node -e \"console.log('VERIFIED')\""],
      { cwd: tmpDir, stdin: editPayload },
    );
    assert.equal(editRes.code, 0, editRes.stderr);
    assert.match(editRes.stdout, /Applied edits to 1 file/);
    assert.match(editRes.stdout, /Verify \[PASS/);
    const updated = await fs.readFile(path.join(tmpDir, "src", "greet.ts"), "utf8");
    assert.match(updated, /hi \$\{name\}/);
  });

  it("handles errors cleanly and never hangs on open empty stdin", async () => {
    const unknownRes = await runCliSubprocess(["bogus"], { cwd: tmpDir });
    assert.equal(unknownRes.code, 1);
    assert.match(unknownRes.stderr, /unknown --cli command/);

    const badJsonRes = await runCliSubprocess(["edit", "--json", "{bad"], { cwd: tmpDir });
    assert.equal(badJsonRes.code, 1);
    assert.match(badJsonRes.stderr, /Invalid JSON input/);

    // Simulate non-TTY open pipe with no bytes sent and no positional args
    const openStdin = new PassThrough() as PassThrough & { isTTY?: boolean };
    openStdin.isTTY = false;
    const stdoutBuf: string[] = [];
    const stderrBuf: string[] = [];
    const out = new PassThrough();
    const err = new PassThrough();
    out.on("data", (d) => stdoutBuf.push(d.toString("utf8")));
    err.on("data", (d) => stderrBuf.push(d.toString("utf8")));

    const startedAt = Date.now();
    const code = await runAgyFastCli(["search"], {
      stdin: openStdin,
      stdout: out,
      stderr: err,
      cwd: tmpDir,
    });
    const elapsed = Date.now() - startedAt;
    assert.equal(code, 1);
    assert.match(stderrBuf.join(""), /requires at least one query/);
    assert.ok(elapsed < 2000, `Expected non-hanging open stdin guard, took ${elapsed}ms`);

    // Failed edit returns exit code 1 with diagnostic text on stdout
    const failEdit = await runCliSubprocess(
      [
        "edit",
        "--json",
        JSON.stringify({
          edits: [{ path: "src/math.ts", hunks: [{ target: "DOES_NOT_EXIST", replacement: "x" }] }],
        }),
      ],
      { cwd: tmpDir },
    );
    assert.equal(failEdit.code, 1);
    assert.match(failEdit.stdout, /target text not found/);
  });

  it("exits non-zero on failed checks or verify, scopes per-query --path, and searches literal --help/-h", async () => {
    const subA = path.join(tmpDir, "pkg-a");
    const subB = path.join(tmpDir, "pkg-b");
    await fs.mkdir(subA, { recursive: true });
    await fs.mkdir(subB, { recursive: true });
    await fs.writeFile(path.join(subA, "cli.ts"), "export const flag = '--help';\nexport const tokenA = 'ONLY_IN_A';\n", "utf8");
    await fs.writeFile(path.join(subB, "cli.ts"), "export const tokenB = 'ONLY_IN_B';\n", "utf8");

    // 1. Literal --help / -h after --text or -- must search, NOT print CLI usage
    const literalHelp = await runCliSubprocess(
      ["search", "--path=pkg-a", "--text", "--help"],
      { cwd: tmpDir },
    );
    assert.equal(literalHelp.code, 0, literalHelp.stderr);
    assert.doesNotMatch(literalHelp.stdout, /agy-fast direct CLI mode/);
    assert.match(literalHelp.stdout, /flag = '--help'/);

    const dashDashHelp = await runCliSubprocess(
      ["search", "--path", "pkg-a", "--", "--help"],
      { cwd: tmpDir },
    );
    assert.equal(dashDashHelp.code, 0, dashDashHelp.stderr);
    assert.match(dashDashHelp.stdout, /flag = '--help'/);

    // Subcommand --help (not consumed by a value flag) still shows usage and exits 0
    const subHelp = await runCliSubprocess(["search", "--help"], { cwd: tmpDir });
    assert.equal(subHelp.code, 0);
    assert.match(subHelp.stdout, /agy-fast direct CLI mode/);

    // 2. Per-query --path scoping must not overwrite earlier queries
    const multiScoped = await runCliSubprocess(
      ["search", "--path", "pkg-a", "--text", "ONLY_IN_A", "--path", "pkg-b", "--text", "ONLY_IN_B"],
      { cwd: tmpDir },
    );
    assert.equal(multiScoped.code, 0, multiScoped.stderr);
    assert.match(multiScoped.stdout, /Query 1 \[text\] ONLY_IN_A \(in pkg-a\)/);
    assert.match(multiScoped.stdout, /pkg-a\/cli\.ts/);
    assert.match(multiScoped.stdout, /Query 2 \[text\] ONLY_IN_B \(in pkg-b\)/);
    assert.match(multiScoped.stdout, /pkg-b\/cli\.ts/);

    // 3. --cli check MUST return exit code 1 when any command fails
    const failedCheck = await runCliSubprocess(
      ["check", 'node -e "process.exit(0)"', 'node -e "console.error(\'BOOM\'); process.exit(2)"'],
      { cwd: tmpDir },
    );
    assert.equal(failedCheck.code, 1);
    assert.match(failedCheck.stdout, /Checks: 1\/2 passed, 1 failed/);
    assert.match(failedCheck.stdout, /BOOM/);

    // 4. --cli edit --verify MUST return exit code 1 when edits succeed but verify fails
    const failedVerifyEdit = await runCliSubprocess(
      ["edit", "--verify=node -e \"console.error('TYPE_ERR'); process.exit(1)\""],
      {
        cwd: tmpDir,
        stdin: JSON.stringify({
          edits: [{ path: "pkg-b/cli.ts", hunks: [{ target: "ONLY_IN_B", replacement: "ONLY_IN_B_V2" }] }],
        }),
      },
    );
    assert.equal(failedVerifyEdit.code, 1);
    assert.match(failedVerifyEdit.stdout, /Verify \[FAIL/);
    assert.match(failedVerifyEdit.stdout, /TYPE_ERR/);

    // 5. shouldCliExitNonZero must flag `not run` even when failedCount === 0 (no "0 failed," segment)
    assert.equal(
      shouldCliExitNonZero("run_checks", {
        text: "Checks: 1/2 passed, 1 not run (call time budget of 170s used up) (wall: 170000ms)",
        isError: false,
      }),
      true,
    );
    assert.equal(
      shouldCliExitNonZero("run_checks", {
        text: "Checks: 1/2 passed, 1 failed (wall: 50ms)",
        isError: false,
      }),
      true,
    );
    assert.equal(
      shouldCliExitNonZero("run_checks", {
        text: "Checks: 2/2 passed (wall: 50ms)",
        isError: false,
      }),
      false,
    );
    assert.equal(
      shouldCliExitNonZero("apply_edits", {
        text: "Applied edits to 1 file(s):\n- a.ts\n\nVerify [PASS in 10ms] `npm test`:\nOK",
        isError: false,
      }),
      false,
    );
  });

  it("preserves option values matching --flag=val or '--' and scopes modifiers for positional search queries", async () => {
    const scopeA = path.join(tmpDir, "scope-a");
    const scopeB = path.join(tmpDir, "scope-b");
    await fs.mkdir(scopeA, { recursive: true });
    await fs.mkdir(scopeB, { recursive: true });
    await fs.writeFile(
      path.join(scopeA, "flags.ts"),
      "export const cliSample = '--max-chars=100';\nexport const sep = '--';\nexport const alpha = 'SCOPE_A_ONLY';\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(scopeB, "flags.ts"),
      "export const beta = 'SCOPE_B_ONLY';\n",
      "utf8",
    );

    // 1. Value matching --<known-flag>=val after --text must NOT be split into extra queries
    const flagValRes = await runCliSubprocess(
      ["search", "--path=scope-a", "--text", "--max-chars=100"],
      { cwd: tmpDir },
    );
    assert.equal(flagValRes.code, 0, flagValRes.stderr);
    assert.match(flagValRes.stdout, /Query 1 \[text\] --max-chars=100 \(in scope-a\)/);
    assert.doesNotMatch(flagValRes.stdout, /Query 2/);
    assert.match(flagValRes.stdout, /cliSample = '--max-chars=100'/);

    // 2. Value '--' after --text must NOT disable --flag=val parsing for subsequent options
    const dashValRes = await runCliSubprocess(
      ["search", "--text", "--", "--path=scope-a"],
      { cwd: tmpDir },
    );
    assert.equal(dashValRes.code, 0, dashValRes.stderr);
    assert.match(dashValRes.stdout, /Query 1 \[text\] -- \(in scope-a\)/);
    assert.match(dashValRes.stdout, /sep = '--'/);

    // 3. Positional search queries consume preceding modifiers and inherit trailing modifiers
    const posScopedRes = await runCliSubprocess(
      ["search", "--path", "scope-a", "scope_a_only", "--path", "scope-b", "scope_b_only", "--ignore-case"],
      { cwd: tmpDir },
    );
    assert.equal(posScopedRes.code, 0, posScopedRes.stderr);
    assert.match(posScopedRes.stdout, /Query 1 \[text\] scope_a_only \(in scope-a\)/);
    assert.match(posScopedRes.stdout, /SCOPE_A_ONLY/);
    assert.match(posScopedRes.stdout, /Query 2 \[text\] scope_b_only \(in scope-b\)/);
    assert.match(posScopedRes.stdout, /SCOPE_B_ONLY/);

    // 4. Unknown long flag with '=val' for another tool reports the full unknown option cleanly
    const badFlagRes = await runCliSubprocess(["outline", "--text=foo"], { cwd: tmpDir });
    assert.equal(badFlagRes.code, 1);
    assert.match(badFlagRes.stderr, /Unknown option '--text=foo' for 'quick_outline'/);
  });

  it("supports --pattern and --type (preceding, trailing, and inline) for --cli search", async () => {
    // 1. --pattern defaults to text search and inherits trailing modifiers
    const defaultPat = await runCliSubprocess(
      ["search", "--pattern", "multiply", "--path", "src"],
      { cwd: tmpDir },
    );
    assert.equal(defaultPat.code, 0, defaultPat.stderr);
    assert.match(defaultPat.stdout, /Query 1 \[text\] multiply \(in src\)/);
    assert.match(defaultPat.stdout, /src\/math\.ts/);

    // 2. Preceding --type scopes only to the next --pattern; subsequent --pattern defaults to text
    const preTyped = await runCliSubprocess(
      ["search", "--type", "regex", "--pattern", "add|multiply", "--pattern=greet", "--path=src"],
      { cwd: tmpDir },
    );
    assert.equal(preTyped.code, 0, preTyped.stderr);
    assert.match(preTyped.stdout, /Query 1 \[regex\] add\|multiply \(in src\)/);
    assert.match(preTyped.stdout, /Query 2 \[text\] greet \(in src\)/);
    assert.match(preTyped.stdout, /src\/greet\.ts/);

    // 3. Trailing --type applies to implicit --pattern queries without overwriting explicit --glob
    const trailTyped = await runCliSubprocess(
      ["search", "--pattern=add|multiply", "--glob", "src/*.ts", "--type=regex"],
      { cwd: tmpDir },
    );
    assert.equal(trailTyped.code, 0, trailTyped.stderr);
    assert.match(trailTyped.stdout, /Query 1 \[regex\] add\|multiply/);
    assert.match(trailTyped.stdout, /Query 2 \[glob\] src\/\*\.ts/);

    // 4. Literal --help value after --pattern must search, NOT print usage
    const litHelpPat = await runCliSubprocess(
      ["search", "--pattern", "--help", "--path", "pkg-a"],
      { cwd: tmpDir },
    );
    assert.equal(litHelpPat.code, 0, litHelpPat.stderr);
    assert.doesNotMatch(litHelpPat.stdout, /agy-fast direct CLI mode/);
    assert.match(litHelpPat.stdout, /flag = '--help'/);

    // 5. '--type' before '--' scopes only to the post-'--' query without retroactively retyping earlier '--pattern' queries
    const dashDashTyped = await runCliSubprocess(
      ["search", "--path=src", "--pattern", "add", "--path=pkg-a", "--type", "regex", "--", "--help|ONLY_IN_A"],
      { cwd: tmpDir },
    );
    assert.equal(dashDashTyped.code, 0, dashDashTyped.stderr);
    assert.match(dashDashTyped.stdout, /Query 1 \[text\] add \(in src\)/);
    assert.match(dashDashTyped.stdout, /Query 2 \[regex\] --help\|ONLY_IN_A \(in pkg-a\)/);
    assert.match(dashDashTyped.stdout, /flag = '--help'/);

    // 6. Invalid --type and --pattern on non-search subcommand fail cleanly
    const badType = await runCliSubprocess(
      ["search", "--type", "bogus", "--pattern", "add"],
      { cwd: tmpDir },
    );
    assert.equal(badType.code, 1);
    assert.match(badType.stderr, /Invalid --type: bogus/);

    const badOutlineFlag = await runCliSubprocess(["outline", "--pattern=foo"], { cwd: tmpDir });
    assert.equal(badOutlineFlag.code, 1);
    assert.match(badOutlineFlag.stderr, /Unknown option '--pattern=foo' for 'quick_outline'/);
    assert.match(badOutlineFlag.stderr, /Valid flags:/);
  });

  it("supports --query/-q and --paths aliases on --cli search, --file JSON input, and actionable Valid flags hints", async () => {
    // 1. --query, -q, and --paths work cleanly on search
    const aliasRes = await runCliSubprocess(
      ["search", "--paths=pkg-a", "--query=ONLY_IN_A", "--paths", "src", "-q", "multiply"],
      { cwd: tmpDir },
    );
    assert.equal(aliasRes.code, 0, aliasRes.stderr);
    assert.match(aliasRes.stdout, /Query 1 \[text\] ONLY_IN_A \(in pkg-a\)/);
    assert.match(aliasRes.stdout, /Query 2 \[text\] multiply \(in src\)/);

    // 2. --file / --from-file reads JSON payload (including UTF-8 BOM + relative --cwd) and rejects directories / conflicting input flags
    const editPayloadPath = path.join(tmpDir, "edit-payload.json");
    const targetFile = path.join(tmpDir, "cli-file-edit.ts");
    await fs.writeFile(targetFile, "export const v = 1;\n", "utf8");
    await fs.writeFile(
      editPayloadPath,
      `\uFEFF${JSON.stringify({
        edits: [{ path: "cli-file-edit.ts", hunks: [{ target: "v = 1", replacement: "v = 2" }] }],
      })}`,
      "utf8",
    );
    const fileEditRes = await runCliSubprocess(
      ["edit", "--best-effort", "--file", editPayloadPath],
      { cwd: tmpDir },
    );
    assert.equal(fileEditRes.code, 0, fileEditRes.stderr);
    assert.equal(await fs.readFile(targetFile, "utf8"), "export const v = 2;\n");

    const fromFileSub = path.join(tmpDir, "from-file-sub");
    await fs.mkdir(fromFileSub, { recursive: true });
    await fs.writeFile(path.join(fromFileSub, "sub.ts"), "export const s = 1;\n", "utf8");
    await fs.writeFile(
      path.join(fromFileSub, "sub-edit.json"),
      JSON.stringify({
        edits: [{ path: "sub.ts", hunks: [{ target: "s = 1", replacement: "s = 2" }] }],
      }),
      "utf8",
    );
    const fromFileRes = await runCliSubprocess(
      ["edit", "--cwd", "from-file-sub", "--from-file=sub-edit.json"],
      { cwd: tmpDir },
    );
    assert.equal(fromFileRes.code, 0, fromFileRes.stderr);
    assert.equal(await fs.readFile(path.join(fromFileSub, "sub.ts"), "utf8"), "export const s = 2;\n");

    const dirFileRes = await runCliSubprocess(["edit", "--file", fromFileSub], { cwd: tmpDir });
    assert.equal(dirFileRes.code, 1);
    assert.match(dirFileRes.stderr, /not a regular file/);
    if (process.platform !== "win32") {
      const devNullRes = await runCliSubprocess(["edit", "--file", "/dev/null"], { cwd: tmpDir });
      assert.equal(devNullRes.code, 1);
      assert.match(devNullRes.stderr, /not a regular file/);
    }

    const conflictRes = await runCliSubprocess(
      ["edit", "--json", '{"edits":[]}', "--file", editPayloadPath],
      { cwd: tmpDir },
    );
    assert.equal(conflictRes.code, 1);
    assert.match(conflictRes.stderr, /Cannot combine '--json', '--file'\/'--from-file', and '--stdin'/);

    const conflictStdinRes = await runCliSubprocess(
      ["edit", "--stdin", "--from-file", editPayloadPath],
      { cwd: tmpDir, stdin: '{"edits":[]}' },
    );
    assert.equal(conflictStdinRes.code, 1);
    assert.match(conflictStdinRes.stderr, /Cannot combine '--json', '--file'\/'--from-file', and '--stdin'/);

    // 3. Unknown search flag surfaces valid search flags in 1-line hint
    const badSearchFlag = await runCliSubprocess(
      ["search", "--bogus-flag", "add"],
      { cwd: tmpDir },
    );
    assert.equal(badSearchFlag.code, 1);
    assert.match(badSearchFlag.stderr, /Unknown option '--bogus-flag' for 'batch_search'/);
    assert.match(
      badSearchFlag.stderr,
      /Valid flags:.*--text.*--symbol.*--related.*--query.*--path.*--paths.*--ignore-case.*--enclosing/,
    );

    // 4. Duplicate --file / --from-file and JSON + shorthand/positional mixing fail fast
    const dupFileRes = await runCliSubprocess(
      ["edit", "--file", editPayloadPath, "--from-file", editPayloadPath],
      { cwd: tmpDir },
    );
    assert.equal(dupFileRes.code, 1);
    assert.match(dupFileRes.stderr, /Cannot pass '--file'\/'--from-file' more than once/);

    const mixedShorthandRes = await runCliSubprocess(
      ["search", "--file", editPayloadPath, "--text", "extra"],
      { cwd: tmpDir },
    );
    assert.equal(mixedShorthandRes.code, 1);
    assert.match(mixedShorthandRes.stderr, /Cannot combine JSON input/);

    // 5. UTF-16 LE BOM file returns actionable UTF-8 guidance
    const utf16Path = path.join(tmpDir, "utf16-payload.json");
    await fs.writeFile(
      utf16Path,
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('{"edits":[]}', "utf16le")]),
    );
    const utf16Res = await runCliSubprocess(["edit", "--file", utf16Path], { cwd: tmpDir });
    assert.equal(utf16Res.code, 1);
    assert.match(utf16Res.stderr, /encoded as UTF-16 LE/);

    // 6. In-process relative --cwd resolves both --from-file (including fallback to defaultCwd) and effectiveCwd consistently, and empty jsonInput.cwd does not override defaultCwd
    const inProcSub = path.join(tmpDir, "inproc-sub");
    await fs.mkdir(inProcSub, { recursive: true });
    const inProcTarget = path.join(inProcSub, "inproc.ts");
    await fs.writeFile(inProcTarget, "export const ip = 1;\n", "utf8");
    const rootRelPayload = path.join(tmpDir, "root-rel-edit.json");
    await fs.writeFile(
      rootRelPayload,
      JSON.stringify({
        cwd: "",
        edits: [{ path: "inproc.ts", hunks: [{ target: "ip = 1", replacement: "ip = 2" }] }],
      }),
      "utf8",
    );
    const outStream = new PassThrough();
    const errStream = new PassThrough();
    const stdinStream = Object.assign(new PassThrough(), { isTTY: true });
    let errText = "";
    errStream.on("data", (d) => (errText += d.toString("utf8")));
    const code = await runAgyFastCli(
      ["edit", "--cwd", "inproc-sub", "--from-file", "root-rel-edit.json"],
      { cwd: tmpDir, stdin: stdinStream, stdout: outStream, stderr: errStream },
    );
    assert.equal(code, 0, errText);
    assert.equal(await fs.readFile(inProcTarget, "utf8"), "export const ip = 2;\n");
  });

  it("reads --from-file paths with spaces and non-ASCII characters and preserves multiline edit text", async () => {
    const project = path.join(tmpDir, "工作 目录");
    const inputDir = path.join(project, "输入 文件");
    const target = path.join(project, "编辑 目标.txt");
    const payload = path.join(inputDir, "批量 编辑.json");
    const replacement = '中文第一行\n"quoted" C:\\目录';
    await fs.mkdir(inputDir, { recursive: true });
    await fs.writeFile(target, "原文\n", "utf8");
    await fs.writeFile(payload, JSON.stringify({
      edits: [{ path: "编辑 目标.txt", hunks: [{ target: "原文", replacement }] }],
    }), "utf8");

    const result = await runCliSubprocess(
      ["edit", "--cwd", "工作 目录", "--from-file", path.relative(project, payload)],
      { cwd: tmpDir },
    );
    assert.equal(result.code, 0, result.stderr);
    assert.equal(await fs.readFile(target, "utf8"), replacement + "\n");
  });

  it("accepts a 2 MiB UTF-8 payload and rejects an extra byte before editing", async () => {
    const limit = 2 * 1024 * 1024;
    const target = path.join(tmpDir, "file-limit.txt");
    const payload = path.join(tmpDir, "file-limit.json");
    const original = "原文\n";
    const body = Buffer.from(JSON.stringify({
      edits: [{ path: "file-limit.txt", hunks: [{ target: "原文", replacement: "已编辑" }] }],
    }), "utf8");
    await fs.writeFile(target, original, "utf8");
    await fs.writeFile(payload, Buffer.concat([body, Buffer.alloc(limit - body.length, 0x20)]));

    const exact = await runCliSubprocess(["edit", `--from-file=${payload}`], { cwd: tmpDir });
    assert.equal(exact.code, 0, exact.stderr);
    assert.equal(await fs.readFile(target, "utf8"), "已编辑\n");

    await fs.writeFile(target, original, "utf8");
    await fs.appendFile(payload, " ");
    const above = await runCliSubprocess(["edit", "--from-file", payload], { cwd: tmpDir });
    assert.equal(above.code, 1);
    assert.match(above.stderr, /exceeds 2097152 bytes/);
    assert.equal(await fs.readFile(target, "utf8"), original);
  });

  it("emits actionable misuse hints for MCP-vs-CLI flag mix-ups (including --flag=value)", async () => {
    const spaceCases: Array<[string[], RegExp]> = [
      [["slice", "--lineRanges", "src/math.ts:1-2"], /Pass ranges as positional args instead/],
      [["slice", "--outlines", "src/math.ts"], /Use --outline <file> \(repeatable\) instead of --outlines/],
      [["outline", "--paths", "src/math.ts"], /Pass file paths as positional args instead/],
      [["edit", "--edits", "[]"], /Pass edits via UTF-8 JSON using --from-file/],
      [["check", "--commands", "echo ok"], /Pass commands as positional args instead/],
      [["search", "--queries", "[]"], /Pass queries via --text\/--regex\/--glob\/--fuzzy\/--git flags/],
    ];
    for (const [args, pattern] of spaceCases) {
      const res = await runCliSubprocess(args, { cwd: tmpDir });
      assert.equal(res.code, 1, `expected exit 1 for ${args.join(" ")}`);
      assert.match(res.stderr, pattern);
    }

    const equalsCases: Array<[string[], RegExp]> = [
      [["slice", "--lineRanges=src/math.ts:1-2"], /Pass ranges as positional args instead/],
      [["slice", "--outlines=src/math.ts"], /Use --outline <file> \(repeatable\) instead of --outlines/],
      [["outline", "--files=src/math.ts"], /Pass file paths as positional args instead/],
      [["outline", "--PATH=src/math.ts"], /Pass file paths as positional args instead/],
      [["edit", "--edits=[]"], /Pass edits via UTF-8 JSON using --from-file/],
      [["check", "--commands=echo ok"], /Pass commands as positional args instead/],
      [["search", "--queries=[]"], /Pass queries via --text\/--regex\/--glob\/--fuzzy\/--git flags/],
    ];
    for (const [args, pattern] of equalsCases) {
      const res = await runCliSubprocess(args, { cwd: tmpDir });
      assert.equal(res.code, 1, `expected exit 1 for ${args.join(" ")}`);
      assert.match(res.stderr, pattern);
    }

    const unknownSlice = await runCliSubprocess(["slice", "--definitely-unknown"], { cwd: tmpDir });
    assert.equal(unknownSlice.code, 1);
    assert.match(unknownSlice.stderr, /Unknown option '--definitely-unknown' for 'read_slices'\. Valid flags:/);
    assert.doesNotMatch(unknownSlice.stderr, /Pass .* instead|Use --outline/);
  });

  it("hardens usage text, '--' modifiers/mixed flags, cwd/stdin validation, and all-error exit codes", async () => {
    // 1. Usage advertises complete flags including --output-mode, --verify-timeout, --max-verify-chars, --context <0..20>
    const helpRes = await runCliSubprocess(["--help"], { cwd: tmpDir });
    assert.equal(helpRes.code, 0);
    assert.match(helpRes.stdout, /--file\|--from-file <p>/);
    assert.match(helpRes.stdout, /--context <0\.\.20>/);
    assert.match(helpRes.stdout, /--output-mode compact\|full/);
    assert.match(helpRes.stdout, /--verify-timeout <sec>/);
    assert.match(helpRes.stdout, /--max-verify-chars <N>/);

    // 2. Multiple post-'--' patterns retain preceding --type and --path modifiers
    const ddDir = path.join(tmpDir, "dd-scope");
    await fs.mkdir(ddDir, { recursive: true });
    await fs.writeFile(
      path.join(ddDir, "opts.ts"),
      "export const f1 = '--first-flag';\nexport const f2 = '--second-flag';\n",
      "utf8",
    );
    const multiDashRes = await runCliSubprocess(
      ["search", "--path=dd-scope", "--type=regex", "--", "--first-fl[a]g", "--second-fl[a]g"],
      { cwd: tmpDir },
    );
    assert.equal(multiDashRes.code, 0, multiDashRes.stderr);
    assert.match(multiDashRes.stdout, /Query 1 \[regex\] --first-fl\[a\]g \(in dd-scope\)/);
    assert.match(multiDashRes.stdout, /Query 2 \[regex\] --second-fl\[a\]g \(in dd-scope\)/);
    assert.match(multiDashRes.stdout, /f1 = '--first-flag'/);
    assert.match(multiDashRes.stdout, /f2 = '--second-flag'/);

    // Trailing '--' with no post-'--' args must NOT drop preceding modifiers (rejects mixed JSON + shorthand!)
    const searchPayloadPath = path.join(tmpDir, "dash-mixed-search.json");
    await fs.writeFile(
      searchPayloadPath,
      JSON.stringify({ queries: [{ type: "text", pattern: "multiply", path: "src" }] }),
      "utf8",
    );
    const mixedPathDash = await runCliSubprocess(
      ["search", "--from-file", searchPayloadPath, "--path", "src", "--"],
      { cwd: tmpDir },
    );
    assert.equal(mixedPathDash.code, 1);
    assert.match(mixedPathDash.stderr, /Cannot combine JSON input/);

    const mixedTypeDash = await runCliSubprocess(
      ["search", "--from-file", searchPayloadPath, "--type", "regex", "--"],
      { cwd: tmpDir },
    );
    assert.equal(mixedTypeDash.code, 1);
    assert.match(mixedTypeDash.stderr, /Cannot combine JSON input/);

    // Trailing modifier before bare '--' still applies to earlier shorthand query
    const trailingModDash = await runCliSubprocess(
      ["search", "--text", "multiply", "--path", "src", "--"],
      { cwd: tmpDir },
    );
    assert.equal(trailingModDash.code, 0, trailingModDash.stderr);
    assert.match(trailingModDash.stdout, /Query 1 \[text\] multiply \(in src\)/);
    assert.match(trailingModDash.stdout, /src\/math\.ts/);

    // Case-insensitive/trimmed --output-mode and --sort-by
    const caseSearch = await runCliSubprocess(
      ["search", "--path", "src", "--output-mode", " COUNT ", "--sort-by", " MTIME ", "--text", "multiply"],
      { cwd: tmpDir },
    );
    assert.equal(caseSearch.code, 0, caseSearch.stderr);
    assert.match(caseSearch.stdout, /src\/math\.ts: 1 matching lines/);

    const caseCheck = await runCliSubprocess(
      ["check", "--output-mode", " FULL ", "node -e \"console.log('CASE_FULL_OK')\""],
      { cwd: tmpDir },
    );
    assert.equal(caseCheck.code, 0, caseCheck.stderr);
    assert.match(caseCheck.stdout, /CASE_FULL_OK/);

    // 3. Reject non-string jsonInput.cwd, blank --cwd, and empty explicit --stdin
    const badJsonCwdNum = await runCliSubprocess(
      ["edit", "--json", JSON.stringify({ cwd: 123, edits: [] })],
      { cwd: tmpDir },
    );
    assert.equal(badJsonCwdNum.code, 1);
    assert.match(badJsonCwdNum.stderr, /'cwd' in JSON input must be a string/);

    const badJsonCwdNull = await runCliSubprocess(
      ["search", "--json", JSON.stringify({ cwd: null, queries: [{ type: "text", pattern: "add" }] })],
      { cwd: tmpDir },
    );
    assert.equal(badJsonCwdNull.code, 1);
    assert.match(badJsonCwdNull.stderr, /'cwd' in JSON input must be a string/);

    const blankCwdFlag = await runCliSubprocess(
      ["search", "--cwd", "   ", "--text", "add"],
      { cwd: tmpDir },
    );
    assert.equal(blankCwdFlag.code, 1);
    assert.match(blankCwdFlag.stderr, /'--cwd' must be a non-empty directory path/);

    const emptyExplicitStdin = await runCliSubprocess(["search", "--stdin"], {
      cwd: tmpDir,
      stdin: "",
    });
    assert.equal(emptyExplicitStdin.code, 1);
    assert.match(emptyExplicitStdin.stderr, /'--stdin' was specified but stdin is empty/);

    // Open real OS stdin pipe with no args or EOF still exits cleanly after the 500ms guard
    const startedOpenPipeAt = Date.now();
    const openPipeSearch = await runCliSubprocess(["search"], {
      cwd: tmpDir,
      closeStdin: false,
    });
    assert.equal(openPipeSearch.code, 1);
    assert.match(openPipeSearch.stderr, /requires at least one query/);
    assert.ok(Date.now() - startedOpenPipeAt < 3000);

    // 4. All-error outline / slice (including existing file with all-invalid ranges) / search (including unknown query type) exit 1; partial success exits 0
    const allErrOutline = await runCliSubprocess(["outline", "no-such-file.ts"], { cwd: tmpDir });
    assert.equal(allErrOutline.code, 1);
    assert.match(allErrOutline.stdout, /## Outline: no-such-file\.ts\nERROR:/);

    const partialOutline = await runCliSubprocess(
      ["outline", "src/math.ts", "no-such-file.ts"],
      { cwd: tmpDir },
    );
    assert.equal(partialOutline.code, 0, partialOutline.stderr);
    assert.match(partialOutline.stdout, /\[function\] add/);
    assert.match(partialOutline.stdout, /ERROR:/);

    const allErrSlice = await runCliSubprocess(["slice", "no-such-file.ts:1-5"], { cwd: tmpDir });
    assert.equal(allErrSlice.code, 1);
    assert.match(allErrSlice.stdout, /## Slice: no-such-file\.ts\nERROR:/);

    const invalidRangeExistingFile = await runCliSubprocess(["slice", "src/math.ts:6-2"], {
      cwd: tmpDir,
    });
    assert.equal(invalidRangeExistingFile.code, 1);
    assert.match(invalidRangeExistingFile.stdout, /## Slice: src\/math\.ts \(\d+ lines\)\nERROR: startLine \(6\) > endLine \(2\)/);

    const allInvalidRangesJson = await runCliSubprocess(
      [
        "slice",
        "--json",
        JSON.stringify({ slices: [{ path: "src/math.ts", ranges: [[6, 2], ["bad", "x"]] }] }),
      ],
      { cwd: tmpDir },
    );
    assert.equal(allInvalidRangesJson.code, 1);
    assert.match(allInvalidRangesJson.stdout, /ERROR: startLine/);
    assert.match(allInvalidRangesJson.stdout, /ERROR: invalid range/);

    const partialRangeSlice = await runCliSubprocess(["slice", "src/math.ts:6-2,1-3"], {
      cwd: tmpDir,
    });
    assert.equal(partialRangeSlice.code, 0, partialRangeSlice.stderr);
    assert.match(partialRangeSlice.stdout, /ERROR: startLine/);
    assert.match(partialRangeSlice.stdout, /--- L1-L3 \(of \d+\) ---/);

    const partialSliceWithOutline = await runCliSubprocess(
      ["slice", "src/math.ts:6-2", "--outline", "src/greet.ts"],
      { cwd: tmpDir },
    );
    assert.equal(partialSliceWithOutline.code, 0, partialSliceWithOutline.stderr);
    assert.match(partialSliceWithOutline.stdout, /\[function\] greet/);

    const allFailedSliceAndOutline = await runCliSubprocess(
      ["slice", "src/math.ts:6-2", "--outline", "no-such-file.ts"],
      { cwd: tmpDir },
    );
    assert.equal(allFailedSliceAndOutline.code, 1);

    const oobSlice = await runCliSubprocess(["slice", "src/math.ts:99-100"], { cwd: tmpDir });
    assert.equal(oobSlice.code, 0, oobSlice.stderr);
    assert.match(oobSlice.stdout, /out of bounds/);

    const allErrSearch = await runCliSubprocess(
      ["search", "--path", "missing-dir", "--text", "alpha"],
      { cwd: tmpDir },
    );
    assert.equal(allErrSearch.code, 1);
    assert.match(allErrSearch.stdout, /## Query 1 \[text\] alpha \(in missing-dir\)\nERROR:/);

    const bogusTypeSearch = await runCliSubprocess(
      ["search", "--json", JSON.stringify({ queries: [{ type: "bogus", pattern: "foo" }] })],
      { cwd: tmpDir },
    );
    assert.equal(bogusTypeSearch.code, 1);
    assert.match(bogusTypeSearch.stdout, /## Query 1 \[bogus\] foo\nERROR: Unsupported query type: bogus/);

    const partialBogusSearch = await runCliSubprocess(
      [
        "search",
        "--json",
        JSON.stringify({
          queries: [
            { type: "bogus", pattern: "foo" },
            { type: "text", pattern: "multiply", path: "src" },
          ],
        }),
      ],
      { cwd: tmpDir },
    );
    assert.equal(partialBogusSearch.code, 0, partialBogusSearch.stderr);
    assert.match(partialBogusSearch.stdout, /src\/math\.ts/);

    const noMatchSearch = await runCliSubprocess(
      ["search", "--path", "src", "--text", "NEVER_EXISTS_XYZ_123"],
      { cwd: tmpDir },
    );
    assert.equal(noMatchSearch.code, 0, noMatchSearch.stderr);
  });

  it("exits non-zero on real [git] validation/exec errors while preserving commit-subject false-positive guard", async () => {
    const gitPushRes = await runCliSubprocess(["search", "--git", "push"], { cwd: tmpDir });
    assert.equal(gitPushRes.code, 1);
    assert.match(
      gitPushRes.stdout,
      /## Query 1 \[git\] push\nERROR: Git subcommand 'push' is not allowed/,
    );

    const gitQuoteRes = await runCliSubprocess(["search", "--git", 'log "unterminated'], {
      cwd: tmpDir,
    });
    assert.equal(gitQuoteRes.code, 1);
    assert.match(gitQuoteRes.stdout, /ERROR: Unterminated quote in git query/);

    const gitEmptyRes = await runCliSubprocess(["search", "--git", "   "], { cwd: tmpDir });
    assert.equal(gitEmptyRes.code, 1);
    assert.match(gitEmptyRes.stdout, /ERROR: Empty git query\./);

    const gitLeadFlagRes = await runCliSubprocess(["search", "--git", "-c core.pager=sh status"], {
      cwd: tmpDir,
    });
    assert.equal(gitLeadFlagRes.code, 1);
    assert.match(gitLeadFlagRes.stdout, /ERROR: Git query must start with a read-only subcommand/);

    const gitShellOpRes = await runCliSubprocess(["search", "--git", "status && diff"], {
      cwd: tmpDir,
    });
    assert.equal(gitShellOpRes.code, 1);
    assert.match(gitShellOpRes.stdout, /ERROR: Shell operator '&&' is not supported/);

    const gitBranchPosRes = await runCliSubprocess(["search", "--git", "branch new-branch"], {
      cwd: tmpDir,
    });
    assert.equal(gitBranchPosRes.code, 1);
    assert.match(gitBranchPosRes.stdout, /ERROR: Positional branch argument/);

    // Real git repository: healthy commit subject starting with "ERROR: " exits 0, real git errors exit 1
    const gitRepo = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-cli-git-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: gitRepo });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: gitRepo });
      execFileSync("git", ["config", "user.name", "Test User"], { cwd: gitRepo });
      execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: gitRepo });
      await fs.writeFile(path.join(gitRepo, "README.md"), "hello\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: gitRepo });
      execFileSync("git", ["commit", "-q", "-m", "ERROR: retry handler"], { cwd: gitRepo });

      const noisySubjectRes = await runCliSubprocess(
        ["search", "--git", "log -n 1 --format=%s"],
        { cwd: gitRepo },
      );
      assert.equal(noisySubjectRes.code, 0, noisySubjectRes.stderr);
      assert.match(noisySubjectRes.stdout, /ERROR: retry handler/);

      const blameUsageRes = await runCliSubprocess(["search", "--git", "blame"], { cwd: gitRepo });
      assert.equal(blameUsageRes.code, 1);

      const badGitFlagRes = await runCliSubprocess(
        ["search", "--git", "log --definitely-not-a-git-flag"],
        { cwd: gitRepo },
      );
      assert.equal(badGitFlagRes.code, 1);
    } finally {
      await fs.rm(gitRepo, { recursive: true, force: true });
    }

    // Comprehensive unit coverage of every [git] error prefix in batch-search.ts
    const realGitErrors = [
      "Git subcommand 'push' is not allowed in batch_search",
      "Unterminated quote in git query",
      "Empty git query. Example: 'status --short' or 'log -n 5 --oneline'",
      "Git query must start with a read-only subcommand (got '-c')",
      "Shell operator '&&' is not supported in git queries",
      "Expected commit ref after commit filter flag (got '-D')",
      "Remote target 'https://example.com/repo.git' must be a configured remote name",
      "Flag '-v' is not allowed in read-only git status query",
      "Positional branch argument 'evil' is only allowed with --list in read-only mode",
      "Positional tag arguments are only allowed with --list in read-only mode",
      "Mutating git remote subcommand 'add' is not allowed",
      "usage: git blame [<options>]",
      "Path does not exist: missing-subdir",
      "git query timed out",
      "git execution error: spawn git ENOENT",
      "git exited with code 128",
      "fatal: bad revision 'nope'",
      "error: unknown switch 'x'",
      "Query 'pattern' must be a non-empty string",
      "multiline must be a boolean",
      "Invalid outputMode",
      "Unsupported query type: bogus",
    ];
    for (const msg of realGitErrors) {
      assert.equal(
        shouldCliExitNonZero("batch_search", {
          text: `## Query 1 [git] test\nERROR: ${msg}`,
          isError: false,
        }),
        true,
        `Expected shouldCliExitNonZero=true for: ${msg}`,
      );
    }

    for (const subject of [
      "ERROR: something",
      "ERROR: retry handler",
      "ERROR: simulate noisy commit subject",
      "ERROR: invalid lowercase prefix without colon",
      "ERROR: fatal crash without colon",
    ]) {
      assert.equal(
        shouldCliExitNonZero("batch_search", {
          text: `## Query 1 [git] log -n 1 --format=%s\n${subject}`,
          isError: false,
        }),
        false,
        `Expected shouldCliExitNonZero=false for commit subject: ${subject}`,
      );
    }
  });

  it("supports --fail-fast on check subcommand (in-flight abort, queued skip, all-pass, and --fail-fast=false override)", async () => {
    const ffDir = path.join(tmpDir, "fail-fast-cli");
    await fs.mkdir(ffDir, { recursive: true });
    const nodeBin = JSON.stringify(process.execPath);

    const slowScript = path.join(ffDir, "slow.mjs");
    await fs.writeFile(
      slowScript,
      [
        'import fs from "node:fs";',
        "const [pidFile, doneFile] = process.argv.slice(2);",
        'if (pidFile) fs.writeFileSync(pidFile, String(process.pid), "utf8");',
        "setTimeout(() => {",
        '  if (doneFile) fs.writeFileSync(doneFile, "DONE", "utf8");',
        "}, 15_000);",
      ].join("\n"),
      "utf8",
    );

    const waitFailScript = path.join(ffDir, "wait-fail.mjs");
    await fs.writeFile(
      waitFailScript,
      [
        'import fs from "node:fs";',
        "const [pidFile] = process.argv.slice(2);",
        "const deadline = Date.now() + 4_000;",
        "while (pidFile && !fs.existsSync(pidFile) && Date.now() < deadline) {",
        "  await new Promise((r) => setTimeout(r, 15));",
        "}",
        'console.error("CLI_FAIL_FAST_BOOM");',
        "process.exit(2);",
      ].join("\n"),
      "utf8",
    );

    const markerScript = path.join(ffDir, "marker.mjs");
    await fs.writeFile(
      markerScript,
      [
        'import fs from "node:fs";',
        "const [markerFile] = process.argv.slice(2);",
        'if (markerFile) fs.writeFileSync(markerFile, "RAN", "utf8");',
        'console.log("CLI_MARKER_OK");',
      ].join("\n"),
      "utf8",
    );

    // 1. Concurrent --fail-fast aborts sleeping peer and exits 1 quickly
    const pidFile = path.join(ffDir, "cli-slow.pid");
    const doneFile = path.join(ffDir, "cli-slow.done");
    const t0 = Date.now();
    const failRes = await runCliSubprocess(
      [
        "check",
        "--fail-fast",
        `${nodeBin} ${JSON.stringify(waitFailScript)} ${JSON.stringify(pidFile)}`,
        `${nodeBin} ${JSON.stringify(slowScript)} ${JSON.stringify(pidFile)} ${JSON.stringify(doneFile)}`,
      ],
      { cwd: ffDir },
    );
    const elapsed = Date.now() - t0;
    assert.equal(failRes.code, 1, failRes.stderr);
    assert.ok(elapsed < 3_500, `Expected CLI --fail-fast abort <3500ms, got ${elapsed}ms`);
    assert.match(failRes.stdout, /^Checks: 0\/2 passed, 1 failed, 1 cancelled \(failFast\)/);
    assert.match(failRes.stdout, /CLI_FAIL_FAST_BOOM/);
    assert.match(failRes.stdout, /- \[CANCELLED \d+ms\] check-2 .*: cancelled \(failFast\)/);
    assert.equal(await fs.access(doneFile).then(() => true, () => false), false);

    // 2. Queued skip with --fail-fast --concurrency 1 exits 1 without spawning 2nd cmd
    const skipMarker = path.join(ffDir, "cli-skip.marker");
    const skipRes = await runCliSubprocess(
      [
        "check",
        "--fail-fast",
        "--concurrency",
        "1",
        `${nodeBin} -e "console.error('CLI_FIRST_FAIL'); process.exit(1)"`,
        `${nodeBin} ${JSON.stringify(markerScript)} ${JSON.stringify(skipMarker)}`,
      ],
      { cwd: ffDir },
    );
    assert.equal(skipRes.code, 1);
    assert.match(skipRes.stdout, /^Checks: 0\/2 passed, 1 failed, 1 skipped \(failFast\)/);
    assert.match(skipRes.stdout, /- \[SKIPPED\] check-2 .*: skipped \(failFast\)/);
    assert.equal(await fs.access(skipMarker).then(() => true, () => false), false);

    // 3. All-pass with --fail-fast exits 0
    const passMarker = path.join(ffDir, "cli-pass.marker");
    const passRes = await runCliSubprocess(
      [
        "check",
        "--fail-fast",
        `${nodeBin} ${JSON.stringify(markerScript)} ${JSON.stringify(passMarker)}`,
        `${nodeBin} -e "console.log('CLI_SECOND_OK')"`,
      ],
      { cwd: ffDir },
    );
    assert.equal(passRes.code, 0, passRes.stderr);
    assert.match(passRes.stdout, /^Checks: 2\/2 passed/);
    assert.equal(await fs.access(passMarker).then(() => true, () => false), true);

    // 4. --fail-fast=false overrides failFast: true in --json input
    const overrideMarker = path.join(ffDir, "cli-override.marker");
    const overrideRes = await runCliSubprocess(
      [
        "check",
        "--fail-fast=false",
        "--json",
        JSON.stringify({
          failFast: true,
          concurrency: 1,
          commands: [
            { name: "f1", command: `${nodeBin} -e "process.exit(1)"` },
            {
              name: "s2",
              command: `${nodeBin} ${JSON.stringify(markerScript)} ${JSON.stringify(overrideMarker)}`,
            },
          ],
        }),
      ],
      { cwd: ffDir },
    );
    assert.equal(overrideRes.code, 1);
    assert.match(overrideRes.stdout, /^Checks: 1\/2 passed, 1 failed \(wall: \d+ms\)/);
    assert.equal(await fs.access(overrideMarker).then(() => true, () => false), true);

    // 5. shouldCliExitNonZero flags failFast summary lines
    assert.equal(
      shouldCliExitNonZero("run_checks", {
        text: "Checks: 0/3 passed, 1 failed, 1 cancelled, 1 skipped (failFast) (wall: 55ms)",
        isError: false,
      }),
      true,
    );
  });

  it("supports --skeleton and --mode outline|skeleton on outline subcommand while preserving slice --symbol", async () => {
    const skelCliDir = path.join(tmpDir, "skeleton-cli");
    await fs.mkdir(skelCliDir, { recursive: true });
    await fs.writeFile(
      path.join(skelCliDir, "demo.ts"),
      [
        'import path from "node:path";',
        "",
        "export class Greeter {",
        "  greet(name: string): string {",
        "    const secretBody = path.basename(name);",
        "    return `hi ${secretBody}`;",
        "  }",
        "}",
      ].join("\n") + "\n",
      "utf8",
    );

    const helpRes = await runCliSubprocess(["--help"], { cwd: skelCliDir });
    assert.equal(helpRes.code, 0);
    assert.match(helpRes.stdout, /--skeleton/);
    assert.match(helpRes.stdout, /--mode outline\|skeleton/);
    assert.match(helpRes.stdout, /--symbol <path::sym>/);

    // 1. --skeleton shorthand
    const skelFlag = await runCliSubprocess(["outline", "--skeleton", "demo.ts"], {
      cwd: skelCliDir,
    });
    assert.equal(skelFlag.code, 0, skelFlag.stderr);
    assert.match(skelFlag.stdout, /^## Skeleton: demo\.ts/);
    assert.match(skelFlag.stdout, /export class Greeter \{/);
    assert.match(skelFlag.stdout, /greet\(name: string\): string \{ \.\.\. \} \/\/ L4-L7/);
    assert.doesNotMatch(skelFlag.stdout, /secretBody/);

    // 2. --mode skeleton and --mode=outline (case-insensitive)
    const modeSkel = await runCliSubprocess(["outline", "--mode", "SKELETON", "demo.ts"], {
      cwd: skelCliDir,
    });
    assert.equal(modeSkel.code, 0, modeSkel.stderr);
    assert.match(modeSkel.stdout, /^## Skeleton: demo\.ts/);

    const modeOutline = await runCliSubprocess(["outline", "--mode=outline", "demo.ts"], {
      cwd: skelCliDir,
    });
    assert.equal(modeOutline.code, 0, modeOutline.stderr);
    assert.match(modeOutline.stdout, /^## Outline: demo\.ts/);
    assert.match(modeOutline.stdout, /\[class\] Greeter/);

    // 3. --skeleton overrides JSON input mode cleanly
    const jsonOverride = await runCliSubprocess(
      ["outline", "--skeleton", "--json", JSON.stringify({ paths: ["demo.ts"], mode: "outline" })],
      { cwd: skelCliDir },
    );
    assert.equal(jsonOverride.code, 0, jsonOverride.stderr);
    assert.match(jsonOverride.stdout, /^## Skeleton: demo\.ts/);

    // 4. Invalid --mode rejects cleanly
    const badMode = await runCliSubprocess(["outline", "--mode", "bogus", "demo.ts"], {
      cwd: skelCliDir,
    });
    assert.equal(badMode.code, 1);
    assert.match(badMode.stderr, /Invalid --mode: bogus \(expected outline or skeleton\)/);

    // 5. All-error skeleton exits 1; partial success exits 0
    const allErrSkel = await runCliSubprocess(["outline", "--skeleton", "missing.ts"], {
      cwd: skelCliDir,
    });
    assert.equal(allErrSkel.code, 1);
    assert.match(allErrSkel.stdout, /^## Skeleton: missing\.ts\nERROR:/);

    const partialSkel = await runCliSubprocess(
      ["outline", "--skeleton", "demo.ts", "missing.ts"],
      { cwd: skelCliDir },
    );
    assert.equal(partialSkel.code, 0, partialSkel.stderr);
    assert.match(partialSkel.stdout, /## Skeleton: demo\.ts/);
    assert.match(partialSkel.stdout, /## Skeleton: missing\.ts\nERROR:/);

    // 6. #105 slice --symbol remains intact
    const symSlice = await runCliSubprocess(["slice", "--symbol", "demo.ts::Greeter.greet"], {
      cwd: skelCliDir,
    });
    assert.equal(symSlice.code, 0, symSlice.stderr);
    assert.match(symSlice.stdout, /--- \[method\] Greeter\.greet L4-L7/);
    assert.match(symSlice.stdout, /secretBody/);
  });

  it("accepts --context 20, clamps --context 21 to 20, and excludes lockfile/minified/map noise by default via CLI", async () => {
    const cliDir = path.join(tmpDir, "cli-ctx20-noise");
    await fs.mkdir(cliDir, { recursive: true });
    const lines = Array.from({ length: 50 }, (_, idx) =>
      idx === 25 ? "export const CLI_CTX20_HIT = true;" : `// cli line ${idx + 1}`,
    );
    await fs.writeFile(path.join(cliDir, "ctx.ts"), `${lines.join("\n")}\n`, "utf8");
    await fs.writeFile(path.join(cliDir, "package-lock.json"), '{"hit":"CLI_CTX20_HIT"}\n', "utf8");
    await fs.writeFile(path.join(cliDir, "bundle.min.js"), 'var x="CLI_CTX20_HIT";\n', "utf8");
    await fs.writeFile(path.join(cliDir, "bundle.js.map"), '{"sources":["CLI_CTX20_HIT"]}\n', "utf8");

    const ctx20 = await runCliSubprocess(
      ["search", "--context", "20", "--text", "CLI_CTX20_HIT"],
      { cwd: cliDir },
    );
    assert.equal(ctx20.code, 0, ctx20.stderr);
    assert.match(ctx20.stdout, /6- \/\/ cli line 6/);
    assert.match(ctx20.stdout, /26: export const CLI_CTX20_HIT = true;/);
    assert.match(ctx20.stdout, /46- \/\/ cli line 46/);
    assert.doesNotMatch(ctx20.stdout, /5- \/\/ cli line 5/);
    assert.doesNotMatch(ctx20.stdout, /47- \/\/ cli line 47/);
    assert.doesNotMatch(ctx20.stdout, /package-lock\.json|bundle\.min\.js|bundle\.js\.map/);

    const ctx21 = await runCliSubprocess(
      ["search", "--context", "21", "--text", "CLI_CTX20_HIT"],
      { cwd: cliDir },
    );
    assert.equal(ctx21.code, 0, ctx21.stderr);
    assert.equal(ctx21.stdout, ctx20.stdout);
  });

  it("supports --symbol/-s, --related, and --enclosing on --cli search cleanly alongside --cli slice --symbol/-s", async () => {
    // 1. search --enclosing --symbol <id> + --related <file>
    const resSearch = await runCliSubprocess(
      ["search", "--enclosing", "--symbol", "multiply", "--related", "src/math.ts"],
      { cwd: tmpDir },
    );
    assert.equal(resSearch.code, 0, resSearch.stderr);
    assert.match(resSearch.stdout, /Query 1 \[symbol\] multiply/);
    assert.match(resSearch.stdout, /\[definitions\]/);
    assert.match(resSearch.stdout, /\[function multiply L\d+-L\d+\]/);
    assert.match(resSearch.stdout, /Query 2 \[related\] src\/math\.ts/);
    assert.match(resSearch.stdout, /Imports:/);

    // 2. search -s <id> and --type=symbol / --type=related + --symbol=<id> / --related=<file>
    const shortSearch = await runCliSubprocess(
      ["search", "-s", "multiply", "--related=src/math.ts"],
      { cwd: tmpDir },
    );
    assert.equal(shortSearch.code, 0, shortSearch.stderr);
    assert.match(shortSearch.stdout, /Query 1 \[symbol\] multiply/);
    assert.match(shortSearch.stdout, /Query 2 \[related\] src\/math\.ts/);

    const typeSearch = await runCliSubprocess(
      ["search", "--type", "symbol", "--pattern", "multiply", "--type=related", "src/math.ts"],
      { cwd: tmpDir },
    );
    assert.equal(typeSearch.code, 0, typeSearch.stderr);
    assert.match(typeSearch.stdout, /Query 1 \[symbol\] multiply/);
    assert.match(typeSearch.stdout, /Query 2 \[related\] src\/math\.ts/);

    // 3. #105 slice --symbol <path::sym> and -s <path::sym> continue working 100% independently
    const sliceLong = await runCliSubprocess(
      ["slice", "--symbol", "src/math.ts::multiply"],
      { cwd: tmpDir },
    );
    assert.equal(sliceLong.code, 0, sliceLong.stderr);
    assert.match(sliceLong.stdout, /## Symbols: src\/math\.ts/);
    assert.match(sliceLong.stdout, /--- \[function\] multiply/);

    const sliceShort = await runCliSubprocess(
      ["slice", "-s", "src/math.ts::multiply"],
      { cwd: tmpDir },
    );
    assert.equal(sliceShort.code, 0, sliceShort.stderr);
    assert.match(sliceShort.stdout, /--- \[function\] multiply/);

    // 4. Error exit codes for invalid symbol/related/enclosing inputs
    const missingRelated = await runCliSubprocess(
      ["search", "--related", "src/does-not-exist.ts"],
      { cwd: tmpDir },
    );
    assert.equal(missingRelated.code, 1);
    assert.match(missingRelated.stdout, /ERROR:.*does not exist/);

    const badEnclosingGit = await runCliSubprocess(
      ["search", "--json", JSON.stringify({ queries: [{ type: "git", pattern: "status", enclosing: "yes" }] })],
      { cwd: tmpDir },
    );
    assert.equal(badEnclosingGit.code, 1);
    assert.match(badEnclosingGit.stdout, /ERROR:.*enclosing must be a boolean/);

    // 5. --help clearly documents BOTH search (--symbol/--related/--enclosing) and slice (--symbol)
    const helpRes = await runCliSubprocess(["--help"], { cwd: tmpDir });
    assert.equal(helpRes.code, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /slice.*--symbol <path::sym>/);
    assert.match(helpRes.stdout, /search.*--symbol <id>.*--related <file>/);
    assert.match(helpRes.stdout, /--type text\|regex\|symbol\|related\|glob\|fuzzy\|git/);
    assert.match(helpRes.stdout, /--enclosing/);
    assert.match(helpRes.stdout, /--context <0\.\.20>/);
    assert.match(helpRes.stdout, /one --path per query scope/);
  });

  it("rejects duplicate --path per query scope, --regex --pattern mix-ups, and emits grep/rg hints", async () => {
    const modA = path.join(tmpDir, "guard-a");
    const modB = path.join(tmpDir, "guard-b");
    await fs.mkdir(modA, { recursive: true });
    await fs.mkdir(modB, { recursive: true });
    await fs.writeFile(
      path.join(modA, "file.ts"),
      [
        "export const onlyA = 'GUARD_A';",
        "export const patFlag = '--pattern';",
        "export const shortQ = '-q';",
        "export const verifyFlag = '--verify';",
      ].join("\n") + "\n",
      "utf8",
    );
    await fs.writeFile(path.join(modB, "file.ts"), "export const onlyB = 'GUARD_B';\n", "utf8");

    // 1. Leading duplicate --path in the same query scope fails fast
    const dupLead = await runCliSubprocess(
      ["search", "--path", "guard-a", "--path", "guard-b", "--text", "GUARD_A"],
      { cwd: tmpDir },
    );
    assert.equal(dupLead.code, 1);
    assert.match(dupLead.stderr, /Cannot pass '--path' more than once in the same query scope/);
    assert.match(dupLead.stderr, /guard-a/);
    assert.match(dupLead.stderr, /guard-b/);

    // 2. Trailing duplicate --path (including -p / --paths / --path=) fails fast
    const dupTrail = await runCliSubprocess(
      ["search", "GUARD_A", "--path", "guard-a", "-p", "guard-b"],
      { cwd: tmpDir },
    );
    assert.equal(dupTrail.code, 1);
    assert.match(dupTrail.stderr, /Cannot pass '-p' more than once in the same query scope/);

    const dupPathsEq = await runCliSubprocess(
      ["search", "--paths=guard-a", "--path=guard-b", "--text", "GUARD_A"],
      { cwd: tmpDir },
    );
    assert.equal(dupPathsEq.code, 1);
    assert.match(dupPathsEq.stderr, /Cannot pass '--path' more than once in the same query scope/);

    // 2b. Leading + trailing --path on a single query (or when all queries already have a path) rejects instead of silently dropping
    const dupLeadTrail = await runCliSubprocess(
      ["search", "--path", "guard-a", "--text", "GUARD_A", "--path", "guard-b"],
      { cwd: tmpDir },
    );
    assert.equal(dupLeadTrail.code, 1);
    assert.match(dupLeadTrail.stderr, /Cannot pass '--path' more than once in the same query scope/);
    assert.match(dupLeadTrail.stderr, /guard-a/);
    assert.match(dupLeadTrail.stderr, /guard-b/);

    const dupLeadTrailShort = await runCliSubprocess(
      ["search", "--path", "guard-a", "--text", "GUARD_A", "-p", "guard-b"],
      { cwd: tmpDir },
    );
    assert.equal(dupLeadTrailShort.code, 1);
    assert.match(dupLeadTrailShort.stderr, /Cannot pass '-p' more than once in the same query scope/);

    const dupLeadTrailBareDash = await runCliSubprocess(
      ["search", "--path", "guard-a", "--text", "GUARD_A", "--path", "guard-b", "--"],
      { cwd: tmpDir },
    );
    assert.equal(dupLeadTrailBareDash.code, 1);
    assert.match(
      dupLeadTrailBareDash.stderr,
      /Cannot pass '--path' more than once in the same query scope/,
    );

    const dupAllScopedTrail = await runCliSubprocess(
      [
        "search",
        "--path",
        "guard-a",
        "--text",
        "GUARD_A",
        "--path",
        "guard-b",
        "--text",
        "GUARD_B",
        "--path",
        "src",
      ],
      { cwd: tmpDir },
    );
    assert.equal(dupAllScopedTrail.code, 1);
    assert.match(
      dupAllScopedTrail.stderr,
      /Cannot pass '--path' more than once in the same query scope/,
    );
    assert.match(dupAllScopedTrail.stderr, /guard-a/);
    assert.match(dupAllScopedTrail.stderr, /guard-b/);
    assert.match(dupAllScopedTrail.stderr, /src/);

    // 3. Distinct per-query --path, single trailing --path, and mixed scoped + unscoped trailing --path still succeed
    const perQuery = await runCliSubprocess(
      ["search", "--path", "guard-a", "--text", "GUARD_A", "--path", "guard-b", "--text", "GUARD_B"],
      { cwd: tmpDir },
    );
    assert.equal(perQuery.code, 0, perQuery.stderr);
    assert.match(perQuery.stdout, /Query 1 \[text\] GUARD_A \(in guard-a\)/);
    assert.match(perQuery.stdout, /Query 2 \[text\] GUARD_B \(in guard-b\)/);

    const trailingSingle = await runCliSubprocess(
      ["search", "--text", "add", "--text", "greet", "--path", "src"],
      { cwd: tmpDir },
    );
    assert.equal(trailingSingle.code, 0, trailingSingle.stderr);
    assert.match(trailingSingle.stdout, /Query 1 \[text\] add \(in src\)/);
    assert.match(trailingSingle.stdout, /Query 2 \[text\] greet \(in src\)/);

    const mixedScopedTrailing = await runCliSubprocess(
      ["search", "--path", "guard-a", "--text", "GUARD_A", "--text", "GUARD_B", "--path", "guard-b"],
      { cwd: tmpDir },
    );
    assert.equal(mixedScopedTrailing.code, 0, mixedScopedTrailing.stderr);
    assert.match(mixedScopedTrailing.stdout, /Query 1 \[text\] GUARD_A \(in guard-a\)/);
    assert.match(mixedScopedTrailing.stdout, /Query 2 \[text\] GUARD_B \(in guard-b\)/);

    // 4. Combining shorthand type+pattern flags (including --symbol/-s and --related) with --pattern/--query/-q fails fast with valid escape hints
    const mixups: Array<{ args: string[]; expectedLongEscape: string; expectedDashEscape: string }> = [
      {
        args: ["search", "--regex", "--pattern", "add|multiply", "--path", "src"],
        expectedLongEscape: "--regex=--pattern",
        expectedDashEscape: "--type regex -- --pattern",
      },
      {
        args: ["search", "--regex", "--pattern=add|multiply", "--path", "src"],
        expectedLongEscape: "--regex=--pattern=add|multiply",
        expectedDashEscape: "--type regex -- --pattern=add|multiply",
      },
      {
        args: ["search", "--text", "--query", "add", "--path", "src"],
        expectedLongEscape: "--text=--query",
        expectedDashEscape: "-- --query",
      },
      {
        args: ["search", "-t", "--pattern", "add", "--path", "src"],
        expectedLongEscape: "--text=--pattern",
        expectedDashEscape: "-- --pattern",
      },
      {
        args: ["search", "-r", "-q", "add|multiply", "--path", "src"],
        expectedLongEscape: "--regex=-q",
        expectedDashEscape: "--type regex -- -q",
      },
      {
        args: ["search", "--symbol", "--pattern", "multiply", "--path", "src"],
        expectedLongEscape: "--symbol=--pattern",
        expectedDashEscape: "--type symbol -- --pattern",
      },
      {
        args: ["search", "-s", "-q", "multiply", "--path", "src"],
        expectedLongEscape: "--symbol=-q",
        expectedDashEscape: "--type symbol -- -q",
      },
      {
        args: ["search", "--related", "--pattern=src/math.ts"],
        expectedLongEscape: "--related=--pattern=src/math.ts",
        expectedDashEscape: "--type related -- --pattern=src/math.ts",
      },
    ];
    for (const { args, expectedLongEscape, expectedDashEscape } of mixups) {
      const res = await runCliSubprocess(args, { cwd: tmpDir });
      assert.equal(res.code, 1, `expected exit 1 for ${args.join(" ")}`);
      assert.match(res.stderr, /already takes the pattern directly/);
      assert.ok(
        res.stderr.includes(`'${expectedLongEscape}'`),
        `expected hint '${expectedLongEscape}' in stderr: ${res.stderr}`,
      );
      assert.ok(
        res.stderr.includes(`'${expectedDashEscape}'`),
        `expected hint '${expectedDashEscape}' in stderr: ${res.stderr}`,
      );
    }

    // 4b. Suggested escapes for -r / --regex actually parse and execute cleanly
    const regexEqShortQ = await runCliSubprocess(
      ["search", "--regex=-q", "--path", "guard-a"],
      { cwd: tmpDir },
    );
    assert.equal(regexEqShortQ.code, 0, regexEqShortQ.stderr);
    assert.match(regexEqShortQ.stdout, /Query 1 \[regex\] -q \(in guard-a\)/);
    assert.match(regexEqShortQ.stdout, /shortQ = '-q'/);

    const regexDashShortQ = await runCliSubprocess(
      ["search", "--path", "guard-a", "--type", "regex", "--", "-q"],
      { cwd: tmpDir },
    );
    assert.equal(regexDashShortQ.code, 0, regexDashShortQ.stderr);
    assert.match(regexDashShortQ.stdout, /Query 1 \[regex\] -q \(in guard-a\)/);
    assert.match(regexDashShortQ.stdout, /shortQ = '-q'/);

    const regexEqPattern = await runCliSubprocess(
      ["search", "--regex=--pattern", "--path", "guard-a"],
      { cwd: tmpDir },
    );
    assert.equal(regexEqPattern.code, 0, regexEqPattern.stderr);
    assert.match(regexEqPattern.stdout, /Query 1 \[regex\] --pattern \(in guard-a\)/);
    assert.match(regexEqPattern.stdout, /patFlag = '--pattern'/);

    const regexDashPattern = await runCliSubprocess(
      ["search", "--path", "guard-a", "--type", "regex", "--", "--pattern"],
      { cwd: tmpDir },
    );
    assert.equal(regexDashPattern.code, 0, regexDashPattern.stderr);
    assert.match(regexDashPattern.stdout, /Query 1 \[regex\] --pattern \(in guard-a\)/);
    assert.match(regexDashPattern.stdout, /patFlag = '--pattern'/);

    // 5. Literal searches for '--pattern' and non-search flags remain valid; non-search flags do not bypass mix-up detection
    const litBare = await runCliSubprocess(["search", "--text", "--pattern"], { cwd: tmpDir });
    assert.equal(litBare.code, 0, litBare.stderr);
    assert.match(litBare.stdout, /Query 1 \[text\] --pattern/);
    assert.match(litBare.stdout, /guard-a\/file\.ts/);

    const litThenPath = await runCliSubprocess(
      ["search", "--text", "--pattern", "--path", "guard-a"],
      { cwd: tmpDir },
    );
    assert.equal(litThenPath.code, 0, litThenPath.stderr);
    assert.match(litThenPath.stdout, /Query 1 \[text\] --pattern \(in guard-a\)/);
    assert.match(litThenPath.stdout, /patFlag = '--pattern'/);

    const litInline = await runCliSubprocess(
      ["search", "--text=--pattern", "--path", "guard-a"],
      { cwd: tmpDir },
    );
    assert.equal(litInline.code, 0, litInline.stderr);
    assert.match(litInline.stdout, /patFlag = '--pattern'/);

    const litNonSearchFlag = await runCliSubprocess(
      ["search", "--text", "--verify", "--path", "guard-a"],
      { cwd: tmpDir },
    );
    assert.equal(litNonSearchFlag.code, 0, litNonSearchFlag.stderr);
    assert.match(litNonSearchFlag.stdout, /Query 1 \[text\] --verify \(in guard-a\)/);
    assert.match(litNonSearchFlag.stdout, /verifyFlag = '--verify'/);

    // Non-search flags after --text --pattern are NOT batch_search flags, so mix-up detection catches them
    const mixupNonSearchFlag = await runCliSubprocess(
      ["search", "--text", "--pattern", "--verify"],
      { cwd: tmpDir },
    );
    assert.equal(mixupNonSearchFlag.code, 1);
    assert.match(mixupNonSearchFlag.stderr, /already takes the pattern directly/);

    const mixupNonSearchInlineFlag = await runCliSubprocess(
      ["search", "--regex", "--pattern", "--timeout=30"],
      { cwd: tmpDir },
    );
    assert.equal(mixupNonSearchInlineFlag.code, 1);
    assert.match(mixupNonSearchInlineFlag.stderr, /already takes the pattern directly/);

    // Known #154 search flags (--enclosing, --symbol/-s, --related) right after literal '--pattern' work cleanly
    const litThenEnclosing = await runCliSubprocess(
      ["search", "--text", "--pattern", "--enclosing", "--path", "guard-a"],
      { cwd: tmpDir },
    );
    assert.equal(litThenEnclosing.code, 0, litThenEnclosing.stderr);
    assert.match(litThenEnclosing.stdout, /Query 1 \[text\] --pattern \(in guard-a\)/);
    assert.match(litThenEnclosing.stdout, /patFlag = '--pattern'/);

    const litThenSymbolAndRelated = await runCliSubprocess(
      ["search", "--text", "--pattern", "-s", "multiply", "--related", "src/math.ts"],
      { cwd: tmpDir },
    );
    assert.equal(litThenSymbolAndRelated.code, 0, litThenSymbolAndRelated.stderr);
    assert.match(litThenSymbolAndRelated.stdout, /Query 1 \[text\] --pattern/);
    assert.match(litThenSymbolAndRelated.stdout, /Query 2 \[symbol\] multiply/);
    assert.match(litThenSymbolAndRelated.stdout, /Query 3 \[related\] src\/math\.ts/);

    // 6. Unknown command hints for grep/rg/ripgrep/find
    for (const cmd of ["grep", "rg", "ripgrep", "find"]) {
      const res = await runCliSubprocess([cmd, "add"], { cwd: tmpDir });
      assert.equal(res.code, 1);
      assert.match(res.stderr, /unknown --cli command/);
      assert.match(res.stderr, /Use 'search' instead/);
    }

    // 7. Actionable misuse flag hints for grep/rg habits on batch_search
    const searchFlagHints: Array<[string[], RegExp]> = [
      [["search", "--rg", "add"], /Use --regex <pattern>/],
      [["search", "-n", "--text", "add"], /Line numbers are always included/],
      [["search", "-l", "--text", "add"], /Use --output-mode files_with_matches instead/],
      [["search", "-c", "--text", "add"], /Use --output-mode count instead/],
      [["search", "-e", "add"], /Use --regex <pattern>/],
      [["search", "--files-with-matches=1", "--text", "add"], /Use --output-mode files_with_matches instead/],
    ];
    for (const [args, pattern] of searchFlagHints) {
      const res = await runCliSubprocess(args, { cwd: tmpDir });
      assert.equal(res.code, 1, `expected exit 1 for ${args.join(" ")}`);
      assert.match(res.stderr, pattern);
    }

    const unknownSearchOpt = await runCliSubprocess(["search", "--definitely-unknown"], { cwd: tmpDir });
    assert.equal(unknownSearchOpt.code, 1);
    assert.match(unknownSearchOpt.stderr, /Unknown option '--definitely-unknown' for 'batch_search'\. Valid flags:/);
    assert.doesNotMatch(unknownSearchOpt.stderr, /Use --/);
  });

  it("supports --json-b64 across CLI subcommands and inline --path/--old/--new flags on --cli edit (#171)", async () => {
    const inlineDir = path.join(tmpDir, "inline-edit-dir");
    await fs.mkdir(inlineDir, { recursive: true });
    const fileA = path.join(inlineDir, "alpha.ts");
    const fileB = path.join(inlineDir, "beta.ts");
    await fs.writeFile(
      fileA,
      [
        "export const mode = 'v1';",
        "export const dup = 1;",
        "export const dup2 = 1;",
        "export const removeMe = true;",
        "export const tag = 'old';",
        "export const tagAgain = 'old';",
        "",
      ].join("\n"),
      "utf8",
    );
    await fs.writeFile(fileB, "export const bVal = 'before';\n", "utf8");

    // 1. Inline single-file multi-hunk + multi-file + deletion (--new "") + --replace-all + --start-line/--end-line + --diff
    const inlineMulti = await runCliSubprocess(
      [
        "edit",
        "--diff",
        "--path",
        "alpha.ts",
        "--old",
        "mode = 'v1'",
        "--new",
        "mode = 'v2'",
        "--old",
        "dup = 1",
        "--new",
        "dup = 2",
        "--start-line",
        "2",
        "--end-line",
        "2",
        "--old",
        "\nexport const removeMe = true;",
        "--new",
        "",
        "--old",
        "'old'",
        "--new",
        "'new'",
        "--replace-all",
        "--path",
        "beta.ts",
        "--old=bVal = 'before'",
        "--new=bVal = 'after'",
      ],
      { cwd: inlineDir },
    );
    assert.equal(inlineMulti.code, 0, inlineMulti.stderr);
    assert.match(inlineMulti.stdout, /Applied edits to 2 file\(s\)/);
    assert.match(inlineMulti.stdout, /alpha\.ts: updated \(5 matches\)/);
    assert.match(inlineMulti.stdout, /beta\.ts: updated \(1 match\)/);
    const updatedA = await fs.readFile(fileA, "utf8");
    assert.match(updatedA, /mode = 'v2'/);
    assert.match(updatedA, /dup = 2/);
    assert.doesNotMatch(updatedA, /removeMe/);
    assert.equal((updatedA.match(/'new'/g) ?? []).length, 2);
    assert.equal(await fs.readFile(fileB, "utf8"), "export const bVal = 'after';\n");

    // 2. Repeated --path merges into one edit entry and supports --dry-run + --verify
    const dryRes = await runCliSubprocess(
      [
        "edit",
        "--dry-run",
        "--path",
        "beta.ts",
        "--old",
        "'after'",
        "--new",
        "'dry'",
        "--path",
        "beta.ts",
        "--old",
        "export const",
        "--new",
        "export let",
      ],
      { cwd: inlineDir },
    );
    assert.equal(dryRes.code, 0, dryRes.stderr);
    assert.match(dryRes.stdout, /Dry run validated 1 file\(s\) \(0 files modified\)/);
    assert.equal(await fs.readFile(fileB, "utf8"), "export const bVal = 'after';\n");

    const verifyPass = await runCliSubprocess(
      [
        "edit",
        "--path",
        "beta.ts",
        "--old",
        "'after'",
        "--new",
        "'verified'",
        "--verify",
        `${JSON.stringify(process.execPath)} -e "console.log('INLINE_VERIFY_OK')"`,
      ],
      { cwd: inlineDir },
    );
    assert.equal(verifyPass.code, 0, verifyPass.stderr);
    assert.match(verifyPass.stdout, /Verify \[PASS/);

    // 3. --json-b64 (standard, URL-safe without padding, multiline CJK) works on edit and search
    const b64EditPayload = JSON.stringify({
      edits: [
        {
          path: "beta.ts",
          hunks: [{ target: "'verified'", replacement: "'b64中文\n\"ok\"'" }],
        },
      ],
    });
    const b64UrlNoPad = Buffer.from(b64EditPayload, "utf8")
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    const b64EditRes = await runCliSubprocess(["edit", "--json-b64", b64UrlNoPad], {
      cwd: inlineDir,
    });
    assert.equal(b64EditRes.code, 0, b64EditRes.stderr);
    assert.equal(await fs.readFile(fileB, "utf8"), "export const bVal = 'b64中文\n\"ok\"';\n");

    const b64SearchPayload = Buffer.from(
      JSON.stringify({ queries: [{ type: "text", pattern: "bVal", path: "beta.ts" }] }),
      "utf8",
    ).toString("base64");
    const b64SearchRes = await runCliSubprocess(["search", `--json-b64=${b64SearchPayload}`], {
      cwd: inlineDir,
    });
    assert.equal(b64SearchRes.code, 0, b64SearchRes.stderr);
    assert.match(b64SearchRes.stdout, /beta\.ts\n\s+1: export const bVal/);

    // 4. Backwards compatibility: --file <edits.json> still works as --from-file alias
    const compatFile = path.join(inlineDir, "compat-edits.json");
    await fs.writeFile(
      compatFile,
      JSON.stringify({ edits: [{ path: "beta.ts", hunks: [{ target: "export const", replacement: "export /*c*/ const" }] }] }),
      "utf8",
    );
    const compatRes = await runCliSubprocess(["edit", "--file", "compat-edits.json"], {
      cwd: inlineDir,
    });
    assert.equal(compatRes.code, 0, compatRes.stderr);
    assert.match(await fs.readFile(fileB, "utf8"), /export \/\*c\*\/ const/);

    // 5. --help documents inline --path/--old/--new and --json-b64
    const helpOut = await runCliSubprocess(["edit", "--help"], { cwd: inlineDir });
    assert.equal(helpOut.code, 0);
    assert.match(helpOut.stdout, /--json-b64 <base64>/);
    assert.match(helpOut.stdout, /--path <file> --old <target> --new <replacement>/);

    // 6. Validation errors for malformed --json-b64, incomplete inline flags, and conflicts
    const errCases: Array<[string[], RegExp]> = [
      [["edit", "--json-b64", "   "], /cannot be empty/],
      [["edit", "--json-b64", "not*valid!b64"], /Invalid base64 payload/],
      [
        ["edit", "--json-b64", Buffer.from([0xff, 0xfe, 0x7b, 0x00]).toString("base64")],
        /encoded as UTF-16 LE/,
      ],
      [
        ["edit", "--json-b64", Buffer.from([0x80, 0x81]).toString("base64")],
        /Invalid UTF-8 bytes/,
      ],
      [
        ["edit", "--json-b64", b64UrlNoPad, "--json", "{}"],
        /Cannot combine '--json', '--file'\/'--from-file', and '--stdin'/,
      ],
      [
        ["edit", "--json-b64", b64UrlNoPad, "--path", "beta.ts", "--old", "a", "--new", "b"],
        /Cannot combine JSON input/,
      ],
      [["edit", "--old", "a", "--new", "b"], /'--old' requires a preceding '--path <file>'/],
      [["edit", "--path", "beta.ts"], /requires at least one '--old <target> --new <replacement>'/],
      [["edit", "--path", "beta.ts", "--old", "a"], /'--old' requires a matching '--new <replacement>'/],
      [["edit", "--new", "b"], /'--new' must follow '--old <target>'/],
      [["edit", "--path", "beta.ts", "--replace-all"], /'--replace-all' requires an active '--old <target>'/],
      [["edit", "--replacement", "x"], /Use --new <replacement> after --old <target>/],
      [["edit", "stray.ts", "--path", "beta.ts", "--old", "a", "--new", "b"], /Unexpected positional argument 'stray\.ts'/],
    ];
    for (const [args, pattern] of errCases) {
      const res = await runCliSubprocess(args, { cwd: inlineDir });
      assert.equal(res.code, 1, `Expected exit 1 for: ${args.join(" ")}`);
      assert.match(res.stderr, pattern, `Unexpected stderr for ${args.join(" ")}: ${res.stderr}`);
    }

    // 7. In-process --json-b64 > 2 MiB cap check (avoids OS argv length limits)
    const bigErr = new PassThrough();
    let bigErrText = "";
    bigErr.on("data", (d) => (bigErrText += d.toString("utf8")));
    const bigCode = await runAgyFastCli(
      ["edit", "--json-b64", "A".repeat(2_800_000)],
      { cwd: inlineDir, stdin: Object.assign(new PassThrough(), { isTTY: true }), stdout: new PassThrough(), stderr: bigErr },
    );
    assert.equal(bigCode, 1);
    assert.match(bigErrText, /exceeds 2097152 bytes/);
  });

  it("exits non-zero when --cli slice --symbol fails with missing file or all-NOT-FOUND symbols (#181)", async () => {
    assert.equal(
      shouldCliExitNonZero("read_slices", {
        text: "## Symbols: missing.ts\nERROR: File not found: missing.ts",
        isError: false,
      }),
      true,
    );
    assert.equal(
      shouldCliExitNonZero("read_slices", {
        text: "## Symbols: src/math.ts (10 lines)\n--- Symbol 'Nope' NOT FOUND ---\nAvailable symbols: add(L1)",
        isError: false,
      }),
      true,
    );
    assert.equal(
      shouldCliExitNonZero("read_slices", {
        text: "## Symbols: src/math.ts (10 lines)\n--- [function] add L1-L3 (of 10) ---\n1: export function add() {}\n--- Symbol 'Nope' NOT FOUND ---\nAvailable symbols: add(L1)",
        isError: false,
      }),
      false,
    );

    const out1 = new PassThrough();
    const err1 = new PassThrough();
    const codeMissingFile = await runAgyFastCli(
      ["slice", "--cwd", tmpDir, "--symbol", "does-not-exist.ts::foo"],
      { cwd: tmpDir, stdin: Object.assign(new PassThrough(), { isTTY: true }), stdout: out1, stderr: err1 },
    );
    assert.equal(codeMissingFile, 1);

    const symDir = path.join(tmpDir, "sym-exit-test");
    await fs.mkdir(symDir, { recursive: true });
    await fs.writeFile(path.join(symDir, "ok.ts"), "export function present() { return 1; }\n", "utf8");
    const out2 = new PassThrough();
    const err2 = new PassThrough();
    const codeMissingSym = await runAgyFastCli(
      ["slice", "--cwd", symDir, "--symbol", "ok.ts::NotThere"],
      { cwd: symDir, stdin: Object.assign(new PassThrough(), { isTTY: true }), stdout: out2, stderr: err2 },
    );
    assert.equal(codeMissingSym, 1);

    const out3 = new PassThrough();
    const err3 = new PassThrough();
    const codeFoundSym = await runAgyFastCli(
      ["slice", "--cwd", symDir, "--symbol", "ok.ts::present"],
      { cwd: symDir, stdin: Object.assign(new PassThrough(), { isTTY: true }), stdout: out3, stderr: err3 },
    );
    assert.equal(codeFoundSym, 0);
  });

  it("never imports the fff SDK for a one-shot --cli search and still returns matches", async () => {
    const sentinel = path.join(tmpDir, "fff-imported.sentinel");
    const fakeModule = path.join(tmpDir, "cli-fake-fff.mjs");
    await fs.rm(sentinel, { force: true });
    // Importing the module proves the SDK path was taken: the marker file would exist.
    await fs.writeFile(
      fakeModule,
      [
        'import { writeFileSync } from "node:fs";',
        `writeFileSync(${JSON.stringify(sentinel)}, "imported");`,
        'export const FileFinder = { create() { return { ok: false, error: "fake" }; } };',
        "",
      ].join("\n"),
      "utf8",
    );
    try {
      const res = await runCliSubprocess(["search", "--text", "return a", "--path", "src"], {
        cwd: tmpDir,
        env: {
          ...process.env,
          AGY_FAST_SEARCH_ENGINE: "fff",
          AGY_FAST_FFF_MODULE: fakeModule,
        },
      });
      assert.equal(res.code, 0, res.stderr);
      assert.match(res.stdout, /src\/math\.ts/);
      assert.match(res.stdout, /return a \* b/);
      assert.doesNotMatch(res.stdout, /fff fallback/);
      assert.equal(existsSync(sentinel), false, "--cli must never import the fff SDK");
    } finally {
      await fs.rm(fakeModule, { force: true });
    }
  });
});
