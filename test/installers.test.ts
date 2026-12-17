import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir, chmod, lstat, realpath, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { mergeSettings, parseArgs as parseClaudeArgs, updateSettings as updateClaudeSettings } from "../scripts/install-claude-hooks.ts";
import { install as installOmp, parseArgs as ompArgs } from "../scripts/install-omp-extension.ts";

let scratch: string;
let settings: string;
const original = {
  model: "synthetic-model",
  permissions: { allow: ["Read(/synthetic/**)"] },
  hooks: {
    PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "synthetic unrelated command", timeout: 17 }] }],
    SessionStart: [{ hooks: [{ type: "command", command: "synthetic startup" }] }],
    UserPromptSubmit: [{ hooks: [{ type: "command", command: "synthetic prompt hook" }] }],
  },
};

beforeEach(async () => {
  scratch = await mkdtemp(join(process.cwd(), ".tmp-dash-installers-"));
  settings = join(scratch, "settings.json");
  await writeFile(settings, `${JSON.stringify(original, null, 2)}\n`);
});
afterEach(async () => { await rm(scratch, { recursive: true, force: true }); });

// The installer's default paths are under the real home directory, and Bun's homedir() ignores a HOME changed at run
// time. So every call made here names all of its paths inside the scratch directory; flags given later replace these.
const claudeArgs = (argv: string[]) => parseClaudeArgs(["--settings", settings,
  "--reply-script", join(scratch, "default scripts", "reply-wait.sh"),
  "--question-helper", join(scratch, "default scripts", "claude-question.py"),
  "--approval-helper", join(scratch, "default scripts", "claude-approval.py"),
  "--autopilot-dialog-helper", join(scratch, "default scripts", "claude-autopilot-dialog.py"),
  "--autopilot-fence-helper", join(scratch, "default scripts", "claude-autopilot-fence.py"), ...argv]);
const updateSettings = (options: Parameters<typeof updateClaudeSettings>[0]) => {
  for (const path of [options.settings, options.replyScript, options.questionHelper, options.approvalHelper, options.autopilotDialogHelper, options.autopilotFenceHelper])
    expect(path.startsWith(`${scratch}/`)).toBe(true);
  return updateClaudeSettings(options);
};

const args = () => claudeArgs(["--settings", settings, "--url", "http://127.0.0.1:4777/ingest/claude",
  "--host", "synthetic-host", "--question-helper", join(scratch, "question helper.py")]);
type HookGroups = Record<string, Array<{ matcher?: string; hooks: Array<{ type: string; command: string; timeout?: number; async?: boolean; asyncRewake?: boolean }> }>>;
const settingsDoc = async () => JSON.parse(await readFile(settings, "utf8")) as Omit<typeof original, "hooks"> & { hooks: HookGroups };
const backups = async () => (await readdir(scratch)).filter((file) => file.startsWith("settings.json.bak-dash-"));

describe("Claude hook installer", () => {
  test("install adds ten dash groups with a separate async Stop rewake group", async () => {
    await updateSettings(args());
    const hooks = (await settingsDoc()).hooks;
    const dash = Object.entries(hooks).flatMap(([event, groups]) => groups.filter((group) => group.hooks.some((hook) => hook.command.includes("# dash-hook"))).map((group) => ({ event, group })));
    expect(dash).toHaveLength(10);
    for (const { group } of dash) {
      const ingest = group.hooks.find((hook) => hook.command.includes("X-Dash-Kind:"));
      if (ingest) {
        expect(group.hooks).toHaveLength(1);
        expect(ingest).toMatchObject({ type: "command", async: true, timeout: 5 });
        expect(ingest.command).toContain("# dash-hook");
      }
    }
    const stop = hooks.Stop.at(-1)!;
    expect(stop.hooks).toHaveLength(1);
    expect(stop.hooks[0]).toEqual({ type: "command", async: true, asyncRewake: true, timeout: 21600, command: `/bin/sh '${args().replyScript}' 'http://127.0.0.1:4777' 'synthetic-host' '${args().python3}' # dash-hook` });
    expect(hooks.PreToolUse.at(-1)?.matcher).toBe("AskUserQuestion");
    expect(hooks.PostToolUse.at(-1)?.matcher).toBe("AskUserQuestion");
    expect(hooks.PreToolUse.some(group => group.hooks.some(hook => hook.command.includes("# dash-hook-question")))).toBe(false);
  });

  test("autopilot fence is opt-in and installs its cache dependencies beside the hook scripts", async () => {
    const scripts = join(scratch,"dash scripts");
    const helper = join(scripts,"claude-autopilot-fence.py");
    const replyScript = join(scripts,"reply-wait.sh");
    const unused = join(scratch,"unused dialog scripts");
    const optIn = claudeArgs(["--settings",settings,"--url","http://127.0.0.1:4777/ingest/claude",
      "--host","synthetic-host","--autopilot","--autopilot-fence-helper",helper,"--reply-script",replyScript,
      "--autopilot-dialog-helper",join(unused,"claude-autopilot-dialog.py")]);
    await updateSettings(optIn);
    expect((await readdir(scratch)).includes("unused dialog scripts")).toBe(false);
    const hooks = (await settingsDoc()).hooks as Record<string, Array<{ matcher?:string; hooks:Array<{command:string;timeout?:number;onFailure?:string}> }>>;
    const group = hooks.PreToolUse.find(item => item.hooks.some(hook => hook.command.includes("# dash-hook-autopilot-fence")));
    expect(group?.matcher).toBe(".*");
    // A fence hook that cannot start, crashes or times out must block the call; only the fence is a gate.
    expect(group?.hooks.map(hook => [hook.timeout, hook.onFailure, hook.command.includes(`'${helper}'`)])).toEqual([[5, "block", true]]);
    const otherHooks = Object.values(hooks).flat().flatMap(item => item.hooks).filter(hook => !hook.command.includes("# dash-hook-autopilot-fence"));
    expect(otherHooks.length).toBeGreaterThan(0);
    expect(otherHooks.filter(hook => "onFailure" in hook)).toEqual([]);
    expect(hooks.Stop.at(-1)?.hooks[0]?.command).toContain(`'${optIn.python3}'`);
    expect(await readFile(helper,"utf8")).toBe(await readFile(join(process.cwd(),"scripts/claude-autopilot-fence.py"),"utf8"));
    expect(await readFile(join(scripts,"autopilot_fence_cache.py"),"utf8"))
      .toBe(await readFile(join(process.cwd(),"scripts/autopilot_fence_cache.py"),"utf8"));
    expect((await lstat(helper)).mode & 0o777).toBe(0o700);
    await mkdir(unused);
    await writeFile(join(unused,"autopilot_fence_cache.py"),await readFile(join(process.cwd(),"scripts/autopilot_fence_cache.py")));
    await updateSettings({ ...optIn, uninstall:true });
    expect(await Bun.file(helper).exists()).toBe(false);
    expect(await Bun.file(join(scripts,"autopilot_fence_cache.py")).exists()).toBe(false);
    expect(await Bun.file(join(unused,"autopilot_fence_cache.py")).exists()).toBe(true);
    expect(await settingsDoc()).toEqual(original);
  });
  test("an install without the reply waiter puts no cache beside the reply script", async () => {
    const helper = join(scratch,"fence scripts","claude-autopilot-fence.py");
    const optIn = claudeArgs(["--url","http://127.0.0.1:4777/ingest/claude","--host","synthetic-host","--autopilot","--no-reply",
      "--autopilot-fence-helper",helper,"--reply-script",join(scratch,"reply scripts","reply-wait.sh")]);
    await updateSettings(optIn);
    expect(await Bun.file(join(scratch,"fence scripts","autopilot_fence_cache.py")).exists()).toBe(true);
    expect((await readdir(scratch)).includes("reply scripts")).toBe(false);
    await updateSettings({ ...optIn, uninstall:true });
    expect(await Bun.file(join(scratch,"fence scripts","autopilot_fence_cache.py")).exists()).toBe(false);
    expect(await settingsDoc()).toEqual(original);
  });
  test("a rerun gives a fence entry from an earlier install the failure setting", async () => {
    const scripts = join(scratch,"dash scripts");
    const optIn = claudeArgs(["--settings",settings,"--url","http://127.0.0.1:4777/ingest/claude","--host","synthetic-host",
      "--autopilot","--autopilot-fence-helper",join(scripts,"claude-autopilot-fence.py"),"--reply-script",join(scripts,"reply-wait.sh")]);
    await updateSettings(optIn);
    type Doc = { hooks:{ PreToolUse:Array<{ hooks:Array<{ command:string; onFailure?:string }> }> } };
    const fenceHooks = (doc:Doc) => doc.hooks.PreToolUse.flatMap(item => item.hooks).filter(hook => hook.command.includes("# dash-hook-autopilot-fence"));
    const earlier = await settingsDoc() as unknown as Doc;
    for (const hook of fenceHooks(earlier)) delete hook.onFailure;
    await writeFile(settings,JSON.stringify(earlier,null,2));
    expect((await updateSettings(optIn)).changed).toBe(true);
    expect(fenceHooks(await settingsDoc() as unknown as Doc).map(hook => hook.onFailure)).toEqual(["block"]);
    await updateSettings({ ...optIn, uninstall:true });
    expect(await settingsDoc()).toEqual(original);
  });

  test("dropping the dialog opt-in keeps the cache that the fence still imports", async () => {
    const scripts = join(scratch,"shared scripts");
    const paths = ["--url","http://127.0.0.1:4777/ingest/claude","--host","synthetic-host",
      "--autopilot-dialog-helper",join(scripts,"claude-autopilot-dialog.py"),
      "--autopilot-fence-helper",join(scripts,"claude-autopilot-fence.py"),"--reply-script",join(scripts,"reply-wait.sh")];
    await updateSettings(claudeArgs([...paths,"--autopilot-dialogs"]));
    await updateSettings(claudeArgs([...paths,"--autopilot"]));
    expect(await Bun.file(join(scripts,"claude-autopilot-dialog.py")).exists()).toBe(false);
    expect(await Bun.file(join(scripts,"claude-autopilot-fence.py")).exists()).toBe(true);
    expect(await Bun.file(join(scripts,"autopilot_fence_cache.py")).exists()).toBe(true);
  });
  test("dropping the dialog opt-in removes the cache from a dialog directory nothing else uses", async () => {
    const dialogs = join(scratch,"dialog only scripts");
    const scripts = join(scratch,"fence scripts");
    const paths = ["--url","http://127.0.0.1:4777/ingest/claude","--host","synthetic-host",
      "--autopilot-dialog-helper",join(dialogs,"claude-autopilot-dialog.py"),
      "--autopilot-fence-helper",join(scripts,"claude-autopilot-fence.py"),"--reply-script",join(scripts,"reply-wait.sh")];
    await updateSettings(claudeArgs([...paths,"--autopilot-dialogs"]));
    expect(await Bun.file(join(dialogs,"autopilot_fence_cache.py")).exists()).toBe(true);
    await updateSettings(claudeArgs([...paths,"--autopilot"]));
    expect(await Bun.file(join(dialogs,"claude-autopilot-dialog.py")).exists()).toBe(false);
    expect(await Bun.file(join(dialogs,"autopilot_fence_cache.py")).exists()).toBe(false);
    expect(await Bun.file(join(scripts,"claude-autopilot-fence.py")).exists()).toBe(true);
    expect(await Bun.file(join(scripts,"autopilot_fence_cache.py")).exists()).toBe(true);
    await updateSettings({ ...claudeArgs([...paths,"--autopilot"]), uninstall:true });
    expect(await Bun.file(join(scripts,"autopilot_fence_cache.py")).exists()).toBe(false);
    expect(await settingsDoc()).toEqual(original);
  });
  test("dropping the dialog opt-in keeps the cache beside a reply waiter in the dialog directory, unless the waiter goes too", async () => {
    const dialogs = join(scratch,"dialog and reply scripts");
    const paths = ["--url","http://127.0.0.1:4777/ingest/claude","--host","synthetic-host",
      "--autopilot-dialog-helper",join(dialogs,"claude-autopilot-dialog.py"),"--reply-script",join(dialogs,"reply-wait.sh"),
      "--autopilot-fence-helper",join(scratch,"fence scripts","claude-autopilot-fence.py")];
    await updateSettings(claudeArgs([...paths,"--autopilot-dialogs"]));
    await updateSettings(claudeArgs([...paths,"--autopilot"]));
    expect(await Bun.file(join(dialogs,"claude-autopilot-dialog.py")).exists()).toBe(false);
    expect(await Bun.file(join(dialogs,"autopilot_fence_cache.py")).exists()).toBe(true);
    await updateSettings(claudeArgs([...paths,"--autopilot-dialogs"]));
    await updateSettings(claudeArgs([...paths,"--autopilot","--no-reply"]));
    expect(await Bun.file(join(dialogs,"autopilot_fence_cache.py")).exists()).toBe(false);
    expect(await Bun.file(join(scratch,"fence scripts","autopilot_fence_cache.py")).exists()).toBe(true);
  });
  test("autopilot dialog opt-in also installs the deny fence and shared cache", async () => {
    const scripts = join(scratch,"dialog scripts");
    const dialogHelper = join(scripts,"claude-autopilot-dialog.py");
    const fenceHelper = join(scripts,"claude-autopilot-fence.py");
    const replyScript = join(scripts,"reply-wait.sh");
    const optIn = claudeArgs(["--settings",settings,"--url","http://127.0.0.1:4777/ingest/claude",
      "--host","synthetic-host","--autopilot-dialogs","--autopilot-dialog-helper",dialogHelper,
      "--autopilot-fence-helper",fenceHelper,"--reply-script",replyScript]);
    await updateSettings(optIn);
    const hooks = (await settingsDoc()).hooks as Record<string, Array<{ matcher?:string; hooks:Array<{command:string;timeout?:number}> }>>;
    expect(hooks.PreToolUse.some(item => item.hooks.some(hook => hook.command.includes("# dash-hook-autopilot-fence")))).toBe(true);
    // A dialog helper that fails leaves the question to the terminal; it must not block the tool.
    const dialogHooks = hooks.PreToolUse.flatMap(item => item.hooks).filter(hook => hook.command.includes("# dash-hook-autopilot-dialog"));
    expect(dialogHooks).toHaveLength(1);
    expect("onFailure" in dialogHooks[0]!).toBe(false);
    expect(hooks.PreToolUse.some(item => item.matcher === "AskUserQuestion" &&
      item.hooks.some(hook => hook.command.includes("# dash-hook-autopilot-dialog")))).toBe(true);
    for (const directory of [join(scratch,"dialog scripts"),dirname(replyScript),dirname(fenceHelper)]) {
      expect(await Bun.file(join(directory,"autopilot_fence_cache.py")).exists()).toBe(true);
    }
    await updateSettings({ ...optIn, uninstall:true });
    expect(await Bun.file(dialogHelper).exists()).toBe(false);
    expect(await Bun.file(fenceHelper).exists()).toBe(false);
    expect(await Bun.file(join(scripts,"autopilot_fence_cache.py")).exists()).toBe(false);
    expect(await settingsDoc()).toEqual(original);
  });
  test("remote question answering is opt-in and installs a safely quoted helper", async () => {
    const helper = join(scratch, "question helper's.py");
    const optIn = claudeArgs(["--settings", settings, "--url", "http://127.0.0.1:4777/ingest/claude",
      "--host", "synthetic-host", "--remote-questions", "--question-helper", helper, "--python3", "/usr/bin/python3",
      "--question-timeout-ms", "4000"]);
    await updateSettings(optIn);
    const hooks = (await settingsDoc()).hooks as Record<string, Array<{
      matcher?: string; hooks: Array<{ type: string; command: string; timeout?: number }>;
    }>>;
    const questionHook = hooks.PreToolUse.find(group => group.matcher === "AskUserQuestion" &&
      group.hooks.some(hook => hook.command.includes("# dash-hook-question")));
    const quotedHelper = helper.replaceAll("'", "'\\''");
    expect(questionHook?.hooks).toEqual([{
      type: "command", timeout: 9,
      command: `'/usr/bin/python3' '${quotedHelper}' --hub-url 'http://127.0.0.1:4777' --host 'synthetic-host' --timeout-ms '4000' # dash-hook-question`,
    }]);
    expect(await readFile(helper, "utf8")).toBe(await readFile(join(process.cwd(), "scripts/claude-question.py"), "utf8"));
    expect((await lstat(helper)).mode & 0o777).toBe(0o700);
    await updateSettings({ ...optIn, uninstall: true });
    expect(await Bun.file(helper).exists()).toBe(false);
    expect(await settingsDoc()).toEqual(original);
  });

  test("remote approvals are opt-in: one PermissionRequest group with no matcher, no onFailure and a hook timeout past the helper's", async () => {
    const helper = join(scratch, "approval helper's.py");
    const optIn = claudeArgs(["--settings", settings, "--url", "http://127.0.0.1:4777/ingest/claude",
      "--host", "synthetic-host", "--remote-approvals", "--approval-helper", helper, "--python3", "/usr/bin/python3"]);
    expect(optIn.approvalTimeoutMs).toBe(900_000);
    await updateSettings(optIn);
    const hooks = (await settingsDoc()).hooks as Record<string, Array<Record<string, unknown> & {
      hooks: Array<Record<string, unknown> & { command: string }>;
    }>>;
    const approvalGroups = hooks.PermissionRequest.filter(group => group.hooks.some(hook => hook.command.includes("# dash-hook-approval")));
    const quotedHelper = helper.replaceAll("'", "'\\''");
    expect(approvalGroups).toEqual([{ hooks: [{
      type: "command", timeout: 910,
      command: `'/usr/bin/python3' '${quotedHelper}' --hub-url 'http://127.0.0.1:4777' --host 'synthetic-host' --timeout-ms '900000' # dash-hook-approval`,
    }] }]);
    expect(hooks.PermissionRequest.some(group => group.hooks.some(hook => hook.command.includes("X-Dash-Kind:")))).toBe(true);
    expect(JSON.stringify(hooks)).not.toContain("onFailure");
    expect(await readFile(helper, "utf8")).toBe(await readFile(join(process.cwd(), "scripts/claude-approval.py"), "utf8"));
    expect((await lstat(helper)).mode & 0o777).toBe(0o700);

    await updateSettings(claudeArgs(["--settings", settings, "--url", "http://127.0.0.1:4777/ingest/claude",
      "--host", "synthetic-host", "--remote-approvals", "--approval-helper", helper, "--approval-timeout-ms", "60000"]));
    const shorter = (await settingsDoc()).hooks.PermissionRequest.flatMap(group => group.hooks)
      .filter(hook => hook.command.includes("# dash-hook-approval"));
    expect(shorter).toHaveLength(1);
    expect(shorter[0]).toMatchObject({ timeout: 70 });
    expect(shorter[0]!.command).toContain("--timeout-ms '60000' # dash-hook-approval");

    await updateSettings({ ...optIn, uninstall: true });
    expect(await Bun.file(helper).exists()).toBe(false);
    expect(await settingsDoc()).toEqual(original);
  });

  test("reinstalling without the approvals opt-in removes the hook and its owned helper", async () => {
    const helper = join(scratch, "approval helper.py");
    const flags = ["--settings", settings, "--url", "http://127.0.0.1:4777/ingest/claude", "--host", "synthetic-host", "--approval-helper", helper];
    await updateSettings(claudeArgs([...flags, "--remote-approvals"]));
    expect(await Bun.file(helper).exists()).toBe(true);
    await updateSettings(claudeArgs(flags));
    const hooks = (await settingsDoc()).hooks;
    expect(hooks.PermissionRequest.some(group => group.hooks.some(hook => hook.command.includes("# dash-hook-approval")))).toBe(false);
    expect(await Bun.file(helper).exists()).toBe(false);
  });

  test("the approvals opt-in refuses bad timeouts and a relative or foreign helper", async () => {
    for (const value of ["9999", "3600001", "15s", "-1"])
      expect(() => claudeArgs(["--remote-approvals", "--approval-timeout-ms", value])).toThrow(/--approval-timeout-ms/);
    expect(() => claudeArgs(["--remote-approvals", "--approval-helper", "scripts/claude-approval.py"])).toThrow(/absolute path/);
    expect(claudeArgs(["--approval-timeout-ms", "10000"]).approvalTimeoutMs).toBe(10_000);
    expect(claudeArgs(["--approval-timeout-ms", "3600000"]).approvalTimeoutMs).toBe(3_600_000);
    const foreign = join(scratch, "someone else's helper.py");
    await writeFile(foreign, "print('not dash')\n");
    await expect(updateSettings(claudeArgs(["--settings", settings, "--url", "http://127.0.0.1:4777/ingest/claude",
      "--host", "synthetic-host", "--remote-approvals", "--approval-helper", foreign]))).rejects.toThrow(/Refusing to overwrite a non-Dash Claude approval helper/);
    expect(await readFile(foreign, "utf8")).toBe("print('not dash')\n");
    expect(await settingsDoc()).toEqual(original);
  });

  test("reinstalling without the opt-in removes the question hook and its owned helper", async () => {
    const helper = join(scratch, "question helper.py");
    await updateSettings(claudeArgs(["--settings", settings, "--url", "http://127.0.0.1:4777/ingest/claude",
      "--host", "synthetic-host", "--remote-questions", "--question-helper", helper]));
    await updateSettings(claudeArgs(["--settings", settings, "--url", "http://127.0.0.1:4777/ingest/claude",
      "--host", "synthetic-host", "--question-helper", helper]));
    const hooks = (await settingsDoc()).hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    expect(hooks.PreToolUse.some(group => group.hooks.some(hook => hook.command.includes("# dash-hook-question")))).toBe(false);
    expect(await Bun.file(helper).exists()).toBe(false);
  });

  test("install, uninstall and opt-out preserve a checkout's own question helper", async () => {
    const home = join(scratch, "home"), scripts = join(home, ".local/share/dash/scripts");
    await mkdir(scripts, { recursive: true });
    for (const name of ["install-claude-hooks.ts", "claude-question.py"]) {
      await writeFile(join(scripts, name), await readFile(join(import.meta.dir, "../scripts", name)));
    }
    const source = join(scripts, "claude-question.py"), alias = join(scratch, "helper-alias.py");
    await chmod(source, 0o644);
    await symlink(source, alias);
    const invoke = async (flags: string[]) => {
      const proc = Bun.spawn([process.execPath, join(scripts, "install-claude-hooks.ts"),
        "--settings", settings, ...flags], {
        cwd: "/", env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "pipe",
      });
      expect(await proc.exited).toBe(0);
    };
    await invoke(["--remote-questions"]);
    await invoke(["--uninstall"]);
    expect(await Bun.file(source).exists()).toBe(true);
    expect((await lstat(source)).mode & 0o777).toBe(0o644);
    expect(await settingsDoc()).toEqual(original);
    await invoke(["--remote-questions", "--question-helper", alias]);
    await invoke(["--question-helper", alias]);
    expect(await realpath(alias)).toBe(await realpath(source));
    expect((await lstat(source)).mode & 0o777).toBe(0o644);
    const hooks = (await settingsDoc()).hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    expect(hooks.PreToolUse.some(group => group.hooks.some(hook => hook.command.includes("# dash-hook-question")))).toBe(false);
  });

  test("install preserves unrelated settings values and creates an original backup", async () => {
    await updateSettings(args());
    const installed = await settingsDoc();
    expect(installed.model).toEqual(original.model);
    expect(installed.permissions).toEqual(original.permissions);
    for (const event of ["PreToolUse", "SessionStart", "UserPromptSubmit"] as const) {
      expect(installed.hooks[event][0]).toEqual(original.hooks[event][0]);
    }
    const saved = await backups();
    expect(saved).toHaveLength(1);
    expect(JSON.parse(await readFile(join(scratch, saved[0]), "utf8"))).toEqual(original);
  });

  test("a second install leaves the settings bytes unchanged", async () => {
    await updateSettings(args());
    const first = await readFile(settings, "utf8");
    await updateSettings(args());
    expect(await readFile(settings, "utf8")).toBe(first);
    expect(await backups()).toHaveLength(1);
  });

  test("reinstall replaces stale dash entries instead of accumulating them", async () => {
    await updateSettings(args());
    const doc = await settingsDoc();
    const start = doc.hooks.SessionStart;
    start[start.length - 1].hooks[0].command = "old synthetic hook # dash-hook";
    await writeFile(settings, JSON.stringify(doc));
    await updateSettings(args());
    const installed = await settingsDoc();
    const startDash = installed.hooks.SessionStart.filter((group) => group.hooks.some((hook) => hook.command.includes("# dash-hook")));
    expect(startDash).toHaveLength(1);
    expect(startDash[0].hooks[0].command).not.toBe("old synthetic hook # dash-hook");
  });

  test("uninstall restores the original document value", async () => {
    await updateSettings(args());
    await updateSettings({ ...args(), uninstall: true });
    expect(await settingsDoc()).toEqual(original);
  });


  test("reply options reject shell-sensitive values", () => {
    expect(() => claudeArgs(["--reply-base", "https://hub.example/$(touch-nope)"])).toThrow();
    expect(() => claudeArgs(["--url", "https://hub.example/path;touch-nope"])).toThrow();
    expect(() => claudeArgs(["--host", "bad;touch-nope"])).toThrow();
    expect(() => claudeArgs(["--reply-script", "scripts/reply-wait.sh"])).toThrow("--reply-script must be an absolute path");
  });

  test("keeps pre-existing empty event arrays", async () => {
    const emptyDoc = { ...original, hooks: { ...original.hooks, PostToolUse: [], CustomEvent: [] } };
    await writeFile(settings, JSON.stringify(emptyDoc));
    await updateSettings(args());
    expect((await settingsDoc()).hooks.PostToolUse).toHaveLength(1);
    expect((await settingsDoc()).hooks.CustomEvent).toEqual([]);
  });

  test("writes through a settings symlink and preserves target mode", async () => {
    const target = join(scratch, "settings-target.json");
    const link = join(scratch, "settings-link.json");
    await writeFile(target, `${JSON.stringify(original)}\n`);
    await chmod(target, 0o640);
    await symlink(target, link);
    await updateSettings({ ...claudeArgs(["--settings", link, "--url", "http://127.0.0.1:4777/ingest/claude",
      "--host", "synthetic-host", "--question-helper", join(scratch, "symlink question helper.py")]) });
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await realpath(link)).toBe(target);
    expect((await lstat(target)).mode & 0o777).toBe(0o640);
    expect(JSON.parse(await readFile(target, "utf8")).hooks.SessionStart.at(-1).hooks[0].command).toContain("# dash-hook");
    expect((await readdir(scratch)).some((name) => name.startsWith("settings-target.json.bak-dash-"))).toBe(true);
  });

  test("backup timestamps use the local calendar and clock", async () => {
    const before = new Date();
    await updateSettings(args());
    const saved = (await backups())[0];
    const after = new Date();
    const stamp = saved.match(/\.bak-dash-(\d{14})/)?.[1];
    expect(stamp).toBeDefined();
    const asDate = new Date(Number(stamp!.slice(0, 4)), Number(stamp!.slice(4, 6)) - 1, Number(stamp!.slice(6, 8)), Number(stamp!.slice(8, 10)), Number(stamp!.slice(10, 12)), Number(stamp!.slice(12, 14)));
    expect(asDate.getTime()).toBeGreaterThanOrEqual(before.getTime() - 1000);
    expect(asDate.getTime()).toBeLessThanOrEqual(after.getTime() + 1000);
  });

  test("dry-run leaves settings and backups untouched", async () => {
    const first = await readFile(settings, "utf8");
    const result = await updateSettings({ ...args(), dryRun: true });
    expect(result.changed).toBe(true);
    expect(await readFile(settings, "utf8")).toBe(first);
    expect(await backups()).toHaveLength(0);
  });

  test("invalid JSON exits nonzero without touching the file", async () => {
    const invalid = "{ synthetic invalid JSON\n";
    await writeFile(settings, invalid);
    const proc = Bun.spawn([process.execPath, join(process.cwd(), "scripts/install-claude-hooks.ts"), "--settings", settings], { stdout: "pipe", stderr: "pipe" });
    expect(await proc.exited).not.toBe(0);
    expect(await readFile(settings, "utf8")).toBe(invalid);
    expect(await backups()).toHaveLength(0);
  });
});

describe("Claude usage telemetry (--usage)", () => {
  const hub = "http://127.0.0.1:4777/ingest/claude";
  const endpoint = "http://127.0.0.1:4777/ingest/otel/v1/logs";
  const fixed = { CLAUDE_CODE_ENABLE_TELEMETRY: "1", OTEL_LOGS_EXPORTER: "otlp", OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: "http/json" };
  const withHost = (argv: string[] = []) => claudeArgs(["--settings", settings, "--url", hub, "--host", "synthetic-host", ...argv]);
  const withoutHost = (argv: string[] = []) => claudeArgs(["--settings", settings, "--url", hub, ...argv]);
  const readDoc = async () => JSON.parse(await readFile(settings, "utf8")) as Record<string, unknown>;
  const envOf = async () => (await readDoc()).env as Record<string, unknown> | undefined;
  const writeDoc = (value: unknown) => writeFile(settings, `${JSON.stringify(value, null, 2)}\n`);
  const withEnv = (env: unknown) => ({ ...original, env });
  const refusal = async (promise: Promise<unknown>): Promise<string> => {
    try { await promise; } catch (error) { return error instanceof Error ? error.message : String(error); }
    throw new Error("expected the installer to refuse");
  };

  test("--usage writes the five variables from --url and --host and leaves the rest of the document alone", async () => {
    await updateSettings(withHost(["--usage"]));
    const installed = await readDoc();
    expect(installed.env).toEqual({ ...fixed, OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: endpoint, OTEL_EXPORTER_OTLP_LOGS_HEADERS: "X-Dash-Host=synthetic-host" });
    expect(installed.model).toBe(original.model);
    expect(installed.permissions).toEqual(original.permissions);
    expect(JSON.stringify(installed.hooks)).toContain("# dash-hook");
  });

  test("--usage takes the endpoint from the origin of --url and writes no header without an explicit --host", async () => {
    await updateSettings(claudeArgs(["--settings", settings, "--url", "http://127.0.0.1:5888/some/other/path", "--usage"]));
    expect(await envOf()).toEqual({ ...fixed, OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "http://127.0.0.1:5888/ingest/otel/v1/logs" });
  });

  test("a second --usage run changes no bytes and makes no second backup", async () => {
    await updateSettings(withHost(["--usage"]));
    const first = await readFile(settings, "utf8");
    expect((await updateSettings(withHost(["--usage"]))).changed).toBe(false);
    expect(await readFile(settings, "utf8")).toBe(first);
    expect(await backups()).toHaveLength(1);
  });

  test("--usage refuses, naming the variable and not its value, when one of the five holds another value", async () => {
    const foreign: Array<[string, string]> = [
      ["CLAUDE_CODE_ENABLE_TELEMETRY", "synthetic-off"],
      ["OTEL_LOGS_EXPORTER", "synthetic-console"],
      ["OTEL_EXPORTER_OTLP_LOGS_PROTOCOL", "synthetic-grpc"],
      ["OTEL_EXPORTER_OTLP_LOGS_ENDPOINT", "https://collector.synthetic.example/v1/logs"],
      ["OTEL_EXPORTER_OTLP_LOGS_HEADERS", "Authorization=synthetic-token"],
    ];
    for (const [name, value] of foreign) {
      for (const run of [withHost, withoutHost]) {
        await writeDoc(withEnv({ SYNTHETIC_KEEP: "synthetic-keep", [name]: value }));
        const before = await readFile(settings, "utf8");
        const message = await refusal(updateSettings(run(["--usage"])));
        expect(message).toContain(name);
        expect(message).not.toContain(value);
        expect(await readFile(settings, "utf8")).toBe(before);
        expect(await backups()).toHaveLength(0);
      }
    }
  });

  test("--usage refuses an endpoint that is not exactly the hub's logs path, with no query or fragment", async () => {
    for (const value of ["http://127.0.0.1:4777/ingest/otel/v1/logs?synthetic=1", "http://127.0.0.1:4777/ingest/otel/v1/logs#synthetic", "http://127.0.0.1:4777/ingest/otel/v1/logs/", "not a url"]) {
      await writeDoc(withEnv({ OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: value }));
      const before = await readFile(settings, "utf8");
      const message = await refusal(updateSettings(withHost(["--usage"])));
      expect(message).toContain("OTEL_EXPORTER_OTLP_LOGS_ENDPOINT");
      expect(message).not.toContain(value);
      expect(await readFile(settings, "utf8")).toBe(before);
    }
    expect(await backups()).toHaveLength(0);
  });

  test("--usage replaces a dash-written endpoint when --url changes and a dash-written header when --host changes", async () => {
    await updateSettings(withHost(["--usage"]));
    await updateSettings(claudeArgs(["--settings", settings, "--url", "http://127.0.0.1:5888/ingest/claude", "--host", "other-host", "--usage"]));
    expect(await envOf()).toEqual({ ...fixed, OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "http://127.0.0.1:5888/ingest/otel/v1/logs", OTEL_EXPORTER_OTLP_LOGS_HEADERS: "X-Dash-Host=other-host" });
  });

  test("a collector on another origin that uses the hub's logs path is never claimed: refused, kept and not counted", async () => {
    const elsewhere = "https://collector.synthetic.example/ingest/otel/v1/logs";
    for (const env of [{ ...fixed, OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: elsewhere }, { OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: elsewhere }]) {
      for (const run of [withHost, withoutHost]) {
        await writeDoc(withEnv(env));
        const before = await readFile(settings, "utf8");
        const message = await refusal(updateSettings(run(["--usage"])));
        expect(message).toContain("Refusing to change Claude telemetry settings");
        expect(message).not.toContain(elsewhere);
        expect(await readFile(settings, "utf8")).toBe(before);
      }
      for (const argv of [[], ["--uninstall"]]) {
        await writeDoc(withEnv(env));
        expect((await updateSettings(withoutHost([...argv, "--dry-run"]))).telemetry).toEqual({ before: 0, after: 0 });
        await updateSettings(withoutHost(argv));
        expect(await envOf()).toEqual(env);
      }
    }
    expect(await backups()).toHaveLength(2);
  });

  test("an earlier hub address with dash's host header is still dash's: replaced by --usage, removed by a plain --uninstall", async () => {
    const earlier = { ...fixed, OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "https://old-hub.synthetic.example/ingest/otel/v1/logs", OTEL_EXPORTER_OTLP_LOGS_HEADERS: "X-Dash-Host=synthetic-host" };
    await writeDoc(withEnv({ SYNTHETIC_KEEP: "synthetic-keep", ...earlier }));
    await updateSettings(withHost(["--usage"]));
    expect(await envOf()).toEqual({ SYNTHETIC_KEEP: "synthetic-keep", ...fixed, OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: endpoint, OTEL_EXPORTER_OTLP_LOGS_HEADERS: "X-Dash-Host=synthetic-host" });
    await writeDoc(withEnv({ SYNTHETIC_KEEP: "synthetic-keep", ...earlier }));
    expect((await updateSettings(claudeArgs(["--settings", settings, "--uninstall", "--dry-run"]))).telemetry).toEqual({ before: 5, after: 0 });
    await updateSettings(claudeArgs(["--settings", settings, "--uninstall"]));
    expect(await envOf()).toEqual({ SYNTHETIC_KEEP: "synthetic-keep" });
  });

  test("the dry run counts no telemetry variables when another tool's telemetry is configured", async () => {
    await writeDoc(withEnv({ ...fixed, OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "https://collector.synthetic.example/v1/logs" }));
    for (const argv of [["--dry-run"], ["--uninstall", "--dry-run"]])
      expect((await updateSettings(withoutHost(argv))).telemetry).toEqual({ before: 0, after: 0 });
  });

  test("--usage without --host removes a dash-written header and keeps the rest", async () => {
    await updateSettings(withHost(["--usage"]));
    await updateSettings(withoutHost(["--usage"]));
    expect(await envOf()).toEqual({ ...fixed, OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: endpoint });
  });

  test("a run without --usage removes only dash's values and keeps variables the user changed", async () => {
    await writeDoc(withEnv({ SYNTHETIC_FIRST: "synthetic-first", SYNTHETIC_SECOND: "synthetic-second" }));
    await updateSettings(withHost(["--usage"]));
    const env = (await envOf())!;
    await writeDoc({ ...(await readDoc()), env: { ...env, OTEL_LOGS_EXPORTER: "synthetic-console", OTEL_EXPORTER_OTLP_LOGS_HEADERS: "Authorization=synthetic-token" } });
    await updateSettings(withHost([]));
    const remaining = (await envOf())!;
    expect(remaining).toEqual({ SYNTHETIC_FIRST: "synthetic-first", SYNTHETIC_SECOND: "synthetic-second", OTEL_LOGS_EXPORTER: "synthetic-console", OTEL_EXPORTER_OTLP_LOGS_HEADERS: "Authorization=synthetic-token" });
    expect(Object.keys(remaining)).toEqual(["SYNTHETIC_FIRST", "SYNTHETIC_SECOND", "OTEL_LOGS_EXPORTER", "OTEL_EXPORTER_OTLP_LOGS_HEADERS"]);
  });

  test("--uninstall, with or without --usage, removes only dash's values and restores the hooks", async () => {
    const others = { SYNTHETIC_FIRST: "synthetic-first" };
    for (const flags of [[], ["--usage"]]) {
      await writeDoc(withEnv(others));
      await updateSettings(withHost(["--usage"]));
      await updateSettings({ ...withHost(flags), uninstall: true });
      expect(await readDoc()).toEqual({ ...original, env: others });
    }
  });

  test("telemetry that points elsewhere is untouched by a run without --usage and by --uninstall", async () => {
    const theirs = { CLAUDE_CODE_ENABLE_TELEMETRY: "1", OTEL_LOGS_EXPORTER: "otlp", OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: "http/json", OTEL_EXPORTER_OTLP_LOGS_HEADERS: "Authorization=synthetic-token" };
    for (const value of ["https://collector.synthetic.example/v1/logs", "http://127.0.0.1:4777/ingest/otel/v1/logs?synthetic=1", "http://127.0.0.1:4777/ingest/otel/v1/logs#synthetic", "http://127.0.0.1:4777/ingest/otel/v1/logs/", "not a url"]) {
      const env = { ...theirs, OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: value };
      await writeDoc(withEnv(env));
      await updateSettings(withHost([]));
      expect(await envOf()).toEqual(env);
      await updateSettings({ ...withHost([]), uninstall: true });
      expect(await envOf()).toEqual(env);
    }
  });

  test("a header that is not a dash host label is kept when dash removes its endpoint", async () => {
    await updateSettings(withHost(["--usage"]));
    await writeDoc({ ...(await readDoc()), env: { ...(await envOf()), OTEL_EXPORTER_OTLP_LOGS_HEADERS: "X-Dash-Host=synthetic host" } });
    await updateSettings(withHost([]));
    expect(await envOf()).toEqual({ OTEL_EXPORTER_OTLP_LOGS_HEADERS: "X-Dash-Host=synthetic host" });
  });

  test("other env entries are untouched and keep their order through install and removal", async () => {
    const others = { ZZ_SYNTHETIC_FIRST: "synthetic-z", AA_SYNTHETIC_SECOND: "synthetic-a" };
    await writeDoc(withEnv(others));
    await updateSettings(withHost(["--usage"]));
    expect(Object.keys((await envOf())!).slice(0, 2)).toEqual(["ZZ_SYNTHETIC_FIRST", "AA_SYNTHETIC_SECOND"]);
    await updateSettings(withHost([]));
    expect(await envOf()).toEqual(others);
    expect(Object.keys((await envOf())!)).toEqual(["ZZ_SYNTHETIC_FIRST", "AA_SYNTHETIC_SECOND"]);
  });

  test("dash creates no env key, and removes one only when its removal empties it", async () => {
    await updateSettings(withHost([]));
    expect(await readDoc()).not.toHaveProperty("env");
    await updateSettings(withHost(["--usage"]));
    await updateSettings(withHost([]));
    expect(await readDoc()).not.toHaveProperty("env");
    await writeDoc(withEnv({}));
    await updateSettings(withHost([]));
    expect((await readDoc()).env).toEqual({});
    await updateSettings(withHost(["--usage"]));
    await updateSettings(withHost([]));
    expect(await readDoc()).not.toHaveProperty("env");
  });

  test("a settings env that is not an object is refused by --usage and left alone without it", async () => {
    await writeDoc(withEnv("synthetic-env-string"));
    const before = await readFile(settings, "utf8");
    expect(await refusal(updateSettings(withHost(["--usage"])))).toContain("settings env must be an object");
    expect(await readFile(settings, "utf8")).toBe(before);
    await updateSettings(withHost([]));
    expect((await readDoc()).env).toBe("synthetic-env-string");
  });

  test("--usage refuses when telemetry is already on without dash's logs endpoint, and changes nothing", async () => {
    // The user's own telemetry through the generic endpoint; --usage must not add a second destination.
    await writeDoc(withEnv({ CLAUDE_CODE_ENABLE_TELEMETRY: "1", OTEL_LOGS_EXPORTER: "otlp", OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.synthetic.example:4318" }));
    const before = await readFile(settings, "utf8");
    const message = await refusal(updateSettings(withHost(["--usage"])));
    expect(message).toContain("CLAUDE_CODE_ENABLE_TELEMETRY");
    expect(message).toContain("telemetry is already configured");
    expect(message).not.toContain("collector.synthetic.example");
    expect(await readFile(settings, "utf8")).toBe(before);
    expect(await backups()).toHaveLength(0);
  });

  test("--usage refuses when any fixed variable is set without dash's logs endpoint, even to dash's own value", async () => {
    for (const [name, value] of Object.entries(fixed)) {
      for (const run of [withHost, withoutHost]) {
        await writeDoc(withEnv({ [name]: value }));
        const before = await readFile(settings, "utf8");
        const message = await refusal(updateSettings(run(["--usage"])));
        expect(message).toContain(name);
        expect(message).not.toContain(value);
        expect(await readFile(settings, "utf8")).toBe(before);
      }
    }
    expect(await backups()).toHaveLength(0);
  });

  test("--usage refuses when a generic OTEL_EXPORTER_OTLP_ENDPOINT or OTEL_EXPORTER_OTLP_HEADERS is set, alone, and changes nothing", async () => {
    const generic: Array<[string, string]> = [
      ["OTEL_EXPORTER_OTLP_ENDPOINT", "https://collector.synthetic.example:4318"],
      ["OTEL_EXPORTER_OTLP_HEADERS", "Authorization=synthetic-token"],
    ];
    for (const [name, value] of generic) {
      for (const run of [withHost, withoutHost]) {
        await writeDoc(withEnv({ [name]: value }));
        const before = await readFile(settings, "utf8");
        const message = await refusal(updateSettings(run(["--usage"])));
        expect(message).toContain(name);
        expect(message).not.toContain(value);
        expect(await readFile(settings, "utf8")).toBe(before);
      }
    }
    expect(await backups()).toHaveLength(0);
  });

  test("a re-run after a dash install is accepted unchanged, and a generic exporter setting added later is refused", async () => {
    await updateSettings(withHost(["--usage"]));
    const installed = await readFile(settings, "utf8");
    expect((await updateSettings(withHost(["--usage"]))).changed).toBe(false);
    expect(await readFile(settings, "utf8")).toBe(installed);
    expect(await backups()).toHaveLength(1);
    await writeDoc({ ...(await readDoc()), env: { ...(await envOf()), OTEL_EXPORTER_OTLP_HEADERS: "Authorization=synthetic-token" } });
    const before = await readFile(settings, "utf8");
    expect(await refusal(updateSettings(withHost(["--usage"])))).toContain("OTEL_EXPORTER_OTLP_HEADERS");
    expect(await readFile(settings, "utf8")).toBe(before);
    expect(await backups()).toHaveLength(1);
  });

  test("--usage dry run reports the telemetry variables and writes nothing", async () => {
    const before = await readFile(settings, "utf8");
    const result = await updateSettings({ ...withHost(["--usage"]), dryRun: true });
    expect(result.changed).toBe(true);
    expect(result.telemetry).toEqual({ before: 0, after: 5 });
    expect(JSON.parse(result.output).env).toEqual({ ...fixed, OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: endpoint, OTEL_EXPORTER_OTLP_LOGS_HEADERS: "X-Dash-Host=synthetic-host" });
    expect(await readFile(settings, "utf8")).toBe(before);
    expect(await backups()).toHaveLength(0);
  });

  test("the installer's --usage dry run prints the telemetry count and leaves settings untouched", async () => {
    const before = await readFile(settings, "utf8");
    const proc = Bun.spawn([process.execPath, join(process.cwd(), "scripts/install-claude-hooks.ts"), "--settings", settings,
      "--url", hub, "--host", "synthetic-host", "--usage", "--dry-run"], { env: { ...process.env, HOME: scratch }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    expect(stdout).toContain("Would install: 10 dash hook entries and 5 dash telemetry variables; settings would change.");
    expect(await readFile(settings, "utf8")).toBe(before);
    expect(await backups()).toHaveLength(0);
  });
});

describe("OMP extension installer", () => {
  test("install copies the extension and fence-cache dependency into a new target directory", async () => {
    const target = join(scratch, "nested", "extensions");
    await installOmp(ompArgs(["--target", target]));
    expect(await readFile(join(target, "dash.ts"), "utf8")).toBe(await readFile(join(process.cwd(), "omp-extension/dash.ts"), "utf8"));
    expect(await readFile(join(target, "fence-cache.ts"), "utf8")).toBe(await readFile(join(process.cwd(), "omp-extension/fence-cache.ts"), "utf8"));
  });

  test("uninstall removes only the extension and fence-cache dependency", async () => {
    const target = join(scratch, "extensions");
    await mkdir(target);
    await writeFile(join(target, "unrelated.ts"), "synthetic unrelated extension\n");
    await installOmp(ompArgs(["--target", target]));
    await installOmp(ompArgs(["--target", target, "--uninstall"]));
    expect(await readdir(target)).toEqual(["unrelated.ts"]);
  });

  test("dry-run creates no target directory", async () => {
    const target = join(scratch, "dry-run-extension");
    const result = await installOmp(ompArgs(["--target", target, "--dry-run"]));
    expect(result).toContain("fence-cache.ts");
    expect((await readdir(scratch)).includes("dry-run-extension")).toBe(false);
  });
});
