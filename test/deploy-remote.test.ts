import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { updateRemoteOmpEnv } from "../scripts/configure-remote-omp-env.ts";

let scratch: string;

beforeEach(async () => {
  scratch = await mkdtemp(join(process.cwd(), ".tmp-dash-deploy-remote-"));
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

describe("remote OMP environment", () => {
  test("replaces one marked block, preserves other lines and existing permissions", async () => {
    const file = join(scratch, ".zshenv.local");
    const zshenv = join(scratch, ".zshenv");
    const original = "export KEEP_ME=1\n# unrelated local setting\n";
    const originalZshenv = "export PATH=/usr/bin:/bin\n";
    await writeFile(file, original);
    await chmod(file, 0o640);
    await writeFile(zshenv, originalZshenv);
    await chmod(zshenv, 0o640);

    const settings = { url: "https://hub.example/ingest/omp", host: "WORKSTATION", zshenv };
    expect(await updateRemoteOmpEnv(file, settings)).toBe(true);
    const first = await readFile(file, "utf8");
    const firstZshenv = await readFile(zshenv, "utf8");
    expect(first).toContain(original);
    expect(first).toContain("export DASH_URL='https://hub.example/ingest/omp'");
    expect(first).toContain("export DASH_HOST='WORKSTATION'");
    expect(first.split("# >>> dash remote omp >>>")).toHaveLength(2);
    expect(firstZshenv).toContain(originalZshenv);
    expect(firstZshenv).toContain("[[ -r \"$HOME/.zshenv.local\" ]] && source \"$HOME/.zshenv.local\"");
    expect(await (await stat(file)).mode & 0o777).toBe(0o640);
    expect(await (await stat(zshenv)).mode & 0o777).toBe(0o640);
    const localInode = (await stat(file)).ino;
    const zshenvInode = (await stat(zshenv)).ino;

    expect(await updateRemoteOmpEnv(file, settings)).toBe(false);
    expect(await readFile(file, "utf8")).toBe(first);
    expect(await readFile(zshenv, "utf8")).toBe(firstZshenv);
    expect((await stat(file)).ino).toBe(localInode);
    expect((await stat(zshenv)).ino).toBe(zshenvInode);
    expect(await updateRemoteOmpEnv(file, { ...settings, host: "new-host" })).toBe(true);
    const replaced = await readFile(file, "utf8");
    expect(replaced.split("# >>> dash remote omp >>>")).toHaveLength(2);
    expect(replaced).toContain("export DASH_HOST='new-host'");
    expect(replaced).not.toContain("export DASH_HOST='WORKSTATION'");

    expect(await updateRemoteOmpEnv(file, { uninstall: true, zshenv })).toBe(true);
    expect(await readFile(file, "utf8")).toBe(original);
    expect(await readFile(zshenv, "utf8")).toBe(originalZshenv);
  });

  test("creates missing zshenv.local with mode 600 and zshenv with mode 644", async () => {
    const file = join(scratch, ".zshenv.local");
    const zshenv = join(scratch, ".zshenv");
    await updateRemoteOmpEnv(file, { url: "https://hub.example/ingest/omp", host: "peer1", zshenv });
    expect(await (await stat(file)).mode & 0o777).toBe(0o600);
    expect(await (await stat(zshenv)).mode & 0o777).toBe(0o644);
  });

  test("does not append a loader when a bootstrap-style source line already exists", async () => {
    const file = join(scratch, ".zshenv.local");
    const zshenv = join(scratch, ".zshenv");
    const bootstrap = "[[ -r \"$HOME/.zshenv.local\" ]] && source \"$HOME/.zshenv.local\"\n";
    await writeFile(zshenv, bootstrap);
    const inode = (await stat(zshenv)).ino;

    expect(await updateRemoteOmpEnv(file, { url: "https://hub.example/ingest/omp", host: "peer1", zshenv })).toBe(true);
    expect(await readFile(zshenv, "utf8")).toBe(bootstrap);
    expect((await stat(zshenv)).ino).toBe(inode);
  });

  test("appends a loader when the only source-looking line is commented out", async () => {
    const file = join(scratch, ".zshenv.local");
    const zshenv = join(scratch, ".zshenv");
    const comment = "# source \"$HOME/.zshenv.local\"\n";
    await writeFile(zshenv, comment);

    expect(await updateRemoteOmpEnv(file, { url: "https://hub.example/ingest/omp", host: "peer1", zshenv })).toBe(true);
    const result = await readFile(zshenv, "utf8");
    expect(result).toContain(comment);
    expect(result.split("# >>> dash zshenv.local loader >>>")).toHaveLength(2);
  });

  test("uninstall removes only the Dash loader block and keeps a pre-existing source line", async () => {
    const file = join(scratch, ".zshenv.local");
    const zshenv = join(scratch, ".zshenv");
    const sourceLine = ". \"$HOME/.zshenv.local\" # bootstrap source\n";
    const contents = `${sourceLine}# keep this setting\n# >>> dash zshenv.local loader >>>\n[[ -r \"$HOME/.zshenv.local\" ]] && source \"$HOME/.zshenv.local\"\n# <<< dash zshenv.local loader <<<\n`;
    await writeFile(zshenv, contents);

    expect(await updateRemoteOmpEnv(file, { uninstall: true, zshenv })).toBe(true);
    expect(await readFile(zshenv, "utf8")).toBe(`${sourceLine}# keep this setting\n`);
  });

  test("rejects a dangling zshenv.local symlink without replacing it", async () => {
    const file = join(scratch, ".zshenv.local");
    const target = join(scratch, "missing-local-target");
    const zshenv = join(scratch, ".zshenv");
    await symlink(target, file);

    await expect(updateRemoteOmpEnv(file, { url: "https://hub.example/ingest/omp", host: "peer1", zshenv }))
      .rejects.toThrow(`Dangling symlink at ${file}`);
    expect((await lstat(file)).isSymbolicLink()).toBe(true);
    await expect(stat(target)).rejects.toThrow();
    await expect(stat(zshenv)).rejects.toThrow();
  });

  test("rejects a dangling zshenv symlink without writing either path", async () => {
    const file = join(scratch, ".zshenv.local");
    const zshenv = join(scratch, ".zshenv");
    const target = join(scratch, "missing-zshenv-target");
    await symlink(target, zshenv);

    await expect(updateRemoteOmpEnv(file, { url: "https://hub.example/ingest/omp", host: "peer1", zshenv }))
      .rejects.toThrow(`Dangling symlink at ${zshenv}`);
    expect((await lstat(zshenv)).isSymbolicLink()).toBe(true);
    await expect(stat(target)).rejects.toThrow();
    await expect(stat(file)).rejects.toThrow();
  });

  test("CLI accepts --file and --zshenv path overrides", async () => {
    const file = join(scratch, ".custom-zshenv.local");
    const zshenv = join(scratch, ".custom-zshenv");
    const proc = Bun.spawn([
      process.execPath,
      "run",
      join(process.cwd(), "scripts/configure-remote-omp-env.ts"),
      "--file", file,
      "--zshenv", zshenv,
      "--url", "https://hub.example/ingest/omp",
      "--host", "peer1",
    ], { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    expect(exitCode).toBe(0);
    expect(stdout + stderr).toContain(file);
    expect(await readFile(file, "utf8")).toContain("export DASH_HOST='peer1'");
    expect(await readFile(zshenv, "utf8")).toContain("# >>> dash zshenv.local loader >>>");
  });
});

describe("deploy-remote.sh", () => {
  test("requires an explicit hub before remote access but permits uninstall without one", async () => {
    const fakeBin = join(scratch, "bin");
    const sshMarker = join(scratch, "ssh-called");
    await mkdir(fakeBin, { recursive: true });
    await writeFile(join(fakeBin, "ssh"), `#!/bin/sh\nprintf called > '${sshMarker}'\n`);
    await chmod(join(fakeBin, "ssh"), 0o755);

    const run = async (args: string[], hub: string) => {
      const proc = Bun.spawn([
        "/bin/bash", join(process.cwd(), "scripts/deploy-remote.sh"),
        "user@192.0.2.10", "workstation", ...args,
      ], {
        cwd: process.cwd(),
        env: { ...process.env, DASH_HUB: hub, PATH: `${fakeBin}:${process.env.PATH ?? ""}` },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { output: stdout + stderr, exitCode };
    };

    const missingHubInstall = await run(["--apply"], "");
    expect(missingHubInstall.exitCode).toBe(2);
    expect(missingHubInstall.output).toContain("DASH_HUB is required");
    let sshWasCalled = false;
    try { await stat(sshMarker); sshWasCalled = true; }
    catch { /* A missing hub must fail before attempting remote access. */ }
    expect(sshWasCalled).toBe(false);

    const install = await run([], "hub.example:4777");
    expect(install.exitCode).toBe(0);
    expect(install.output).toContain("https://hub.example:4777/ingest/omp");

    const uninstall = await run(["--uninstall"], "");
    expect(uninstall.exitCode).toBe(0);
    expect(sshWasCalled).toBe(false);
  });

  // Runs the script with --apply against a fake ssh that records each remote command, then executes the recorded
  // Claude hook command under a fake zsh and bun, so the test sees the installer argv the remote machine would get.
  async function installerRuns(options: string[]) {
    const fakeBin = join(scratch, "bin");
    const home = join(scratch, "home");
    const sshLog = join(scratch, "ssh-commands");
    const bunLog = join(scratch, "bun-argv");
    await mkdir(fakeBin, { recursive: true });
    await mkdir(join(home, ".local/share/dash"), { recursive: true });
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(join(home, ".claude/settings.canonical.json"), "{}\n");
    await writeFile(join(fakeBin, "ssh"), `#!/bin/sh\ncat >/dev/null\nprintf '%s\\0' "$2" >> '${sshLog}'\n`);
    await writeFile(join(fakeBin, "zsh"), `#!/bin/sh\nshift\nexec /bin/sh -c "$1"\n`);
    await writeFile(join(fakeBin, "bun"), `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done >> '${bunLog}'\nprintf '%s\\n' '--end--' >> '${bunLog}'\n`);
    for (const tool of ["ssh", "zsh", "bun"]) await chmod(join(fakeBin, tool), 0o755);
    const env = { ...process.env, DASH_HUB: "hub.example:4777", HOME: home, PATH: `${fakeBin}:${process.env.PATH ?? ""}` };

    const deploy = Bun.spawn(["/bin/bash", join(process.cwd(), "scripts/deploy-remote.sh"),
      "user@192.0.2.10", "workstation", "--apply", ...options], { cwd: process.cwd(), env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [, stderr, exitCode] = await Promise.all([
      new Response(deploy.stdout).text(), new Response(deploy.stderr).text(), deploy.exited]);
    expect(exitCode).toBe(0);

    const commands = (await readFile(sshLog, "utf8")).split("\0").filter(Boolean);
    const claude = commands.filter((command) => command.includes("install-claude-hooks.ts"));
    expect(claude).toHaveLength(1);
    const remote = Bun.spawn(["/bin/sh", "-c", claude[0]!], { cwd: home, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    expect(await remote.exited).toBe(0);
    const runs = (await readFile(bunLog, "utf8")).split("--end--\n").filter(Boolean).map((run) => run.trimEnd().split("\n"));
    return { runs, stderr };
  }

  const base = ["run", "scripts/install-claude-hooks.ts"];
  const connection = ["--url", "https://hub.example:4777/ingest/claude", "--reply-base", "https://hub.example:4777", "--host", "workstation"];

  test("passes Claude hook options to both installer runs on the remote machine", async () => {
    const options = ["--remote-approvals", "--approval-timeout-ms", "600000", "--remote-questions",
      "--question-timeout-ms", "90000", "--no-reply", "--autopilot", "--usage"];
    const { runs, stderr } = await installerRuns(options);
    expect(runs).toHaveLength(2);
    expect(runs[0]).toEqual([...base, ...connection, ...options]);
    expect(runs[1]!.slice(0, 2)).toEqual(base);
    expect(runs[1]![2]).toBe("--settings");
    expect(runs[1]![3]!.endsWith("/.claude/settings.canonical.json")).toBe(true);
    expect(runs[1]!.slice(4)).toEqual([...connection, ...options]);
    expect(stderr).not.toContain("no Claude hook options given");
  });

  test("without options it installs the plain hooks and says opt-ins are not kept", async () => {
    const { runs, stderr } = await installerRuns([]);
    expect(runs).toHaveLength(2);
    expect(runs[0]).toEqual([...base, ...connection]);
    expect(runs[1]!.slice(4)).toEqual(connection);
    expect(stderr).toContain("no Claude hook options given");
    expect(stderr).toContain("workstation's Claude hooks are reinstalled without remote questions, remote approvals or autopilot");
    expect(stderr).toContain("and without usage telemetry");
  });

  test("refuses options it does not forward before contacting the remote machine", async () => {
    const fakeBin = join(scratch, "bin");
    const sshMarker = join(scratch, "ssh-called");
    await mkdir(fakeBin, { recursive: true });
    await writeFile(join(fakeBin, "ssh"), `#!/bin/sh\nprintf called > '${sshMarker}'\n`);
    await chmod(join(fakeBin, "ssh"), 0o755);
    const cases: Array<[string[], string]> = [
      [["--python3", "/usr/bin/python3"], "Usage:"],
      [["--remote-approvals;", "--apply"], "Usage:"],
      [["--approval-timeout-ms"], "--approval-timeout-ms needs a whole number of milliseconds"],
      [["--approval-timeout-ms", "--apply"], "--approval-timeout-ms needs a whole number of milliseconds"],
      [["--question-timeout-ms", "9e4"], "--question-timeout-ms needs a whole number of milliseconds"],
      [["--question-timeout-ms", "1;id"], "--question-timeout-ms needs a whole number of milliseconds"],
      [["--autopilot-dialogs", "--remote-questions", "--apply"], "--autopilot-dialogs cannot be combined with --remote-questions"],
      [["--uninstall", "--remote-approvals", "--apply"], "Claude hook options do not apply to --uninstall"],
      [["--uninstall", "--usage", "--apply"], "Claude hook options do not apply to --uninstall"],
    ];
    for (const [args, message] of cases) {
      const proc = Bun.spawn(["/bin/bash", join(process.cwd(), "scripts/deploy-remote.sh"), "user@192.0.2.10", "workstation", ...args], {
        cwd: process.cwd(),
        env: { ...process.env, DASH_HUB: "hub.example:4777", PATH: `${fakeBin}:${process.env.PATH ?? ""}` },
        stdin: "ignore", stdout: "pipe", stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      expect({ args, exitCode }).toEqual({ args, exitCode: 2 });
      expect(stdout + stderr).toContain(message);
    }
    let sshWasCalled = false;
    try { await stat(sshMarker); sshWasCalled = true; }
    catch { /* Every refusal must happen before remote access. */ }
    expect(sshWasCalled).toBe(false);
  });
});
