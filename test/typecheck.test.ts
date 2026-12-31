import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { EXPORT_PATHS } from "../scripts/export-public.ts";
import { check, compare, lowered, parseOutput, readBaseline, update } from "../scripts/typecheck.ts";

const ROOT = resolve(import.meta.dir, "..");
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
/** A throwaway project: the given files and a tsconfig.json that checks every .ts file beside it. */
function project(files: Record<string, string>, compilerOptions: Record<string, unknown> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "typecheck-test-")); dirs.push(dir);
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [], ...compilerOptions }, include: ["*.ts"] }));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}
/** A stand-in compiler: a script with the given source, run the way the real compiler is. */
function standIn(source: string): string {
  const dir = mkdtempSync(join(tmpdir(), "typecheck-fake-")); dirs.push(dir);
  writeFileSync(join(dir, "tsc.js"), source);
  return join(dir, "tsc.js");
}
/** A stand-in compiler that prints the given text and exits with the given code. */
const fakeCompiler = (output: string, exitCode: number): string => standIn(`console.log(${JSON.stringify(output)}); process.exit(${exitCode});\n`);
/** A stand-in compiler whose first run behaves as the first entry says, its second as the second, and so on; the last entry repeats. */
const sequenceCompiler = (runs: Array<{ output: string; exitCode: number }>): string => standIn(`const fs = require("node:fs"), counter = process.argv[1] + ".runs";
const run = fs.existsSync(counter) ? Number(fs.readFileSync(counter, "utf8")) : 0;
fs.writeFileSync(counter, String(run + 1));
const runs = ${JSON.stringify(runs)}, { output, exitCode } = runs[Math.min(run, runs.length - 1)];
console.log(output); process.exit(exitCode);
`);
const WRONG = 'export const count: number = "three";\n', RIGHT = "export const count: number = 3;\n";
const ERROR = "a.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.";
const UNUSABLE = /^The TypeScript compiler did not give a usable result \(exit code /;

test("the project has no type errors beyond the baseline, and the baseline is not stale", () => {
  expect(check(ROOT, readBaseline()).problems).toEqual([]);
}, 30_000);

test("a new type error fails the check and is listed with its line", () => {
  const dir = project({ "a.ts": WRONG });
  const { problems, current } = check(dir, {});
  expect(current).toEqual({ "a.ts": { TS2322: 1 } });
  expect(problems[0]).toBe("a.ts: 1 TS2322 error, the baseline allows 0. Fix the new one:");
  expect(problems[1]).toMatch(/^  a\.ts\(1,14\): Type 'string' is not assignable to type 'number'\.$/);
  expect(problems).toHaveLength(2);
});

test("a project reached through a symlink reports the same paths as the directory itself", () => {
  const holder = mkdtempSync(join(tmpdir(), "typecheck-link-")); dirs.push(holder);
  const link = join(holder, "project");
  symlinkSync(project({ "a.ts": WRONG }), link);
  expect(check(link, {}).current).toEqual({ "a.ts": { TS2322: 1 } });
});

test("an error the baseline already holds passes, and one more of the same code in that file does not", () => {
  const baseline = { "a.ts": { TS2322: 1 } };
  expect(check(project({ "a.ts": WRONG }), baseline).problems).toEqual([]);
  const { problems } = check(project({ "a.ts": WRONG + WRONG.replace("count", "other") }), baseline);
  expect(problems[0]).toBe("a.ts: 2 TS2322 errors, the baseline allows 1. Fix the new one:");
  expect(problems.slice(1).map(line => line.slice(0, 12))).toEqual(["  a.ts(1,14)", "  a.ts(2,14)"]);
});

test("an error in a file the baseline does not list fails even when another file is under its allowance", () => {
  const { problems } = check(project({ "a.ts": RIGHT, "b.ts": WRONG }), { "a.ts": { TS2322: 1 } });
  expect(problems.some(line => line.startsWith("b.ts: 1 TS2322 error, the baseline allows 0."))).toBe(true);
});

test("a fixed error fails the check until the baseline is lowered", () => {
  const dir = project({ "a.ts": RIGHT }), baseline = { "a.ts": { TS2322: 1 } };
  const result = check(dir, baseline);
  expect(result.problems).toEqual(['a.ts: 0 TS2322 errors, the baseline still allows 1. Run "bun run typecheck --update" and commit the lowered baseline.']);
  expect(result.stale).toBe(true);
  expect(update(dir, baseline)).toEqual({ baseline: {}, outcome: "lowered" });
  expect(check(dir, {})).toEqual({ problems: [], current: {}, stale: false, usable: true, newErrors: false });
});

test("lowering the baseline never raises a count or adds an entry", () => {
  expect(lowered({ "a.ts": { TS1: 2, TS2: 1 }, "b.ts": { TS1: 1 } }, { "a.ts": { TS1: 5, TS3: 4 }, "c.ts": { TS1: 1 } })).toEqual({ "a.ts": { TS1: 2 } });
  expect(lowered({ "a.ts": { TS1: 3, TS2: 2 } }, { "a.ts": { TS1: 1, TS2: 2 } })).toEqual({ "a.ts": { TS1: 1, TS2: 2 } });
});

test("an update lowers the baseline only when two compiler runs in a row report the same errors", () => {
  const dir = project({ "a.ts": RIGHT }), baseline = { "a.ts": { TS2322: 3 }, "b.ts": { TS2345: 1 } };
  const one = { output: ERROR, exitCode: 1 }, two = { output: `${ERROR}\n${ERROR.replace("(1,14)", "(2,14)")}`, exitCode: 1 };
  expect(update(dir, baseline, sequenceCompiler([one]))).toEqual({ baseline: { "a.ts": { TS2322: 1 } }, outcome: "lowered" });
  // A first run that lost a line would lower the count to 1 although two errors are still there.
  expect(update(dir, baseline, sequenceCompiler([one, two]))).toEqual({ baseline, outcome: "refused" });
  expect(update(dir, baseline, sequenceCompiler([two, one]))).toEqual({ baseline, outcome: "refused" });
  expect(update(dir, baseline, sequenceCompiler([one, { output: `${ERROR}\nKilled`, exitCode: 1 }]))).toEqual({ baseline, outcome: "refused" });
  // Nothing to lower, and a run that cannot be read, leave the baseline alone.
  expect(update(dir, { "a.ts": { TS2322: 1 } }, sequenceCompiler([one]))).toEqual({ baseline: { "a.ts": { TS2322: 1 } }, outcome: "unchanged" });
  expect(update(dir, baseline, fakeCompiler("Killed", 1))).toEqual({ baseline, outcome: "unchanged" });
});

test("an update leaves the baseline alone while the compiler reports an error the baseline does not allow", () => {
  const baseline = { "a.ts": { TS2322: 1 }, "b.ts": { TS2322: 1 } };
  // A missing type package: the compiler reports that and none of the errors that are still in the files.
  const unconfigured = project({ "a.ts": WRONG, "b.ts": WRONG }, { types: ["a-type-package-that-is-not-installed"] });
  expect(check(unconfigured, baseline).current).toEqual({});
  expect(update(unconfigured, baseline)).toEqual({ baseline, outcome: "blocked" });
  // A mistyped option: the check it was meant to turn on is off, so the error that check reports is missing.
  const unused = { "a.ts": "const unused = 1;\nexport {};\n" }, allowed = { "a.ts": { TS6133: 1 } };
  expect(check(project(unused, { noUnusedLocals: true }), allowed).problems).toEqual([]);
  const mistyped = project(unused, { noUnusedLocals: "yes" });
  expect(check(mistyped, allowed).current).toEqual({});
  expect(update(mistyped, allowed)).toEqual({ baseline: allowed, outcome: "blocked" });
  // A baseline that lists the configuration error does not make it acceptable, so the update stays blocked.
  const listed = { ...allowed, "tsconfig.json": { TS5024: 1 } };
  expect(update(mistyped, listed)).toEqual({ baseline: listed, outcome: "blocked" });
  // With the option corrected the error is reported again, and the update only drops the entry for the configuration file.
  expect(update(project(unused, { noUnusedLocals: true }), listed)).toEqual({ baseline: allowed, outcome: "lowered" });
  // A new error beside a fixed one: the baseline is lowered once the new error is gone.
  const dir = project({ "a.ts": WRONG, "b.ts": RIGHT, "c.ts": WRONG });
  expect(update(dir, baseline)).toEqual({ baseline, outcome: "blocked" });
  writeFileSync(join(dir, "c.ts"), RIGHT);
  expect(update(dir, baseline)).toEqual({ baseline: { "a.ts": { TS2322: 1 } }, outcome: "lowered" });
  // An error without a file that only the second run reports.
  const one = { output: ERROR, exitCode: 1 }, broken = { output: `${ERROR}\nerror TS2688: Cannot find type definition file for 'node'.`, exitCode: 1 };
  expect(update(dir, { "a.ts": { TS2322: 3 } }, sequenceCompiler([one, broken]))).toEqual({ baseline: { "a.ts": { TS2322: 3 } }, outcome: "refused" });
  expect(update(dir, { "a.ts": { TS2322: 3 } }, sequenceCompiler([broken, one]))).toEqual({ baseline: { "a.ts": { TS2322: 3 } }, outcome: "blocked" });
});

test("differences are reported per file and error code, in both directions", () => {
  expect(compare({ "a.ts": { TS1: 2 }, "b.ts": { TS1: 1 }, "d.ts": { TS1: 1 } }, { "a.ts": { TS1: 3 }, "c.ts": { TS2: 1 }, "d.ts": { TS1: 1 } })).toEqual({
    added: [{ file: "a.ts", code: "TS1", baseline: 2, current: 3 }, { file: "c.ts", code: "TS2", baseline: 0, current: 1 }],
    removed: [{ file: "b.ts", code: "TS1", baseline: 1, current: 0 }],
  });
});

test("a configuration error fails the check although no file has an error", () => {
  const { problems, current } = check(project({ "a.ts": RIGHT }, { types: ["a-type-package-that-is-not-installed"] }), {});
  expect(current).toEqual({});
  expect(problems).toHaveLength(2);
  expect(problems[0]).toMatch(/^error TS\d+: .*a-type-package-that-is-not-installed/);
  expect(problems[1]).toBe("The baseline cannot accept an error in the compiler's configuration: fix it.");
  // An error reported against the configuration file fails the check too, also when the baseline lists it.
  const listed = check(project({ "a.ts": RIGHT }, { noUnusedLocals: "yes" }), { "tsconfig.json": { TS5024: 1 } });
  expect(listed.problems[0]).toMatch(/^tsconfig\.json\(\d+,\d+\): error TS5024: /);
  expect(listed.problems[1]).toBe("The baseline cannot accept an error in the compiler's configuration: fix it.");
  expect(listed).toMatchObject({ current: {}, newErrors: true, usable: true });
});

test("a compiler that is missing, crashes or contradicts its own exit code never passes", () => {
  const dir = project({ "a.ts": RIGHT });
  expect(check(dir, {}, join(dir, "no-compiler-here")).problems[0]).toMatch(UNUSABLE);
  // Exit code 2 with an error that the baseline would otherwise accept: a crash part-way must not look like a pass.
  expect(check(dir, { "a.ts": { TS2322: 1 } }, fakeCompiler(ERROR, 2)).problems[0]).toMatch(UNUSABLE);
  expect(check(dir, {}, fakeCompiler("something went wrong", 1)).problems).toEqual(["The TypeScript compiler did not give a usable result (exit code 1). Run \"bun install\" if it is not installed.", "something went wrong"]);
  expect(check(dir, { "a.ts": { TS2322: 1 } }, fakeCompiler(ERROR, 0)).problems[0]).toMatch(UNUSABLE);
  // The stand-in is believed when it is consistent, so the refusals above come from the checks and not from the stand-in.
  expect(check(dir, { "a.ts": { TS2322: 1 } }, fakeCompiler(ERROR, 1))).toEqual({ problems: [], current: { "a.ts": { TS2322: 1 } }, stale: false, usable: true, newErrors: false });
});

test("output that is not an error report never passes, also beside an error the baseline accepts", () => {
  const dir = project({ "a.ts": RIGHT }), baseline = { "a.ts": { TS2322: 1 } };
  // Exit code 1 and one accepted error look like a normal run; the extra line says the compiler did not finish its report.
  const cut = check(dir, baseline, fakeCompiler(`${ERROR}\nKilled`, 1));
  expect(cut).toEqual({ problems: ["The TypeScript compiler did not give a usable result (exit code 1). Run \"bun install\" if it is not installed.", ERROR, "Killed"], current: baseline, stale: false, usable: false, newErrors: false });
  // What the compiler's launcher prints when the compiler process it started dies: an uncaught error after the partial report.
  const launcher = [ERROR, "node:child_process:960", "    throw err;", "    ^", "Error: Command failed: tsc -p . --pretty false", "    at checkExecSyncError (node:child_process:885:11)"].join("\n");
  expect(check(dir, baseline, fakeCompiler(launcher, 1)).problems[0]).toMatch(UNUSABLE);
  // An indented line continues an error only when there is an error above it.
  expect(check(dir, baseline, fakeCompiler(`    at crashed (compiler.js:1:1)\n${ERROR}`, 1)).problems[0]).toMatch(UNUSABLE);
  // A compiler killed after it printed an accepted error has no exit code at all.
  const killed = check(dir, baseline, standIn(`require("node:fs").writeSync(1, ${JSON.stringify(`${ERROR}\n`)}); process.kill(process.pid, "SIGKILL");\n`));
  expect(killed.problems[0]).toBe("The TypeScript compiler did not give a usable result (exit code null). Run \"bun install\" if it is not installed.");
  expect(killed.usable).toBe(false);
});

test("compiler output is split into file errors, errors without a file and lines that are neither", () => {
  const output = [
    "    at orphan (indented.js:1:2)",
    "src/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.",
    "  Type detail on a continuation line (1,2): error TS9999: not a new error.",
    "error TS5023: Unknown compiler option 'x'.",
    "  A continuation of the error without a file.",
    "src/dir (1)/b.ts(10,2): error TS2345: Argument of type '(a: string) => void' is not assignable.",
    "",
    "Error: the compiler stopped",
    "    at crash (launcher.js:9:9)",
    "",
  ].join("\n");
  expect(parseOutput(output)).toEqual({
    diagnostics: [
      { file: "src/a.ts", line: 3, column: 7, code: "TS2322", message: "Type 'string' is not assignable to type 'number'." },
      { file: "src/dir (1)/b.ts", line: 10, column: 2, code: "TS2345", message: "Argument of type '(a: string) => void' is not assignable." },
    ],
    global: ["error TS5023: Unknown compiler option 'x'."],
    unexpected: ["    at orphan (indented.js:1:2)", "Error: the compiler stopped", "    at crash (launcher.js:9:9)"],
  });
});

test("the public mirror receives every file its own type check needs", () => {
  const exported = (path: string) => EXPORT_PATHS.some(entry => path === entry || path.startsWith(`${entry}/`));
  for (const path of ["tsconfig.json", "package.json", "bun.lock", "scripts/typecheck.ts", "scripts/typecheck-baseline.json", "test/typecheck.test.ts"]) expect([path, exported(path)]).toEqual([path, true]);
  // A checked directory that is not exported would give the mirror different error counts from the baseline it receives.
  const { include } = JSON.parse(readFileSync(join(ROOT, "tsconfig.json"), "utf8")) as { include: string[] };
  expect(include.length).toBeGreaterThan(0);
  for (const path of include) expect([path, EXPORT_PATHS.includes(path)]).toEqual([path, true]);
});
