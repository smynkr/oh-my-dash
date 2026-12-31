#!/usr/bin/env bun
// Type-checks the project (tsconfig.json) and compares the errors with scripts/typecheck-baseline.json.
// The baseline records how many errors of each code every file had when the check was introduced. The check fails when a
// file has more errors of a code than its baseline (a new error) and when it has fewer (the baseline is stale: run
// `bun run typecheck --update`, which lowers counts and never raises one, and only when the compiler reports no error
// the baseline does not allow). Accepting a new error means editing the baseline by hand, where a reviewer sees it.
// An error in the compiler's configuration (one reported without a file, or against a .json file such as tsconfig.json)
// always fails the check and the baseline cannot accept it: a broken configuration can hide errors that are still there.
// Limit: errors are counted, not identified. Replacing one error with another of the same code in the same file passes.
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export type Baseline = Record<string, Record<string, number>>;
export type Diagnostic = { file: string; line: number; column: number; code: string; message: string };
export type Difference = { file: string; code: string; baseline: number; current: number };

const ROOT = resolve(import.meta.dir, "..");
export const BASELINE_PATH = join(ROOT, "scripts", "typecheck-baseline.json");
export const COMPILER = join(ROOT, "node_modules", "typescript", "bin", "tsc");
const DIAGNOSTIC = /^(\S.*?)\((\d+),(\d+)\): error (TS\d+): (.*)$/;
/** Whether an error is in the compiler's configuration: tsconfig.json or a configuration file it extends. */
const inConfiguration = (diagnostic: Diagnostic): boolean => diagnostic.file.endsWith(".json");

/**
 * Splits `tsc --pretty false` output into errors tied to a file, errors that are not (a bad option, a missing type package)
 * and `unexpected` lines, which are anything else the compiler is not known to print: a crash message, a launcher error.
 * A line the compiler indents continues the error above it, whatever its text looks like; with no error above it, it is unexpected.
 */
export function parseOutput(output: string): { diagnostics: Diagnostic[]; global: string[]; unexpected: string[] } {
  const diagnostics: Diagnostic[] = [], global: string[] = [], unexpected: string[] = [];
  let inError = false;
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (/^\s/.test(line)) { if (!inError) unexpected.push(line); continue; }
    const match = DIAGNOSTIC.exec(line);
    inError = match !== null || /^error TS\d+:/.test(line);
    if (match) diagnostics.push({ file: match[1]!, line: Number(match[2]), column: Number(match[3]), code: match[4]!, message: match[5]! });
    else if (inError) global.push(line);
    else unexpected.push(line);
  }
  return { diagnostics, global, unexpected };
}

export function countErrors(diagnostics: Diagnostic[]): Baseline {
  const counts: Baseline = {};
  for (const { file, code } of diagnostics) { const codes = counts[file] ??= {}; codes[code] = (codes[code] ?? 0) + 1; }
  return counts;
}

/** `added`: more errors than the baseline allows. `removed`: fewer, so the baseline has to be lowered. */
export function compare(baseline: Baseline, current: Baseline): { added: Difference[]; removed: Difference[] } {
  const added: Difference[] = [], removed: Difference[] = [];
  for (const file of [...new Set([...Object.keys(baseline), ...Object.keys(current)])].sort()) {
    for (const code of [...new Set([...Object.keys(baseline[file] ?? {}), ...Object.keys(current[file] ?? {})])].sort()) {
      const difference = { file, code, baseline: baseline[file]?.[code] ?? 0, current: current[file]?.[code] ?? 0 };
      if (difference.current > difference.baseline) added.push(difference);
      else if (difference.current < difference.baseline) removed.push(difference);
    }
  }
  return { added, removed };
}

/** The baseline after an update: each count lowered to the current one. No count is raised and no entry is added. */
export function lowered(baseline: Baseline, current: Baseline): Baseline {
  const result: Baseline = {};
  for (const file of Object.keys(baseline).sort()) {
    for (const code of Object.keys(baseline[file]!).sort()) {
      const count = Math.min(baseline[file]![code]!, current[file]?.[code] ?? 0);
      if (count > 0) (result[file] ??= {})[code] = count;
    }
  }
  return result;
}

/**
 * Runs the compiler on the project in `project` (a directory with a tsconfig.json). Paths in its output are relative to that directory.
 * The directory is resolved first: through a symlink (macOS's own temporary directory is one) the compiler's working directory
 * and `-p` would name it differently, and every path would come out as a `../../` climb that matches no baseline entry.
 */
export function runCompiler(project: string, compiler = COMPILER): { exitCode: number | null; output: string } {
  try {
    const directory = realpathSync(project);
    const run = Bun.spawnSync([process.execPath, compiler, "-p", directory, "--pretty", "false"], { cwd: directory, stdout: "pipe", stderr: "pipe" });
    return { exitCode: run.exitCode, output: `${run.stdout.toString()}${run.stderr.toString()}` };
  } catch (error) { return { exitCode: null, output: error instanceof Error ? error.message : String(error) }; }
}

/**
 * Problems that fail the check, one per line, and the error counts found. No problems means the project matches the baseline.
 * A compiler that cannot run, exits with anything but 0 (clean) or 1 (errors reported), reports nothing it was expected to
 * report, or prints a line that is not an error report is a problem (`usable` is false): an unreadable result never passes,
 * also when the errors it did print are all ones the baseline accepts. `newErrors` says whether a usable run reported an
 * error the baseline does not allow: one in the configuration (never allowed, and not counted in `current`), or more of a
 * code in a file than the baseline holds.
 */
export function check(project: string, baseline: Baseline, compiler = COMPILER): { problems: string[]; current: Baseline; stale: boolean; usable: boolean; newErrors: boolean } {
  const { exitCode, output } = runCompiler(project, compiler), { diagnostics, global, unexpected } = parseOutput(output);
  const configuration = [...global, ...diagnostics.filter(inConfiguration).map(({ file, line, column, code, message }) => `${file}(${line},${column}): error ${code}: ${message}`)];
  const current = countErrors(diagnostics.filter(diagnostic => !inConfiguration(diagnostic))), reported = diagnostics.length + global.length;
  if ((exitCode !== 0 && exitCode !== 1) || (exitCode === 1) !== (reported > 0) || unexpected.length > 0) {
    return { problems: [`The TypeScript compiler did not give a usable result (exit code ${exitCode}). Run "bun install" if it is not installed.`, ...output.split(/\r?\n/).filter(Boolean)], current, stale: false, usable: false, newErrors: false };
  }
  const { added, removed } = compare(baseline, current), problems = [...configuration];
  if (configuration.length) problems.push("The baseline cannot accept an error in the compiler's configuration: fix it.");
  for (const { file, code, baseline: allowed, current: found } of added) {
    problems.push(`${file}: ${found} ${code} ${found === 1 ? "error" : "errors"}, the baseline allows ${allowed}. Fix the new one:`);
    for (const diagnostic of diagnostics) if (diagnostic.file === file && diagnostic.code === code) problems.push(`  ${file}(${diagnostic.line},${diagnostic.column}): ${diagnostic.message}`);
  }
  for (const { file, code, baseline: allowed, current: found } of removed) problems.push(`${file}: ${found} ${code} ${found === 1 ? "error" : "errors"}, the baseline still allows ${allowed}. Run "bun run typecheck --update" and commit the lowered baseline.`);
  return { problems, current, stale: removed.length > 0, usable: true, newErrors: configuration.length + added.length > 0 };
}

/**
 * The baseline `--update` should write. `lowered` only when two compiler runs in a row report the same errors: a single run
 * that lost part of its output would erase allowances for errors that are still there. `refused` when the runs disagree.
 * `blocked` when the compiler reports an error the baseline does not allow: a broken configuration (a missing type package,
 * a mistyped option) can stop the compiler from reporting errors that are still there, so nothing is lowered until the
 * only thing wrong is the stale baseline. A baseline entry for a configuration file does not change that.
 */
export function update(project: string, baseline: Baseline, compiler = COMPILER): { baseline: Baseline; outcome: "unchanged" | "lowered" | "refused" | "blocked" } {
  const first = check(project, baseline, compiler);
  if (!first.stale) return { baseline, outcome: "unchanged" };
  if (first.newErrors) return { baseline, outcome: "blocked" };
  const second = check(project, baseline, compiler), { added, removed } = compare(first.current, second.current);
  if (!second.usable || second.newErrors || added.length > 0 || removed.length > 0) return { baseline, outcome: "refused" };
  return { baseline: lowered(baseline, first.current), outcome: "lowered" };
}

export const readBaseline = (path = BASELINE_PATH): Baseline => JSON.parse(readFileSync(path, "utf8"));

if (import.meta.main) {
  let baseline = readBaseline();
  if (Bun.argv.includes("--update")) {
    const result = update(ROOT, baseline);
    if (result.outcome === "lowered") { baseline = result.baseline; writeFileSync(BASELINE_PATH, JSON.stringify(baseline, null, 2) + "\n"); console.log("Lowered scripts/typecheck-baseline.json."); }
    else if (result.outcome === "refused") console.error("Did not lower scripts/typecheck-baseline.json: two compiler runs in a row reported different errors.");
    else if (result.outcome === "blocked") console.error("Did not lower scripts/typecheck-baseline.json: the compiler reports errors the baseline does not allow. Fix those first, then run the update again.");
  }
  const { problems, current } = check(ROOT, baseline);
  const total = Object.values(current).flatMap(codes => Object.values(codes)).reduce((sum, count) => sum + count, 0);
  if (problems.length) { console.error(problems.join("\n")); process.exitCode = 1; }
  else console.log(total ? `Type check passed: no new errors (${total} known ${total === 1 ? "error" : "errors"} remain in the baseline).` : "Type check passed: no errors.");
}
