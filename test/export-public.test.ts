import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { exportPublic, parseArgs, scanTexts, stageForScan } from "../scripts/export-public.ts";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
const git = (cwd: string, ...args: string[]) => {
  const run = Bun.spawnSync(["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return run.stdout.toString();
};
async function repo(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "export-test-")); dirs.push(dir);
  git(dir, "init", "-q");
  for (const [path, text] of Object.entries(files)) { await mkdir(dirname(join(dir, path)), { recursive: true }); await writeFile(join(dir, path), text); }
  git(dir, "add", "-A"); git(dir, "commit", "-qm", "init");
  return dir;
}
/** ASCII text as UTF-16 or UTF-32 would store it: every character padded to `width` bytes with NUL bytes, after or before it. */
const wide = (text: string, width: number, bigEndian = false) => [...text].map(char => bigEndian ? "\0".repeat(width - 1) + char : char + "\0".repeat(width - 1)).join("");
const pkg = (extra: Record<string, unknown>) => JSON.stringify({ name: "x", private: true, type: "module", ...extra }, null, 2) + "\n";

test("exports code paths, keeps the public identity and public-owned docs, and deletes files removed in dash", async () => {
  const dash = await repo({ ".export-deny": "secret-host\n", "src/a.ts": "export const a = 1;\n", "agy-plugin/plugin.json": "{\"name\":\"dash\"}\n", "docs/spec/private.md": "private\n",
    "README.md": "dash readme\n", "package.json": pkg({ name: "dash-private", repository: "private/dash", dependencies: { y: "1" } }) });
  const omd = await repo({ "src/a.ts": "old\n", "src/gone.ts": "stale\n", "README.md": "public readme\n", "LICENSE": "MIT\n",
    "package.json": pkg({ name: "oh-my-dash", license: "MIT", version: "0.1.0" }) });
  const changed = await exportPublic({ ...parseArgs(["--target", omd]), repo: dash });
  expect(await readFile(join(omd, "src/a.ts"), "utf8")).toBe("export const a = 1;\n");
  expect(await readFile(join(omd, "agy-plugin/plugin.json"), "utf8")).toBe("{\"name\":\"dash\"}\n");
  await expect(stat(join(omd, "src/gone.ts"))).rejects.toThrow();
  await expect(stat(join(omd, "docs/spec/private.md"))).rejects.toThrow();
  expect(await readFile(join(omd, "README.md"), "utf8")).toBe("public readme\n");
  const published = JSON.parse(await readFile(join(omd, "package.json"), "utf8"));
  expect([published.name, published.license, published.version, published.dependencies]).toEqual(["oh-my-dash", "MIT", "0.1.0", { y: "1" }]);
  expect(Object.keys(published)).toEqual(["name", "private", "type", "license", "version", "dependencies"]);
  expect(changed.some(line => line.endsWith("src/gone.ts"))).toBe(true);
});

test("the agent skill under skills/ is exported with the code", async () => {
  const dash = await repo({ ".export-deny": "secret-host\n", "skills/dash/SKILL.md": "---\nname: dash\n---\nRead-only.\n", "src/a.ts": "export {};\n", "package.json": pkg({ name: "dash-private" }) });
  const omd = await repo({ "src/a.ts": "old\n", "package.json": pkg({ name: "oh-my-dash" }) });
  await exportPublic({ ...parseArgs(["--target", omd]), repo: dash });
  expect(await readFile(join(omd, "skills/dash/SKILL.md"), "utf8")).toBe("---\nname: dash\n---\nRead-only.\n");
});

test("a private identifier or tailnet address blocks the export before the target is touched", async () => {
  // The tailnet-range address is assembled at runtime so this file passes its own export check.
  for (const leak of ["const hub = 'Secret-Host.example';\n", `const peer = '${["100", "101", "2", "3"].join(".")}';\n`]) {
    const dash = await repo({ ".export-deny": "# comment\nsecret-host\n", "src/a.ts": leak, "package.json": pkg({}) });
    const omd = await repo({ "src/a.ts": "old\n", "package.json": pkg({ name: "oh-my-dash" }) });
    await expect(exportPublic({ ...parseArgs(["--target", omd]), repo: dash })).rejects.toThrow("src/a.ts:1");
    expect(await readFile(join(omd, "src/a.ts"), "utf8")).toBe("old\n");
    expect(git(omd, "status", "--porcelain")).toBe("");
  }
});

test("identifiers in binary files or file paths, and target symlinks, block the export", async () => {
  const binary = "\u0000\u0001secret-host\u0000";
  // Windows PowerShell 5 writes redirected output as UTF-16, so a script or note saved that way must be scanned as text too.
  const note = "# setup\n$hub = \"Secret-Host.example\"\n";
  for (const files of ([{ "public/logo.bin": binary }, { "src/secret-host.ts": "export {};\n" }, { "scripts/setup.ps1": wide(note, 2) },
    { "scripts/setup.ps1": wide(note, 2, true) }, { "scripts/setup.ps1": wide(note, 4) }] as Record<string, string>[])) {
    const dash = await repo({ ".export-deny": "secret-host\n", "package.json": pkg({}), ...files });
    const omd = await repo({ "src/a.ts": "old\n", "package.json": pkg({ name: "oh-my-dash" }) });
    await expect(exportPublic({ ...parseArgs(["--target", omd]), repo: dash })).rejects.toThrow("private identifiers");
    expect(git(omd, "status", "--porcelain")).toBe("");
  }
  const dash = await repo({ ".export-deny": "secret-host\n", "src/a.ts": "new\n", "package.json": pkg({}) });
  const omd = await repo({ "src/b.ts": "old\n", "package.json": pkg({ name: "oh-my-dash" }) });
  await symlink("/etc/hosts", join(omd, "src/a.ts")); git(omd, "add", "-A"); git(omd, "commit", "-qm", "link");
  await expect(exportPublic({ ...parseArgs(["--target", omd]), repo: dash })).rejects.toThrow("symlinks under export paths: src/a.ts");
});

test("a file with NUL bytes is scanned as it is and again without them", () => {
  const bytes = (text: string) => new TextEncoder().encode(text);
  expect(scanTexts(bytes("plain text\n"))).toEqual(["plain text\n"]);
  expect(scanTexts(bytes(wide("ab\ncd", 2)))).toEqual(["a\0b\0\n\0c\0d\0", "ab\ncd"]);
  // Bytes that are not valid UTF-8 survive in the latin1 reading, so ASCII beside them still matches.
  expect(scanTexts(new Uint8Array([0, 0xff, 0x68, 0x69]))).toEqual(["\0\u00ffhi", "\u00ffhi"]);
});

test("the copy without NUL bytes never replaces a file that gitleaks has to scan", async () => {
  const root = await mkdtemp(join(tmpdir(), "dash-stage-")); dirs.push(root);
  const file = (text: string) => ({ bytes: new TextEncoder().encode(text), mode: "100644" });
  // Each plain file sits where a shared directory would put the stripped copy of "x".
  await stageForScan(root, new Map([["x", file(wide("wide\n", 2))], ["without-nul/x", file("plain\n")], ["__without-nul__/x", file("plain too\n")]]));
  expect(await readFile(join(root, "as-exported/x"), "utf8")).toBe(wide("wide\n", 2));
  expect(await readFile(join(root, "as-exported/without-nul/x"), "utf8")).toBe("plain\n");
  expect(await readFile(join(root, "as-exported/__without-nul__/x"), "utf8")).toBe("plain too\n");
  expect(await readFile(join(root, "without-nul/x"), "utf8")).toBe("wide\n");
  expect(await stat(join(root, "without-nul/without-nul")).catch(() => null)).toBeNull();
});

test("a gitleaks finding blocks the export and a dirty target is refused", async () => {
  // Synthetic credential assembled at runtime so this file never holds a literal secret.
  const key = ["AKIA", "Q3EGOVFTXYZ7ABCD"].join(""), secret = ["wJalrXUtnFEMI", "K7MDENGbPxRfiCYEXAMPLEKEYzz"].join("/");
  const dash = await repo({ ".export-deny": "secret-host\n", "src/a.ts": `export const aws = { id: "${key}", secret: "${secret}" };\n`, "package.json": pkg({}) });
  const omd = await repo({ "src/a.ts": "old\n", "package.json": pkg({ name: "oh-my-dash" }) });
  await expect(exportPublic({ ...parseArgs(["--target", omd]), repo: dash })).rejects.toThrow("gitleaks blocked");
  expect(await readFile(join(omd, "src/a.ts"), "utf8")).toBe("old\n");
  // The same credential in a file saved as UTF-16, which gitleaks does not read as text.
  const utf16 = await repo({ ".export-deny": "secret-host\n", "scripts/keys.ps1": wide(`$aws = @{ id = "${key}"; secret = "${secret}" }\n`, 2), "package.json": pkg({}) });
  await expect(exportPublic({ ...parseArgs(["--target", omd]), repo: utf16 })).rejects.toThrow("gitleaks blocked");
  expect(git(omd, "status", "--porcelain")).toBe("");
  await writeFile(join(omd, "stray.txt"), "x");
  await expect(exportPublic({ ...parseArgs(["--target", omd]), repo: dash })).rejects.toThrow("not clean");
});

test("dry run reports files without writing, and arguments are validated", async () => {
  const dash = await repo({ ".export-deny": "secret-host\n", "src/a.ts": "new\n", "package.json": pkg({}) });
  const omd = await repo({ "src/a.ts": "old\n", "package.json": pkg({ name: "oh-my-dash" }) });
  expect(await exportPublic({ ...parseArgs(["--target", omd, "--dry-run"]), repo: dash })).toEqual(expect.arrayContaining(["src/a.ts", "package.json"]));
  expect(await readFile(join(omd, "src/a.ts"), "utf8")).toBe("old\n");
  expect(() => parseArgs([])).toThrow("--target");
  expect(() => parseArgs(["--target"])).toThrow("requires a value");
  expect(() => parseArgs(["--target", "x", "--bogus"])).toThrow("Unknown option");
});

test("--include-docs exports generic README and runbook while never exporting docs/private, and retained target docs are scanned", async () => {
  const dash = await repo({
    ".export-deny": "secret-host\n",
    "src/a.ts": "export const a = 2;\n",
    "README.md": "generic public readme\n",
    "docs/runbook.md": "generic public runbook\n",
    "docs/private/hub-runbook.md": "secret-host private hub runbook\n",
    "package.json": pkg({}),
  });
  const leakyOmd = await repo({ "src/a.ts": "old\n", "README.md": "leaked secret-host\n", "package.json": pkg({ name: "oh-my-dash" }) });
  await expect(exportPublic({ ...parseArgs(["--target", leakyOmd]), repo: dash })).rejects.toThrow("README.md:1");
  expect(await readFile(join(leakyOmd, "src/a.ts"), "utf8")).toBe("old\n");

  await exportPublic({ ...parseArgs(["--target", leakyOmd, "--include-docs"]), repo: dash });
  expect(await readFile(join(leakyOmd, "README.md"), "utf8")).toBe("generic public readme\n");
  expect(await readFile(join(leakyOmd, "docs/runbook.md"), "utf8")).toBe("generic public runbook\n");
  await expect(stat(join(leakyOmd, "docs/private/hub-runbook.md"))).rejects.toThrow();
});
