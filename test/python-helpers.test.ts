import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The Claude hook helpers are Python and their unit tests are unittest files. Running them here puts them in the
// `bun test` gate; the minimum counts stop a file that loads no tests from passing.
const suites = [
  ["autopilot_fence_helper.py", 7],
  ["autopilot_dialog_helper.py", 9],
] as const;

const home = await mkdtemp(join(tmpdir(), "dash-python-helpers-"));
afterAll(() => rm(home, { recursive: true, force: true }));

for (const [file, minimum] of suites) {
  test(`python unit tests pass: ${file}`, async () => {
    // Run as a script, not with -m unittest: that turns the path into the module name test.<file>, which resolves to
    // the standard library test package on interpreters that ship it.
    const proc = Bun.spawn(["python3", join(import.meta.dir, file), "-v"], {
      stdout: "ignore",
      stderr: "pipe",
      env: { ...process.env, HOME: home, XDG_STATE_HOME: join(home, "state"), PYTHONDONTWRITEBYTECODE: "1" },
    });
    const [report, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    const ran = Number(/^Ran (\d+) tests? in /m.exec(report)?.[1] ?? -1);
    expect({ code, report: code === 0 ? "" : report.slice(-4000) }).toEqual({ code: 0, report: "" });
    expect(ran).toBeGreaterThanOrEqual(minimum);
    expect(report).toMatch(/^OK$/m);
  }, 120_000);
}
